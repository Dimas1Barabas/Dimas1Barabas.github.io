/** demoEngine: «Скинулись» — зеркало SplitService API в памяти страницы */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoEngine, DEMO_PAYMENT_TIMEOUT_MS } from '@/shared/api/demo-engine';
import { ApiError } from '@/shared/api/client';
import type { SeatMap } from '@/shared/api/types';

/** два свободных места ближайшего будущего сеанса первого фильма */
function createSplittable(customerName = 'Организатор') {
  const movie = demoEngine.movies().data[0];
  const session =
    movie.sessions.find((x) => Date.parse(x.startsAt) > Date.now()) ??
    movie.sessions[0];
  const map: SeatMap = demoEngine.seatMap(session.id);
  const seats: string[] = [];
  for (let row = 1; row <= map.layout.rows && seats.length < 2; row++) {
    for (
      let num = 1;
      num <= map.layout.seatsPerRow && seats.length < 2;
      num++
    ) {
      const code = `${row}-${num}`;
      if (!map.occupied.includes(code)) seats.push(code);
    }
  }
  const booking = demoEngine.create({
    sessionId: session.id,
    customerName,
    seats,
  });
  return { booking, split: () =>
    demoEngine.createShares(booking.id, {
      shares: [
        { seats: [booking.seats[0]!], payerName: 'Аня' },
        { seats: [booking.seats[1]!], payerName: customerName },
      ],
    }) };
}

/** код ApiError из JSON-тела — как его читают экраны */
function errCode(err: unknown): string | undefined {
  return err instanceof ApiError
    ? (JSON.parse(err.body) as { code?: string }).code
    : undefined;
}

