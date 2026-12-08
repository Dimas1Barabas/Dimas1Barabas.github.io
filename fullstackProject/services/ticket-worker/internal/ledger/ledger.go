// Package ledger — дневная выписка кассы по журналу проводок. Свернуть
// сутки умеет чистой функцией над записями журнала: сколько операций
// каждого типа провёл «банк» и как изменилась касса. Суммы живут
// в событиях-запросах (вердикты статусов не несут), поэтому VERDICT
// журнала несёт оба тела — событие и вердикт.
package ledger

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"ticket-worker/internal/journal"
)

// topMovies — сколько фильмов остаётся в топе выписки.
const topMovies = 5

// Row — строка выписки: тип операции, сколько проведено, сумма по кассе
// (доплата с плюсом, возврат с минусом). JSON-теги — контракт ручки
// /admin/report: свёртка уходит в HTTP как есть, без переупаковки.
type Row struct {
	Operation string `json:"operation"`
	Count     int    `json:"count"`
	SumRub    int    `json:"sumRub"`
}

// Report — выписка за сутки: строки в фиксированном порядке + итог.
// Movies — топ фильмов по кассе подтверждённых оплат; пустой топ
// в JSON не сериализуется (omitempty) и в CSV секцию не добавляет.
type Report struct {
	Date     string     `json:"date"`
	Rows     []Row      `json:"rows"`
	TotalRub int        `json:"totalRub"`
	Movies   []MovieRow `json:"movies,omitempty"`
}

// MovieRow — строка топа фильмов: сколько подтверждённых оплат прошло
// по фильму за сутки и какая касса собралась. Это сбор, а не чистая
// касса: возвраты и сдачи мест топ не уменьшают — выписка несёт их
// отдельными строками.
type MovieRow struct {
	Title  string `json:"title"`
	Count  int    `json:"count"`
	SumRub int    `json:"sumRub"`
}

// verdictStatus читает статус из тела вердикта; неважно какого потока —
// поле одинаковое у всех контрактов.
func verdictStatus(body []byte) string {
	var v struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(body, &v); err != nil {
		return ""
	}
	return v.Status
}

