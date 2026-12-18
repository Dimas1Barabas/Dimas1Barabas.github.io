// Package events описывает контракты событий topic-обмена «cinema» —
// общие для NestJS API и Go-воркера. Поля меняем только согласованно:
// сериализация в JSON является межсервисным протоколом.
package events

import "time"

// Routing keys обмена «cinema».
const (
	KeyCreated         = "booking.created"            // API → воркер: провести оплату
	KeyProcessed       = "booking.processed"          // воркер → API: вердикт оплаты
	KeyCancelled       = "booking.cancelled"          // API → воркер: вернуть платёж (сага отмены)
	KeyRefunded        = "booking.refunded"           // воркер → API: вердикт возврата
	KeyPaymentTimeout  = "booking.payment.timeout"    // wait-очередь API → воркер: резерв истёк (dead-letter)
	KeyExpired         = "booking.expired"            // воркер → API: вердикт истечения
	KeyPartialRefund   = "booking.partial_refund"     // API → воркер: вернуть деньги за часть мест (сдача, этап 42)
	KeyPartialRefunded = "booking.partial_refunded"   // воркер → API: вердикт сдачи мест
	KeyTransfer        = "booking.transfer_requested" // API → воркер: перенести бронь на другой сеанс (этап 43)
	KeyTransferSettled = "booking.transfer_settled"   // воркер → API: вердикт переноса
	KeyReseat          = "booking.reseat_requested"   // API → воркер: пересадить места в рамках сеанса (этап 45)
	KeyReseatSettled   = "booking.reseat_settled"     // воркер → API: вердикт пересадки
	KeyExtend          = "booking.extend_requested"   // API → воркер: дополнить бронь местами того же сеанса (этап 47)
	KeyExtendSettled   = "booking.extend_settled"     // воркер → API: вердикт дополнения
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

// BookingTransferRequested — запрос переноса от API: booking.transfer_requested.
// transferId — ключ вердикта: API ждёт его в строке booking_transfers (PENDING).
// Дельта цены уже разложена API по источникам: payRub — доплата «картой»,
// *BackRub — возвраты на исходные источники платежа.
type BookingTransferRequested struct {
	BookingID     string   `json:"bookingId"`
	TransferID    string   `json:"transferId"`
	MovieID       string   `json:"movieId"`
	MovieTitle    string   `json:"movieTitle"`
	FromSessionID string   `json:"fromSessionId"`
	FromSessionAt string   `json:"fromSessionAt"` // ISO-время исходного сеанса
	ToSessionID   string   `json:"toSessionId"`
	ToSessionAt   string   `json:"toSessionAt"` // ISO-время целевого сеанса
	ToHall        string   `json:"toHall"`
	CustomerName  string   `json:"customerName"`
	Seats         []string `json:"seats"` // переносящиеся места, например "5-7"
	PayRub        int      `json:"payRub"`
	MoneyBackRub  int      `json:"moneyBackRub"`
	BonusBackRub  int      `json:"bonusBackRub"`
	GiftBackRub   int      `json:"giftBackRub"`
	RequestedAt   string   `json:"requestedAt"`
}

// BookingTransferSettled — ответ воркера: booking.transfer_settled.
// SETTLED — «банк» провёл деньги, API переключает сеанс и занятость мест;
// FAILED — бронь остаётся на исходном сеансе, перенос можно повторить.
type BookingTransferSettled struct {
	BookingID   string `json:"bookingId"`
	TransferID  string `json:"transferId"`
	Status      string `json:"status"` // SETTLED | FAILED
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ProcessedAt string `json:"processedAt"`
}

// BookingReseatRequested — запрос пересадки от API: booking.reseat_requested.
// reseatId — ключ вердикта: API ждёт его в строке booking_reseats (PENDING).
// Денег в событии нет: цена места в сеансе едина, чек зафиксирован при
// оплате — обмениваемые места равноценны, «банк» пересадке не нужен.
type BookingReseatRequested struct {
	BookingID    string   `json:"bookingId"`
	ReseatID     string   `json:"reseatId"`
	MovieID      string   `json:"movieId"`
	MovieTitle   string   `json:"movieTitle"`
	SessionID    string   `json:"sessionId"`
	SessionAt    string   `json:"sessionAt"` // ISO-время сеанса-рамки
	Hall         string   `json:"hall"`
	CustomerName string   `json:"customerName"`
	FromSeats    []string `json:"fromSeats"` // прежние места, например "5-7"
	ToSeats      []string `json:"toSeats"`   // новые места — того же размера
	RequestedAt  string   `json:"requestedAt"`
}

// BookingReseatSettled — ответ воркера: booking.reseat_settled.
// SETTLED — API переключает места брони и занятость; FAILED — только
// гонка мест на стороне API (место успели занять между запросом и
// вердиктом): безденежную пересадку воркер сам не отклоняет.
type BookingReseatSettled struct {
	BookingID   string `json:"bookingId"`
	ReseatID    string `json:"reseatId"`
	Status      string `json:"status"` // SETTLED | FAILED
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ProcessedAt string `json:"processedAt"`
}

// BookingExtendRequested — запрос дополнения от API: booking.extend_requested.
// extendId — ключ вердикта: API ждёт его в строке booking_extends (PENDING).
// Доплата payRub = цена места сеанса × добавляемые места, уже сверстана API
// по Тарификатору; проводится «картой» — параметрами оплаты, как доплата
// переноса.
type BookingExtendRequested struct {
	BookingID    string   `json:"bookingId"`
	ExtendID     string   `json:"extendId"`
	MovieID      string   `json:"movieId"`
	MovieTitle   string   `json:"movieTitle"`
	SessionID    string   `json:"sessionId"`
	SessionAt    string   `json:"sessionAt"` // ISO-время сеанса-рамки
	Hall         string   `json:"hall"`
	CustomerName string   `json:"customerName"`
	FromSeats    []string `json:"fromSeats"` // места брони на момент запроса
	AddSeats     []string `json:"addSeats"`  // добавляемые места, например "5-10"
	PayRub       int      `json:"payRub"`
	RequestedAt  string   `json:"requestedAt"`
}

// BookingExtendSettled — ответ воркера: booking.extend_settled.
// SETTLED — «банк» провёл доплату, API добавляет места (состав, занятость,
// чек растут, QR новых мест — перечитает бронь); FAILED — «банк» отказал
// или места успели занять между запросом и вердиктом: бронь на прежнем
// составе, дополнение можно повторить.
type BookingExtendSettled struct {
	BookingID   string `json:"bookingId"`
	ExtendID    string `json:"extendId"`
	Status      string `json:"status"` // SETTLED | FAILED
	Message     string `json:"message"`
	ProcessedBy string `json:"processedBy"`
	ProcessedAt string `json:"processedAt"`
}
