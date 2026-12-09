import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TransferPanel from '@/features/transfer/ui/TransferPanel.vue';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useAppStore } from '@/shared/api/app-mode';
import type { Booking, BookingTransfer, Movie } from '@/shared/api/types';

vi.mock('@/shared/api/client', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/shared/api/client')>();
  return {
    ...original,
    api: {
      ...original.api,
      movies: vi.fn(),
      sessionQuote: vi.fn(),
      seatMap: vi.fn(),
      transferBooking: vi.fn(),
      bookingTransfers: vi.fn(),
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

/** афиша: текущий сеанс + два будущих кандидата (порядок = порядок чипов) */
const movie: Movie = {
  id: 'm-1',
  title: 'Рекурсия',
  description: '',
  genre: 'хоррор',
  genreIcon: '🌀',
  durationMin: 112,
  priceRub: 500,
  hue: 275,
  ratingAvg: 0,
  ratingCount: 0,
  sessions: [
    { id: 's-1', hall: 'IMAX', startsAt: inDays(5) },
    { id: 's-2', hall: 'Красный', startsAt: inDays(6, 12) },
    { id: 's-3', hall: 'Красный', startsAt: inDays(7, 21) },
  ],
};

const transferRow: BookingTransfer = {
  id: 't-1',
  bookingId: 'b-1',
  fromSessionId: 's-2',
  toSessionId: 's-1',
  seats: ['5-7', '5-8'],
  newTotalRub: 1000,
  deltaRub: 200,
  payRub: 200,
  moneyBackRub: 0,
  bonusBackRub: 0,
  giftBackRub: 0,
  status: 'SETTLED',
  message: 'Доплата 200 ₽ прошла.',
  processedBy: 'go-worker-1',
  processedAt: '2026-12-02T10:00:00.000Z',
  createdAt: '2026-12-02T09:59:00.000Z',
};

async function mountPanel(overrides: Partial<Booking> = {}) {
  const pinia: Pinia = createPinia();
  setActivePinia(pinia);
  useAppStore().mode = 'live';
  return mount(TransferPanel, {
    props: { booking: { ...booking, ...overrides } },
    global: { plugins: [pinia] },
  });
}

describe('TransferPanel: перенос брони (этап 43)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.movies).mockResolvedValue({ source: 'db', data: [movie] });
    // витрины Тарификатора: s-2 дороже (доплата), s-3 дешевле (возврат)
    vi.mocked(api.sessionQuote).mockImplementation(async (sessionId: string) => ({
      sessionId,
      sessionAt: '',
      basePriceRub: 500,
      priceRub: sessionId === 's-2' ? 600 : 400,
      factors: [],
      dynamic: true,
    }));
    // живая карта: на s-3 место 5-7 уже занято чужой бронью
    vi.mocked(api.seatMap).mockImplementation(async (sessionId: string) => ({
      sessionId,
      layout: { rows: 8, seatsPerRow: 10 },
      occupied: sessionId === 's-3' ? ['5-7'] : [],
      free: sessionId === 's-3' ? 79 : 80,
    }));
    vi.mocked(api.bookingTransfers).mockResolvedValue([transferRow]);
    vi.mocked(api.transferBooking).mockResolvedValue({
      ...transferRow,
      id: 't-2',
      fromSessionId: 's-1',
      toSessionId: 's-2',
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

  it('открывается с кандидатами-сеансами и историей переносов', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    // текущий сеанс в кандидаты не попадает: два чипа, залы кандидатов
    const chips = wrapper.findAll('.transfer-panel__session');
    expect(chips).toHaveLength(2);
    expect(chips[0]!.text()).toContain('Красный');
    expect(chips[0]!.text()).toContain('600 ₽');
    // история загрузилась при монтировании панели
    expect(api.bookingTransfers).toHaveBeenCalledWith('b-1');
    const history = wrapper.find('.transfer-panel__history');
    expect(history.text()).toContain('доплата 200 ₽');
    expect(history.text()).toContain('перенесено');
  });

  it('выбор сеанса показывает превью доплаты; подтверждение уходит в стор', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    // превью пусто, пока сеанс не выбран
    expect(wrapper.find('.transfer-panel__preview').exists()).toBe(false);

    await wrapper.findAll('.transfer-panel__session')[0]!.trigger('click');
    const preview = wrapper.find('.transfer-panel__preview');
    // 600×2=1200 против старого чека 1000 → доплата 200
    expect(preview.text()).toContain('Доплата 200 ₽');

    await wrapper.find('button.btn--sm').trigger('click');
    await flushPromises();
    await flushPromises();

    expect(api.transferBooking).toHaveBeenCalledWith('b-1', 's-2');
    // событие done родителю — панель закроется
    expect(wrapper.emitted('done')).toHaveLength(1);
  });

  it('возврат с бонусами и гифтом расписан по источникам', async () => {
    // места вне занятого 5-7 на s-3 — возвратный кандидат доступен
    const wrapper = await mountPanel({
      bonusSpent: 100,
      giftSpent: 60,
      seats: ['6-1', '6-2'],
    });
    await flushPromises();

    // s-3: 400×2=800, старый чек 1160 → возврат 360:
    // 1000/1160 → 310 картой, 100→31 бонусов, 60→18 гифт
    await wrapper.findAll('.transfer-panel__session')[1]!.trigger('click');
    const preview = wrapper.find('.transfer-panel__preview').text();
    expect(preview).toContain('Вернём 310 ₽');
    expect(preview).toContain('+ 31 бонусов');
    expect(preview).toContain('+ 18 ₽ на гифт-карту');
  });

  it('сеанс с занятыми местами недоступен — чип disabled с подписью', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const chips = wrapper.findAll('.transfer-panel__session');
    expect((chips[1]!.element as HTMLButtonElement).disabled).toBe(true);
    expect(chips[1]!.text()).toContain('места заняты');
  });

  it('повторный клик по выбранному сеансу снимает выбор — превью исчезает', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    const chip = wrapper.findAll('.transfer-panel__session')[0]!;
    await chip.trigger('click');
    expect(wrapper.find('.transfer-panel__preview').exists()).toBe(true);
    await chip.trigger('click');
    expect(wrapper.find('.transfer-panel__preview').exists()).toBe(false);
  });

  it('полёт переноса: кнопка «…» и disabled, повторный клик не уходит в API', async () => {
    const wrapper = await mountPanel();
    await flushPromises();

    await wrapper.findAll('.transfer-panel__session')[0]!.trigger('click');
    const store = useBookingsStore();
    store.transferring.push('b-1');
    await flushPromises();

    const confirm = wrapper.find('button.btn--sm');
    expect(confirm.text()).toBe('…');
    expect((confirm.element as HTMLButtonElement).disabled).toBe(true);

    await confirm.trigger('click');
    await flushPromises();
    // ранний return: API не дёргался, done не эмитился
    expect(api.transferBooking).not.toHaveBeenCalled();
    expect(wrapper.emitted('done')).toBeUndefined();
  });

  it('без будущих сеансов панель честна: переносить некуда', async () => {
    vi.mocked(api.movies).mockResolvedValue({
      source: 'db',
      data: [
        {
          ...movie,
          sessions: [
            { id: 's-1', hall: 'IMAX', startsAt: inDays(5) },
            { id: 's-0', hall: 'Красный', startsAt: inDays(-1) },
          ],
        },
      ],
    });
    const wrapper = await mountPanel();
    await flushPromises();

    expect(wrapper.find('.transfer-panel__hint').text()).toContain(
      'переносить некуда',
    );
    const confirm = wrapper.find('button.btn--sm');
    expect((confirm.element as HTMLButtonElement).disabled).toBe(true);
  });
});
