/** Контракты сообщений RabbitMQ (обмен «cinema», topic) */

import { Booking } from './booking.entity';
import { Movie } from '../movies/movie.entity';
import { Session } from '../movies/session.entity';

/**
 * Событие «готова к проведению оплаты» — единый сборщик: pay() обычной
 * брони и закрытие последней доли «Скинулись» публикуют одинаковый
 * конверт, воркеру без разницы, кто переключил PENDING_PAYMENT → PENDING.
 */
export function toBookingCreatedEvent(
  booking: Booking,
  movie: Movie,
  session: Session,
): BookingCreatedEvent {
  return {
    bookingId: booking.id,
    movieId: movie.id,
    movieTitle: movie.title,
    sessionId: session.id,
    sessionAt: session.startsAt.toISOString(),
    hall: session.hall,
    customerName: booking.customerName,
    seats: booking.seats,
    totalRub: booking.totalRub,
    createdAt: booking.createdAt.toISOString(),
  };
}

/**
 * API → wait-очередь: routing key «booking.payment.wait».
 * Сообщение «тикает» в очереди без потребителей ровно окно оплаты
 * (x-message-ttl) и падает dead-letter'ом в «booking.payment.timeout» —
 * его гасит Go-воркер. Воркеру нужен только bookingId; totalRub/expiresAt —
 * для человекочитаемого инспекта в UI RabbitMQ. sessionId + seatsCount
 * читает Тарификатор: бронь создана — места ушли в резерв, спрос вырос.
 */
export interface BookingPaymentWaitEvent {
  bookingId: string;
  sessionId: string;
  /** сколько мест держит бронь — изменение спроса Тарификатора */
  seatsCount: number;
  totalRub: number;
  /** дедлайн оплаты, ISO */
  expiresAt: string;
}

/** API → Go-воркер: routing key «booking.created» */
export interface BookingCreatedEvent {
  bookingId: string;
  movieId: string;
  movieTitle: string;
  sessionId: string;
  /** время сеанса (зал + время), ISO */
  sessionAt: string;
  hall: string;
  customerName: string;
  /** коды мест «ряд-место», например ["5-7", "5-8"] */
  seats: string[];
  totalRub: number;
  createdAt: string;
}

/** Go-воркер → API: routing key «booking.processed» */
export interface BookingProcessedEvent {
  bookingId: string;
  status: 'CONFIRMED' | 'FAILED';
  message: string;
  processedBy: string;
  processedAt: string;
}

/** API → Go-воркер: routing key «booking.cancelled» — просит вернуть платёж */
export interface BookingCancelledEvent {
  bookingId: string;
  movieId: string;
  movieTitle: string;
  sessionId: string;
  /** время сеанса (зал + время), ISO */
  sessionAt: string;
  hall: string;
  customerName: string;
  seats: string[];
  totalRub: number;
  cancelledAt: string;
}

/** Go-воркер → API: routing key «booking.expired» — резерв истёк, не оплачена */
export interface BookingExpiredEvent {
  bookingId: string;
  message: string;
  processedBy: string;
  expiredAt: string;
}

/**
 * Go-воркер → API: routing key «booking.refunded» — вердикт по возврату.
 * REFUND_FAILED откатывает сагу: бронь возвращается в CONFIRMED.
 */
export interface BookingRefundedEvent {
  bookingId: string;
  status: 'CANCELLED' | 'REFUND_FAILED';
  message: string;
  processedBy: string;
  processedAt: string;
}

/**
 * API → Go-воркер: routing key «booking.partial_refund» — сдача части
 * мест подтверждённой брони (этап 42). refundId — ключ вердикта: строки
 * booking_refunds ждут его, ределивери гасится статусом строки.
 */
export interface BookingPartialRefundEvent {
  bookingId: string;
  refundId: string;
  movieId: string;
  movieTitle: string;
  sessionId: string;
  /** время сеанса (зал + время), ISO */
  sessionAt: string;
  hall: string;
  customerName: string;
  /** сдаваемые места — подмножество мест брони */
  seats: string[];
  /** сколько «картных» денег возвращает шлюз, ₽ */
  amountRub: number;
  requestedAt: string;
}

/**
 * Go-воркер → API: routing key «booking.partial_refunded» — вердикт сдачи
 * мест. REFUNDED худит бронь (места уходят, суммы уменьшаются),
 * REFUND_FAILED оставляет её целой — сдача повторяется.
 */
export interface BookingPartialRefundedEvent {
  bookingId: string;
  refundId: string;
  status: 'REFUNDED' | 'REFUND_FAILED';
  message: string;
  processedBy: string;
  processedAt: string;
}

