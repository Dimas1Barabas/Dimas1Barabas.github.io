// ticket-worker — микросервис на Go, обрабатывающий брони из RabbitMQ.
//
// Подписывается на booking.created (обмен «cinema»), имитирует оплату
// и публикует результат booking.processed, который NestJS-API применяет к брони.
// Кроме того, консьюмит booking.cancelled — запросы возврата из компенсирующей
// саги отмены — и отвечает вердиктом booking.refunded. Третий поток —
// booking.payment.timeout: истёкшие резервы, их присылает dead-letter'ом
// wait-очередь API, вердикт — booking.expired. Четвёртый — booking.partial_refund
// (сдача мест, вердикт booking.partial_refunded), пятый — booking.transfer_requested
// (перенос на другой сеанс: «банк» проводит дельту цены, вердикт
// booking.transfer_settled), шестой — booking.reseat_requested (пересадка
// мест в рамках сеанса: денег нет, вердикт booking.reseat_settled
// подтверждает переключение без «банка»), седьмой — booking.extend_requested
// (дополнение брони местами того же сеанса: «банк» проводит доплату,
// вердикт booking.extend_settled возвращает состав выросшим).
//
// main — точка сборки: читает конфиг, строит зависимости и крутит цикл
// реконнекта к брокеру; вся логика — в internal/.
package main

import (
	"context"
	"os/signal"
	"syscall"
	"time"

	"ticket-worker/internal/config"
	"ticket-worker/internal/httpserver"
	"ticket-worker/internal/journal"
	"ticket-worker/internal/ledger"
	"ticket-worker/internal/logging"
	"ticket-worker/internal/ops"
	"ticket-worker/internal/processing"
	"ticket-worker/internal/rabbitmq"
	"ticket-worker/internal/stats"
	"ticket-worker/internal/tracing"
)

func main() {
	// JSON-логи ДО трейсинга: диагностика tracing.Setup тоже уходит JSON'ом
	logging.Setup()
	cfg := config.Load()
	st := stats.New(cfg.WorkerID)

	proc := &processing.Processor{
		WorkerID:          cfg.WorkerID,
		PayMin:            cfg.MinLatency,
		PayMax:            cfg.MaxLatency,
		PaySuccessRate:    cfg.SuccessRate,
		RefundMin:         cfg.RefundMinLatency,
		RefundMax:         cfg.RefundMaxLatency,
		RefundSuccessRate: cfg.RefundSuccessRate,
	}

	// журнал проводок: незавершённые вердикты реплей переиздаст при
	// подключении к брокеру; недоступный файл — не повод не работать
	jrnl, err := journal.Open(cfg.JournalPath)
	if err != nil {
		logging.Error("журнал проводок недоступен (%v) — работаю без защиты от повторного проведения", err)
		jrnl, _ = journal.Open("off")
	}
	defer func() { _ = jrnl.Close() }()
	if n := jrnl.Interrupted(); n > 0 {
		logging.Warn("журнал проводок: %d «банков» прервано прошлым крашем — брокер вернёт их и проведёт заново", n)
	}
	st.Interrupted.Store(int64(jrnl.Interrupted()))

	// компакция при старте: закрытые проводки старше JOURNAL_RETAIN_DAYS
	// суток выпадают из файла (0 — не сворачивать). Реплей уже отработал,
	// незавершённые долги Compact не трогает. Сбой не мешает работе —
	// файл остаётся прежним.
	if cfg.JournalRetainDays > 0 {
		if dropped, err := jrnl.Compact(time.Now().UTC(), cfg.JournalRetainDays); err != nil {
			logging.Warn("журнал проводок: компакция не удалась (%v) — работаю с прежним файлом", err)
		} else if dropped > 0 {
			logging.Info("журнал проводок: компакция убрала %d записей старше %d суток", dropped, cfg.JournalRetainDays)
		}
	}

	consumer := rabbitmq.New(cfg, proc, st, jrnl)
	opsSvc := ops.New(cfg)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// выписка кассы: закончившиеся сутки сворачиваются в CSV по журналу
	// проводок; старт среди дня догоняет вчерашний отчёт
	go ledger.NewReporter(jrnl, cfg.ReportsDir).Run(ctx)

	// трейсинг поднимаем ДО потребителей; без OTEL_EXPORTER_OTLP_ENDPOINT — no-op
	shutdownTracing := tracing.Setup("ticket-worker")

	// живая выписка кассы: ручка /admin/report сворачивает сутки из
	// журнала по запросу — те же данные, что у дневной выписки в CSV
	httpSrv := httpserver.Start(cfg.HTTPAddr, st, opsSvc, ledger.NewLive(jrnl), cfg.AdminToken)

	logging.Info("ticket-worker %s запущен (RabbitMQ: %s)", cfg.WorkerID, cfg.AMQPURL)

	// Реконнект с бэкоффом: брокер может подниматься дольше нас.
	for attempt := 1; ; attempt++ {
		if ctx.Err() != nil {
			break
		}
		if err := consumer.Run(ctx); err != nil && ctx.Err() == nil {
			logging.Warnf(ctx, "попытка %d: %v", attempt, err)
			select {
			case <-time.After(3 * time.Second):
			case <-ctx.Done():
			}
		}
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(shutdownCtx)
	_ = shutdownTracing(shutdownCtx)
	logging.Info("воркер остановлен: обработано %d, подтверждено %d, отказов %d, истекло %d, возвратов %d (неудачных %d), сдач %d (неудачных %d), переносов %d (неудачных %d), пересадок %d, дополнений %d (неудачных %d), вердиктов переиздано %d",
		st.Received.Load(), st.Confirmed.Load(), st.Failed.Load(),
		st.Expired.Load(), st.Refunds.Load(), st.RefundFailed.Load(),
		st.PartialRefunds.Load(), st.PartialFailed.Load(),
		st.Transfers.Load(), st.TransferFailed.Load(),
		st.Reseats.Load(), st.Extends.Load(), st.ExtendFailed.Load(),
		st.Replayed.Load())
}
