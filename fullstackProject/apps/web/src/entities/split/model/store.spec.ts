import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import { demoEngine } from '@/shared/api/demo-engine';
import { useAppStore } from '@/shared/api/app-mode';
import { useSplitStore } from '@/entities/split/model/store';
import type { SeatMap } from '@/shared/api/types';

/** стор долей «Скинулись»: демо-режим — зеркало движка, live — api-клиент */

function createSplittable() {
  const movie = demoEngine.movies().data[0];
  const session =
    movie.sessions.find((x) => Date.parse(x.startsAt) > Date.now()) ??
    movie.sessions[0];
  const map: SeatMap = demoEngine.seatMap(session.id);
  const seats: string[] = [];
  for (let row = 1; row <= map.layout.rows && seats.length < 2; row++) {
    for (
      let num = 1;
      num <= map.layout.seatsPerRow && seats.length < 2;
      num++
    ) {
      const code = `${row}-${num}`;
      if (!map.occupied.includes(code)) seats.push(code);
    }
  }
  return demoEngine.create({
    sessionId: session.id,
    customerName: 'Организатор',
    seats,
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  demoEngine.reset();
  useAppStore().mode = 'demo';
});

describe('split store: демо-режим', () => {
  it('create наполняет панель и возвращает коды; progress считает оплативших', async () => {
    const store = useSplitStore();
    const booking = createSplittable();

    expect(store.shares).toHaveLength(0);
    const created = await store.create(booking.id, {
      shares: [
        { seats: [booking.seats[0]!], payerName: 'Аня' },
        { seats: [booking.seats[1]!], payerName: 'Организатор' },
      ],
    });

    expect(created.shares).toHaveLength(2);
    expect(store.shares).toEqual(created.shares);
    expect(store.progress).toEqual({ paid: 0, total: 2, allPaid: false });

    await store.payByCode(created.shares[0]!.code);
    expect(store.progress.paid).toBe(1);
  });

  it('refresh перечитывает статусы долей', async () => {
    const store = useSplitStore();
    const booking = createSplittable();
    const created = await store.create(booking.id, {
      shares: [
        { seats: [booking.seats[0]!], payerName: 'Аня' },
        { seats: [booking.seats[1]!], payerName: 'Организатор' },
      ],
    });
    demoEngine.payShare(created.shares[1]!.code);

    await store.refresh(booking.id);

    expect(store.progress).toEqual({ paid: 1, total: 2, allPaid: false });
  });

  it('preview и ticketsByCode — публичные операции по коду', async () => {
    const store = useSplitStore();
    const booking = createSplittable();
    const created = await store.create(booking.id, {
      shares: [
        { seats: [booking.seats[0]!], payerName: 'Аня' },
        { seats: [booking.seats[1]!], payerName: 'Организатор' },
      ],
    });

    const preview = await store.preview(created.shares[0]!.code);
    expect(preview.payerName).toBe('Аня');
    expect(preview.booking.id).toBe(booking.id);

    await expect(store.ticketsByCode(created.shares[0]!.code)).rejects.toThrow();
  });
});
