import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ExtendPanel from '@/features/extend/ui/ExtendPanel.vue';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useAppStore } from '@/shared/api/app-mode';
import type { Booking, BookingExtend } from '@/shared/api/types';

vi.mock('@/shared/api/client', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/shared/api/client')>();
  return {
    ...original,
    api: {
      ...original.api,
      seatMap: vi.fn(),
      sessionQuote: vi.fn(),
      extendBooking: vi.fn(),
      bookingExtends: vi.fn(),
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

const extendRow: BookingExtend = {
  id: 'e-1',
  bookingId: 'b-1',
  sessionId: 's-1',
  fromSeats: ['5-7', '5-8'],
  addSeats: ['6-1'],
  payRub: 420,
  status: 'SETTLED',
  message: 'Доплата 420 ₽ прошла.',
  processedBy: 'go-worker-1',
  processedAt: '2026-12-02T10:00:00.000Z',
  createdAt: '2026-12-02T09:59:00.000Z',
};

async function mountPanel(overrides: Partial<Booking> = {}) {
  const pinia: Pinia = createPinia();
  setActivePinia(pinia);
  useAppStore().mode = 'live';
  return mount(ExtendPanel, {
    props: { booking: { ...booking, ...overrides } },
    global: { plugins: [pinia] },
  });
}

const seatButton = (wrapper: ReturnType<typeof mount>, seat: string) => {
  const [row, num] = seat.split('-');
  return wrapper.find(
    `.extend-panel__seat[aria-label="Ряд ${row}, место ${num}"]`,
  );
};

describe('ExtendPanel: дополнение брони (этап 47)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // живая карта своего сеанса: свои 5-7/5-8 + чужая 6-1
    vi.mocked(api.seatMap).mockResolvedValue({
      sessionId: 's-1',
      layout: { rows: 8, seatsPerRow: 10 },
      occupied: ['5-7', '5-8', '6-1'],
      free: 77,
    });
    // Тарификатор: цена места сеанса 420 ₽
    vi.mocked(api.sessionQuote).mockResolvedValue({
      sessionId: 's-1',
      sessionAt: booking.sessionAt,
      basePriceRub: 420,
      priceRub: 420,
      factors: [],
      dynamic: true,
    });
    vi.mocked(api.bookingExtends).mockResolvedValue([extendRow]);
    vi.mocked(api.extendBooking).mockResolvedValue({
      ...extendRow,
      id: 'e-2',
      addSeats: ['6-2'],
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

  it('карта зала: чужие и свои места заблокированы, свои подсвечены', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    // чужое место занято — disabled
    expect(seatButton(wrapper, '6-1')!.attributes('disabled')).toBeDefined();
    // свои места уже в чеке — добавить нельзя, не кликабельны
    expect(seatButton(wrapper, '5-7')!.attributes('disabled')).toBeDefined();
    expect(seatButton(wrapper, '5-7')!.classes()).toContain(
      'extend-panel__seat--mine',
    );
    // свободное место — кликабельно
    expect(seatButton(wrapper, '6-2')!.attributes('disabled')).toBeUndefined();
    expect(seatButton(wrapper, '6-2')!.classes()).toContain(
      'extend-panel__seat--free',
    );
  });

  it('счётчик и превью: доплата = цена места × добавляемые места зеркалом плана', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    expect(wrapper.find('.extend-panel__counter').text()).toContain('Выбрано 0');
    // кнопка заморожена, пока не выбрано ни одного места
    expect(wrapper.find('button.btn').attributes('disabled')).toBeDefined();

    await seatButton(wrapper, '6-2')!.trigger('click');
    expect(wrapper.find('.extend-panel__counter').text()).toContain('Выбрано 1');

    const preview = wrapper.find('.extend-panel__preview');
    expect(preview.text()).toContain('Доплата 420 ₽');
    expect(preview.text()).toContain('6-2');
    expect(wrapper.find('button.btn').attributes('disabled')).toBeUndefined();

    // второе место удваивает доплату — арифметика зеркала
    await seatButton(wrapper, '6-3')!.trigger('click');
    expect(wrapper.find('.extend-panel__preview').text()).toContain('840 ₽');
  });

  it('подтверждение зовёт extendBooking выбранным составом', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    await seatButton(wrapper, '6-2')!.trigger('click');
    await wrapper.find('button.btn').trigger('click');
    await flushPromises();

    expect(api.extendBooking).toHaveBeenCalledWith('b-1', ['6-2']);
    expect(wrapper.emitted('done')).toHaveLength(1);
  });

  it('история дополнений с человекочитаемым статусом и доплатой', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const history = wrapper.find('.extend-panel__history');
    expect(history.text()).toContain('добавили');
    expect(history.text()).toContain('+ 6-1');
    expect(history.text()).toContain('420 ₽');
  });

  it('карта недоступна — честная деградация, гвард решит API', async () => {
    vi.mocked(api.seatMap).mockRejectedValue(new Error('network'));
    const wrapper = await mountPanel();
    await flushPromises();

    expect(wrapper.find('.extend-panel__hint').text()).toContain(
      'Карта зала недоступна',
    );
  });
});
