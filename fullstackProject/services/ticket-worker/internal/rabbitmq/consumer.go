// Package rabbitmq — консьюмер воркера: подключение к брокеру, топология
// очередей, разводка потоков по routing key и retry/parking упавших
// сообщений.
package rabbitmq

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"ticket-worker/internal/config"
	"ticket-worker/internal/events"
	"ticket-worker/internal/journal"
	"ticket-worker/internal/logging"
	"ticket-worker/internal/processing"
	"ticket-worker/internal/stats"
	"ticket-worker/internal/tracing"
)

// Consumer связывает очереди воркера с обработчиком-«шлюзом».
type Consumer struct {
	cfg   config.Config
	proc  *processing.Processor
	stats *stats.Stats
	jrnl  *journal.Journal
}

// New собирает консьюмера: зависимости приходят снаружи, пакет ничего
// не создаёт сам.
func New(cfg config.Config, proc *processing.Processor, st *stats.Stats, jrnl *journal.Journal) *Consumer {
	return &Consumer{cfg: cfg, proc: proc, stats: st, jrnl: jrnl}
}

// Run держит одно подключение к брокеру до отмены контекста. При обрыве
// канала возвращает ошибку — цикл реконнекта с бэкоффом живёт в main.
func (c *Consumer) Run(ctx context.Context) error {
	conn, err := amqp.Dial(c.cfg.AMQPURL)
	if err != nil {
		return fmt.Errorf("подключение к RabbitMQ: %w", err)
	}
	defer func() { _ = conn.Close() }()

	ch, err := conn.Channel()
	if err != nil {
		return fmt.Errorf("канал: %w", err)
	}
	defer func() { _ = ch.Close() }()

	if err := declareTopology(ch, c.cfg); err != nil {
		return err
	}
	// Берём по одному сообщению за раз — «честная» обработка без перегрузки.
	if err := ch.Qos(1, 0, false); err != nil {
		return fmt.Errorf("qos: %w", err)
	}

	// Реплей незавершённых проводок журнала: вердикты, издать которые
	// прошлый цикл воркера не успел (краш между «банком» и публикацией).
	// Переиздаём ДО подписки на новые события — сначала старые долги.
	// Дубли безвредны: идемпотентность вердиктов держит API (статусы
	// брони и строк сдач/переносов). На реконнектах список уже пуст —
	// переизданное закрывается DONE.
	if unfinished := c.jrnl.Pending(); len(unfinished) > 0 {
		logging.Infof(ctx, "журнал проводок: переиздаю %d незавершённых вердиктов", len(unfinished))
		for _, v := range unfinished {
			if err := tracing.PublishJSON(ctx, ch, c.cfg.Exchange, v.RoutingKey, v.Body); err != nil {
				logging.Warnf(ctx, "реплей %s: %v (попробую на следующем реконнекте)", v.Key, err)
				continue // остаётся в pending — следующий реконнект догонит
			}
			_ = c.jrnl.Done(v.Key)
			c.stats.Replayed.Add(1)
		}
	}
	if n := c.jrnl.Interrupted(); n > 0 {
		logging.Warnf(ctx, "журнал проводок: %d «банков» прервано крашем — брокер вернёт сообщения, и они проведутся заново", n)
	}

	deliveries, err := ch.Consume(c.cfg.InQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume: %w", err)
	}
	refunds, err := ch.Consume(c.cfg.CancelQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume %s: %w", c.cfg.CancelQueue, err)
	}
	expired, err := ch.Consume(c.cfg.ExpireQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume %s: %w", c.cfg.ExpireQueue, err)
	}
	partials, err := ch.Consume(c.cfg.PartialQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume %s: %w", c.cfg.PartialQueue, err)
	}
	transfers, err := ch.Consume(c.cfg.TransferQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume %s: %w", c.cfg.TransferQueue, err)
	}
	reseats, err := ch.Consume(c.cfg.ReseatQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume %s: %w", c.cfg.ReseatQueue, err)
	}
	extends, err := ch.Consume(c.cfg.ExtendQueue, "", false, false, false, false, nil)
	if err != nil {
		return fmt.Errorf("consume %s: %w", c.cfg.ExtendQueue, err)
	}

	logging.Infof(ctx, "воркер %s слушает %s / booking.created + booking.cancelled + booking.partial_refund + booking.transfer_requested + booking.reseat_requested + booking.extend_requested + booking.payment.timeout",
		c.cfg.WorkerID, c.cfg.InQueue)

	for {
		select {
		case <-ctx.Done():
			return nil
		case d, ok := <-deliveries:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		case d, ok := <-refunds:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		case d, ok := <-partials:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		case d, ok := <-transfers:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		case d, ok := <-reseats:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		case d, ok := <-extends:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		case d, ok := <-expired:
			if !ok {
				return errors.New("канал закрыт, переподключаюсь")
			}
			c.handleDelivery(ch, d)
		}
	}
}

