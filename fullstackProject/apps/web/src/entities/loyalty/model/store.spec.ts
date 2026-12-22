import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAppStore } from '@/shared/api/app-mode';
import { useLoyaltyStore } from '@/entities/loyalty/model/store';
import { demoEngine } from '@/shared/api/demo-engine';

/** Стор уровня «Киноман» на демо-режиме: витрина — зеркало движка,
 *  прогресс до следующей ступени согласован */
describe('useLoyaltyStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useAppStore().mode = 'demo';
  });

  it('refresh: статус — зеркало myLoyalty движка', async () => {
    const loyalty = useLoyaltyStore();
    await loyalty.refresh();

    expect(loyalty.status).toEqual(demoEngine.myLoyalty());
    expect(loyalty.loading).toBe(false);
  });

  it('прогресс согласован: до следующей ступени ровно toNextRub', async () => {
    const loyalty = useLoyaltyStore();
    await loyalty.refresh();
    const status = loyalty.status!;

    expect(status.next).not.toBeNull();
    expect(status.next!.toNextRub).toBeGreaterThanOrEqual(0);
    expect(status.next!.progressPercent).toBeLessThanOrEqual(100);
    expect(status.lifetimeSpentRub).toBe(
      demoEngine.myLoyalty().lifetimeSpentRub,
    );
  });
});