// Daily сворачивает записи журнала в выписку за сутки day (YYYY-MM-DD
// по UTC — день, которым помечен VERDICT). Считает только VERDICT-записи:
// BEGIN без вердикта — деньги не провёл, DONE — служебная фаза.
// Старые записи без события-запроса считаются нулевой суммой.
func Daily(entries []journal.Entry, day string) *Report {
	idx := map[string]int{}
	rows := []Row{
		{"оплаты", 0, 0},
		{"отказы оплаты", 0, 0},
		{"полные возвраты", 0, 0},
		{"отказы возврата", 0, 0},
		{"сдачи мест", 0, 0},
		{"отказы сдач", 0, 0},
		{"переносы: доплаты", 0, 0},
		{"переносы: возвраты", 0, 0},
		{"отказы переносов", 0, 0},
		{"истёкшие резервы", 0, 0},
	}
	for i, r := range rows {
		idx[r.Operation] = i
	}
	add := func(op string, sum int) {
		if i, ok := idx[op]; ok {
			rows[i].Count++
			rows[i].SumRub += sum
		}
	}
	movies := map[string]*MovieRow{}

	for _, e := range entries {
		if e.Phase != journal.PhaseVerdict || !sameDay(e.TS, day) {
			continue
		}
		switch {
		case strings.HasSuffix(e.RoutingKey, "booking.processed"):
			var ev struct {
				TotalRub   int    `json:"totalRub"`
				MovieTitle string `json:"movieTitle"`
			}
			_ = json.Unmarshal(e.Event, &ev)
			if verdictStatus(e.Body) == "CONFIRMED" {
				add("оплаты", ev.TotalRub)
				if ev.MovieTitle != "" {
					m := movies[ev.MovieTitle]
					if m == nil {
						m = &MovieRow{Title: ev.MovieTitle}
						movies[ev.MovieTitle] = m
					}
					m.Count++
					m.SumRub += ev.TotalRub
				}
			} else {
				add("отказы оплаты", 0)
			}
		case strings.HasSuffix(e.RoutingKey, "booking.refunded"):
			var ev struct {
				TotalRub int `json:"totalRub"`
			}
			_ = json.Unmarshal(e.Event, &ev)
			if verdictStatus(e.Body) == "CANCELLED" {
				add("полные возвраты", -ev.TotalRub)
			} else {
				add("отказы возврата", 0)
			}
		case strings.HasSuffix(e.RoutingKey, "booking.partial_refunded"):
			var ev struct {
				AmountRub int `json:"amountRub"`
			}
			_ = json.Unmarshal(e.Event, &ev)
			if verdictStatus(e.Body) == "REFUNDED" {
				add("сдачи мест", -ev.AmountRub)
			} else {
				add("отказы сдач", 0)
			}
		case strings.HasSuffix(e.RoutingKey, "booking.transfer_settled"):
			var ev struct {
				PayRub       int `json:"payRub"`
				MoneyBackRub int `json:"moneyBackRub"`
			}
			_ = json.Unmarshal(e.Event, &ev)
			if verdictStatus(e.Body) == "SETTLED" {
				add("переносы: доплаты", ev.PayRub)
				add("переносы: возвраты", -ev.MoneyBackRub)
			} else {
				add("отказы переносов", 0)
			}
		case strings.HasSuffix(e.RoutingKey, "booking.expired"):
			add("истёкшие резервы", 0)
		}
	}

	rep := &Report{Date: day, Rows: rows}
	for _, r := range rows {
		rep.TotalRub += r.SumRub
	}

	// топ фильмов: по кассе вниз, при равенстве — по числу оплат,
	// затем по названию — порядок детерминированный. Записи без
	// события-запроса названия не несут — в топ не попадают.
	for _, m := range movies {
		rep.Movies = append(rep.Movies, *m)
	}
	sort.Slice(rep.Movies, func(a, b int) bool {
		ma, mb := rep.Movies[a], rep.Movies[b]
		if ma.SumRub != mb.SumRub {
			return ma.SumRub > mb.SumRub
		}
		if ma.Count != mb.Count {
			return ma.Count > mb.Count
		}
		return ma.Title < mb.Title
	})
	if len(rep.Movies) > topMovies {
		rep.Movies = rep.Movies[:topMovies]
	}
	return rep
}

// sameDay говорит, приходится ли RFC3339-метка на сутки day (UTC).
func sameDay(ts, day string) bool {
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return false
	}
	return t.UTC().Format("2006-01-02") == day
}

// CSV рендерит выписку: строки операций, пустые — с нулями, итог
// и — когда оплаты были — топ фильмов. Тихий день без оплат формат
// файла не меняет: секции топа нет вовсе.
func (r *Report) CSV() []byte {
	var b strings.Builder
	w := csv.NewWriter(&b)
	_ = w.Write([]string{"операция", "проведено", "сумма ₽"})
	for _, row := range r.Rows {
		_ = w.Write([]string{row.Operation, fmt.Sprintf("%d", row.Count), fmt.Sprintf("%d", row.SumRub)})
	}
	_ = w.Write([]string{"итого", "", fmt.Sprintf("%d", r.TotalRub)})
	if len(r.Movies) > 0 {
		_ = w.Write([]string{"фильм", "оплат", "касса ₽"})
		for _, m := range r.Movies {
			_ = w.Write([]string{m.Title, fmt.Sprintf("%d", m.Count), fmt.Sprintf("%d", m.SumRub)})
		}
	}
	w.Flush()
	return []byte(b.String())
}

// SplitDay отдаёт дату (UTC) для свёртки — хелпер отчётчика.
func SplitDay(t time.Time) string {
	return t.UTC().Format("2006-01-02")
}