// handleDelivery разводит потоки по routing key: оплата, возврат или истечение.
// Трейс продолжается из заголовков доставки: вердикт уедет ребёнком брони API.
func (c *Consumer) handleDelivery(ch *amqp.Channel, d amqp.Delivery) {
	ctx, span := tracing.ConsumeSpan(d, queueOf(c.cfg, d.RoutingKey))
	defer span.End()

	switch d.RoutingKey {
	case events.KeyCreated:
		c.handleCreated(ctx, ch, d)
	case events.KeyCancelled:
		c.handleCancelled(ctx, ch, d)
	case events.KeyPartialRefund:
		c.handlePartialRefund(ctx, ch, d)
	case events.KeyTransfer:
		c.handleTransfer(ctx, ch, d)
	case events.KeyReseat:
		c.handleReseat(ctx, ch, d)
	case events.KeyExtend:
		c.handleExtend(ctx, ch, d)
	case events.KeyPaymentTimeout:
		c.handlePaymentTimeout(ctx, ch, d)
	default:
		logging.Warnf(ctx, "неизвестный routing key %q", d.RoutingKey)
		c.stats.Errors.Add(1)
		// poison: ретраить бессмысленно — сразу в parking
		c.retryOrFail(ctx, ch, d, true, "неизвестный routing key "+d.RoutingKey)
	}
}

// queueOf сопоставляет routing key рабочей очереди для атрибута спана.
func queueOf(cfg config.Config, rk string) string {
	switch rk {
	case events.KeyCancelled:
		return cfg.CancelQueue
	case events.KeyPartialRefund:
		return cfg.PartialQueue
	case events.KeyTransfer:
		return cfg.TransferQueue
	case events.KeyReseat:
		return cfg.ReseatQueue
	case events.KeyExtend:
		return cfg.ExtendQueue
	case events.KeyPaymentTimeout:
		return cfg.ExpireQueue
	default:
		return cfg.InQueue
	}
}

