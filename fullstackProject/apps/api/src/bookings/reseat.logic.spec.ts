import {
  ReseatPlanError,
  planSeatReseat,
  reseatWindowOpen,
} from './reseat.logic';

/**
 * Векторы домена пересадки: нормализация состава, границы окна правил
 * и честный список освобождающихся мест. Арифметики денег нет —
 * пересадка безденежна по построению (цена места в сеансе едина).
 */
describe('reseat.logic — план пересадки в рамках сеанса', () => {
  // фиксированное «сейчас»: до сеанса 3 часа — окно (2 ч) открыто
  const now = new Date('2026-12-14T18:00:00Z');
  const state = {
    sessionId: 'session-1',
    sessionAt: '2026-12-14T21:00:00Z',
    seats: ['5-9', '5-7', '5-7', '5-8'],
  };
  const target = (seats: string[]) => ({ seats });

  it('меняет места целиком: releasedSeats — все старые', () => {
    const plan = planSeatReseat(state, target(['6-1', '6-2', '6-3']), now, 2);
    expect(plan.fromSeats).toEqual(['5-7', '5-8', '5-9']);
    expect(plan.toSeats).toEqual(['6-1', '6-2', '6-3']);
    expect(plan.releasedSeats).toEqual(['5-7', '5-8', '5-9']);
  });

  it('частичное пересечение: остающиеся места не освобождаются', () => {
    // 5-8 остаётся — листу ожидания уходит только 5-7 и 5-9
    const plan = planSeatReseat(state, target(['5-8', '7-1', '7-2']), now, 2);
    expect(plan.toSeats).toEqual(['5-8', '7-1', '7-2']);
    expect(plan.releasedSeats).toEqual(['5-7', '5-9']);
  });

  it('новый набор нормализуется: дубли и беспорядок схлопываются', () => {
    const plan = planSeatReseat(
      state,
      target(['6-3', '6-1', '6-1', '6-2']),
      now,
      2,
    );
    expect(plan.toSeats).toEqual(['6-1', '6-2', '6-3']);
  });

  it('тот же набор мест — sameSeats, даже в беспорядке и с дублями', () => {
    try {
      planSeatReseat(state, target(['5-8', '5-7', '5-9', '5-7']), now, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(ReseatPlanError);
      expect((err as ReseatPlanError).reason).toBe('sameSeats');
    }
  });

  it('другое число мест — badSeatCount: и меньше, и больше', () => {
    for (const seats of [['6-1', '6-2'], ['6-1', '6-2', '6-3', '6-4']]) {
      try {
        planSeatReseat(state, target(seats), now, 2);
        throw new Error('должен был упасть');
      } catch (err) {
        expect((err as ReseatPlanError).reason).toBe('badSeatCount');
      }
    }
  });

  it('несуществующие места — invalidSeats со списком', () => {
    try {
      planSeatReseat(
        state,
        target(['6-1', '9-1', '5-99', 'abc']),
        now,
        2,
      );
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(ReseatPlanError);
      expect((err as ReseatPlanError).reason).toBe('invalidSeats');
      expect((err as ReseatPlanError).seats).toEqual(['5-99', '9-1', 'abc']);
    }
  });

  it('окно закрыто: до сеанса меньше minHoursBefore', () => {
    // до сеанса 1ч59м — меньше двух часов
    const late = new Date('2026-12-14T19:01:00Z');
    try {
      planSeatReseat(state, target(['6-1', '6-2', '6-3']), late, 2);
      throw new Error('должен был упасть');
    } catch (err) {
      expect((err as ReseatPlanError).reason).toBe('windowClosed');
    }
  });

  describe('reseatWindowOpen — границы окна', () => {
    const sessionAt = '2026-12-14T20:00:00Z';

    it('ровно на границе окно ещё открыто', () => {
      expect(
        reseatWindowOpen(sessionAt, new Date('2026-12-14T18:00:00Z'), 2),
      ).toBe(true);
    });

    it('минутой позже — закрыто', () => {
      expect(
        reseatWindowOpen(sessionAt, new Date('2026-12-14T18:00:01Z'), 2),
      ).toBe(false);
    });

    it('окно 0 часов открыто для любого будущего сеанса', () => {
      expect(
        reseatWindowOpen(sessionAt, new Date('2026-12-14T19:59:59Z'), 0),
      ).toBe(true);
      expect(
        reseatWindowOpen(sessionAt, new Date('2026-12-14T20:00:01Z'), 0),
      ).toBe(false);
    });

    it('дробные часы считаются честно', () => {
      expect(
        reseatWindowOpen(sessionAt, new Date('2026-12-14T19:30:00Z'), 0.5),
      ).toBe(true);
      expect(
        reseatWindowOpen(sessionAt, new Date('2026-12-14T19:30:01Z'), 0.5),
      ).toBe(false);
    });
  });
});
