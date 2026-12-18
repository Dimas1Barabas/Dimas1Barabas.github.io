// Package stats ведёт счётчики обработки: атомарные поля инкрементят
// горутины консьюмера, а читает их HTTP-эндпоинт /stats без блокировок.
package stats

import (
	"sync/atomic"
	"time"
)

type Stats struct {
	Received     atomic.Int64
	Confirmed    atomic.Int64
	Failed       atomic.Int64
	Expired      atomic.Int64
	Refunds      atomic.Int64
	RefundFailed atomic.Int64
	// сдачи мест (этап 42): частичный возврат — отдельные счётчики
	PartialRefunds atomic.Int64
	PartialFailed  atomic.Int64
	// переносы сеансов (этап 43): своя пара рядом со сдачами
	Transfers      atomic.Int64
	TransferFailed atomic.Int64
	// пересадки в рамках сеанса (этап 45): безденежная сага — отказа
	// «банка» не бывает, FAILED рождается только гонкой мест в API
	Reseats atomic.Int64
	// дополнения брони (этап 47): доплата «картой» — своя пара исходов
	Extends      atomic.Int64
	ExtendFailed atomic.Int64
	// журнал проводок: вердикты, переизданные без повтора «банка»
	// (реплей старта или живой ределивери), и «банки», прерванные крашем
	// (BEGIN без VERDICT по реплею — их брокер вернёт и проведёт заново)
	Replayed    atomic.Int64
	Interrupted atomic.Int64
	Errors      atomic.Int64
	StartedAt   time.Time
	WorkerID    string
}

// New создаёт счётчики с фиксированным стартом uptime.
func New(workerID string) *Stats {
	return &Stats{StartedAt: time.Now(), WorkerID: workerID}
}

// Snapshot отдаёт мгновенный срез метрик для JSON-ответа.
func (s *Stats) Snapshot() map[string]any {
	return map[string]any{
		"workerId":       s.WorkerID,
		"uptimeSec":      int(time.Since(s.StartedAt).Seconds()),
		"received":       s.Received.Load(),
		"confirmed":      s.Confirmed.Load(),
		"failed":         s.Failed.Load(),
		"expired":        s.Expired.Load(),
		"refunds":        s.Refunds.Load(),
		"refundFailed":   s.RefundFailed.Load(),
		"partialRefunds": s.PartialRefunds.Load(),
		"partialFailed":  s.PartialFailed.Load(),
		"transfers":      s.Transfers.Load(),
		"transferFailed": s.TransferFailed.Load(),
		"reseats":        s.Reseats.Load(),
		"extends":        s.Extends.Load(),
		"extendFailed":   s.ExtendFailed.Load(),
		"replayed":       s.Replayed.Load(),
		"interrupted":    s.Interrupted.Load(),
		"errors":         s.Errors.Load(),
	}
}
