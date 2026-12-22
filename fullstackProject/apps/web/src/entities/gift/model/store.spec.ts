import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAppStore } from '@/shared/api/app-mode';
import { useGiftStore } from '@/entities/gift/model/store';
import { demoEngine } from '@/shared/api/demo-engine';

/** Гифт-стор на демо-режиме: покупка уезжает в «подаренные», активация
 *  переводит код в карты, отказы движка всплывают, витрина обновляется */
describe('useGiftStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useAppStore().mode = 'demo';
  });

  it('purchase: код крупно (last), сертификат в «подаренных»', async () => {
    const gift = useGiftStore();
    await gift.refresh();
    const givenBefore = gift.account?.totals.given ?? 0;

    const bought = await gift.purchase(1000);
    expect(bought.nominalRub).toBe(1000);
    expect(bought.status).toBe('purchased');
    expect(gift.last?.code).toBe(bought.code);
    expect(gift.account?.totals.given).toBe(givenBefore + 1);
    expect(
      gift.account?.given.some((g) => g.code === bought.code),
    ).toBe(true);
  });

  it('purchase с дурным номиналом: отказ всплывает, last не подменён', async () => {
    const gift = useGiftStore();
    await gift.refresh();
    const lastBefore = gift.last;

    await expect(gift.purchase(550)).rejects.toMatchObject({ status: 400 });
    expect(gift.last).toBe(lastBefore);
  });

  it('activate: карта переехала из «подаренных» в карты, остаток живой', async () => {
    const gift = useGiftStore();
    await gift.refresh();
    const before = gift.account!.totals; // демо сеет свою карту — считаем дельту
    const bought = await gift.purchase(2000);

    const activated = await gift.activate(bought.code);
    expect(activated.status).toBe('active');
    expect(gift.last?.code).toBe(bought.code);
    expect(gift.account?.totals.cards).toBe(before.cards + 1);
    expect(gift.account?.totals.availableRub).toBe(
      before.availableRub + 2000,
    );
    expect(
      gift.account?.given.some((g) => g.code === bought.code),
    ).toBe(false);
  });

  it('activate дважды и мимо кода: 409 и 404 движка', async () => {
    const gift = useGiftStore();
    const bought = await gift.purchase(1000);
    await gift.activate(bought.code);

    await expect(gift.activate(bought.code)).rejects.toMatchObject({
      status: 409,
    });
    await expect(gift.activate('GIFT-NOPE0000')).rejects.toMatchObject({
      status: 404,
    });
  });
});
