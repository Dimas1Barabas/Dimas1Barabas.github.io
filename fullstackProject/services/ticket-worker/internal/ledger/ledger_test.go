package ledger

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ticket-worker/internal/journal"
)

func verdict(rk string, status, event, ts string) journal.Entry {
	return journal.Entry{
		Phase:      journal.PhaseVerdict,
		RoutingKey: rk,
		Body:       []byte(`{"status":"` + status + `"}`),
		Event:      []byte(event),
		TS:         ts,
	}
}

func TestDailySums(t *testing.T) {
	day := "2026-12-06"
	entries := []journal.Entry{
		// BEGIN и DONE не считаются
		{Phase: journal.PhaseBegin, Key: "x", TS: "2026-12-06T10:00:00Z"},
		{Phase: journal.PhaseDone, Key: "x", TS: "2026-12-06T10:01:00Z"},
		// другой день — мимо выписки
		verdict("booking.processed", "CONFIRMED", `{"totalRub":999}`, "2026-12-05T23:59:00Z"),
		// два платежа и один отказ
		verdict("booking.processed", "CONFIRMED", `{"totalRub":700}`, "2026-12-06T10:00:00Z"),
		verdict("booking.processed", "CONFIRMED", `{"totalRub":700}`, "2026-12-06T12:30:00Z"),
		verdict("booking.processed", "FAILED", `{"totalRub":500}`, "2026-12-06T13:00:00Z"),
		// полный возврат и его отказ
		verdict("booking.refunded", "CANCELLED", `{"totalRub":700}`, "2026-12-06T14:00:00Z"),
		verdict("booking.refunded", "REFUND_FAILED", `{"totalRub":100}`, "2026-12-06T15:00:00Z"),
		// сдача мест
		verdict("booking.partial_refunded", "REFUNDED", `{"amountRub":350}`, "2026-12-06T16:00:00Z"),
		// перенос: доплата и возврат дельты — две строки
		verdict("booking.transfer_settled", "SETTLED", `{"payRub":300,"moneyBackRub":0}`, "2026-12-06T17:00:00Z"),
		verdict("booking.transfer_settled", "SETTLED", `{"payRub":0,"moneyBackRub":200}`, "2026-12-06T18:00:00Z"),
		verdict("booking.transfer_settled", "FAILED", `{"payRub":100}`, "2026-12-06T19:00:00Z"),
		// истёкший резерв
		verdict("booking.expired", "", `{}`, "2026-12-06T20:00:00Z"),
	}

	rep := Daily(entries, day)
	got := map[string]Row{}
	for _, r := range rep.Rows {
		got[r.Operation] = r
	}
	expect := map[string]Row{
		"оплаты":             {"оплаты", 2, 1400},
		"отказы оплаты":      {"отказы оплаты", 1, 0},
		"полные возвраты":    {"полные возвраты", 1, -700},
		"отказы возврата":    {"отказы возврата", 1, 0},
		"сдачи мест":         {"сдачи мест", 1, -350},
		"отказы сдач":        {"отказы сдач", 0, 0},
		"переносы: доплаты":  {"переносы: доплаты", 2, 300},
		"переносы: возвраты": {"переносы: возвраты", 2, -200},
		"отказы переносов":   {"отказы переносов", 1, 0},
		"истёкшие резервы":   {"истёкшие резервы", 1, 0},
	}
	for op, want := range expect {
		if got[op] != want {
			t.Fatalf("%s: %+v, ожидалось %+v", op, got[op], want)
		}
	}
	if rep.TotalRub != 1400-700-350+300-200 {
		t.Fatalf("итог: %d", rep.TotalRub)
	}
}

func TestDailyWithoutEventBody(t *testing.T) {
	// старые записи журнала без события: считаются нулём, но считаются
	rep := Daily([]journal.Entry{
		verdict("booking.processed", "CONFIRMED", ``, "2026-12-06T10:00:00Z"),
	}, "2026-12-06")
	if row := rep.Rows[0]; row.Count != 1 || row.SumRub != 0 {
		t.Fatalf("оплаты: %+v", row)
	}
}

