import {
  ExtendPlanError,
  extendWindowOpen,
  planSeatExtend,
} from './extend.logic';

/**
 * Векторы домена дополнения: нормализация состава, запрет «добавить
 * своё», арифметика доплаты (цена места × добавляемые места) и
 * границы окна правил. Векторы 1:1 с веб-зеркалом
 * apps/web/src/shared/lib/extend.spec.ts — панель и демо-движок
 * считают как бэк.
 */
describe('extend.logic — план дополнения местами того же сеанса', () => {
  // фиксированное «сейчас»: до сеанса 3 часа — окно (2 ч) открыто
  const now = new Date('2026-12-17T18:00:00Z');
  const state = {
    sessionId: 'session-1',
    sessionAt: '2026-12-17T21:00:00Z',
    seats: ['5-9', '5-7', '5-7', '5-8'],
  };
  const target = (seats: string[], pricePerSeatRub = 420) => ({
    seats,
    pricePerSeatRub,
  });

  it('добавляет места: состав объединяется и сортируется по залу', () => {
    const plan = planSeatExtend(state, target(['5-10', '6-1']), now, 2);
    expect(plan.fromSeats).toEqual(['5-7', '5-8', '5-9']);
    expect(plan.addSeats).toEqual(['5-10', '6-1']);
    expect(plan.toSeats).toEqual(['5-7', '5-8', '5-9', '5-10', '6-1']);
    expect(plan.payRub).toBe(840);
  });

  it('добавляемые места нормализуются: дубли и беспорядок схлопываются', () => {
    const plan = planSeatExtend(
      state,
      target(['6-3', '6-1', '6-1', '6-2']),
      now,
      2,
    );
    expect(plan.addSeats).toEqual(['6-1', '6-2', '6-3']);
    expect(plan.payRub).toBe(1260);
  });

  it('цена места округляется до целого рубля до умножения', () => {
    const plan = planSeatExtend(
      state,
      target(['6-1', '6-2'], 419.6),
      now,
      2,
    );
    expect(plan.payRub).toBe(840); // round(419.6) × 2
  });

  it('несуществующие места — invalidSeats со списком', () => {
    try {
      planSeatExtend(state, target(['6-1', '9-1', '5-99', 'abc']), now, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(ExtendPlanError);
      expect((err as ExtendPlanError).reason).toBe('invalidSeats');
      expect((err as ExtendPlanError).seats).toEqual(['5-99', '9-1', 'abc']);
    }
  });

  it('пустой набор (после схлопывания дублей) — noNewSeats', () => {
    try {
      planSeatExtend(state, target([], 420), now, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect((err as ExtendPlanError).reason).toBe('noNewSeats');
    }
  });

  it('свои места добавить нельзя — ownSeats со списком', () => {
    try {
      planSeatExtend(state, target(['6-1', '5-8', '5-7']), now, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(ExtendPlanError);
      expect((err as ExtendPlanError).reason).toBe('ownSeats');
      expect((err as ExtendPlanError).seats).toEqual(['5-7', '5-8']);
    }
  });

  it('битая цена Тарификатора — badPrice: не число, ноль и минус', () => {
    for (const pricePerSeatRub of [Number.NaN, 0, -1]) {
      try {
        planSeatExtend(state, target(['6-1'], pricePerSeatRub), now, 2);
        throw new Error('должен был упасть');
      } catch (err) {
        expect((err as ExtendPlanError).reason).toBe('badPrice');
      }
    }
  });

  it('окно закрыто: до сеанса меньше minHoursBefore', () => {
    // до сеанса 1ч59м — меньше двух часов
    const late = new Date('2026-12-17T19:01:00Z');
    try {
      planSeatExtend(state, target(['6-1']), late, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect((err as ExtendPlanError).reason).toBe('windowClosed');
    }
  });

  describe('extendWindowOpen — границы окна', () => {
    const sessionAt = '2026-12-17T20:00:00Z';

    it('ровно на границе окно ещё открыто', () => {
      expect(
        extendWindowOpen(sessionAt, new Date('2026-12-17T18:00:00Z'), 2),
      ).toBe(true);
    });

    it('минутой позже — закрыто', () => {
      expect(
        extendWindowOpen(sessionAt, new Date('2026-12-17T18:00:01Z'), 2),
      ).toBe(false);
    });

    it('окно 0 часов открыто для любого будущего сеанса', () => {
      expect(
        extendWindowOpen(sessionAt, new Date('2026-12-17T19:59:59Z'), 0),
      ).toBe(true);
      expect(
        extendWindowOpen(sessionAt, new Date('2026-12-17T20:00:01Z'), 0),
      ).toBe(false);
    });

    it('дробные часы считаются честно', () => {
      expect(
        extendWindowOpen(sessionAt, new Date('2026-12-17T19:30:00Z'), 0.5),
      ).toBe(true);
      expect(
        extendWindowOpen(sessionAt, new Date('2026-12-17T19:30:01Z'), 0.5),
      ).toBe(false);
    });
  });
});