// conduct проводит одну операцию по протоколу журнала проводок:
// гвард ределивери (вердикт уже проведён — переиздать без «банка»),
// BEGIN → «банк» → VERDICT → публикация → Ack → DONE. bank наполняет
// вердикт замыканием, count поднимает счётчики потока по факту
// закрытия цикла. Сбой записи в журнал не валит проводку — воркер
// деградирует к поведению без журнала (warn в логе).
func (c *Consumer) conduct(
	ctx context.Context,
	ch *amqp.Channel,
	d amqp.Delivery,
	key, verdictKey string,
	bank func() (verdict any, err error),
	count func(),
) {
	if v, ok := c.jrnl.Lookup(key); ok {
		// ределивери уже проведённой операции: вердикт известен —
		// переиздаём байт-в-байт, «банк» не трогаем
		if err := tracing.PublishJSON(ctx, ch, c.cfg.Exchange, v.RoutingKey, v.Body); err != nil {
			c.stats.Errors.Add(1)
			c.retryOrFail(ctx, ch, d, false, fmt.Sprintf("переиздание вердикта: %v", err))
			return
		}
		_ = d.Ack(false)
		_ = c.jrnl.Done(key)
		c.stats.Replayed.Add(1)
		logging.Warnf(ctx, "↻ %s: ределивери проведённой операции — вердикт переиздан без повтора «банка»", key)
		return
	}

	if err := c.jrnl.Begin(key); err != nil {
		logging.Warnf(ctx, "журнал: BEGIN %s: %v (работаю без записи)", key, err)
	}
	verdict, err := bank()
	if err != nil {
		c.stats.Errors.Add(1)
		c.retryOrFail(ctx, ch, d, false, err.Error())
		return
	}
	body, err := json.Marshal(verdict)
	if err != nil {
		c.stats.Errors.Add(1)
		c.retryOrFail(ctx, ch, d, false, fmt.Sprintf("не сериализуется вердикт: %v", err))
		return
	}
	if err := c.jrnl.Verdict(key, verdictKey, body, d.Body); err != nil {
		logging.Warnf(ctx, "журнал: VERDICT %s: %v (работаю без записи)", key, err)
	}
	if err := tracing.PublishJSON(ctx, ch, c.cfg.Exchange, verdictKey, body); err != nil {
		logging.Warnf(ctx, "→ ! %s: %v", key, err)
		c.stats.Errors.Add(1)
		c.retryOrFail(ctx, ch, d, false, fmt.Sprintf("публикация вердикта: %v", err))
		return
	}

	_ = d.Ack(false)
	_ = c.jrnl.Done(key)
	count()
}

func (c *Consumer) handleCreated(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingCreated
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		// poison: тело не разбирается, ретраи не помогут — в parking
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← %s: «%s», места %s, %d ₽",
		ev.BookingID, ev.MovieTitle, strings.Join(ev.Seats, ", "), ev.TotalRub)

	var result events.BookingProcessed
	c.conduct(ctx, ch, d,
		events.KeyCreated+":"+ev.BookingID,
		events.KeyProcessed,
		func() (any, error) {
			result = c.proc.Process(ev)
			return result, nil
		},
		func() {
			if result.Status == "CONFIRMED" {
				c.stats.Confirmed.Add(1)
			} else {
				c.stats.Failed.Add(1)
			}
		})
	if result.Status != "" {
		logging.Infof(ctx, "→ %s: %s — %s", ev.BookingID, result.Status, result.Message)
	}
}

// journalKeyCancelled — ключ проводки отмены в журнале. Отмена, в
// отличие от оплаты, ПОВТОРЯЕМА: после REFUND_FAILED бронь снова
// CONFIRMED и отменяется заново, и каждый заход — честная новая
// операция со своим розыгрышем «банка». Ключ только по bookingId
// принимал второй заход за ределивери первого и переиздавал старый
// отказ без «банка» — бронь застревала неотменяемой (ран 49279386610:
// пять «отказов» одной брони за 2,5 с, ни одного нового розыгрыша).
// cancelledAt разделяет: честный повтор несёт новое время, дубль
// сообщения — то же.
func journalKeyCancelled(ev events.BookingCancelled) string {
	return events.KeyCancelled + ":" + ev.BookingID + ":" +
		ev.CancelledAt.Format(time.RFC3339Nano)
}

func (c *Consumer) handleCancelled(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingCancelled
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← возврат %s: «%s», места %s, %d ₽",
		ev.BookingID, ev.MovieTitle, strings.Join(ev.Seats, ", "), ev.TotalRub)

	var result events.BookingRefunded
	c.conduct(ctx, ch, d,
		journalKeyCancelled(ev),
		events.KeyRefunded,
		func() (any, error) {
			result = c.proc.Refund(ev)
			return result, nil
		},
		func() {
			if result.Status == "CANCELLED" {
				c.stats.Refunds.Add(1)
			} else {
				c.stats.RefundFailed.Add(1)
			}
		})
	if result.Status != "" {
		logging.Infof(ctx, "→ %s: %s — %s", ev.BookingID, result.Status, result.Message)
	}
}

