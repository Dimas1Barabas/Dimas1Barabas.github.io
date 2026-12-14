import { compareSeats, isValidSeat } from './hall';

/**
 * Домен «пересадки» (этап 45): подтверждённая бронь меняет места
 * в рамках ТОГО ЖЕ сеанса — сеанс, зал и чек не трогаются.
 *
 * Пересадка безденежна по построению: цена места в сеансе едина
 * (Тарификатор квотует сеанс, а не место), чек зафиксирован при оплате —
 * обмениваемые места равноценны, доплата и возврат не возникают. Меняется
 * состав мест: занятость переключается, освободившиеся места уходят
 * листу ожидания, QR перечитываются (старые гаснут с причиной
 * seatReseated, как сданные с seatRefunded).
 *
 * Ход — та же асинхронная сага, что у сдачи и переноса: строка
 * booking_reseats (PENDING) и событие booking.reseat_requested уходят
 * воркеру, вердикт booking.reseat_settled применяет пересадку. Отказать
 * может только гонка «место заняли между запросом и вердиктом» —
 * «банка» в безденежной саге нет, вердикт воркера всегда SETTLED.
 *
 * Окно правил — как у переноса: до сеанса осталось не меньше
 * minHoursBefore часов (по умолчанию 2). Пересаживаться за минуту
 * до сеанса нельзя: контролёр у входа уже сверяет места с картой.
 */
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
 * сколько держит бронь (пересадка меняет места, но не их число: лишние
 * сдайте — этап 42, недостающие — новой бронью), и набор не совпадает
 * с текущим. Затем — окно правил. Частичное пересечение разрешено:
 * остающиеся места просто не попадают в releasedSeats. Занятость новых
 * мест живой картой домен не видит — её проверяет сервис и бросает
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
