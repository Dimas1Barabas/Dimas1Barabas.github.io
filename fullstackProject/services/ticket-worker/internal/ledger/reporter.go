// reporter.go — ежедневник выписки: сворачивает закончившиеся сутки
// в CSV-файл. poll() делает один такт логики (тесты гоняют его с
// фейковыми часами), Run крутит тикер.
package ledger

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"ticket-worker/internal/journal"
	"ticket-worker/internal/logging"
)

// Reporter — ежедневная выписка кассы по журналу проводок.
type Reporter struct {
	jrnl *journal.Journal
	dir  string
	now  func() time.Time
	// сутки, чей отчёт уже обеспечен (UTC); "" — до первого такта
	closed string
}

// NewReporter собирает отчётчика: журнал источник, dir — папка CSV.
func NewReporter(jrnl *journal.Journal, dir string) *Reporter {
	return &Reporter{jrnl: jrnl, dir: dir, now: time.Now}
}

// Run тикает раз в минуту: в первый тик запоминает текущие сутки
// и догоняет вчерашний отчёт, если воркер стартовал позже полуночи;
// при смене суток закрывает предыдущие. Идемпотентен к рестартам:
// файл за сутки перезаписывается, свёртка перечитывает весь журнал —
// поздние VERDICT попадают в повторный отчёт.
func (r *Reporter) Run(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			for _, day := range r.poll() {
				logging.Info("выписка кассы за %s: %s", day, r.fileOf(day))
			}
		}
	}
}

// poll — один такт: возвращает сутки, закрытые этим тактом.
func (r *Reporter) poll() []string {
	today := SplitDay(r.now())
	if r.closed == "" {
		// первый такт после старта: догоняем вчерашний отчёт, если его
		// ещё нет — воркер мог подняться уже после полуночи
		r.closed = today
		yesterday := SplitDay(r.now().AddDate(0, 0, -1))
		if yesterday != today && !r.exists(yesterday) {
			if r.Emit(yesterday) == nil {
				return []string{yesterday}
			}
			return nil
		}
		return nil
	}
	if today == r.closed {
		return nil
	}
	closed := r.closed
	r.closed = today
	if r.Emit(closed) == nil {
		return []string{closed}
	}
	return nil
}

// Emit сворачивает сутки в CSV: <dir>/daily-YYYY-MM-DD.csv.
func (r *Reporter) Emit(day string) error {
	entries, err := r.jrnl.Scan()
	if err != nil {
		return err
	}
	rep := Daily(entries, day)
	if err := os.MkdirAll(r.dir, 0o755); err != nil {
		return err
	}
	return os.WriteFile(r.fileOf(day), rep.CSV(), 0o644)
}

// fileOf — путь CSV суток.
func (r *Reporter) fileOf(day string) string {
	return filepath.Join(r.dir, "daily-"+day+".csv")
}

// exists — есть ли уже файл суток.
func (r *Reporter) exists(day string) bool {
	_, err := os.Stat(r.fileOf(day))
	return err == nil
}
