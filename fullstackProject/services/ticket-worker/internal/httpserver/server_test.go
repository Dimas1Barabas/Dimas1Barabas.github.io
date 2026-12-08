package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ticket-worker/internal/ledger"
	"ticket-worker/internal/ops"
)

// fakeOps подменяет брокер: ручки проверяются на уровне HTTP.
type fakeOps struct {
	depth     map[string]int64
	depthErr  error
	requeueFn func(queue string, limit int) (int, error)
	parkedFn  func(queue string, limit int) ([]ops.ParkedMessage, error)
}

func (f *fakeOps) ParkingDepth() (map[string]int64, error) {
	return f.depth, f.depthErr
}

func (f *fakeOps) Requeue(_ context.Context, queue string, limit int) (int, error) {
	return f.requeueFn(queue, limit)
}

func (f *fakeOps) Parked(_ context.Context, queue string, limit int) ([]ops.ParkedMessage, error) {
	return f.parkedFn(queue, limit)
}

// fakeLedger подменяет свёртку журнала: ручка выписки проверяется
// на уровне HTTP, без файла журнала.
type fakeLedger struct {
	report *ledger.Report
	err    error
	gotDay string
}

func (f *fakeLedger) Report(day string) (*ledger.Report, error) {
	f.gotDay = day
	return f.report, f.err
}

func do(t *testing.T, srv *http.Server, method, path, token, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("X-Admin-Token", token)
	}
	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, req)
	return rec
}

func TestAdminGuard(t *testing.T) {
	srv := New(":0", nil, &fakeOps{depth: map[string]int64{}}, nil, "secret")

	if rec := do(t, srv, http.MethodGet, "/admin/parking", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("без токена: %d, ожидался 401", rec.Code)
	}
	if rec := do(t, srv, http.MethodGet, "/admin/parking", "nope", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("с неверным токеном: %d, ожидался 401", rec.Code)
	}
	if rec := do(t, srv, http.MethodGet, "/admin/report", "nope", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("report с неверным токеном: %d, ожидался 401", rec.Code)
	}
	if rec := do(t, srv, http.MethodGet, "/admin/parking", "secret", ""); rec.Code != http.StatusOK {
		t.Fatalf("с верным токеном: %d, ожидался 200: %s", rec.Code, rec.Body)
	}
}

func TestAdminDisabledWithoutToken(t *testing.T) {
	srv := New(":0", nil, &fakeOps{depth: map[string]int64{}}, nil, "")
	if rec := do(t, srv, http.MethodGet, "/admin/parking", "", ""); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("пустой токен: %d, ожидался 503", rec.Code)
	}
	if rec := do(t, srv, http.MethodPost, "/admin/requeue", "любой", "{}"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("requeue с пустым токеном: %d, ожидался 503", rec.Code)
	}
	if rec := do(t, srv, http.MethodGet, "/admin/report", "любой", ""); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("report с пустым токеном: %d, ожидался 503", rec.Code)
	}
}

func TestParkingDepth(t *testing.T) {
	srv := New(":0", nil, &fakeOps{
		depth: map[string]int64{"worker.booking.created": 2, "worker.booking.transfer_requested": 5},
	}, nil, "secret")

	rec := do(t, srv, http.MethodGet, "/admin/parking", "secret", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("код: %d", rec.Code)
	}
	var depth map[string]int64
	if err := json.Unmarshal(rec.Body.Bytes(), &depth); err != nil {
		t.Fatalf("тело: %v", err)
	}
	if depth["worker.booking.transfer_requested"] != 5 {
		t.Fatalf("глубина: %v", depth)
	}
}

