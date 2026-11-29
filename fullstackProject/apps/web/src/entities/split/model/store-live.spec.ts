/** split store: live-режим — доли через api-клиент (моки запросов). Самодостаточен. */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/shared/api/client';
import { useAppStore } from '@/shared/api/app-mode';
import { useSplitStore } from '@/entities/split/model/store';
import type { BookingShare, SharePreview, SplitCreated, Ticket } from '@/shared/api/types';

const share = (over: Partial<BookingShare> = {}): BookingShare => ({
  id: 'share-1',
  bookingId: 'booking-1',
  seats: ['5-7'],
  amountRub: 400,
  status: 'WAITING',
  payerName: 'Аня',
  code: 'ABC234',
  paidAt: null,
  createdAt: '2026-11-29T10:00:00Z',
  ...over,
});

const preview = (over: Partial<SharePreview> = {}): SharePreview => ({
  code: 'ABC234',
  status: 'PAID',
  seats: ['5-7'],
  amountRub: 400,
  payerName: 'Аня',
  paidAt: '2026-11-29T10:05:00Z',
  booking: {
    id: 'booking-1',
    status: 'PENDING_PAYMENT',
    movieTitle: 'Рекурсия',
    movieHue: 275,
    movieGenreIcon: '🌀',
    sessionId: 'session-1',
    sessionAt: '2026-12-05T19:00:00Z',
    hall: 'IMAX',
    expiresAt: null,
    totalRub: 800,
  },
  progress: { paid: 1, total: 2 },
  ...over,
});

describe('split store: live-режим', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useAppStore().mode = 'live';
    vi.restoreAllMocks();
  });

  it('refresh тянет панель долей api-клиентом, ошибка — в state', async () => {
    const list = vi
      .spyOn(api, 'bookingShares')
      .mockResolvedValue([share(), share({ id: 'share-2', code: 'BBBBBB', seats: ['5-8'], amountRub: 400, payerName: 'Дмитрий' })]);
    const store = useSplitStore();

    await store.refresh('booking-1');

    expect(list).toHaveBeenCalledWith('booking-1');
    expect(store.shares).toHaveLength(2);
    expect(store.progress).toEqual({ paid: 0, total: 2, allPaid: false });

    list.mockRejectedValue(new Error('сеть'));
    await store.refresh('booking-1');
    expect(store.error).toBe('сеть');
  });

  it('create шлёт доли и наполняет панель ответом', async () => {
    const created: SplitCreated = {
      booking: { id: 'booking-1' } as SplitCreated['booking'],
      shares: [share(), share({ id: 'share-2' })],
    };
    const spy = vi.spyOn(api, 'createShares').mockResolvedValue(created);
    const store = useSplitStore();

    const result = await store.create('booking-1', {
      shares: [
        { seats: ['5-7'], payerName: 'Аня' },
        { seats: ['5-8'], payerName: 'Дмитрий' },
      ],
    });

    expect(spy).toHaveBeenCalledWith('booking-1', {
      shares: [
        { seats: ['5-7'], payerName: 'Аня' },
        { seats: ['5-8'], payerName: 'Дмитрий' },
      ],
    });
    expect(result).toBe(created);
    expect(store.shares).toEqual(created.shares);
  });

  it('payByCode обновляет оплаченную долю в панели', async () => {
    const paid = preview();
    vi.spyOn(api, 'payShare').mockResolvedValue(paid);
    const store = useSplitStore();
    store.shares = [share(), share({ id: 'share-2', code: 'BBBBBB', seats: ['5-8'], amountRub: 400, payerName: 'Дмитрий' })];

    await store.payByCode('ABC234');

    expect(store.shares[0]).toMatchObject({ code: 'ABC234', status: 'PAID' });
    expect(store.progress.paid).toBe(1);
  });

  it('preview и ticketsByCode идут api-клиентом', async () => {
    const pv = preview();
    const tickets: Ticket[] = [
      {
        bookingId: 'booking-1',
        seat: '5-7',
        ticketNo: 'TK-AB12CD',
        signature: 'a1b2c3d4',
        movieTitle: 'Рекурсия',
        movieHue: 275,
        movieGenreIcon: '🌀',
        sessionAt: '2026-12-05T19:00:00Z',
        hall: 'IMAX',
        customerName: 'Организатор',
      },
    ];
    const previewSpy = vi.spyOn(api, 'sharePreview').mockResolvedValue(pv);
    const ticketsSpy = vi.spyOn(api, 'shareTickets').mockResolvedValue(tickets);
    const store = useSplitStore();

    await expect(store.preview('ABC234')).resolves.toBe(pv);
    await expect(store.ticketsByCode('ABC234')).resolves.toBe(tickets);
    expect(previewSpy).toHaveBeenCalledWith('ABC234');
    expect(ticketsSpy).toHaveBeenCalledWith('ABC234');
  });
});
