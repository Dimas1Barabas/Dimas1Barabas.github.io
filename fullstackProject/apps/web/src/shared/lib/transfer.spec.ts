import { describe, expect, it } from 'vitest';
import {
  TransferPlanError,
  planSeatTransfer,
  transferWindowOpen,
} from './transfer';

/**
 * Векторы зеркала переноса: те же числа, что у transfer.logic.spec API —
 * превью панели и демо-движок не имеют права разойтись с бэкендом.
 */
describe('transfer — план переноса на другой сеанс (этап 43)', () => {
  // фиксированное «сейчас»: до исходного сеанса 3 часа
  const now = new Date('2026-12-03T18:00:00Z');
  const state = {
    sessionId: 'session-old',
    movieId: 'movie-1',
    sessionAt: '2026-12-03T21:00:00Z',
    seats: ['5-9', '5-7', '5-7', '5-8'],
    totalRub: 600,
    bonusSpent: 250,
    giftSpent: 150,
  };
  const target = (over: Partial<Parameters<typeof planSeatTransfer>[1]>) => ({
    sessionId: 'session-new',
    movieId: 'movie-1',
    sessionAt: '2026-12-04T10:00:00Z',
    pricePerSeatRub: 400,
    ...over,
  });

  it('новый сеанс дороже: доплата картой равна дельте, возвратов нет', () => {
    // старый чек 1000 (600+250+150), новый 400×3=1200 → доплата 200
    const plan = planSeatTransfer(state, target({}), now, 2);
    expect(plan.seats).toEqual(['5-7', '5-8', '5-9']);
    expect(plan.newTotalRub).toBe(1200);
    expect(plan.deltaRub).toBe(200);
    expect(plan.payRub).toBe(200);
    expect(plan.moneyBackRub).toBe(0);
    expect(plan.bonusBackRub).toBe(0);
    expect(plan.giftBackRub).toBe(0);
  });

  it('новый сеанс дешевле: возврат пропорционален источникам чека', () => {
    // новый 200×3=600, возврат 400: 600/1000 → 240 картой, 250→100 бонусов, 150→60 гифт
    const plan = planSeatTransfer(
      state,
      target({ pricePerSeatRub: 200 }),
      now,
      2,
    );
    expect(plan.deltaRub).toBe(-400);
    expect(plan.payRub).toBe(0);
    expect(plan.moneyBackRub).toBe(240);
    expect(plan.bonusBackRub).toBe(100);
    expect(plan.giftBackRub).toBe(60);
  });

  it('цена не изменилась: нулевая дельта, перенос без денег', () => {
    // 1000/3 места не делится ровно — берём круглый чек двумя местами
    const plan = planSeatTransfer(
      { ...state, seats: ['5-7', '5-8'] },
      target({ pricePerSeatRub: 500 }),
      now,
      2,
    );
    expect(plan.newTotalRub).toBe(1000);
    expect(plan.deltaRub).toBe(0);
    expect(plan.payRub).toBe(0);
    expect(plan.moneyBackRub).toBe(0);
  });

  it('floor-пропорции: сумма возвратов не превосходит дельту', () => {
    // два места, чек 999 (599+250+150), новый 350×2=700 → возврат 299:
    // floor(299×599/999)=179, floor(299×250/999)=74, floor(299×150/999)=44 → 297 ≤ 299
    const plan = planSeatTransfer(
      { ...state, seats: ['5-7', '5-8'], totalRub: 599 },
      target({ pricePerSeatRub: 350 }),
      now,
      2,
    );
    expect(plan.deltaRub).toBe(-299);
    const back = plan.moneyBackRub + plan.bonusBackRub + plan.giftBackRub;
    expect(back).toBeLessThanOrEqual(-plan.deltaRub);
    expect(plan.moneyBackRub).toBe(179);
    expect(plan.bonusBackRub).toBe(74);
    expect(plan.giftBackRub).toBe(44);
  });

  it('бронь без бонусов и гифта: возврат только картой', () => {
    // чек целиком «картный» 600, новый 100×3=300 → возврат 300 картой
    const plan = planSeatTransfer(
      { ...state, bonusSpent: 0, giftSpent: 0 },
      target({ pricePerSeatRub: 100 }),
      now,
      2,
    );
    expect(plan.deltaRub).toBe(-300);
    expect(plan.moneyBackRub).toBe(300);
    expect(plan.bonusBackRub).toBe(0);
    expect(plan.giftBackRub).toBe(0);
  });

  it('дельта уходит в доплату целиком, даже если платили только гифтом', () => {
    // старый чек целиком гифт (карта 0, бонусы 0) — доплатить всё равно картой
    const plan = planSeatTransfer(
      { ...state, totalRub: 0, bonusSpent: 0, giftSpent: 900 },
      target({ pricePerSeatRub: 400 }),
      now,
      2,
    );
    expect(plan.deltaRub).toBe(300);
    expect(plan.payRub).toBe(300);
  });

  it('тот же сеанс — sameSession', () => {
    expect(() =>
      planSeatTransfer(state, target({ sessionId: 'session-old' }), now, 2),
    ).toThrow(TransferPlanError);
  });

  it('другой фильм — differentMovie', () => {
    try {
      planSeatTransfer(state, target({ movieId: 'movie-2' }), now, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(TransferPlanError);
      expect((err as TransferPlanError).reason).toBe('differentMovie');
    }
  });

  it('некорректная цена целевого сеанса — badPrice', () => {
    for (const price of [0, -100, Number.NaN]) {
      expect(() =>
        planSeatTransfer(state, target({ pricePerSeatRub: price }), now, 2),
      ).toThrow(/badPrice/);
    }
  });

  it('целевой сеанс уже начался — targetInPast', () => {
    try {
      planSeatTransfer(
        state,
        target({ sessionAt: '2026-12-03T17:59:59Z' }),
        now,
        2,
      );
      throw new Error('должен был упасть');
    } catch (err) {
      expect((err as TransferPlanError).reason).toBe('targetInPast');
    }
  });

  it('окно закрыто: до исходного сеанса меньше minHoursBefore', () => {
    // до сеанса 1ч59м — меньше двух часов
    const late = new Date('2026-12-03T19:01:00Z');
    try {
      planSeatTransfer(state, target({}), late, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect((err as TransferPlanError).reason).toBe('windowClosed');
    }
  });

  describe('transferWindowOpen — границы окна', () => {
    const sessionAt = '2026-12-03T20:00:00Z';

    it('ровно на границе окно ещё открыто', () => {
      expect(
        transferWindowOpen(sessionAt, new Date('2026-12-03T18:00:00Z'), 2),
      ).toBe(true);
    });

    it('минутой позже — закрыто', () => {
      expect(
        transferWindowOpen(sessionAt, new Date('2026-12-03T18:00:01Z'), 2),
      ).toBe(false);
    });

    it('окно 0 часов открыто для любого будущего сеанса', () => {
      expect(
        transferWindowOpen(sessionAt, new Date('2026-12-03T19:59:59Z'), 0),
      ).toBe(true);
      // а прошлый сеанс окно не спасает — его отсекает targetInPast
      expect(
        transferWindowOpen(sessionAt, new Date('2026-12-03T20:00:01Z'), 0),
      ).toBe(false);
    });

    it('дробные часы считаются честно', () => {
      expect(
        transferWindowOpen(sessionAt, new Date('2026-12-03T19:30:00Z'), 0.5),
      ).toBe(true);
      expect(
        transferWindowOpen(sessionAt, new Date('2026-12-03T19:30:01Z'), 0.5),
      ).toBe(false);
    });
  });
});
