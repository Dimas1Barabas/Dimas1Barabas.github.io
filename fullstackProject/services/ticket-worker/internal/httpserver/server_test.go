package httpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeOps подменяет брокер: ручки проверяются на уровне HTTP.
type fakeOps struct {
	depth     map[string]int64
	depthErr  error
	requeueFn func(queue string, limit int) (int, error)
}

func (f *fakeOps) ParkingDepth() (map[string]int64, error) {
	return f.depth, f.depthErr
}

func (f *fakeOps) Requeue(_ context.Context, queue string, limit int) (int, error) {
	return f.requeueFn(queue, limit)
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
	srv := New(":0", nil, &fakeOps{depth: map[string]int64{}}, "secret")

	if rec := do(t, srv, http.MethodGet, "/admin/parking", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("без токена: %d, ожидался 401", rec.Code)
	}
	if rec := do(t, srv, http.MethodGet, "/admin/parking", "nope", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("с неверным токеном: %d, ожидался 401", rec.Code)
	}
	if rec := do(t, srv, http.MethodGet, "/admin/parking", "secret", ""); rec.Code != http.StatusOK {
		t.Fatalf("с верным токеном: %d, ожидался 200: %s", rec.Code, rec.Body)
	}
}

func TestAdminDisabledWithoutToken(t *testing.T) {
	srv := New(":0", nil, &fakeOps{depth: map[string]int64{}}, "")
	if rec := do(t, srv, http.MethodGet, "/admin/parking", "", ""); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("пустой токен: %d, ожидался 503", rec.Code)
	}
	if rec := do(t, srv, http.MethodPost, "/admin/requeue", "любой", "{}"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("requeue с пустым токеном: %d, ожидался 503", rec.Code)
	}
}

func TestParkingDepth(t *testing.T) {
	srv := New(":0", nil, &fakeOps{
		depth: map[string]int64{"worker.booking.created": 2, "worker.booking.transfer_requested": 5},
	}, "secret")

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

func TestRequeue(t *testing.T) {
	var gotQueue string
	var gotLimit int
	ops := &fakeOps{requeueFn: func(q string, l int) (int, error) {
		gotQueue, gotLimit = q, l
		return 3, nil
	}}
	srv := New(":0", nil, ops, "secret")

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