// handlePartialRefund сдаёт часть мест: вердикт несёт refundId — API
// применит его к конкретной строке booking_refunds (идемпотентность
// по статусу строки, ределивери безвреден).
func (c *Consumer) handlePartialRefund(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingPartialRefund
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← сдача %s: «%s», места %s, %d ₽",
		ev.RefundID, ev.MovieTitle, strings.Join(ev.Seats, ", "), ev.AmountRub)

	var result events.BookingPartialRefunded
	c.conduct(ctx, ch, d,
		events.KeyPartialRefund+":"+ev.RefundID,
		events.KeyPartialRefunded,
		func() (any, error) {
			result = c.proc.PartialRefund(ev)
			return result, nil
		},
		func() {
			if result.Status == "REFUNDED" {
				c.stats.PartialRefunds.Add(1)
			} else {
				c.stats.PartialFailed.Add(1)
			}
		})
	if result.Status != "" {
		logging.Infof(ctx, "→ %s: %s — %s", ev.RefundID, result.Status, result.Message)
	}
}

// handleTransfer проводит перенос на другой сеанс: вердикт несёт
// transferId — API применит его к конкретной строке booking_transfers
// (идемпотентность по статусу строки, ределивери безвреден).
func (c *Consumer) handleTransfer(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingTransferRequested
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← перенос %s: «%s», места %s, %s → %s (доплата %d ₽ / возврат %d ₽)",
		ev.TransferID, ev.MovieTitle, strings.Join(ev.Seats, ", "),
		ev.FromSessionAt, ev.ToSessionAt, ev.PayRub, ev.MoneyBackRub)

	var result events.BookingTransferSettled
	c.conduct(ctx, ch, d,
		events.KeyTransfer+":"+ev.TransferID,
		events.KeyTransferSettled,
		func() (any, error) {
			result = c.proc.Transfer(ev)
			return result, nil
		},
		func() {
			if result.Status == "SETTLED" {
				c.stats.Transfers.Add(1)
			} else {
				c.stats.TransferFailed.Add(1)
			}
		})
	if result.Status != "" {
		logging.Infof(ctx, "→ %s: %s — %s", ev.TransferID, result.Status, result.Message)
	}
}

// handleReseat подтверждает пересадку в рамках сеанса: вердикт несёт
// reseatId — API применит его к конкретной строке booking_reseats
// (идемпотентность по статусу строки, ределивери безвреден). Денег
// в пересадке нет — «банк» не зовётся, вердикт мгновенный; протокол
// журнала проводков тот же: BEGIN → VERDICT → publish → Ack → DONE.
func (c *Consumer) handleReseat(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingReseatRequested
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		// poison: тело не разбирается, ретраи не помогут — в parking
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← пересадка %s: «%s», места %s → %s (без денег)",
		ev.ReseatID, ev.MovieTitle,
		strings.Join(ev.FromSeats, ", "), strings.Join(ev.ToSeats, ", "))

	var result events.BookingReseatSettled
	c.conduct(ctx, ch, d,
		events.KeyReseat+":"+ev.ReseatID,
		events.KeyReseatSettled,
		func() (any, error) {
			result = c.proc.Reseat(ev)
			return result, nil
		},
		func() {
			c.stats.Reseats.Add(1)
		})
	if result.Status != "" {
		logging.Infof(ctx, "→ %s: %s — %s", ev.ReseatID, result.Status, result.Message)
	}
}

