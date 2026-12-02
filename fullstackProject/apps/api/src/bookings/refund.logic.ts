import { compareSeats } from './hall';

/**
 * Домен «сдачи мест» (этап 42): частичный возврат подтверждённой брони.
 *
 * Владелец CONFIRMED-брони сдаёт часть мест — деньги возвращаются тем же
 * «банком» (Go-воркер), что проводил оплату: запрос уезжает событием
 * booking.partial_refund, вердикт booking.partial_refunded применяет
 * транзакцию. Всё пропорционально: сдаваемые места забирают свою долю
 * «картных» денег, списанных бонусов, гифт-денег и начисленного кэшбэка.
 *
 * Пропорция — floor (кино не возвращает копейку сверх честной доли):
 * последовательные сдачи не могут вернуть больше заплаченного, а остаток
 * добирает полная отмена брони — сумма частичных возвратов и финальной
 * отмены всегда сходится в исходный чек ровно.
 */

/** статусы запроса сдачи: ждёт вердикта → деньги вернулись / «банк» отказал */
export const BOOKING_REFUND_STATUSES = [
  'PENDING',
  'REFUNDED',
  'FAILED',
] as const;

export type BookingRefundStatus = (typeof BOOKING_REFUND_STATUSES)[number];

/** состав оплаченной брони на момент запроса сдачи (остатки, не история) */
export interface RefundedBookingState {
  /** места, которые ещё держит бронь */
  seats: string[];
  /** «картные» деньги, оставшиеся вернуть шлюзом (total_rub после оплаты) */
  totalRub: number;
  /** списанные бонусы, оставшиеся вернуть в ledger (0 — без бонусов) */
  bonusSpent: number;
  /** гифт-деньги, оставшиеся вернуть на карту (0 — без сертификата) */
  giftSpent: number;
  /** начисленный по брони кэшбэк, который ещё можно погасить (0 — по умолчанию) */
  cashbackRub?: number;
}

/** согласованный план сдачи: что уходит и сколько за него возвращается */
export interface SeatRefundPlan {
  /** сдаваемые места — отсортированы, без дублей */
  seats: string[];
  /** места, которые остаются за зрителем */
  keptSeats: string[];
  /** деньги «карты» через шлюз, ₽ */
  moneyRub: number;
  /** возврат бонусов в ledger, 1 бонус = 1 ₽ */
  bonusRub: number;
  /** возврат на гифт-карту, ₽ */
  giftRub: number;
  /** плановое гашение кэшбэка (факт капитит баланс в вердикте), бонусов */
  cashbackRub: number;
}

/** почему план сдачи не собрался */
export type RefundPlanReason = 'unknownSeats' | 'allSeats';

/** план сдачи не прошёл проверку: причина + список спорных мест */
export class RefundPlanError extends Error {
  constructor(
    readonly reason: RefundPlanReason,
    readonly seats: string[] = [],
  ) {
    super(`План сдачи мест не собран: ${reason}`);
  }
}

/**
 * Пропорциональная доля: floor(total × part / whole). Нулевые guard'ы —
 * пустая бронь или нулевой остаток не дают отрицательных и NaN долей.
 */
export function proportionalPart(
  total: number,
  part: number,
  whole: number,
): number {
  if (whole <= 0 || part <= 0 || total <= 0) return 0;
  return Math.floor((total * part) / whole);
}

/**
 * План сдачи мест: проверка принадлежности и пропорции денег.
 * Запрошенные места нормализуются (дубли схлопываются, сортировка по залу),
 * но должны быть подмножеством мест брони, и хотя бы одно место остаётся:
 * вернуть ВСЕ места — это полная отмена (POST /bookings/:id/cancel),
 * у неё другой ход возврата (весь чек целиком, реверсы наград).
 */
export function planSeatRefund(
  state: RefundedBookingState,
  requested: string[],
): SeatRefundPlan {
  const held = [...new Set(state.seats)].sort(compareSeats);
  const wanted = [...new Set(requested)].sort(compareSeats);
  const unknown = wanted.filter((seat) => !held.includes(seat));
  if (unknown.length > 0) {
    throw new RefundPlanError('unknownSeats', unknown);
  }
  if (wanted.length >= held.length) {
    throw new RefundPlanError('allSeats', wanted);
  }
  const part = wanted.length;
  const whole = held.length;
  return {
    seats: wanted,
    keptSeats: held.filter((seat) => !wanted.includes(seat)),
    moneyRub: proportionalPart(state.totalRub, part, whole),
    bonusRub: proportionalPart(state.bonusSpent, part, whole),
    giftRub: proportionalPart(state.giftSpent, part, whole),
    cashbackRub: proportionalPart(state.cashbackRub ?? 0, part, whole),
  };
}
