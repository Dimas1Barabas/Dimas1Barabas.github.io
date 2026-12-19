/** demoEngine: дополнение брони — зеркало extend API (этап 47) */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoEngine } from '@/shared/api/demo-engine';
import { ApiError } from '@/shared/api/client';
import type { SeatMap } from '@/shared/api/types';

/**
 * Фильм «Тайна старого репозитория»: сеансы через 2–3 дня — окно
 * дополнения (2 ч до сеанса) открыто в любое время прогона. Гварды
 * полёта требуют второго сеанса — берём первый будущий.
 */
const MOVIE_ID = 'demo-old-repo';

/** {бронь, сеанс, свободные места}: CONFIRMED-бронь на два места */
function createConfirmed() {
  const movie = demoEngine.movies().data.find((m) => m.id === MOVIE_ID)!;
  const session = movie.sessions.find(
    (s) => Date.parse(s.startsAt) > Date.now(),
  );
  if (!session) throw new Error('у фильма нет будущего сеанса');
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
  if (seats.length < 2) throw new Error('не хватило свободных мест на сеансе');
  const booking = demoEngine.create({
    sessionId: session.id,
    customerName: 'Дополнение',
    seats,
  });
  // вердикт оплаты детерминированно успешен
  const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  demoEngine.pay(booking.id);
  return {
    booking,
    session,
    seats,
    waitVerdict: async () => {
      await vi.advanceTimersByTimeAsync(3000);
      spy.mockRestore();
      const fresh = demoEngine.list().find((b) => b.id === booking.id);
      if (fresh?.status !== 'CONFIRMED') throw new Error('бронь не подтвердилась');
      return { ...fresh, seats: [...fresh.seats] };
    },
  };
}

