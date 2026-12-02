// Package events описывает контракты событий topic-обмена «cinema» —
// общие для NestJS API и Go-воркера. Поля меняем только согласованно:
// сериализация в JSON является межсервисным протоколом.
package events

import "time"

// Routing keys обмена «cinema».
const (
	KeyCreated         = "booking.created"          // API → воркер: провести оплату
	KeyProcessed       = "booking.processed"        // воркер → API: вердикт оплаты
	KeyCancelled       = "booking.cancelled"        // API → воркер: вернуть платёж (сага отмены)
	KeyRefunded        = "booking.refunded"         // воркер → API: вердикт возврата
	KeyPaymentTimeout  = "booking.payment.timeout"  // wait-очередь API → воркер: резерв истёк (dead-letter)
	KeyExpired         = "booking.expired"          // воркер → API: вердикт истечения
	KeyPartialRefund   = "booking.partial_refund"   // API → воркер: вернуть деньги за часть мест (сдача, этап 42)
	KeyPartialRefunded = "booking.partial_refunded" // воркер → API: вердикт сдачи мест
)

// BookingCreated — событие от API: booking.created.
type BookingCreated struct {
	BookingID    string    `json:"bookingId"`
	MovieID      string    `json:"movieId"`
	MovieTitle   string    `json:"movieTitle"`
	CustomerName string    `json:"customerName"`
	Seats        []string  `json:"seats"` // коды «ряд-место», например "5-7"
	TotalRub     int       `json:"totalRub"`
	CreatedAt    time.Time `json:"createdAt"`
}

// BookingProcessed — ответ воркера: booking.processed.
type BookingProcessed struct {
	BookingID   string `json:"bookingId"`
	Status      string `json:"status"` // CONFIRMED | FAILED
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ProcessedAt string `json:"processedAt"`
}

// BookingCancelled — событие от API: booking.cancelled (запрос возврата).
type BookingCancelled struct {
	BookingID    string    `json:"bookingId"`
	MovieID      string    `json:"movieId"`
	MovieTitle   string    `json:"movieTitle"`
	CustomerName string    `json:"customerName"`
	Seats        []string  `json:"seats"`
	TotalRub     int       `json:"totalRub"`
	CancelledAt  time.Time `json:"cancelledAt"`
}

// BookingRefunded — ответ воркера: booking.refunded.
type BookingRefunded struct {
	BookingID   string `json:"bookingId"`
	Status      string `json:"status"` // CANCELLED | REFUND_FAILED
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ProcessedAt string `json:"processedAt"`
}

// BookingPaymentTimeout — сообщение из wait-очереди API: TTL окна оплаты
// истёк, бронь не оплачена. Воркеру нужен только bookingId; totalRub и
// expiresAt (их шлёт API) игнорируются — как sessionId/hall в других.
type BookingPaymentTimeout struct {
	BookingID string `json:"bookingId"`
}

// BookingExpired — ответ воркера: booking.expired.
type BookingExpired struct {
	BookingID   string `json:"bookingId"`
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ExpiredAt   string `json:"expiredAt"`
}

// BookingPartialRefund — запрос сдачи части мест от API: booking.partial_refund.
// refundId — ключ вердикта: API ждёт его в строке booking_refunds (PENDING).
type BookingPartialRefund struct {
	BookingID    string    `json:"bookingId"`
	RefundID     string    `json:"refundId"`
	MovieID      string    `json:"movieId"`
	MovieTitle   string    `json:"movieTitle"`
	CustomerName string    `json:"customerName"`
	Seats        []string  `json:"seats"` // сдаваемые места, например "5-7"
	AmountRub    int       `json:"amountRub"`
	RequestedAt  time.Time `json:"requestedAt"`
}

// BookingPartialRefunded — ответ воркера: booking.partial_refunded.
// REFUNDED — бронь худеет (места уходят, деньги вернулись);
// REFUND_FAILED — бронь цела, сдача повторяется.
type BookingPartialRefunded struct {
	BookingID   string `json:"bookingId"`
	RefundID    string `json:"refundId"`
	Status      string `json:"status"` // REFUNDED | REFUND_FAILED
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ProcessedAt string `json:"processedAt"`
}