beforeEach(() => {
  demoEngine.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('demoEngine: «Скинулись» — доли брони', () => {
  it('деление: суммы по местам, коды-приглашения, бронь isSplit', () => {
    const { booking, split } = createSplittable();
    const created = split();

    expect(created.booking.isSplit).toBe(true);
    expect(created.shares).toHaveLength(2);
    const per = Math.floor(booking.totalRub / 2);
    expect(created.shares.map((s) => s.amountRub)).toEqual([
      per,
      booking.totalRub - per,
    ]);
    for (const share of created.shares) {
      expect(share.code).toMatch(/^[2-9A-HJKMNP-Z]{6}$/);
      expect(share.status).toBe('WAITING');
    }
    expect(demoEngine.listShares(booking.id)).toHaveLength(2);
  });

  it('повторное деление — 409 splitExists; план без покрытия — 409 splitSeatsMismatch', () => {
    const { split } = createSplittable();
    split();

    const booking2 = createSplittable().booking;
    try {
      demoEngine.createShares(booking2.id, {
        shares: [{ seats: booking2.seats, payerName: 'Один' }],
      });
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('splitSharesCount');
    }

    // чужое место в доле — отказ покрытия
    const { booking: b3 } = createSplittable();
    try {
      demoEngine.createShares(b3.id, {
        shares: [
          { seats: [b3.seats[0]!], payerName: 'Аня' },
          { seats: [b3.seats[1]!, '9-9'], payerName: 'Борис' },
        ],
      });
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('splitSeatsMismatch');
    }
  });

  it('обычная оплата разделённой брони закрыта — 409 splitBooking', () => {
    const { booking, split } = createSplittable();
    split();

    expect(() => demoEngine.pay(booking.id)).toThrow(ApiError);
    try {
      demoEngine.pay(booking.id);
    } catch (err) {
      expect(errCode(err)).toBe('splitBooking');
    }
  });

  it('превью по коду: контекст брони и прогресс; чужой код — 404', () => {
    const { booking, split } = createSplittable();
    const created = split();

    const preview = demoEngine.sharePreview(created.shares[0]!.code);
    expect(preview).toMatchObject({
      payerName: 'Аня',
      status: 'WAITING',
      amountRub: created.shares[0]!.amountRub,
      progress: { paid: 0, total: 2 },
    });
    expect(preview.booking).toMatchObject({
      id: booking.id,
      status: 'PENDING_PAYMENT',
      movieTitle: booking.movieTitle,
    });

    expect(() => demoEngine.sharePreview('ZZZZZZ')).toThrow(ApiError);
  });

  it('оплата доли: двойной клик — 409 shareAlreadyPaid', () => {
    const { split } = createSplittable();
    const created = split();
    const code = created.shares[0]!.code;

    expect(demoEngine.payShare(code).status).toBe('PAID');
    try {
      demoEngine.payShare(code);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('shareAlreadyPaid');
    }
  });

  it('последняя доля запускает «воркера»: PENDING и вердикт', async () => {
    vi.useFakeTimers();
    const { booking, split } = createSplittable();
    const created = split();
    // вердикт «воркера» детерминированно успешен (спай — после создания
    // долей: постоянный random склеил бы коды-приглашения)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1);

    demoEngine.payShare(created.shares[0]!.code);
    const last = demoEngine.payShare(created.shares[1]!.code);

    expect(last.progress).toEqual({ paid: 2, total: 2 });
    expect(last.booking.status).toBe('PENDING');

    await vi.advanceTimersByTimeAsync(3000);
    randomSpy.mockRestore();
    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.status).toBe('CONFIRMED');
  });

  it('билеты мест доли: до вердикта 409 bookingNotConfirmed, после — по месту', async () => {
    vi.useFakeTimers();
    const { booking, split } = createSplittable();
    const created = split();
    // вердикт «воркера» детерминированно успешен (спай — после создания
    // долей: постоянный random склеил бы коды-приглашения)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1);

    try {
      demoEngine.shareTickets(created.shares[0]!.code);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('bookingNotConfirmed');
    }

    demoEngine.payShare(created.shares[0]!.code);
    demoEngine.payShare(created.shares[1]!.code);
    await vi.advanceTimersByTimeAsync(3000);
    randomSpy.mockRestore();

    const tickets = demoEngine.shareTickets(created.shares[0]!.code);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({
      bookingId: booking.id,
      seat: booking.seats[0],
      ticketNo: expect.stringMatching(/^TK-/),
    });
    expect(() => demoEngine.shareTickets('ZZZZZZ')).toThrow(ApiError);
  });

  it('окно истекло: оплаченная доля — RELEASED, окно брони закрыто', async () => {
    vi.useFakeTimers();
    const { booking, split } = createSplittable();
    const created = split();
    demoEngine.payShare(created.shares[0]!.code);

    await vi.advanceTimersByTimeAsync(DEMO_PAYMENT_TIMEOUT_MS + 1000);

    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.status).toBe('EXPIRED');
    const preview = demoEngine.sharePreview(created.shares[0]!.code);
    expect(preview.status).toBe('RELEASED');
    // оплаченной доли больше нет — окно закрыто
    try {
      demoEngine.payShare(created.shares[1]!.code);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('bookingNotPayable');
    }
  });

  it('отмена неоплаченной разделённой брони разворачивает оплаченные доли', () => {
    const { booking, split } = createSplittable();
    const created = split();
    demoEngine.payShare(created.shares[0]!.code);

    demoEngine.cancel(booking.id);

    const preview = demoEngine.sharePreview(created.shares[0]!.code);
    expect(preview.status).toBe('RELEASED');
    expect(preview.booking.status).toBe('CANCELLED');
  });

  it('друг платит чужую долю по шагу, своей не трогает', () => {
    const { booking, split } = createSplittable();
    const created = split();

    const paidCode = demoEngine.splitFriendStep(booking.id);
    expect(paidCode).toBe(created.shares[0]!.code); // доля «Ани»
    expect(demoEngine.sharePreview(created.shares[1]!.code).status).toBe(
      'WAITING',
    );
    // платить больше некому — шаг молчит
    expect(demoEngine.splitFriendStep(booking.id)).toBeNull();
    // и неразделённую бронь шаг не трогает (сид-бронь без долей)
    expect(demoEngine.splitFriendStep('demo-seed-b1')).toBeNull();
  });

  it('вердикт FAILED разворачивает оплаченные доли в REFUNDED', async () => {
    vi.useFakeTimers();
    const { booking, split } = createSplittable();
    const created = split();
    // детерминированный отказ «банка»: подменяем Math.random на отказ
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99);

    demoEngine.payShare(created.shares[0]!.code);
    demoEngine.payShare(created.shares[1]!.code);
    await vi.advanceTimersByTimeAsync(3000);

    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.status).toBe('FAILED');
    expect(demoEngine.sharePreview(created.shares[0]!.code).status).toBe(
      'REFUNDED',
    );
    randomSpy.mockRestore();
  });
});
