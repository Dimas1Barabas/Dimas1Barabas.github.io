import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ReseatPanel from '@/features/reseat/ui/ReseatPanel.vue';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useAppStore } from '@/shared/api/app-mode';
import type { Booking, BookingReseat } from '@/shared/api/types';

vi.mock('@/shared/api/client', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/shared/api/client')>();
  return {
    ...original,
    api: {
      ...original.api,
      seatMap: vi.fn(),
      reseatBooking: vi.fn(),
      bookingReseats: vi.fn(),
      bookings: vi.fn(),
      stats: vi.fn(),
      myBookings: vi.fn(),
    },
  };
});

import { api } from '@/shared/api/client';

/** даты относительно «сейчас» — спека не стареет вместе с фиксами */
const inDays = (d: number, hour = 19) => {
  const base = new Date(Date.now() + d * 86_400_000);
  return new Date(
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour),
  ).toISOString();
};

const booking: Booking = {
  id: 'b-1',
  movieId: 'm-1',
  movieTitle: 'Рекурсия',
  movieHue: 275,
  movieGenreIcon: '🌀',
  sessionId: 's-1',
  sessionAt: inDays(5),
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

const reseatRow: BookingReseat = {
  id: 'r-1',
  bookingId: 'b-1',
  sessionId: 's-1',
  fromSeats: ['5-7', '5-8'],
  toSeats: ['6-1', '6-2'],
  status: 'SETTLED',
  message: 'Пересадка без доплаты.',
  processedBy: 'go-worker-1',
  processedAt: '2026-12-02T10:00:00.000Z',
  createdAt: '2026-12-02T09:59:00.000Z',
};

async function mountPanel(overrides: Partial<Booking> = {}) {
  const pinia: Pinia = createPinia();
  setActivePinia(pinia);
  useAppStore().mode = 'live';
  return mount(ReseatPanel, {
    props: { booking: { ...booking, ...overrides } },
    global: { plugins: [pinia] },
  });
}

const seatButton = (wrapper: ReturnType<typeof mount>, seat: string) => {
  const [row, num] = seat.split('-');
  return wrapper.find(
    `.reseat-panel__seat[aria-label="Ряд ${row}, место ${num}"]`,
  );
};

describe('ReseatPanel: пересадка в рамках сеанса (этап 45)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // живая карта своего сеанса: свои 5-7/5-8 + чужая 6-1
    vi.mocked(api.seatMap).mockResolvedValue({
      sessionId: 's-1',
      layout: { rows: 8, seatsPerRow: 10 },
      occupied: ['5-7', '5-8', '6-1'],
      free: 77,
    });
    vi.mocked(api.bookingReseats).mockResolvedValue([reseatRow]);
    vi.mocked(api.reseatBooking).mockResolvedValue({
      ...reseatRow,
      id: 'r-2',
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
    });
    vi.mocked(api.bookings).mockResolvedValue([]);
    vi.mocked(api.stats).mockResolvedValue({
      PENDING_PAYMENT: 0,
      PENDING: 0,
      CONFIRMED: 1,
      FAILED: 0,
      EXPIRED: 0,
      CANCELLING: 0,
      CANCELLED: 0,
    });
  });

  it('карта зала: чужие места заблокированы, свои кликабельны и подсвечены', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    // чужое место занято — disabled
    expect(seatButton(wrapper, '6-1')!.attributes('disabled')).toBeDefined();
    // свои места — кликабельны (можно оставить) и подсвечены как «ваши»
    expect(seatButton(wrapper, '5-7')!.attributes('disabled')).toBeUndefined();
    expect(seatButton(wrapper, '5-7')!.classes()).toContain(
      'reseat-panel__seat--mine',
    );
    // свободное место — просто кликабельно
    expect(seatButton(wrapper, '6-2')!.classes()).toContain(
      'reseat-panel__seat--free',
    );
  });

  it('счётчик и превью: «выбрано N из M» и «без доплаты» зеркалом плана', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    expect(wrapper.find('.reseat-panel__counter').text()).toContain('0 из 2');
    // кнопка заморожена, пока состав не собран
    expect(wrapper.find('button.btn').attributes('disabled')).toBeDefined();

    await seatButton(wrapper, '6-2')!.trigger('click');
    await seatButton(wrapper, '5-7')!.trigger('click');
    expect(wrapper.find('.reseat-panel__counter').text()).toContain('2 из 2');

    // частичное пересечение: 5-7 остаётся — в продажу уходит только 5-8
    const preview = wrapper.find('.reseat-panel__preview');
    expect(preview.text()).toContain('Без доплаты');
    expect(preview.text()).toContain('5-8');
    expect(preview.text()).not.toContain('5-7, 5-8');
    expect(wrapper.find('button.btn').attributes('disabled')).toBeUndefined();
  });

  it('подтверждение зовёт reseatBooking выбранным составом', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    await seatButton(wrapper, '5-7')!.trigger('click');
    await seatButton(wrapper, '6-2')!.trigger('click');
    await wrapper.find('button.btn').trigger('click');
    await flushPromises();

    expect(api.reseatBooking).toHaveBeenCalledWith('b-1', ['5-7', '6-2']);
    expect(wrapper.emitted('done')).toHaveLength(1);
  });

  it('история пересадок с человекочитаемым статусом', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const history = wrapper.find('.reseat-panel__history');
    expect(history.text()).toContain('пересели');
    expect(history.text()).toContain('5-7, 5-8 → 6-1, 6-2');
  });

  it('карта недоступна — честная деградация, гвард решит API', async () => {
    vi.mocked(api.seatMap).mockRejectedValue(new Error('network'));
    const wrapper = await mountPanel();
    await flushPromises();

    expect(wrapper.find('.reseat-panel__hint').text()).toContain(
      'Карта зала недоступна',
    );
  });
});
