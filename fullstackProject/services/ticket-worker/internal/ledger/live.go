// live.go — выписка кассы по запросу: ручка /admin/report сворачивает
// сутки из журнала проводок в момент вызова, не дожидаясь полуночи.
// Ежедневник отвечает за файлы, живая выписка — за «сколько сейчас».
package ledger

import (
	"fmt"

	"ticket-worker/internal/journal"
)

// Live — живая выписка поверх открытого журнала: те же свёртки, что
// у ежедневника, но по требованию. VERDICT попадает в журнал до
// публикации вердикта, поэтому свёртка отстаёт от «банка» не больше,
// чем на одну проводку — сегодняшние сутки видны наливу.
type Live struct {
	jrnl *journal.Journal
}

// NewLive собирает живую выписку: журнал уже открыт main'ом, второй
// раз его не трогаем — Scan берёт мьютекс и возвращает позицию append.
func NewLive(jrnl *journal.Journal) *Live {
	return &Live{jrnl: jrnl}
}

// Report сворачивает сутки day (YYYY-MM-DD по UTC) в выписку.
// Выключенный журнал отвечает пустой свёрткой — Scan отдаёт пустой
// список, а Daily на нём даёт нули по всем строкам.
func (l *Live) Report(day string) (*Report, error) {
	entries, err := l.jrnl.Scan()
	if err != nil {
		return nil, fmt.Errorf("живая выписка за %s: %w", day, err)
	}
	return Daily(entries, day), nil
}
