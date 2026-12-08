package ledger

import (
	"os"
	"path/filepath"
	"testing"

	"ticket-worker/internal/journal"
)

// seedJournal пишет журнал с двумя днями кассы: закрытая проводка
// 2026-12-06 (BEGIN → VERDICT → DONE) и «висящие» 2026-12-07 — VERDICT
// есть, DONE нет, как при краше между «банком» и публикацией.
func seedJournal(t *testing.T) *journal.Journal {
	t.Helper()
	path := filepath.Join(t.TempDir(), "journal.jsonl")
	seed := `{"key":"booking.created:b1","phase":"BEGIN","ts":"2026-12-06T09:59:00Z"}` + "\n" +
		`{"key":"booking.created:b1","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"CONFIRMED"},"event":{"totalRub":700},"ts":"2026-12-06T10:00:00Z"}` + "\n" +
		`{"key":"booking.created:b1","phase":"DONE","ts":"2026-12-06T10:00:01Z"}` + "\n" +
		`{"key":"booking.created:b2","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"FAILED"},"event":{"totalRub":500},"ts":"2026-12-07T08:00:00Z"}` + "\n" +
		`{"key":"booking.cancelled:b3","phase":"VERDICT","routing_key":"booking.refunded","body":{"status":"CANCELLED"},"event":{"totalRub":300},"ts":"2026-12-07T09:00:00Z"}` + "\n"
	if err := os.WriteFile(path, []byte(seed), 0o644); err != nil {
		t.Fatalf("посев журнала: %v", err)
	}
	jrnl, err := journal.Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = jrnl.Close() })
	return jrnl
}

func TestLiveReport(t *testing.T) {
	live := NewLive(seedJournal(t))

	// закрытые сутки: платёж прошёл
	rep, err := live.Report("2026-12-06")
	if err != nil {
		t.Fatalf("Report: %v", err)
	}
	if row := rep.Rows[0]; row.Count != 1 || row.SumRub != 700 {
		t.Fatalf("оплаты 2026-12-06: %+v", row)
	}

	// сегодняшние сутки наливу: VERDICT без DONE уже виден — «банк»
	// провёл деньги, выписке достаточно вердикта; отказ — своя строка
	// с нулевой суммой, возврат уходит в минус
	rep, err = live.Report("2026-12-07")
	if err != nil {
		t.Fatalf("Report: %v", err)
	}
	if row := rep.Rows[1]; row.Count != 1 || row.SumRub != 0 {
		t.Fatalf("отказы оплаты 2026-12-07: %+v", row)
	}
	if row := rep.Rows[2]; row.Count != 1 || row.SumRub != -300 {
		t.Fatalf("полные возвраты 2026-12-07: %+v", row)
	}
	if rep.TotalRub != -300 {
		t.Fatalf("итог 2026-12-07: %d", rep.TotalRub)
	}

	// день без проводок — нули по всем строкам, а не пустота
	rep, err = live.Report("2020-01-01")
	if err != nil {
		t.Fatalf("Report: %v", err)
	}
	if rep.TotalRub != 0 || len(rep.Rows) == 0 {
		t.Fatalf("пустой день: %+v", rep)
	}
}

func TestLiveReportDisabledJournal(t *testing.T) {
	// выключенный журнал (JOURNAL_PATH=off) — ручка честно отвечает нулями
	jrnl, err := journal.Open("off")
	if err != nil {
		t.Fatalf("Open off: %v", err)
	}
	defer func() { _ = jrnl.Close() }()

	rep, err := NewLive(jrnl).Report("2026-12-06")
	if err != nil {
		t.Fatalf("Report: %v", err)
	}
	if rep.TotalRub != 0 {
		t.Fatalf("итог выключенного журнала: %d", rep.TotalRub)
	}
}