/**
 * API → Go-воркер: routing key «booking.transfer_requested» — перенос
 * брони на другой сеанс того же фильма (этап 43). transferId — ключ
 * вердикта: строки booking_transfers ждут его, ределивери гасится
 * статусом строки. Дельта цены уже сверстана (Тарификатор): payRub > 0 —
 * доплата «картой», иначе возвраты по источникам чека.
 */
export interface BookingTransferRequestedEvent {
  bookingId: string;
  transferId: string;
  movieId: string;
  movieTitle: string;
  /** исходный сеанс (окно правил отсчитано от его времени) */
  fromSessionId: string;
  fromSessionAt: string;
  /** целевой сеанс — куда переезжают места */
  toSessionId: string;
  toSessionAt: string;
  toHall: string;
  customerName: string;
  /** переносящиеся места — все места брони */
  seats: string[];
  /** доплата «картой» через шлюз, ₽ (0 — возврат или без денег) */
  payRub: number;
  /** возврат «картных» денег, ₽ (0 — при доплате) */
  moneyBackRub: number;
  /** возврат бонусов в ledger */
  bonusBackRub: number;
  /** возврат на гифт-карту, ₽ */
  giftBackRub: number;
  requestedAt: string;
}

/**
 * Go-воркер → API: routing key «booking.transfer_settled» — вердикт
 * переноса. SETTLED переезжает бронь на целевой сеанс (чек ± дельта,
 * занятость мест переключена), FAILED оставляет её на исходном —
 * перенос можно повторить.
 */
export interface BookingTransferSettledEvent {
  bookingId: string;
  transferId: string;
  status: 'SETTLED' | 'FAILED';
  message: string;
  processedBy: string;
  processedAt: string;
}

/**
 * API → Go-воркер: routing key «booking.reseat_requested» — пересадка
 * в рамках того же сеанса (этап 45). reseatId — ключ вердикта: строки
 * booking_reseats ждут его, ределивери гасится статусом строки.
 * Денег в событии нет: цена места в сеансе едина, чек не меняется —
 * воркер лишь подтверждает пересадку вердиктом без «банка».
 */
export interface BookingReseatRequestedEvent {
  bookingId: string;
  reseatId: string;
  movieId: string;
  movieTitle: string;
  /** сеанс-рамка: пересадка живёт в его пределах */
  sessionId: string;
  sessionAt: string;
  hall: string;
  customerName: string;
  /** прежние места — все места брони на момент запроса */
  fromSeats: string[];
  /** новые места — того же размера */
  toSeats: string[];
  requestedAt: string;
}

/**
 * Go-воркер → API: routing key «booking.reseat_settled» — вердикт
 * пересадки. SETTLED переключает занятость (места брони меняются,
 * освободившиеся уходят листу ожидания), FAILED — гонка «место успели
 * занять между запросом и вердиктом»: бронь остаётся на прежних
 * местах, пересадку можно повторить.
 */
export interface BookingReseatSettledEvent {
  bookingId: string;
  reseatId: string;
  status: 'SETTLED' | 'FAILED';
  message: string;
  processedBy: string;
  processedAt: string;
}

/**
 * API → Go-воркер: routing key «booking.extend_requested» — дополнение
 * брони местами того же сеанса (этап 47). extendId — ключ вердикта:
 * строки booking_extends ждут его, ределивери гасится статусом строки.
 * Доплата уже сверстана (Тарификатор): payRub = цена места сеанса ×
 * добавляемые места, списывается «картой».
 */
export interface BookingExtendRequestedEvent {
  bookingId: string;
  extendId: string;
  movieId: string;
  movieTitle: string;
  /** сеанс-рамка: дополнение живёт в его пределах */
  sessionId: string;
  sessionAt: string;
  hall: string;
  customerName: string;
  /** места брони на момент запроса — контекст для человека и журналов */
  fromSeats: string[];
  /** добавляемые места — без пересечения с fromSeats */
  addSeats: string[];
  /** доплата «картой» через шлюз, ₽ (всегда > 0: цена места ≥ 1 ₽) */
  payRub: number;
  requestedAt: string;
}

/**
 * Go-воркер → API: routing key «booking.extend_settled» — вердикт
 * дополнения. SETTLED добавляет места (состав, занятость и чек
 * растут, QR на новые места — перечитает бронь), FAILED — «банк»
 * отказал проводить доплату или места успели занять между запросом
 * и вердиктом: бронь на прежнем составе, дополнение повторяется.
 */
export interface BookingExtendSettledEvent {
  bookingId: string;
  extendId: string;
  status: 'SETTLED' | 'FAILED';
  message: string;
  processedBy: string;
  processedAt: string;
}
