// Package processing имитирует платёжный шлюз: задержка + вердикт.
// Не знает ни о брокере, ни о HTTP — чистая логика, легко тестировать.
package processing

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"time"

	"ticket-worker/internal/events"
)

// Processor — «платёжный шлюз»: параметры имитации приходят извне,
// чтобы пакет не зависел на конфиг окружения.
type Processor struct {
	WorkerID string

	PayMin, PayMax       time.Duration // границы «оплаты»
	PaySuccessRate       float64       // доля успешных оплат
	RefundMin, RefundMax time.Duration // границы «возврата»
	RefundSuccessRate    float64       // доля успешных возвратов
}

// Process имитирует оплату брони: задержка + вердикт.
func (p *Processor) Process(ev events.BookingCreated) events.BookingProcessed {
	latency(p.PayMin, p.PayMax)

	now := time.Now().UTC().Format(time.RFC3339)
	if rand.Float64() < p.PaySuccessRate {
		return events.BookingProcessed{
			BookingID:   ev.BookingID,
			Status:      "CONFIRMED",
			Message:     fmt.Sprintf("Оплата %d ₽ прошла. Места %s. Приятного просмотра!", ev.TotalRub, strings.Join(ev.Seats, ", ")),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}
	return events.BookingProcessed{
		BookingID:   ev.BookingID,
		Status:      "FAILED",
		Message:     fmt.Sprintf("Платёж отклонён банком (код %02d). Бронь отменена, деньги не списаны.", rand.IntN(90)+10),
		ProcessedBy: p.WorkerID,
		ProcessedAt: now,
	}
}

// Refund имитирует возврат платежа для саги отмены: задержка + вердикт.
func (p *Processor) Refund(ev events.BookingCancelled) events.BookingRefunded {
	latency(p.RefundMin, p.RefundMax)

	now := time.Now().UTC().Format(time.RFC3339)
	if rand.Float64() < p.RefundSuccessRate {
		return events.BookingRefunded{
			BookingID:   ev.BookingID,
			Status:      "CANCELLED",
			Message:     fmt.Sprintf("Возврат %d ₽ зачислен. Места %s снова в продаже.", ev.TotalRub, strings.Join(ev.Seats, ", ")),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}
	return events.BookingRefunded{
		BookingID:   ev.BookingID,
		Status:      "REFUND_FAILED",
		Message:     fmt.Sprintf("Банк отклонил возврат (код %02d). Бронь остаётся подтверждённой, места держатся.", rand.IntN(90)+10),
		ProcessedBy: p.WorkerID,
		ProcessedAt: now,
	}
}

// PartialRefund имитирует возврат за сданные места (этап 42): тот же
// «банк», те же границы задержки и вероятность, что у полной саги —
// сдача части мест не проще полного возврата. Вердикт несёт refundId:
// API применяет его к конкретной строке booking_refunds.
func (p *Processor) PartialRefund(ev events.BookingPartialRefund) events.BookingPartialRefunded {
	latency(p.RefundMin, p.RefundMax)

	now := time.Now().UTC().Format(time.RFC3339)
	if rand.Float64() < p.RefundSuccessRate {
		return events.BookingPartialRefunded{
			BookingID:   ev.BookingID,
			RefundID:    ev.RefundID,
			Status:      "REFUNDED",
			Message:     fmt.Sprintf("Возврат %d ₽ за места %s зачислен. Остальные места брони работают как работали.", ev.AmountRub, strings.Join(ev.Seats, ", ")),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}
	return events.BookingPartialRefunded{
		BookingID:   ev.BookingID,
		RefundID:    ev.RefundID,
		Status:      "REFUND_FAILED",
		Message:     fmt.Sprintf("Банк отклонил возврат за места %s (код %02d). Бронь цела — сдать можно заново.", strings.Join(ev.Seats, ", "), rand.IntN(90)+10),
		ProcessedBy: p.WorkerID,
		ProcessedAt: now,
	}
}

// Expired строит вердикт истечения: сообщение уже прождало окно оплаты
// в wait-очереди API, задержка не нужна. now — параметр для тестов.
func (p *Processor) Expired(ev events.BookingPaymentTimeout, now time.Time) events.BookingExpired {
	return events.BookingExpired{
		BookingID:   ev.BookingID,
		Message:     "Время оплаты истекло. Бронь отменена, места снова в продаже.",
		ProcessedBy: p.WorkerID,
		ExpiredAt:   now.UTC().Format(time.RFC3339),
	}
}

// Transfer имитирует «проведение денег» переноса на другой сеанс (этап 43).
// Дельту API уже разложило по источникам: доплата идёт с параметрами
// оплаты, возврат — с параметрами возврата, безденежный перенос (цены
// равны) банку не интересен — вердикт без задержки, как у истечения.
// Вердикт несёт transferId: API применит его к строке booking_transfers.
func (p *Processor) Transfer(ev events.BookingTransferRequested) events.BookingTransferSettled {
	now := time.Now().UTC().Format(time.RFC3339)
	seatList := strings.Join(ev.Seats, ", ")

	if ev.PayRub == 0 && ev.MoneyBackRub == 0 && ev.BonusBackRub == 0 && ev.GiftBackRub == 0 {
		return events.BookingTransferSettled{
			BookingID:   ev.BookingID,
			TransferID:  ev.TransferID,
			Status:      "SETTLED",
			Message:     fmt.Sprintf("Цены сеансов равны — перенос без денег. Места %s закреплены за сеансом %s.", seatList, ev.ToSessionAt),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}

	if ev.PayRub > 0 {
		latency(p.PayMin, p.PayMax)
		if rand.Float64() < p.PaySuccessRate {
			return events.BookingTransferSettled{
				BookingID:   ev.BookingID,
				TransferID:  ev.TransferID,
				Status:      "SETTLED",
				Message:     fmt.Sprintf("Доплата %d ₽ прошла. Места %s переносятся на сеанс %s (зал %s).", ev.PayRub, seatList, ev.ToSessionAt, ev.ToHall),
				ProcessedBy: p.WorkerID,
				ProcessedAt: now,
			}
		}
		return events.BookingTransferSettled{
			BookingID:   ev.BookingID,
			TransferID:  ev.TransferID,
			Status:      "FAILED",
			Message:     fmt.Sprintf("Банк отклонил доплату %d ₽ (код %02d). Бронь остаётся на сеансе %s — перенос можно повторить.", ev.PayRub, rand.IntN(90)+10, ev.FromSessionAt),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}

	latency(p.RefundMin, p.RefundMax)
	if rand.Float64() < p.RefundSuccessRate {
		return events.BookingTransferSettled{
			BookingID:   ev.BookingID,
			TransferID:  ev.TransferID,
			Status:      "SETTLED",
			Message:     fmt.Sprintf("Возврат %d ₽ зачислен на исходные источники. Места %s переносятся на сеанс %s (зал %s).", ev.MoneyBackRub, seatList, ev.ToSessionAt, ev.ToHall),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}
	return events.BookingTransferSettled{
		BookingID:   ev.BookingID,
		TransferID:  ev.TransferID,
		Status:      "FAILED",
		Message:     fmt.Sprintf("Банк отклонил возврат %d ₽ (код %02d). Бронь остаётся на сеансе %s — перенос можно повторить.", ev.MoneyBackRub, rand.IntN(90)+10, ev.FromSessionAt),
		ProcessedBy: p.WorkerID,
		ProcessedAt: now,
	}
}

// Reseat подтверждает пересадку мест в рамках того же сеанса (этап 45).
// Денег нет — цена места в сеансе едина, чек зафиксирован при оплате:
// обмениваемые места равноценны, «банк» не нужен, вердикт уходит без
// задержки, как у истечения и безденежного переноса. Вердикт несёт
// reseatId: API применит его к строке booking_reseats; отказать может
// только гонка мест — её ловит финальный гвард API в применении.
func (p *Processor) Reseat(ev events.BookingReseatRequested) events.BookingReseatSettled {
	return events.BookingReseatSettled{
		BookingID:   ev.BookingID,
		ReseatID:    ev.ReseatID,
		Status:      "SETTLED",
		Message:     fmt.Sprintf("Пересадка без доплаты: места %s → %s, сеанс %s (зал %s).", strings.Join(ev.FromSeats, ", "), strings.Join(ev.ToSeats, ", "), ev.SessionAt, ev.Hall),
		ProcessedBy: p.WorkerID,
		ProcessedAt: time.Now().UTC().Format(time.RFC3339),
	}
}

// Extend имитирует «проведение доплаты» за добавляемые места (этап 47):
// те же границы задержки и вероятность, что у оплаты — добор мест не
// проще покупки билета. Доплата всегда «картой»: промокод и бонусы
// списаны при оплате исходного чека, API их на хвост саги не пускает.
// Нулевая доплата банку не интересна — вердикт без задержки (паритет
// с безденежным переносом; на практике цена места ≥ 1 ₽). Вердикт несёт
// extendId: API применит его к строке booking_extends.
func (p *Processor) Extend(ev events.BookingExtendRequested) events.BookingExtendSettled {
	now := time.Now().UTC().Format(time.RFC3339)
	seatList := strings.Join(ev.AddSeats, ", ")

	if ev.PayRub <= 0 {
		return events.BookingExtendSettled{
			BookingID:   ev.BookingID,
			ExtendID:    ev.ExtendID,
			Status:      "SETTLED",
			Message:     fmt.Sprintf("Доплата не требуется — места %s добавляются бесплатно.", seatList),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}

	latency(p.PayMin, p.PayMax)
	if rand.Float64() < p.PaySuccessRate {
		return events.BookingExtendSettled{
			BookingID:   ev.BookingID,
			ExtendID:    ev.ExtendID,
			Status:      "SETTLED",
			Message:     fmt.Sprintf("Доплата %d ₽ прошла. Места %s добавлены к брони (сеанс %s, зал %s).", ev.PayRub, seatList, ev.SessionAt, ev.Hall),
			ProcessedBy: p.WorkerID,
			ProcessedAt: now,
		}
	}
	return events.BookingExtendSettled{
		BookingID:   ev.BookingID,
		ExtendID:    ev.ExtendID,
		Status:      "FAILED",
		Message:     fmt.Sprintf("Банк отклонил доплату %d ₽ за места %s (код %02d). Бронь без новых мест — дополнить можно заново.", ev.PayRub, seatList, rand.IntN(90)+10),
		ProcessedBy: p.WorkerID,
		ProcessedAt: now,
	}
}

// latency спит случайный интервал внутри [min, max).
func latency(min, max time.Duration) {
	time.Sleep(min + time.Duration(rand.Int64N(int64(max-min))))
}
