import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAppStore } from '@/shared/api/app-mode';
import { useReferralStore } from '@/entities/referral/model/store';
import { demoEngine } from '@/shared/api/demo-engine';

/** Реферальный стор на демо-режиме: код приглашения и статистика —
 *  зеркало движка, сводка сходится по определению */
describe('useReferralStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useAppStore().mode = 'demo';
  });

  it('refresh: код и друзья — зеркало витрины движка', async () => {
    const referral = useReferralStore();
    await referral.refresh();

    expect(referral.account).toEqual(demoEngine.myReferrals());
    expect(referral.loading).toBe(false);
  });

  it('сводка сходится: заработано = оплатившие × бонус пригласившему', async () => {
    const referral = useReferralStore();
    await referral.refresh();
    const account = referral.account!;

    expect(account.totals.invited).toBe(account.invited.length);
    expect(account.totals.paid).toBe(
      account.invited.filter((f) => f.paid).length,
    );
    expect(account.totals.earned).toBe(
      account.totals.paid * account.bonusInviter,
    );
  });
});
