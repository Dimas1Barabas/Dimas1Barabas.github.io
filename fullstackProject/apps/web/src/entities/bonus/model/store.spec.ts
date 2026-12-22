import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAppStore } from '@/shared/api/app-mode';
import { useBonusStore } from '@/entities/bonus/model/store';
import { demoEngine } from '@/shared/api/demo-engine';

/** Бонусный стор на демо-режиме: баланс движка, копии строк истории,
 *  флаг загрузки честно гасится */
describe('useBonusStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useAppStore().mode = 'demo';
  });

  it('refresh: баланс и история — зеркало счёта движка', async () => {
    const bonus = useBonusStore();
    await bonus.refresh();

    const account = demoEngine.myBonuses();
    expect(bonus.balance).toBe(account.balance);
    expect(bonus.transactions).toEqual(account.transactions);
    expect(bonus.loading).toBe(false);
  });

  it('история — копии: мутация витрины не трогает счёт движка', async () => {
    const bonus = useBonusStore();
    await bonus.refresh();

    expect(bonus.transactions.length).toBeGreaterThan(0);
    bonus.transactions[0]!.amount = 999_999;
    expect(demoEngine.myBonuses().transactions[0]!.amount).not.toBe(999_999);
  });
});