func TestCsvRender(t *testing.T) {
	rep := Daily([]journal.Entry{
		verdict("booking.processed", "CONFIRMED", `{"totalRub":700}`, "2026-12-06T10:00:00Z"),
		verdict("booking.refunded", "CANCELLED", `{"totalRub":300}`, "2026-12-06T11:00:00Z"),
	}, "2026-12-06")
	csv := string(rep.CSV())
	for _, want := range []string{
		"операция,проведено,сумма ₽",
		"оплаты,1,700",
		"полные возвраты,1,-300",
		"истёкшие резервы,0,0",
		"итого,,400",
	} {
		if !strings.Contains(csv, want) {
			t.Fatalf("CSV без строки %q:\n%s", want, csv)
		}
	}
}

func TestReporterRollsDaysOver(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "journal.jsonl")

	// вчерашняя проводка (закрыта DONE) и сегодняшняя (ещё в полёте)
	seed := `{"key":"booking.created:b1","phase":"BEGIN","ts":"2026-12-06T09:59:00Z"}` + "\n" +
		`{"key":"booking.created:b1","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"CONFIRMED"},"event":{"totalRub":700},"ts":"2026-12-06T10:00:00Z"}` + "\n" +
		`{"key":"booking.created:b1","phase":"DONE","ts":"2026-12-06T10:00:01Z"}` + "\n" +
		`{"key":"booking.created:b2","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"CONFIRMED"},"event":{"totalRub":500},"ts":"2026-12-07T08:00:00Z"}` + "\n"
	if err := os.WriteFile(path, []byte(seed), 0o644); err != nil {
		t.Fatalf("посев журнала: %v", err)
	}
	jrnl, err := journal.Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = jrnl.Close() }()

	reports := filepath.Join(dir, "reports")
	r := NewReporter(jrnl, reports)
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	r.now = func() time.Time { return now }

	// первый такт: догоняет вчерашнюю выписку
	if closed := r.poll(); len(closed) != 1 || closed[0] != "2026-12-06" {
		t.Fatalf("первый такт: %v", closed)
	}
	yesterday, err := os.ReadFile(filepath.Join(reports, "daily-2026-12-06.csv"))
	if err != nil || !strings.Contains(string(yesterday), "оплаты,1,700") {
		t.Fatalf("вчерашний CSV: %v %s", err, yesterday)
	}

	// тот же день — тишина
	if closed := r.poll(); len(closed) != 0 {
		t.Fatalf("повторный такт: %v", closed)
	}

	// сутки сменились — закрывается предыдущий день
	now = time.Date(2026, 12, 8, 0, 1, 0, 0, time.UTC)
	if closed := r.poll(); len(closed) != 1 || closed[0] != "2026-12-07" {
		t.Fatalf("смена суток: %v", closed)
	}
	today, err := os.ReadFile(filepath.Join(reports, "daily-2026-12-07.csv"))
	if err != nil || !strings.Contains(string(today), "оплаты,1,500") {
		t.Fatalf("сегодняшний CSV: %v %s", err, today)
	}
}

func TestReporterNoDoubleCatchUp(t *testing.T) {
	dir := t.TempDir()
	jrnl, err := journal.Open(filepath.Join(dir, "journal.jsonl"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = jrnl.Close() }()

	// вчерашний файл уже лежит (воркер рестартовал среди дня)
	reports := filepath.Join(dir, "reports")
	if err := os.MkdirAll(reports, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reports, "daily-2026-12-06.csv"), []byte("готово"), 0o644); err != nil {
		t.Fatal(err)
	}

	r := NewReporter(jrnl, reports)
	r.now = func() time.Time { return time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC) }
	if closed := r.poll(); len(closed) != 0 {
		t.Fatalf("догон не нужен, а случился: %v", closed)
	}
}