// handleExtend проводит дополнение брони: вердикт несёт extendId — API
// применит его к конкретной строке booking_extends (идемпотентность
// по статусу строки, ределивери безвреден). Доплата идёт параметрами
// оплаты «банка»; нулевая доплата (цена места округлилась в ноль —
// на практике невозможна, гвард badPrice в API) банку не интересна.
func (c *Consumer) handleExtend(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingExtendRequested
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		// poison: тело не разбирается, ретраи не помогут — в parking
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← дополнение %s: «%s», места %s + %s (доплата %d ₽)",
		ev.ExtendID, ev.MovieTitle,
		strings.Join(ev.FromSeats, ", "), strings.Join(ev.AddSeats, ", "), ev.PayRub)

	var result events.BookingExtendSettled
	c.conduct(ctx, ch, d,
		events.KeyExtend+":"+ev.ExtendID,
		events.KeyExtendSettled,
		func() (any, error) {
			result = c.proc.Extend(ev)
			return result, nil
		},
		func() {
			if result.Status == "SETTLED" {
				c.stats.Extends.Add(1)
			} else {
				c.stats.ExtendFailed.Add(1)
			}
		})
	if result.Status != "" {
		logging.Infof(ctx, "→ %s: %s — %s", ev.ExtendID, result.Status, result.Message)
	}
}

// handlePaymentTimeout гасит просроченный резерв: сообщение уже прождало
// окно оплаты в wait-очереди, вердикт уходит без задержки. Идемпотентность
// на стороне API: оплаченная/отменённая бронь вердикт молча пропустит.
func (c *Consumer) handlePaymentTimeout(ctx context.Context, ch *amqp.Channel, d amqp.Delivery) {
	c.stats.Received.Add(1)

	var ev events.BookingPaymentTimeout
	if err := json.Unmarshal(d.Body, &ev); err != nil {
		logging.Errorf(ctx, "битое сообщение: %v", err)
		c.stats.Errors.Add(1)
		// poison: тело не разбирается, ретраи не помогут — в parking
		c.retryOrFail(ctx, ch, d, true, fmt.Sprintf("не разбирается JSON: %v", err))
		return
	}

	logging.Infof(ctx, "← таймаут %s: окно оплаты истекло", ev.BookingID)

	var result events.BookingExpired
	c.conduct(ctx, ch, d,
		events.KeyPaymentTimeout+":"+ev.BookingID,
		events.KeyExpired,
		func() (any, error) {
			result = c.proc.Expired(ev, time.Now())
			return result, nil
		},
		func() {
			c.stats.Expired.Add(1)
		})
	if result.ExpiredAt != "" {
		logging.Infof(ctx, "→ %s: EXPIRED — %s", ev.BookingID, result.Message)
	}
}

// retryOrFail публикует копию упавшего сообщения в `<rk>.retry` или
// `<rk>.parking` и подтверждает исходное. Паузу между попытками делает
// брокер: retry-очередь держит копию TTL и по dead-letter возвращает её
// в рабочую очередь.
func (c *Consumer) retryOrFail(ctx context.Context, ch *amqp.Channel, d amqp.Delivery, poison bool, errText string) {
	tracing.MarkError(ctx, errors.New(errText))
	attempt := attempts(d) + 1
	target := routeFor(attempt, c.cfg.MaxAttempts, poison)

	headers := amqp.Table{}
	for k, v := range d.Headers {
		headers[k] = v
	}
	headers[retryHeader] = attempt
	headers["x-last-error"] = errText

	if err := ch.Publish(c.cfg.Exchange, d.RoutingKey+"."+target, false, false,
		amqp.Publishing{
			ContentType:  d.ContentType,
			DeliveryMode: amqp.Persistent,
			Timestamp:    time.Now(),
			Body:         d.Body,
			Headers:      headers,
		}); err != nil {
		// канал, скорее всего, мёртв: не ack'аем — брокер вернёт сообщение
		logging.Errorf(ctx, "↻ ! %s: %v", d.RoutingKey, err)
		return
	}
	_ = d.Ack(false)
	logging.Warnf(ctx, "↻ %s: попытка %d → %s (%s)", d.RoutingKey, attempt, target, errText)
}
