/** demoEngine: перенос брони — зеркало transfer API (этап 43) */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoEngine } from '@/shared/api/demo-engine';
import { ApiError } from '@/shared/api/client';
import type { SeatMap } from '@/shared/api/types';

/**
 * Фильм «Тайна старого репозитория»: сеансы s1/s2/s3 через 2–3 дня —
 * окно правил (2 ч до исходного) открыто в любое время прогона,
 * целевые сеансы всегда в будущем. Часовые пояса и полночь тесту не враги.
 */
const MOVIE_ID = 'demo-old-repo';

/**
 * {бронь, сеансы}: пара сеансов с МАКСИМАЛЬНОЙ разницей котировок —
 * денежная ветка («банк» в деле) в любой календарный день. Ран 491:
 * фиксированная пара s1/s2 (15:00 и 13:00 — оба «день», разница только
 * будни/выходные) по четвергам слипалась в равную цену: безденежный
 * вердикт приходил мгновенно и без «банка», ломая ожидания денежных
 * тестов. 13:00 против 20:00 (вечерний прайм) в один день различаются
 * всегда; выбор по живым котировкам не зависит от месяца на календаре.
 */
function createConfirmed() {
  const movie = demoEngine.movies().data.find((m) => m.id === MOVIE_ID)!;
  const sessions = movie.sessions;
  if (sessions.length < 2) throw new Error('у фильма меньше двух сеансов');
  let from = sessions[0]!;
  let to = sessions[1]!;
  let bestDiff = 0;
  for (const a of sessions) {
    for (const b of sessions) {
      const diff = Math.abs(
        demoEngine.quote(a.id).priceRub - demoEngine.quote(b.id).priceRub,
      );
      if (diff > bestDiff) {
        bestDiff = diff;
        from = a;
        to = b;
      }
    }
  }
  if (bestDiff === 0) {
    throw new Error('у фильма нет пары сеансов разной цены — «банк» не проверить');
  }
  const mapFrom: SeatMap = demoEngine.seatMap(from.id);
  const occupiedTo = new Set(demoEngine.seatMap(to.id).occupied);
  const seats: string[] = [];
  for (let row = 1; row <= mapFrom.layout.rows && seats.length < 2; row++) {
    for (
      let num = 1;
      num <= mapFrom.layout.seatsPerRow && seats.length < 2;
      num++
    ) {
      const code = `${row}-${num}`;
      if (!mapFrom.occupied.includes(code) && !occupiedTo.has(code)) {
        seats.push(code);
      }
    }
  }
  const booking = demoEngine.create({
    sessionId: from.id,
    customerName: 'Перенос',
    seats,
  });
  // вердикт оплаты детерминированно успешен
  const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  demoEngine.pay(booking.id);
  return {
    booking,
    from,
    to,
    movie,
    waitVerdict: async () => {
      await vi.advanceTimersByTimeAsync(3000);
      spy.mockRestore();
      const fresh = demoEngine.list().find((b) => b.id === booking.id);
      if (fresh?.status !== 'CONFIRMED') throw new Error('бронь не подтвердилась');
      // движок отдаёт живые ссылки — вердикт переноса поля перепишет
      return { ...fresh, seats: [...fresh.seats] };
    },
  };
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

describe('demoEngine: перенос брони на другой сеанс', () => {
  it('строка PENDING с планом дельты от Тарификатора', async () => {
    vi.useFakeTimers();
    const { booking, to, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    const row = demoEngine.transfer(booking.id, to.id);
    expect(row.status).toBe('PENDING');
    expect(row.fromSessionId).toBe(confirmed.sessionId);
    expect(row.toSessionId).toBe(to.id);
    expect(row.seats).toEqual([...confirmed.seats].sort());
    // план — зеркалом planSeatTransfer по цене целевого сеанса движка
    const price = demoEngine.quote(to.id).priceRub;
    expect(row.newTotalRub).toBe(price * confirmed.seats.length);
    expect(row.deltaRub).toBe(price * confirmed.seats.length - confirmed.totalRub);
    expect(row.deltaRub).toBe(row.payRub - row.moneyBackRub);
  });

  it('вердикт SETTLED: бронь переехала, места переключились, история живая', async () => {
    vi.useFakeTimers();
    const { booking, from, to, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // вердикт переноса детерминированно успешен
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const row = demoEngine.transfer(booking.id, to.id);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.sessionId).toBe(to.id);
    expect(fresh?.hall).toBe(to.hall);
    expect(fresh?.sessionAt).toBe(to.startsAt);
    expect(fresh?.seats).toEqual(confirmed.seats);
    // чек пересчитан по прайсу целевого сеанса: ± дельта плана
    expect(fresh?.totalRub).toBe(confirmed.totalRub + row.deltaRub);

    // занятость переехала: исходный сеанс потерял места, целевой держит
    const mapFrom = demoEngine.seatMap(from.id);
    const mapTo = demoEngine.seatMap(to.id);
    expect(mapFrom.occupied).not.toContain(confirmed.seats[0]!);
    expect(mapTo.occupied).toContain(confirmed.seats[0]!);
    expect(mapTo.occupied).toContain(confirmed.seats[1]!);

    const history = demoEngine.transferHistory(booking.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe('SETTLED');
    expect(history[0]?.message).toContain('переносятся на сеанс');
  });

  it('вердикт FAILED: бронь на исходном сеансе, перенос повторяется', async () => {
    vi.useFakeTimers();
    const { booking, to, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // «банк» отказывает детерминированно
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    demoEngine.transfer(booking.id, to.id);
    await vi.advanceTimersByTimeAsync(3000);
    spy.mockRestore();

    const fresh = demoEngine.list().find((b) => b.id === booking.id);
    expect(fresh?.sessionId).toBe(confirmed.sessionId);
    expect(fresh?.totalRub).toBe(confirmed.totalRub);
    expect(demoEngine.transferHistory(booking.id)[0]?.status).toBe('FAILED');

    // после отказа гвард PENDING не мешает новому переносу
    const retry = demoEngine.transfer(booking.id, to.id);
    expect(retry.status).toBe('PENDING');
  });

  it('гварды: не подтверждена, тот же сеанс, другой фильм, места заняты', async () => {
    vi.useFakeTimers();
    const { booking, to, waitVerdict } = createConfirmed();
    const confirmed = await waitVerdict();

    // тот же сеанс — 400 sameSession
    try {
      demoEngine.transfer(booking.id, confirmed.sessionId);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('sameSession');
    }

    // другой фильм — 400 differentMovie
    const otherMovie = demoEngine.movies().data.find((m) => m.id !== MOVIE_ID)!;
    const otherSession = otherMovie.sessions.find(
      (s) => Date.parse(s.startsAt) > Date.now(),
    )!;
    try {
      demoEngine.transfer(booking.id, otherSession.id);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('differentMovie');
    }

    // места заняты на целевом: их успела занять чужая бронь — 409 seatsTaken
    demoEngine.create({
      sessionId: to.id,
      customerName: 'Другой зритель',
      seats: [confirmed.seats[0]!],
    });
    try {
      demoEngine.transfer(booking.id, to.id);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('seatsTaken');
    }

    // не подтверждённая — 409 bookingNotConfirmed
    const toMap = demoEngine.seatMap(to.id);
    const freeSeats: string[] = [];
    for (let row = 1; row <= toMap.layout.rows && freeSeats.length < 1; row++) {
      for (
        let num = 1;
        num <= toMap.layout.seatsPerRow && freeSeats.length < 1;
        num++
      ) {
        const code = `${row}-${num}`;
        if (!toMap.occupied.includes(code)) freeSeats.push(code);
      }
    }
    expect(freeSeats.length).toBeGreaterThan(0);
    const unpaid = demoEngine.create({
      sessionId: to.id,
      customerName: 'Без оплаты',
      seats: freeSeats,
    });
    try {
      demoEngine.transfer(unpaid.id, confirmed.sessionId);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('bookingNotConfirmed');
    }
  });

  it('гварды саг: перенос в полёте и сдача в полёте не совмещаются', async () => {
    vi.useFakeTimers();
    const { booking, to, waitVerdict } = createConfirmed();
    await waitVerdict();

    // один перенос в полёте — второй 409 transferInProgress
    demoEngine.transfer(booking.id, to.id);
    try {
      demoEngine.transfer(booking.id, to.id);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('transferInProgress');
    }

    // сдача в полёте — перенос 409 refundInProgress (на другой брони:
    // эта сидит в PENDING-переносе, гвард сдачи не понадобится)
    const secondSetup = createConfirmed();
    const secondConfirmed = await secondSetup.waitVerdict();
    demoEngine.refundSeats(secondSetup.booking.id, [secondConfirmed.seats[0]!]);
    try {
      demoEngine.transfer(secondSetup.booking.id, secondSetup.to.id);
      throw new Error('не должен был пройти');
    } catch (err) {
      expect(errCode(err)).toBe('refundInProgress');
    }
  });
});
