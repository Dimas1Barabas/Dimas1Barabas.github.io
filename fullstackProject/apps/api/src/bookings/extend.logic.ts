import { compareSeats, isValidSeat } from './hall';

/**
 * Домен «дополнения брони» (этап 47): подтверждённая бронь добавляет
 * места в рамках ТОГО ЖЕ сеанса — приехал друг, места рядом. Сеанс,
 * зал и прежние места не трогаются; чек растёт на доплату за новые
 * места, и её проводит тот же «банк» (Go-воркер), что плату за бронь
 * и доплату переноса.
 *
 * Доплата всегда «картой» и всегда целая: цена места сеанса едина
 * (Тарификатор квотует сеанс, а не место), промокод и бонусы списаны
 * при оплате исходного чека — досписывать их на хвост саги нельзя,
 * как и у переноса доплата не знает про промокод. Возвратов в операции
 * нет: мест только прибавляется.
 *
 * Ход — та же асинхронная сага, что у сдачи, переноса и пересадки:
 * строка booking_extends (PENDING) и событие booking.extend_requested
 * уходят воркеру, вердикт booking.extend_settled добавляет места.
 * Отказать может «банк» (доплата не прошла) или гонка «место заняли
 * между запросом и вердиктом» — бронь остаётся на прежнем составе,
 * дополнение повторяется.
 *
 * Окно правил — как у пересадки: до сеанса осталось не меньше
 * minHoursBefore часов (по умолчанию 2). Дополнять бронь за минуту
 * до сеанса нельзя: контролёр уже сверяет карту, состав не должен
 * дёргаться.
 */
export const BOOKING_EXTEND_STATUSES = [
  'PENDING',
  'SETTLED',
  'FAILED',
] as const;

export type BookingExtendStatus = (typeof BOOKING_EXTEND_STATUSES)[number];

/** состав брони на момент запроса дополнения */
export interface ExtendBookingState {
  /** сеанс брони — дополнение живёт в его рамках */
  sessionId: string;
  /** время сеанса — от него окно правил */
  sessionAt: string | Date;
  /** места, которые держит бронь */
  seats: string[];
}

/** желаемые места и цена места сеанса (Тарификатор уже ответил) */
export interface ExtendTarget {
  seats: string[];
  /** цена места сеанса, ₽ (quote с учётом уровня владельца) */
  pricePerSeatRub: number;
}

/** согласованный план дополнения: что добавляется и за что */
export interface SeatExtendPlan {
  /** текущие места — нормализованы: без дублей, по залу */
  fromSeats: string[];
  /** добавляемые места — нормализованы, без пересечения с текущими */
  addSeats: string[];
  /** состав брони после вердикта — нормализован, по залу */
  toSeats: string[];
  /** доплата «картой» через шлюз: цена места × добавляемые места, ₽ */
  payRub: number;
}

/** почему план дополнения не собрался */
export type ExtendPlanReason =
  | 'invalidSeats'
  | 'noNewSeats'
  | 'ownSeats'
  | 'badPrice'
  | 'windowClosed'
  | 'seatsTaken';

/** план дополнения не прошёл проверку: причина (+ спорные места) */
export class ExtendPlanError extends Error {
  constructor(
    readonly reason: ExtendPlanReason,
    readonly seats: string[] = [],
  ) {
    super(`План дополнения не собран: ${reason}`);
  }
}

/**
 * Окно правил: до сеанса осталось не меньше minHoursBefore часов.
 * Ровно на границе дополнение ещё разрешено; 0 — окно всегда открыто
 * для будущих сеансов (та же арифметика, что у переноса и пересадки).
 */
export function extendWindowOpen(
  sessionAt: string | Date,
  now: Date,
  minHoursBefore: number,
): boolean {
  return (
    new Date(sessionAt).getTime() - now.getTime() >= minHoursBefore * 3600_000
  );
}

/**
 * План дополнения брони местами того же сеанса.
 *
 * Проверяет состав: коды мест существуют в зале, набор не пуст и не
 * пересекается с текущими (своё место не «добавляется» — оно уже в
 * чеке), затем цену места и окно правил. Занятость добавляемых мест
 * живой картой домен не видит — её проверяет сервис и бросает
 * ExtendPlanError ('seatsTaken') тем же кодом отказа.
 */
export function planSeatExtend(
  state: ExtendBookingState,
  target: ExtendTarget,
  now: Date,
  minHoursBefore: number,
): SeatExtendPlan {
  const invalid = [...new Set(target.seats)].filter(
    (seat) => !isValidSeat(seat),
  );
  if (invalid.length > 0) {
    throw new ExtendPlanError('invalidSeats', invalid.sort(compareSeats));
  }
  const fromSeats = [...new Set(state.seats)].sort(compareSeats);
  const addSeats = [...new Set(target.seats)].sort(compareSeats);
  if (addSeats.length === 0) {
    throw new ExtendPlanError('noNewSeats');
  }
  const own = addSeats.filter((seat) => fromSeats.includes(seat));
  if (own.length > 0) {
    throw new ExtendPlanError('ownSeats', own);
  }
  if (!Number.isFinite(target.pricePerSeatRub) || target.pricePerSeatRub <= 0) {
    throw new ExtendPlanError('badPrice');
  }
  if (!extendWindowOpen(state.sessionAt, now, minHoursBefore)) {
    throw new ExtendPlanError('windowClosed');
  }

  return {
    fromSeats,
    addSeats,
    toSeats: [...fromSeats, ...addSeats].sort(compareSeats),
    payRub: Math.round(target.pricePerSeatRub) * addSeats.length,
  };
}
