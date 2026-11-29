import { randomInt } from 'node:crypto';

/**
 * Домен «Скинулись» (этап 41): раздельная оплата одной брони по местам.
 *
 * Владелец делит PENDING_PAYMENT-бронь между плательщиками — группой
 * «Идём вместе» после фиксации выборов или вручную с экрана оплаты.
 * Каждая доля — свои места и своя сумма, у каждой — код-приглашение:
 * плательщик открывает ссылку и платит свою часть без регистрации.
 * Промокоды, бонусы и гифты с долями не смешиваются: чек делится по
 * цене места, арифметика без остатков — сумма долей всегда равна
 * total_rub брони.
 */

/** код доли — те же границы, что код группы «Идём вместе» */
export const SHARE_CODE_LENGTH = 6;
export const SHARE_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** «скинуться» — как минимум вдвоём; сверху — лимит участников группы */
export const MIN_SHARES = 2;
export const MAX_SHARES = 8;

/** имя плательщика — те же границы, что customerName брони */
export const SHARE_PAYER_NAME_MIN = 2;
export const SHARE_PAYER_NAME_MAX = 60;

/** статусы доли: ждёт оплаты → оплачена; реверсы ниже */
export const BOOKING_SHARE_STATUSES = [
  'WAITING',
  'PAID',
  'RELEASED',
  'REFUNDED',
] as const;

export type BookingShareStatus = (typeof BOOKING_SHARE_STATUSES)[number];

/** причины, по которым план долей не собирается */
export type SplitPlanReason =
  | 'sharesCount'
  | 'payerName'
  | 'emptySeats'
  | 'coverage';

/** план долей не прошёл проверку: причина + расхождение покрытия */
export class SplitPlanError extends Error {
  constructor(
    readonly reason: SplitPlanReason,
    readonly missing: string[] = [],
    readonly extra: string[] = [],
  ) {
    super(`План долей не собран: ${reason}`);
  }
}

/** черновик доли из запроса: места + имя плательщика */
export interface ShareDraft {
  seats: string[];
  payerName: string;
}

/** согласованный план: черновик + сумма (суммы бьются в totalRub) */
export interface PlannedShare extends ShareDraft {
  amountRub: number;
}

/**
 * Нормализация имени плательщика: trim, схлопывание пробелов, границы.
 * Невалидное (короче 2 / длиннее 60 / пустое) → null.
 */
export function normalizePayerName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length < SHARE_PAYER_NAME_MIN) return null;
  if (name.length > SHARE_PAYER_NAME_MAX) return null;
  return name;
}

/** Код-приглашение из криптослучайного источника (инжектится для тестов) */
export function generateShareCode(
  rand: (maxExclusive: number) => number = (max) => randomInt(max),
): string {
  let code = '';
  for (let i = 0; i < SHARE_CODE_LENGTH; i += 1) {
    code += SHARE_CODE_ALPHABET[rand(SHARE_CODE_ALPHABET.length)]!;
  }
  return code;
}

/**
 * Собрать план долей: доли покрывают места брони ровно один раз,
 * суммы делят чек по цене места, остаток (если total_rub не кратен
 * числу мест — на практике не бывает, чек = цена × количество)
 * достаётся последней доле. Долевая арифметика прозрачна для плательщика:
 * сумма доли = цена места × количество мест доли.
 */
export function planShares(
  totalRub: number,
  bookingSeats: string[],
  drafts: ShareDraft[],
): PlannedShare[] {
  if (drafts.length < MIN_SHARES || drafts.length > MAX_SHARES) {
    throw new SplitPlanError('sharesCount');
  }
  const names = drafts.map((d) => normalizePayerName(d.payerName));
  if (names.some((n) => n === null)) throw new SplitPlanError('payerName');
  if (drafts.some((d) => !Array.isArray(d.seats) || d.seats.length === 0)) {
    throw new SplitPlanError('emptySeats');
  }

  // покрытие: каждое место брони ровно в одной доле
  const bookingSet = new Set(bookingSeats);
  const seen = new Set<string>();
  const extra: string[] = [];
  for (const draft of drafts) {
    for (const seat of draft.seats) {
      if (!bookingSet.has(seat) || seen.has(seat)) {
        if (!extra.includes(seat)) extra.push(seat);
        continue;
      }
      seen.add(seat);
    }
  }
  const missing = bookingSeats.filter((seat) => !seen.has(seat));
  if (missing.length > 0 || extra.length > 0) {
    throw new SplitPlanError('coverage', missing, extra);
  }

  const perSeat = Math.floor(totalRub / bookingSeats.length);
  const plan = drafts.map((draft, i) => ({
    seats: [...draft.seats],
    payerName: names[i]!,
    amountRub: perSeat * draft.seats.length,
  }));
  // остаток чека — последней доле: сумма долей равна total_rub брони
  const rest = totalRub - plan.reduce((sum, s) => sum + s.amountRub, 0);
  plan[plan.length - 1]!.amountRub += rest;
  return plan;
}

/** прогресс оплаты: сколько долей закрыто из скольких */
export function splitProgress(shares: readonly { status: BookingShareStatus }[]): {
  paid: number;
  total: number;
  allPaid: boolean;
} {
  const paid = shares.filter((s) => s.status === 'PAID').length;
  const total = shares.length;
  return { paid, total, allPaid: total > 0 && paid === total };
}

/**
 * Статус реверса доли по событию жизненного цикла брони: истёкшее окно
 * резерва возвращает деньги плательщикам (RELEASED), провал проведения
 * и сага возврата — REFUNDED. Неоплаченные доли умирают в WAITING:
 * с них нечего возвращать.
 */
export function reversalStatusOf(
  cause: 'expired' | 'failed' | 'refunded',
): 'RELEASED' | 'REFUNDED' {
  return cause === 'expired' ? 'RELEASED' : 'REFUNDED';
}
