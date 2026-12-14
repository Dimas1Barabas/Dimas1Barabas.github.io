/** demoEngine: пересадка в рамках сеанса — зеркало reseat API (этап 45) */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoEngine } from '@/shared/api/demo-engine';
import { ApiError } from '@/shared/api/client';
import type { SeatMap } from '@/shared/api/types';

/**
 * Фильм «Тайна старого репозитория»: сеансы через 2–3 дня — окно
 * пересадки (2 ч до сеанса) открыто в любое время прогона. Пересадке
 * достаточно ОДНОГО сеанса (меняются места, не сеанс), но гварды полёта
 * требуют второго — берём первый будущий.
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
    customerName: 'Пересадка',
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

/** свободные места сеанса, которых нет в занятых (для нового состава) */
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

describe('demoEngine: пересадка в рамках сеанса', () => {
  it('строка PENDING с нормализованным составом, чек не меняется', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    const fresh = freeSeats(session.id, 1, seats);
    const row = demoEngine.reseat(booking.id, [seats[0]!, ...fresh, fresh[0]!]);
    expect(row.status).toBe('PENDING');
    expect(row.sessionId).toBe(confirmed.sessionId);
    expect(row.fromSeats).toEqual([...confirmed.seats].sort());
    // новый состав нормализован: дубль схлопнулся, сортировка по залу
    expect(row.toSeats).toEqual([...seats.slice(0, 1), ...fresh].sort());
  });

  it('вердикт SETTLED мгновенный: места переключились, чек цел, история живая', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    const fresh = freeSeats(session.id, 1, seats);
    const toSeats = [...seats.slice(0, 1), ...fresh].sort();
    demoEngine.reseat(booking.id, toSeats);
    // безденежная сага: вердикт без «банка» и задержки
    await vi.advanceTimersByTimeAsync(10);

    const moved = demoEngine.list().find((b) => b.id === booking.id);
    expect(moved?.sessionId).toBe(session.id);
    expect(moved?.seats).toEqual(toSeats);
    // чек и бонусы не тронуты — пересадка безденежна
    expect(moved?.totalRub).toBe(confirmed.totalRub);

    // занятость переключена: освободившееся место свободно, новое занято
    const map = demoEngine.seatMap(session.id);
    expect(map.occupied).not.toContain(confirmed.seats[1]!);
    expect(map.occupied).toContain(fresh[0]!);

    const history = demoEngine.reseatHistory(booking.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe('SETTLED');
    expect(history[0]?.message).toContain('без доплаты');
  });

  it('гварды: тот же состав, другой размер, мусорные коды, занято чужим, не подтверждена', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // тот же набор — 400 sameSeats
    try {
      demoEngine.reseat(booking.id, [...confirmed.seats].reverse());
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('sameSeats');
    }

    // другой размер — 400 badSeatCount
    try {
      demoEngine.reseat(booking.id, [seats[0]!]);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('badSeatCount');
    }

    // мусорные коды — 400 invalidSeats
    try {
      demoEngine.reseat(booking.id, [seats[0]!, '9-9']);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('invalidSeats');
    }

    // место занято чужой бронью — 409 seatsTaken (своя не мешает:
    // seats[0] остаётся в составе и выше гварды это уже проверили)
    const takenByOther = freeSeats(session.id, 1, seats)[0]!;
    demoEngine.create({
      sessionId: session.id,
      customerName: 'Другой зритель',
      seats: [takenByOther],
    });
    try {
      demoEngine.reseat(booking.id, [seats[0]!, takenByOther]);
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
      demoEngine.reseat(unpaid.id, freeSeats(session.id, 1));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('bookingNotConfirmed');
    }
  });

  it('гварды саг: пересадка в полёте, перенос и сдача не совмещаются', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    await waitVerdict();

    // одна пересадка в полёте (вердикт мгновенный, но таймер ещё жив
    // до тика) — вторая 409 reseatInProgress
    demoEngine.reseat(booking.id, [...seats.slice(0, 1), ...freeSeats(session.id, 1, seats)]);
    try {
      demoEngine.reseat(booking.id, freeSeats(session.id, 2, seats));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('reseatInProgress');
    }
    await vi.advanceTimersByTimeAsync(10);

    // перенос в полёте — пересадка 409 transferInProgress
    const movie = demoEngine.movies().data.find((m) => m.id === MOVIE_ID)!;
    const other = movie.sessions.find(
      (s) => s.id !== session.id && Date.parse(s.startsAt) > Date.now(),
    )!;
    demoEngine.transfer(booking.id, other.id);
    try {
      demoEngine.reseat(booking.id, freeSeats(session.id, 2, seats));
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('transferInProgress');
    }
    await vi.advanceTimersByTimeAsync(3000);

    // сдача в полёте — пересадка 409 refundInProgress (на другой брони)
    const second = createConfirmed();
    const secondConfirmed = await second.waitVerdict();
    demoEngine.refundSeats(second.booking.id, [secondConfirmed.seats[0]!]);
    try {
      demoEngine.reseat(second.booking.id, [
        secondConfirmed.seats[0]!,
        ...freeSeats(second.session.id, 1, second.seats),
      ]);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('refundInProgress');
    }
  });

  it('гонка мест: место успели занять до вердикта — FAILED, бронь на прежних', async () => {
    vi.useFakeTimers();
    const { booking, session, seats, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // запрос пересадки — вердикт ещё не тикнул (таймер 0 мс)
    const target = [...seats.slice(0, 1), ...freeSeats(session.id, 1, seats)];
    demoEngine.reseat(booking.id, target);
    // между запросом и вердиктом целевое место заняла чужая бронь
    demoEngine.create({
      sessionId: session.id,
      customerName: 'Опоздавший',
      seats: [target[target.length - 1]!],
    });
    await vi.advanceTimersByTimeAsync(10);

    const still = demoEngine.list().find((b) => b.id === booking.id);
    expect(still?.seats).toEqual(confirmed.seats);
    const history = demoEngine.reseatHistory(booking.id);
    expect(history[0]?.status).toBe('FAILED');
    expect(history[0]?.message).toContain('успели занять');
  });
});
