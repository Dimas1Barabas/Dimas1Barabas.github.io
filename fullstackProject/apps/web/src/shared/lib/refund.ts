/**
 * Сдача мест (этап 42): зеркало чистой логики API
 * (apps/api/src/bookings/refund.logic.ts) — превью панели сдачи
 * и демо-движок считают как бэк. Пропорция floor, векторы сверены
 * с refund.logic.spec.
 */
import { compareSeats } from './hall';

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
  /** «картные» деньги, оставшиеся вернуть шлюзом */
  totalRub: number;
  /** списанные бонусы, оставшиеся вернуть в ledger */
  bonusSpent: number;
  /** гифт-деньги, оставшиеся вернуть на карту */
  giftSpent: number;
  /** начисленный кэшбэк, который ещё можно погасить */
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
  /** возврат бонусов в ledger */
  bonusRub: number;
  /** возврат на гифт-карту, ₽ */
  giftRub: number;
  /** плановое гашение кэшбэка */
  cashbackRub: number;
}

/** почему план сдачи не собрался */
export type RefundPlanReason = 'unknownSeats' | 'allSeats';

export class RefundPlanError extends Error {
  constructor(
    readonly reason: RefundPlanReason,
    readonly seats: string[] = [],
  ) {
    super(`План сдачи мест не собран: ${reason}`);
  }
}

/**
 * Пропорциональная доля: floor(total × part / whole). Кино не возвращает
 * копейку сверх честной доли; хвост добирает полная отмена брони.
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
 * План сдачи мест: подмножество мест брони, хотя бы одно место остаётся
 * (вернуть все — полная отмена). Дубли схлопываются, сортировка по залу.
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