/** свободные места сеанса, которых нет в занятых (для добавления) */
function freeSeats(sessionId: string, count: number, except: string[] = []): string[] {
  const map = demoEngine.seatMap(sessionId);
  const out: string[] = [];
  for (let row = 1; row <= map.layout.rows && out.length < count; row++) {
    for (
      let num = 1;
      num <= map.layout.seatsPerRow && out.length < count;
      num++
    ) {
      const code = `${row}-${num}`;
      if (!map.occupied.includes(code) && !except.includes(code)) out.push(code);
    }
  }
  return out;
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

describe('demoEngine: дополнение брони местами того же сеанса', () => {
  it('строка PENDING с нормализованным составом и доплатой за добавляемые', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    const fresh = freeSeats(session.id, 2, seats);
    // дубль в наборе не удваивает ни состав, ни чек
    const row = demoEngine.extend(booking.id, [fresh[0]!, fresh[0]!, fresh[1]!]);
    expect(row.status).toBe('PENDING');
    expect(row.sessionId).toBe(confirmed.sessionId);
    expect(row.fromSeats).toEqual([...confirmed.seats].sort());
    expect(row.addSeats).toEqual([...fresh].sort());
    // доплата — цена места сеанса × добавляемые места
    const quote = demoEngine.quote(session.id);
    expect(row.payRub).toBe(quote.priceRub * 2);
  });

  it('вердикт SETTLED: состав вырос, чек += доплата, занятость добавлена, прежние живы', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    const fresh = freeSeats(session.id, 1, seats);
    const row = demoEngine.extend(booking.id, fresh);
    // «банк» проводит доплату — вердикт детерминированно успешен
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const grown = demoEngine.list().find((b) => b.id === booking.id);
    expect(grown?.sessionId).toBe(session.id);
    expect(grown?.seats).toEqual([...confirmed.seats, ...fresh].sort());
    expect(grown?.totalRub).toBe(confirmed.totalRub + row.payRub);

    // занятость только добавилась: прежние места живы, новое занято
    const map = demoEngine.seatMap(session.id);
    for (const seat of confirmed.seats) {
      expect(map.occupied).toContain(seat);
    }
    expect(map.occupied).toContain(fresh[0]!);

    const history = demoEngine.extendHistory(booking.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe('SETTLED');
    expect(history[0]?.message).toContain('Доплата');
  });

  it('гварды: свои места, пустой набор, мусорные коды, занято чужим, не подтверждена', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // своё место добавить нельзя — 400 ownSeats
    try {
      demoEngine.extend(booking.id, [confirmed.seats[0]!]);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('ownSeats');
    }

    // пустой набор — 400 noNewSeats (в live его раньше ловит DTO-гвард)
    try {
      demoEngine.extend(booking.id, []);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('noNewSeats');
    }

    // мусорные коды — 400 invalidSeats
    try {
      demoEngine.extend(booking.id, ['9-9']);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('invalidSeats');
    }

    // место занято чужой бронью — 409 seatsTaken
    const takenByOther = freeSeats(session.id, 1, seats)[0]!;
    demoEngine.create({
      sessionId: session.id,
      customerName: 'Другой зритель',
      seats: [takenByOther],
    });
    try {
      demoEngine.extend(booking.id, [takenByOther]);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('seatsTaken');
    }

    // не подтверждённая — 409 bookingNotConfirmed
    const unpaid = demoEngine.create({
      sessionId: session.id,
      customerName: 'Без оплаты',
      seats: freeSeats(session.id, 1),
    });
    try {
      demoEngine.extend(unpaid.id, freeSeats(session.id, 1));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('bookingNotConfirmed');
    }
  });

  it('гварды саг: дополнение, перенос и пересадка не совмещаются', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    await waitVerdict();

    // одно дополнение в полёте (таймер «банка» ещё жив) — вторая 409
    demoEngine.extend(booking.id, freeSeats(session.id, 1, seats));
    try {
      demoEngine.extend(booking.id, freeSeats(session.id, 2, seats));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('extendInProgress');
    }

    // пересадка в полёте — дополнение 409 reseatInProgress
    const second = createConfirmed();
    const secondConfirmed = await second.waitVerdict();
    demoEngine.reseat(second.booking.id, [
      secondConfirmed.seats[0]!,
      ...freeSeats(second.session.id, 1, second.seats),
    ]);
    try {
      demoEngine.extend(second.booking.id, freeSeats(second.session.id, 1, second.seats));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('reseatInProgress');
    }
    await vi.advanceTimersByTimeAsync(3000);

    // перенос в полёте — дополнение 409 transferInProgress
    const movie = demoEngine.movies().data.find((m) => m.id === MOVIE_ID)!;
    const other = movie.sessions.find(
      (s) => s.id !== session.id && Date.parse(s.startsAt) > Date.now(),
    )!;
    demoEngine.transfer(booking.id, other.id);
    try {
      demoEngine.extend(booking.id, freeSeats(session.id, 1, seats));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('transferInProgress');
    }
    await vi.advanceTimersByTimeAsync(3000);
  });

  it('гонка мест: добавляемое успели занять до вердикта — FAILED, повтор проходит', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // запрос дополнения — вердикт «банка» ещё не тикнул
    const target = freeSeats(session.id, 1, seats);
    demoEngine.extend(booking.id, target);
    // между запросом и вердиктом место заняла чужая бронь
    demoEngine.create({
      sessionId: session.id,
      customerName: 'Опоздавший',
      seats: [target[0]!],
    });
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const still = demoEngine.list().find((b) => b.id === booking.id);
    expect(still?.seats).toEqual(confirmed.seats);
    const history = demoEngine.extendHistory(booking.id);
    expect(history[0]?.status).toBe('FAILED');
    expect(history[0]?.message).toContain('успели занять');

    // после отказа дополнение повторяется — гвард смотрит только PENDING
    const retry = demoEngine.extend(booking.id, freeSeats(session.id, 1, [...seats, target[0]!]));
    expect(retry.status).toBe('PENDING');
  });
});
