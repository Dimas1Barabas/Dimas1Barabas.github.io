import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RefundPanel from '@/features/refund/ui/RefundPanel.vue';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useAppStore } from '@/shared/api/app-mode';
import type { Booking, BookingRefund } from '@/shared/api/types';

vi.mock('@/shared/api/client', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/shared/api/client')>();
  return {
    ...original,
    api: {
      ...original.api,
      refundSeats: vi.fn(),
      bookingRefunds: vi.fn(),
      bookings: vi.fn(),
      stats: vi.fn(),
      myBookings: vi.fn(),
    },
  };
});

import { api } from '@/shared/api/client';

const booking: Booking = {
  id: 'b-1',
  movieId: 'm-1',
  movieTitle: 'Рекурсия',
  movieHue: 275,
  movieGenreIcon: '🌀',
  sessionId: 's-1',
  sessionAt: '2026-12-20T19:00:00.000Z',
  hall: 'IMAX',
  customerName: 'Анна',
  userId: 'u-1',
  seats: ['5-7', '5-8'],
  totalRub: 1000,
  promoCode: null,
  discountRub: null,
  bonusSpent: null,
  giftCode: null,
  giftSpent: null,
  fraudHold: false,
  isSplit: false,
  status: 'CONFIRMED',
  expiresAt: null,
  message: null,
  processedBy: null,
  processedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
};

const refundRow: BookingRefund = {
  id: 'r-1',
  bookingId: 'b-1',
  seats: ['5-7'],
  amountRub: 500,
  bonusBack: 0,
  giftBack: 0,
  cashbackBack: 0,
  status: 'REFUNDED',
  message: 'Возврат 500 ₽ зачислен.',
  processedBy: 'go-worker-1',
  processedAt: '2026-12-02T10:00:00.000Z',
  createdAt: '2026-12-02T09:59:00.000Z',
};

async function mountPanel(overrides: Partial<Booking> = {}) {
  const pinia: Pinia = createPinia();
  setActivePinia(pinia);
  useAppStore().mode = 'live';
  return mount(RefundPanel, {
    props: { booking: { ...booking, ...overrides } },
    global: { plugins: [pinia] },
  });
}

describe('RefundPanel: сдача мест (этап 42)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.bookingRefunds).mockResolvedValue([refundRow]);
    vi.mocked(api.refundSeats).mockResolvedValue({
      ...refundRow,
      id: 'r-2',
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
    });
    vi.mocked(api.bookings).mockResolvedValue([booking]);
    vi.mocked(api.stats).mockResolvedValue({
      PENDING_PAYMENT: 0,
      PENDING: 0,
      CONFIRMED: 1,
      FAILED: 0,
      EXPIRED: 0,
      CANCELLING: 0,
      CANCELLED: 0,
    });
    vi.mocked(api.myBookings).mockResolvedValue([booking]);
  });

  it('открывается с чипами мест и историей брони', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const chips = wrapper.findAll('.refund-panel__seat');
    expect(chips.map((c) => c.text())).toEqual(['5-7', '5-8']);
    // история загрузилась при монтировании панели
    expect(api.bookingRefunds).toHaveBeenCalledWith('b-1');
    const history = wrapper.find('.refund-panel__history');
    expect(history.text()).toContain('места 5-7');
    expect(history.text()).toContain('возвращено');
  });

  it('выбор места показывает превью пропорции; подтверждение уходит в стор', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    // превью пусто, пока ничего не выбрано
    expect(wrapper.find('.refund-panel__preview').exists()).toBe(false);

    await wrapper.findAll('.refund-panel__seat')[0]!.trigger('click');
    const preview = wrapper.find('.refund-panel__preview');
    expect(preview.text()).toContain('Вернём 500');

    const confirm = wrapper.findAll('button').find((b) => b.text().includes('Сдать'))!;
    await confirm.trigger('click');
    await flushPromises();
    await flushPromises();

    expect(api.refundSeats).toHaveBeenCalledWith('b-1', ['5-7']);
    // событие done родителю — панель закроется
    expect(wrapper.emitted('done')).toHaveLength(1);
  });

  it('бонусы и гифт в превью: «+ 50 бонусов» и «на гифт-карту»', async () => {
    const wrapper = await mountPanel({ bonusSpent: 100, giftSpent: 60 });
    await flushPromises();

    await wrapper.findAll('.refund-panel__seat')[0]!.trigger('click');
    const preview = wrapper.find('.refund-panel__preview').text();
    // остатки независимы: картные 500, бонусные 50, гифт 30
    expect(preview).toContain('Вернём 500');
    expect(preview).toContain('+ 50 бонусов');
    expect(preview).toContain('+ 30 ₽ на гифт-карту');
  });

  it('выбор всех мест оставляет подтверждение disabled — это полная отмена', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    for (const chip of wrapper.findAll('.refund-panel__seat')) {
      await chip.trigger('click');
    }
    const confirm = wrapper.findAll('button').find((b) => b.text().includes('Сдать'))!;
    expect((confirm.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('полёт сдачи: кнопка «…» и disabled', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const store = useBookingsStore();
    store.refunding.push('b-1');
    await flushPromises();

    // в полёте кнопка «…» (без слова «Сдать») — ищем по классу
    const confirm = wrapper.find('button.btn--sm');
    expect(confirm.text()).toBe('…');
    expect((confirm.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('повторный клик по чипу снимает выбор — превью исчезает', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const chip = wrapper.findAll('.refund-panel__seat')[0]!;
    await chip.trigger('click');
    expect(wrapper.find('.refund-panel__preview').exists()).toBe(true);
    await chip.trigger('click');
    expect(wrapper.find('.refund-panel__preview').exists()).toBe(false);
  });

  it('в полёте сдачи confirm не срабатывает второй раз', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    await wrapper.findAll('.refund-panel__seat')[0]!.trigger('click');
    const store = useBookingsStore();
    store.refunding.push('b-1');

    const confirm = wrapper.find('button.btn--sm');
    await confirm.trigger('click');
    await flushPromises();

    // ранний return: API не дёргался, done не эмитился
    expect(api.refundSeats).not.toHaveBeenCalled();
    expect(wrapper.emitted('done')).toBeUndefined();
  });

  it('FAILED-строка истории подписана «банк отказал»', async () => {
    vi.mocked(api.bookingRefunds).mockResolvedValue([
      { ...refundRow, status: 'FAILED', message: 'Банк отклонил возврат (код 42).' },
    ]);
    const wrapper = await mountPanel();
    await flushPromises();

    expect(wrapper.find('.refund-panel__history').text()).toContain(
      'банк отказал',
    );
  });
});