func TestParked(t *testing.T) {
	var gotQueue string
	var gotLimit int
	opsFake := &fakeOps{parkedFn: func(q string, l int) ([]ops.ParkedMessage, error) {
		gotQueue, gotLimit = q, l
		return []ops.ParkedMessage{{
			RoutingKey: "booking.created.parking",
			Attempts:   3,
			LastError:  "не разбирается JSON: unexpected EOF",
			Body:       `{"bookingId":"b1"`, // ядовитое тело — тоже показываем
		}}, nil
	}}
	srv := New(":0", nil, opsFake, nil, "secret")

	// очередь обязательна
	if rec := do(t, srv, http.MethodGet, "/admin/parked", "secret", ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("без queue: %d, ожидался 400", rec.Code)
	}
	// только GET
	if rec := do(t, srv, http.MethodPost, "/admin/parked?queue=q", "secret", ""); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d, ожидался 405", rec.Code)
	}

	rec := do(t, srv, http.MethodGet, "/admin/parked?queue=worker.booking.created&limit=5", "secret", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("код: %d: %s", rec.Code, rec.Body)
	}
	if gotQueue != "worker.booking.created" || gotLimit != 5 {
		t.Fatalf("до фейка дошло: %s %d", gotQueue, gotLimit)
	}
	var res struct {
		Queue    string              `json:"queue"`
		Messages []ops.ParkedMessage `json:"messages"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("тело: %v", err)
	}
	if res.Queue != "worker.booking.created" || len(res.Messages) != 1 {
		t.Fatalf("ответ: %+v", res)
	}
	m := res.Messages[0]
	if m.RoutingKey != "booking.created.parking" || m.Attempts != 3 ||
		m.LastError != "не разбирается JSON: unexpected EOF" || string(m.Body) != `{"bookingId":"b1"` {
		t.Fatalf("сообщение: %+v", m)
	}

	// limit по умолчанию — 10; битый limit не ломает запрос
	if rec := do(t, srv, http.MethodGet, "/admin/parked?queue=q", "secret", ""); rec.Code != http.StatusOK {
		t.Fatalf("дефолтный limit: %d", rec.Code)
	}
	if gotLimit != 10 {
		t.Fatalf("дефолтный limit: %d", gotLimit)
	}

	// пустая парковка — пустой список, а не null
	empty := &fakeOps{parkedFn: func(string, int) ([]ops.ParkedMessage, error) {
		return []ops.ParkedMessage{}, nil
	}}
	srv2 := New(":0", nil, empty, nil, "secret")
	rec = do(t, srv2, http.MethodGet, "/admin/parked?queue=q", "secret", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"messages":[]`) {
		t.Fatalf("пустая парковка: %d %s", rec.Code, rec.Body)
	}
}

func TestRequeue(t *testing.T) {
	var gotQueue string
	var gotLimit int
	ops := &fakeOps{requeueFn: func(q string, l int) (int, error) {
		gotQueue, gotLimit = q, l
		return 3, nil
	}}
	srv := New(":0", nil, ops, nil, "secret")

	if rec := do(t, srv, http.MethodGet, "/admin/requeue", "secret", ""); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET requeue: %d, ожидался 405", rec.Code)
	}
	if rec := do(t, srv, http.MethodPost, "/admin/requeue", "secret", "не json"); rec.Code != http.StatusBadRequest {
		t.Fatalf("битое тело: %d, ожидался 400", rec.Code)
	}

	rec := do(t, srv, http.MethodPost, "/admin/requeue", "secret",
		`{"queue":"worker.booking.created","limit":7}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("код: %d: %s", rec.Code, rec.Body)
	}
	if gotQueue != "worker.booking.created" || gotLimit != 7 {
		t.Fatalf("запрос до фейка не дошёл честно: %s %d", gotQueue, gotLimit)
	}
	var res struct {
		Queue string `json:"queue"`
		Moved int    `json:"moved"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("тело: %v", err)
	}
	if res.Moved != 3 {
		t.Fatalf("moved: %+v", res)
	}

	// limit ≤ 0 поднимается до 1 — защита от опечатки в ручном запросе
	if rec := do(t, srv, http.MethodPost, "/admin/requeue", "secret", `{"queue":"q"}`); rec.Code != http.StatusOK {
		t.Fatalf("дефолтный limit: %d", rec.Code)
	}
	if gotLimit != 1 {
		t.Fatalf("дефолтный limit: %d", gotLimit)
	}
}

