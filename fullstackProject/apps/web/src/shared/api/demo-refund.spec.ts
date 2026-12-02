/** demoEngine: сдача мест — зеркало refundSeats API (этап 42) */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoEngine } from '@/shared/api/demo-engine';
import { ApiError } from '@/shared/api/client';
import type { SeatMap } from '@/shared/api/types';
import { signTicket, ticketCanonical } from '@/shared/lib/ticket';

/** два свободных места ближайшего будущего сеанса первого фильма */
function createConfirmed() {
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
    customerName: 'Сдача',
    seats,
  });
  // вердикт оплаты детерминированно успешен
  const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  demoEngine.pay(booking.id);
  return { booking, session, waitVerdict: async () => {
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();
    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    if (fresh?.status !== 'CONFIRMED') throw new Error('бронь не подтвердилась');
    // движок отдаёт живые ссылки — сдача заменит массив мест, снапшотим
    return { ...fresh, seats: [...fresh.seats] };
  } };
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

describe('demoEngine: сдача мест — частичный возврат', () => {
  it('сдаёт одно место из двух: строка PENDING с пропорциями', async () => {
    vi.useFakeTimers();
    const { booking, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    const refund = demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    expect(refund.status).toBe('PENDING');
    expect(refund.amountRub).toBe(Math.floor(confirmed.totalRub / 2));
    expect(refund.bonusBack).toBe(0);
    expect(refund.giftBack).toBe(0);
  });

  it('вердикт REFUNDED: бронь худеет, места свободны, история REFUNDED', async () => {
    vi.useFakeTimers();
    const { booking, session, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // вердикт сдачи детерминированно успешен
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.seats).toEqual([confirmed.seats[1]!]);
    expect(fresh?.totalRub).toBe(confirmed.totalRub - Math.floor(confirmed.totalRub / 2));

    // сданное место снова свободно
    const map = demoEngine.seatMap(session.id);
    expect(map.occupied).not.toContain(confirmed.seats[0]!);
    expect(map.occupied).toContain(confirmed.seats[1]!);

    const history = demoEngine.refundHistory(booking.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe('REFUNDED');
    expect(history[0]?.message).toContain('Возврат');
  });

  it('вердикт REFUND_FAILED: бронь цела, сдача повторяется', async () => {
    vi.useFakeTimers();
    const { booking, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // «банк» отказывает детерминированно
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.seats).toEqual(confirmed.seats);
    expect(fresh?.totalRub).toBe(confirmed.totalRub);
    expect(demoEngine.refundHistory(booking.id)[0]?.status).toBe('FAILED');

    // после отказа гвард PENDING не мешает новой сдаче
    const retry = demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    expect(retry.status).toBe('PENDING');
  });

  it('гварды: не подтверждённая, все места, чужие места, вторая сдача, отмена', async () => {
    vi.useFakeTimers();
    const { booking, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // сдать все места — 400 refundAllSeats
    try {
      demoEngine.refundSeats(booking.id, confirmed.seats);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('refundAllSeats');
    }

    // чужое место — 409 unknownSeats
    try {
      demoEngine.refundSeats(booking.id, ['8-10']);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('unknownSeats');
    }

    // сдача в полёте: вторая — 409 refundInProgress
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    try {
      demoEngine.refundSeats(booking.id, [confirmed.seats[1]!]);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('refundInProgress');
    }

    // отмена брони блокируется, пока сдача в полёте
    try {
      demoEngine.cancel(booking.id);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('refundInProgress');
    }

    // не подтверждённая бронь — 409 bookingNotConfirmed
    const other = demoEngine.create({
      sessionId: session_id_of(booking.sessionId),
      customerName: 'Ждёт',
      seats: freeTwo(),
    });
    try {
      demoEngine.refundSeats(other.id, [other.seats[0]!]);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('bookingNotConfirmed');
    }
  });

  it('кэшбэк гасится пропорционально и не в минус', async () => {
    vi.useFakeTimers();
    const { booking, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();
    // кэшбэк от вердикта оплаты уже в ledger
    const cashback = demoEngine
      .myBonuses()
      .transactions.find((t) => t.reason === 'cashback');
    expect(cashback).toBeDefined();

    // вердикт сдачи детерминированно успешен
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const clawback = demoEngine
      .myBonuses()
      .transactions.find((t) => t.reason === 'clawback');
    expect(clawback).toBeDefined();
    expect(clawback!.amount).toBe(Math.floor(cashback!.amount / 2));
  });

  it('QR сданного места — seatRefunded, оставшегося — валиден', async () => {
    vi.useFakeTimers();
    const { booking, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // вердикт сдачи детерминированно успешен
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const qrOf = (seat: string) => {
      const canonical = ticketCanonical(booking.id, seat, booking.sessionAt);
      return `${canonical}|${signTicket(canonical)}`;
    };
    expect(demoEngine.verifyTicket(qrOf(confirmed.seats[0]!))).toMatchObject({
      valid: false,
      reason: 'seatRefunded',
      seat: confirmed.seats[0],
    });
    expect(demoEngine.verifyTicket(qrOf(confirmed.seats[1]!))).toMatchObject({
      valid: true,
      seat: confirmed.seats[1],
    });

    // билеты брони худеют вместе с ней
    const tickets = demoEngine.tickets(booking.id);
    expect(tickets.map((t) => t.seat)).toEqual([confirmed.seats[1]!]);
  });
  it('гифт-деньги возвращаются на карту частичным разворотом журнала', async () => {
    vi.useFakeTimers();
    // гифт-карта гасит часть чека ПРИ оплате: одна оплата с giftCode
    const { booking, waitVerdict } = createRaw(2);
    const gift = demoEngine.buyGift(500);
    demoEngine.activateGift(gift.code);
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.pay(booking.id, undefined, undefined, gift.code);
    const confirmed = await waitVerdict();
    expect(confirmed.giftSpent).toBeGreaterThan(0);
    const giftAfterPay = demoEngine.myGifts().cards[0]!.remainingRub;

    // вердикт сдачи детерминирован: waitVerdict снял спай оплаты
    const refundSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    await vi.advanceTimersByTimeAsync(3000);
    refundSpy.mockRestore();

    const after = demoEngine.list().find((b) => b.id === booking.id)!;
    // гифт-хвост вернулся на карту (частичный разворот журнала)
    expect(demoEngine.myGifts().cards[0]!.remainingRub).toBeGreaterThan(
      giftAfterPay,
    );
    expect(after.status).toBe('CONFIRMED');
    expect(after.seats).toEqual([confirmed.seats[1]!]);
  });

  it('две сдачи по одной брони: ledger-реверсы накапливаются в одной строке', async () => {
    vi.useFakeTimers();
    // списание бонусов при оплате — треть чека бонусами
    const { booking, waitVerdict } = createRaw(3);
    // спай на оплату (waitVerdict снимает его сам)
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.pay(booking.id, undefined, 100);
    const confirmed = await waitVerdict();
    expect(confirmed.bonusSpent).toBe(100);
    // вердикты ОБЕИХ сдач детерминированы: живой рандом давал 10%
    // REFUND_FAILED и пустой ledger (флейк run 46844158402)
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);

    // первая сдача
    demoEngine.refundSeats(booking.id, [confirmed.seats[0]!]);
    await vi.advanceTimersByTimeAsync(3000);
    const afterFirst = demoEngine
      .myBonuses()
      .transactions.find((t) => t.reason === 'refund')!;
    expect(afterFirst.amount).toBe(33); // floor(100/3)

    // вторая сдача: строка refund ДОБАВЛЯЕТ сумму (ON CONFLICT-зеркало)
    demoEngine.refundSeats(booking.id, [confirmed.seats[1]!]);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const accumulated = demoEngine
      .myBonuses()
      .transactions.filter((t) => t.reason === 'refund');
    expect(accumulated).toHaveLength(1);
    expect(accumulated[0]!.amount).toBe(66); // 33 + 33
    const after = demoEngine.list().find((b) => b.id === booking.id)!;
    expect(after.bonusSpent).toBe(34); // 100 − 33 − 33
  });
});

/** сырая бронь на n мест того же сеанса — оплата остаётся за спеком */
function createRaw(count: number) {
  const movie = demoEngine.movies().data[0]!;
  const session =
    movie.sessions.find((x) => Date.parse(x.startsAt) > Date.now()) ??
    movie.sessions[0]!;
  const map: SeatMap = demoEngine.seatMap(session.id);
  const seats: string[] = [];
  for (let row = 1; row <= map.layout.rows && seats.length < count; row++) {
    for (
      let num = 1;
      num <= map.layout.seatsPerRow && seats.length < count;
      num++
    ) {
      const code = `${row}-${num}`;
      if (!map.occupied.includes(code)) seats.push(code);
    }
  }
  const booking = demoEngine.create({
    sessionId: session.id,
    customerName: 'Сдача',
    seats,
  });
  const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  return { booking, waitVerdict: async () => {
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();
    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    if (fresh?.status !== 'CONFIRMED') throw new Error('бронь не подтвердилась');
    return { ...fresh, seats: [...fresh.seats] };
  } };
}
function session_id_of(current: string): string {
  void current;
  const movie = demoEngine.movies().data[0];
  const session =
    movie.sessions.find((x) => Date.parse(x.startsAt) > Date.now()) ??
    movie.sessions[0];
  return session.id;
}

/** два свободных места того же сеанса (гвард-спеку нужна вторая бронь) */
function freeTwo(): string[] {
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
  return seats;
}
