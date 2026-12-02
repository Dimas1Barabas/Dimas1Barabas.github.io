import {
  RefundPlanError,
  planSeatRefund,
  proportionalPart,
} from './refund.logic';

/** Векторы пропорций сдачи мест — арифметика, на которую смотрят деньги */
describe('refund.logic — план сдачи мест', () => {
  const state = {
    seats: ['5-7', '5-8', '5-9'],
    totalRub: 1000,
    bonusSpent: 90,
    giftSpent: 60,
    cashbackRub: 50,
  };

  it('одна из трёх: floor-пропорция каждого остатка', () => {
    const plan = planSeatRefund(state, ['5-8']);
    expect(plan.seats).toEqual(['5-8']);
    expect(plan.keptSeats).toEqual(['5-7', '5-9']);
    expect(plan.moneyRub).toBe(333); // floor(1000/3)
    expect(plan.bonusRub).toBe(30); // floor(90/3)
    expect(plan.giftRub).toBe(20); // floor(60/3)
    expect(plan.cashbackRub).toBe(16); // floor(50/3)
  });

  it('две из трёх: пропорция от целого, а не от остатка', () => {
    const plan = planSeatRefund(state, ['5-9', '5-7']);
    expect(plan.seats).toEqual(['5-7', '5-9']);
    expect(plan.keptSeats).toEqual(['5-8']);
    expect(plan.moneyRub).toBe(666); // floor(2000/3)
    expect(plan.bonusRub).toBe(60);
    expect(plan.giftRub).toBe(40);
    expect(plan.cashbackRub).toBe(33);
  });

  it('дубли в запросе схлопываются и места сортируются по залу', () => {
    const plan = planSeatRefund(state, ['5-9', '5-9', '5-7']);
    expect(plan.seats).toEqual(['5-7', '5-9']);
  });

  it('чужие места — unknownSeats со списком спорных', () => {
    try {
      planSeatRefund(state, ['5-7', '2-2']);
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(RefundPlanError);
      const e = err as RefundPlanError;
      expect(e.reason).toBe('unknownSeats');
      expect(e.seats).toEqual(['2-2']);
    }
  });

  it('вернуть все места нельзя — это полная отмена (allSeats)', () => {
    expect(() => planSeatRefund(state, ['5-7', '5-8', '5-9'])).toThrow(
      /allSeats/,
    );
  });

  it('чужое место среди запрошенных ловится раньше allSeats', () => {
    // 5-10 брони не принадлежит — unknownSeats честнее, чем allSeats
    try {
      planSeatRefund(state, ['5-7', '5-8', '5-9', '5-10']);
      throw new Error('должен был упасть');
    } catch (err) {
      expect(err).toBeInstanceOf(RefundPlanError);
      expect((err as RefundPlanError).reason).toBe('unknownSeats');
    }
  });

  it('бронь без бонусов/гифта/кэшбэка — нули, а не NaN', () => {
    const plan = planSeatRefund(
      { seats: ['1-1', '1-2'], totalRub: 500, bonusSpent: 0, giftSpent: 0 },
      ['1-1'],
    );
    expect(plan.moneyRub).toBe(250);
    expect(plan.bonusRub).toBe(0);
    expect(plan.giftRub).toBe(0);
    expect(plan.cashbackRub).toBe(0);
  });

  it('пропорциональные части никогда не превосходят остатков', () => {
    const plan = planSeatRefund(
      { seats: ['1-1', '1-2'], totalRub: 1, bonusSpent: 1, giftSpent: 1 },
      ['1-1'],
    );
    expect(plan.moneyRub).toBe(0);
    expect(plan.bonusRub).toBe(0);
    expect(plan.giftRub).toBe(0);
  });

  it('сходимость: сдача по одному + полная отмена возвращают ровно чек', () => {
    // три сдачи по одному месту (floor каждый раз) не превосходят чек,
    // а «хвост» добирает полная отмена — суммарно ровно 1000
    let total = state.totalRub;
    let seats = [...state.seats];
    const refunds: number[] = [];
    while (seats.length > 1) {
      const plan = planSeatRefund(
        { ...state, seats, totalRub: total },
        [seats[0]],
      );
      refunds.push(plan.moneyRub);
      total -= plan.moneyRub;
      seats = plan.keptSeats;
    }
    // остаток за последнее место уносит полная отмена
    refunds.push(total);
    expect(refunds.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(Math.min(...refunds)).toBeGreaterThanOrEqual(0);
  });

  describe('proportionalPart — крайние случаи', () => {
    it('пустая бронь и нулевые входы — ноль', () => {
      expect(proportionalPart(100, 1, 0)).toBe(0);
      expect(proportionalPart(100, 0, 3)).toBe(0);
      expect(proportionalPart(0, 1, 3)).toBe(0);
    });

    it('floor, а не округление вверх: копейка остаётся кино', () => {
      expect(proportionalPart(1, 1, 2)).toBe(0);
      expect(proportionalPart(5, 1, 2)).toBe(2);
    });
  });
});