// fixedToday — детерминированные «сейчас» для ручки выписки:
// 2026-12-08 00:30 UTC, сутки только сменились.
func fixedToday() time.Time {
	return time.Date(2026, 12, 8, 0, 30, 0, 0, time.UTC)
}

// reportFixture — выписка одного дня: одна строка, итог и топ фильмов.
func reportFixture(day string) *ledger.Report {
	return &ledger.Report{
		Date:     day,
		Rows:     []ledger.Row{{Operation: "оплаты", Count: 3, SumRub: 4200}},
		TotalRub: 4200,
		Movies:   []ledger.MovieRow{{Title: "Дюна", Count: 3, SumRub: 4200}},
	}
}

func TestReport(t *testing.T) {
	h := adminGuard("secret", handleReport(&fakeLedger{report: reportFixture("2026-12-08")}, fixedToday))

	// без date — текущие сутки UTC
	req := httptest.NewRequest(http.MethodGet, "/admin/report", nil)
	req.Header.Set("X-Admin-Token", "secret")
	rec := httptest.NewRecorder()
	h(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("код: %d: %s", rec.Code, rec.Body)
	}
	var rep ledger.Report
	if err := json.Unmarshal(rec.Body.Bytes(), &rep); err != nil {
		t.Fatalf("тело: %v", err)
	}
	if rep.Date != "2026-12-08" || rep.TotalRub != 4200 || len(rep.Rows) != 1 || rep.Rows[0].Count != 3 {
		t.Fatalf("сквозной JSON: %+v", rep)
	}
	if rep.Rows[0].Operation != "оплаты" || rep.Rows[0].SumRub != 4200 {
		t.Fatalf("строка: %+v", rep.Rows[0])
	}
	if len(rep.Movies) != 1 || rep.Movies[0] != (ledger.MovieRow{Title: "Дюна", Count: 3, SumRub: 4200}) {
		t.Fatalf("топ фильмов: %+v", rep.Movies)
	}
}

func TestReportDateParam(t *testing.T) {
	src := &fakeLedger{report: reportFixture("2026-12-06")}
	h := adminGuard("secret", handleReport(src, fixedToday))

	req := httptest.NewRequest(http.MethodGet, "/admin/report?date=2026-12-06", nil)
	req.Header.Set("X-Admin-Token", "secret")
	rec := httptest.NewRecorder()
	h(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("код: %d: %s", rec.Code, rec.Body)
	}
	if src.gotDay != "2026-12-06" {
		t.Fatalf("до источника дошла дата %q", src.gotDay)
	}
}

func TestReportRejectsBadDate(t *testing.T) {
	h := adminGuard("secret", handleReport(&fakeLedger{report: reportFixture("x")}, fixedToday))

	for _, q := range []string{
		"?date=2026-13-01", // месяца не бывает
		"?date=01.01.2026", // не тот формат
		"?date=2026-12-9",  // день без нуля
		"?date=2026-12-08T00:00:00Z",
		"?date=2026-12-09", // будущее: сегодня 2026-12-08
	} {
		req := httptest.NewRequest(http.MethodGet, "/admin/report"+q, nil)
		req.Header.Set("X-Admin-Token", "secret")
		rec := httptest.NewRecorder()
		h(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: %d, ожидался 400: %s", q, rec.Code, rec.Body)
		}
	}
}

func TestReportMethodAndSourceError(t *testing.T) {
	h := adminGuard("secret", handleReport(&fakeLedger{err: errors.New("журнал недоступен")}, fixedToday))

	req := httptest.NewRequest(http.MethodPost, "/admin/report", nil)
	req.Header.Set("X-Admin-Token", "secret")
	rec := httptest.NewRecorder()
	h(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d, ожидался 405", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/admin/report?date=2026-12-07", nil)
	req.Header.Set("X-Admin-Token", "secret")
	rec = httptest.NewRecorder()
	h(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("сбой источника: %d, ожидался 500: %s", rec.Code, rec.Body)
	}
}
