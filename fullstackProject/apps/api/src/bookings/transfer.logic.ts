import { compareSeats } from './hall';
import { proportionalPart } from './refund.logic';

/**
 * Домен «переноса на другой сеанс» (этап 43): подтверждённая бронь
 * переезжает на другой сеанс ТОГО ЖЕ фильма — места сохраняются,
 * цена пересчитывается Тарификатором.
 *
 * Правила окна: исходный сеанс ещё впереди и до него осталось не меньше
 * minHoursBefore часов (по умолчанию 2); целевой сеанс в будущем и не
 * совпадает с текущим. Перенос идёт асинхронной сагой как сдача мест:
 * строка booking_transfers (PENDING) и событие booking.transfer_requested
 * уходят воркеру, вердикт booking.transfer_settled применяет переезд.
 *
 * Дельта цены = новый чек (цена места целевого сеанса × места) − старый
 * чек (карта + бонусы + гифт). Доплата (дельта > 0) списывается «картой»
 * через тот же Go-воркер; возврат (дельта < 0) раскладывается по
 * источникам оплаты пропорционально, floor — кино не возвращает копейку
 * сверх честной доли (тот же принцип, что у сдачи мест). Скидка промокода
 * на новый чек не переносится: промокод списан при оплате старого,
 * перенос — пересчёт по прайсу целевого сеанса.
 */
export const BOOKING_TRANSFER_STATUSES = [
  'PENDING',
  'SETTLED',
  'FAILED',
] as const;

export type BookingTransferStatus = (typeof BOOKING_TRANSFER_STATUSES)[number];

/** состав брони на момент запроса переноса (остатки, не история) */
export interface TransferBookingState {
  /** исходный сеанс — от него окно правил */
  sessionId: string;
  movieId: string;
  /** время исходного сеанса, ISO или Date */
  sessionAt: string | Date;
  /** места, которые держит бронь (переносятся все) */
  seats: string[];
  /** «картные» деньги чека */
  totalRub: number;
  /** списанные при оплате бонусы (0 — без бонусов) */
  bonusSpent: number;
  /** гифт-деньги чека (0 — без сертификата) */
  giftSpent: number;
}

/** целевой сеанс и его цена (Тарификатор уже ответил) */
export interface TransferTarget {
  sessionId: string;
  movieId: string;
  /** время целевого сеанса, ISO или Date */
  sessionAt: string | Date;
  /** цена места целевого сеанса, ₽ (quote с учётом уровня владельца) */
  pricePerSeatRub: number;
}

/** согласованный план переезда: куда, с какими местами и за что */
export interface SeatTransferPlan {
  /** переносящиеся места — нормализованы: без дублей, по залу */
  seats: string[];
  /** полный новый чек: цена места × места, ₽ */
  newTotalRub: number;
  /** дельта к старому чеку, со знаком (± ₽) */
  deltaRub: number;
  /** доплата «картой» через шлюз (дельта > 0, иначе 0) */
  payRub: number;
  /** возврат «картных» денег (дельта < 0, иначе 0) */
  moneyBackRub: number;
  /** возврат бонусов в ledger (дельта < 0, иначе 0) */
  bonusBackRub: number;
  /** возврат на гифт-карту (дельта < 0, иначе 0) */
  giftBackRub: number;
}

/** почему план переноса не собрался */
export type TransferPlanReason =
  | 'sameSession'
  | 'differentMovie'
  | 'targetInPast'
  | 'windowClosed'
  | 'seatsTaken'
  | 'badPrice';

/** план переноса не прошёл проверку: причина (+ спорные места) */
export class TransferPlanError extends Error {
  constructor(
    readonly reason: TransferPlanReason,
    readonly seats: string[] = [],
  ) {
    super(`План переноса не собран: ${reason}`);
  }
}

/**
 * Окно правил: до исходного сеанса осталось не меньше minHoursBefore
 * часов. Ровно на границе перенос ещё разрешён; 0 — окно всегда открыто
 * для будущих сеансов.
 */
export function transferWindowOpen(
  sessionAt: string | Date,
  now: Date,
  minHoursBefore: number,
): boolean {
  return (
    new Date(sessionAt).getTime() - now.getTime() >= minHoursBefore * 3600_000
  );
}

/**
 * План переноса брони на другой сеанс того же фильма.
 *
 * Проверяет окно правил (исходный сеанс впереди и не ближе minHoursBefore;
 * целевой в будущем, другой, того же фильма) и раскладывает дельту цены:
 * доплата — «картой», возврат — пропорционально источникам старого чека
 * (floor, как у сдачи мест). Занятость мест на целевом сеансе домен не
 * видит — её проверяет сервис по живой карте и бросает TransferPlanError
 * ('seatsTaken') тем же кодом отказа.
 */
export function planSeatTransfer(
  state: TransferBookingState,
  target: TransferTarget,
  now: Date,
  minHoursBefore: number,
): SeatTransferPlan {
  if (target.sessionId === state.sessionId) {
    throw new TransferPlanError('sameSession');
  }
  if (target.movieId !== state.movieId) {
    throw new TransferPlanError('differentMovie');
  }
  if (!Number.isFinite(target.pricePerSeatRub) || target.pricePerSeatRub <= 0) {
    throw new TransferPlanError('badPrice');
  }
  if (new Date(target.sessionAt).getTime() <= now.getTime()) {
    throw new TransferPlanError('targetInPast');
  }
  if (!transferWindowOpen(state.sessionAt, now, minHoursBefore)) {
    throw new TransferPlanError('windowClosed');
  }

  const seats = [...new Set(state.seats)].sort(compareSeats);
  const oldTotal = state.totalRub + state.bonusSpent + state.giftSpent;
  const newTotal = Math.round(target.pricePerSeatRub) * seats.length;
  const deltaRub = newTotal - oldTotal;

  if (deltaRub >= 0) {
    return {
      seats,
      newTotalRub: newTotal,
      deltaRub,
      payRub: deltaRub,
      moneyBackRub: 0,
      bonusBackRub: 0,
      giftBackRub: 0,
    };
  }
  // возврат: пропорции источников старого чека, floor — сумма возвратов
  // никогда не превышает честную дельту (остаток «копеек» остаётся кино)
  const back = -deltaRub;
  return {
    seats,
    newTotalRub: newTotal,
    deltaRub,
    payRub: 0,
    moneyBackRub: proportionalPart(back, state.totalRub, oldTotal),
    bonusBackRub: proportionalPart(back, state.bonusSpent, oldTotal),
    giftBackRub: proportionalPart(back, state.giftSpent, oldTotal),
  };
}
