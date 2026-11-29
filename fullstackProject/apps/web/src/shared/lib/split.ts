/**
 * Зеркало домена «Скинулись» из API (apps/api/src/bookings/split.logic.ts):
 * те же правила деления и арифметика — превью формы на экране оплаты,
 * демо-движок и тесты считают как бэк. Векторы сверены со split.logic.spec.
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

/** нормализация имени плательщика: trim, схлопывание, границы → null */
export function normalizePayerName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length < SHARE_PAYER_NAME_MIN) return null;
  if (name.length > SHARE_PAYER_NAME_MAX) return null;
  return name;
}

export interface ShareDraft {
  seats: string[];
  payerName: string;
}

export interface PlannedShare extends ShareDraft {
  amountRub: number;
}

/** причина, по которой план долей не собирается */
export type SplitPlanReason =
  | 'sharesCount'
  | 'payerName'
  | 'emptySeats'
  | 'coverage';

export class SplitPlanError extends Error {
  constructor(
    readonly reason: SplitPlanReason,
    readonly missing: string[] = [],
    readonly extra: string[] = [],
  ) {
    super(`План долей не собран: ${reason}`);
  }
}

/**
 * План долей: покрытие мест брони ровно один раз, суммы — по цене места,
 * остаток чека (если totalRub не кратен числу мест) — последней доле.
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
  const rest = totalRub - plan.reduce((sum, s) => sum + s.amountRub, 0);
  plan[plan.length - 1]!.amountRub += rest;
  return plan;
}

/** прогресс оплаты долей для витрины */
export function splitProgress(shares: readonly { status: string }[]): {
  paid: number;
  total: number;
  allPaid: boolean;
} {
  const paid = shares.filter((s) => s.status === 'PAID').length;
  const total = shares.length;
  return { paid, total, allPaid: total > 0 && paid === total };
}
