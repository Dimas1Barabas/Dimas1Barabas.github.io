import { describe, expect, it } from 'vitest';
import {
  RefundPlanError,
  planSeatRefund,
  proportionalPart,
} from './refund';

/** Векторы сверены с apps/api/src/bookings/refund.logic.spec.ts */
describe('refund — план сдачи мест (зеркало API)', () => {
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
    expect(plan.moneyRub).toBe(333);
    expect(plan.bonusRub).toBe(30);
    expect(plan.giftRub).toBe(20);
    expect(plan.cashbackRub).toBe(16);
  });

  it('две из трёх и сортировка по залу', () => {
    const plan = planSeatRefund(state, ['5-9', '5-7']);
    expect(plan.seats).toEqual(['5-7', '5-9']);
    expect(plan.moneyRub).toBe(666);
    expect(plan.bonusRub).toBe(60);
    expect(plan.giftRub).toBe(40);
  });

  it('чужие места — unknownSeats, вернуть все — allSeats', () => {
    expect(() => planSeatRefund(state, ['2-2'])).toThrow(RefundPlanError);
    try {
      planSeatRefund(state, ['2-2']);
    } catch (err) {
      expect((err as RefundPlanError).reason).toBe('unknownSeats');
    }
    expect(() => planSeatRefund(state, ['5-7', '5-8', '5-9'])).toThrow(
      /allSeats/,
    );
  });

  it('без бонусов/гифта/кэшбэка — нули, копейка кино', () => {
    const plan = planSeatRefund(
      { seats: ['1-1', '1-2'], totalRub: 500, bonusSpent: 0, giftSpent: 0 },
      ['1-1'],
    );
    expect(plan.moneyRub).toBe(250);
    expect(plan.bonusRub).toBe(0);
    expect(plan.giftRub).toBe(0);
    expect(proportionalPart(1, 1, 2)).toBe(0);
  });
});
