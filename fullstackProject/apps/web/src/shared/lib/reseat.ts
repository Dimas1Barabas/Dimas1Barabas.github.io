/**
 * Пересадка в рамках сеанса (этап 45): зеркало чистой логики API
 * (apps/api/src/bookings/reseat.logic.ts) — превью панели пересадки
 * и демо-движок считают как бэк. Нормализация состава и границы окна
 * сверены с reseat.logic.spec.
 */
import { compareSeats, isValidSeat } from './hall';

/**
 * Окно правил пересадки — зеркало DEFAULT_RESEAT_MIN_HOURS_BEFORE API
 * (RESEAT_MIN_HOURS_BEFORE стенда): пересаживаться можно, пока до
 * сеанса осталось не меньше этого количества часов.
 */
export const DEFAULT_RESEAT_MIN_HOURS_BEFORE = 2;

/** статусы запроса пересадки: ждёт вердикта → места сменились / воркер отказал */
export const BOOKING_RESEAT_STATUSES = [
  'PENDING',
  'SETTLED',
  'FAILED',
] as const;

export type BookingReseatStatus = (typeof BOOKING_RESEAT_STATUSES)[number];

/** состав брони на момент запроса пересадки */
export interface ReseatBookingState {
  /** сеанс брони — пересадка живёт в его рамках */
  sessionId: string;
  /** время сеанса — от него окно правил */
  sessionAt: string | Date;
  /** места, которые держит бронь */
  seats: string[];
}

/** желаемые места — новый состав того же размера */
export interface ReseatTarget {
  seats: string[];
}

/** согласованный план пересадки: откуда, куда и что освободится */
export interface SeatReseatPlan {
  /** текущие места — нормализованы: без дублей, по залу */
  fromSeats: string[];
  /** новые места — нормализованы, того же размера */
  toSeats: string[];
  /** освобождающиеся места (from без to) — уходят листу ожидания */
  releasedSeats: string[];
}

/** почему план пересадки не собрался */
export type ReseatPlanReason =
  | 'invalidSeats'
  | 'badSeatCount'
  | 'sameSeats'
  | 'windowClosed'
  | 'seatsTaken';

/** план пересадки не прошёл проверку: причина (+ спорные места) */
export class ReseatPlanError extends Error {
  constructor(
    readonly reason: ReseatPlanReason,
    readonly seats: string[] = [],
  ) {
    super(`План пересадки не собран: ${reason}`);
  }
}

/**
 * Окно правил: до сеанса осталось не меньше minHoursBefore часов.
 * Ровно на границе пересадка ещё разрешена; 0 — окно всегда открыто
 * для будущих сеансов (та же арифметика, что у переноса).
 */
export function reseatWindowOpen(
  sessionAt: string | Date,
  now: Date,
  minHoursBefore: number,
): boolean {
  return (
    new Date(sessionAt).getTime() - now.getTime() >= minHoursBefore * 3600_000
  );
}

/**
 * План пересадки брони на другие места того же сеанса.
 *
 * Проверяет состав: коды мест существуют в зале, новых мест столько же,
 * сколько держит бронь, и набор не совпадает с текущим; затем — окно
 * правил. Частичное пересечение разрешено: остающиеся места просто
 * не попадают в releasedSeats. Занятость новых мест живой картой
 * домен не видит — её проверяет вызывающий и бросает
 * ReseatPlanError ('seatsTaken') тем же кодом отказа.
 */
export function planSeatReseat(
  state: ReseatBookingState,
  target: ReseatTarget,
  now: Date,
  minHoursBefore: number,
): SeatReseatPlan {
  const invalid = [...new Set(target.seats)].filter(
    (seat) => !isValidSeat(seat),
  );
  if (invalid.length > 0) {
    throw new ReseatPlanError('invalidSeats', invalid.sort(compareSeats));
  }
  const fromSeats = [...new Set(state.seats)].sort(compareSeats);
  const toSeats = [...new Set(target.seats)].sort(compareSeats);
  if (toSeats.length !== fromSeats.length) {
    throw new ReseatPlanError('badSeatCount');
  }
  if (toSeats.every((seat, i) => seat === fromSeats[i])) {
    throw new ReseatPlanError('sameSeats');
  }
  if (!reseatWindowOpen(state.sessionAt, now, minHoursBefore)) {
    throw new ReseatPlanError('windowClosed');
  }

  const toSet = new Set(toSeats);
  return {
    fromSeats,
    toSeats,
    releasedSeats: fromSeats.filter((seat) => !toSet.has(seat)),
  };
}
