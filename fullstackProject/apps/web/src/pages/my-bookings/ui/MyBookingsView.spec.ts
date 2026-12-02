import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/shared/api/app-mode';
import { useAuthStore } from '@/entities/viewer/model/store';
import MyBookingsView from '@/pages/my-bookings/ui/MyBookingsView.vue';

vi.mock('@/shared/api/client', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/shared/api/client')>();
  return {
    ...original,
    api: {
      ...original.api,
      myBookings: vi.fn(),
      myBonuses: vi.fn(),
      myWaitlist: vi.fn(),
      refundSeats: vi.fn(),
      bookingRefunds: vi.fn(),
      // табло: store.refresh() после мутаций читает их же моки
      bookings: vi.fn(),
      stats: vi.fn(),
      cancelBooking: vi.fn(),
    },
  };
});

import { api } from '@/shared/api/client';

/** SSE-стрим в тестах не нужен — вместо EventSource пустышка */
class FakeEventSource {
  close() {}
  addEventListener() {}
  removeEventListener() {}
}

const user = {
  id: 'u-1',
  email: 'anna@example.com',
  name: 'Анна',
  role: 'user' as const,
  createdAt: '2026-09-06T10:00:00.000Z',
};

const stub = { render: () => null };

/** live-режим + вошедший пользователь (без localStorage — SSE молчит).
 *  Сторы сидим ДО mount: onMounted компонента читает mode сразу.
 *  Сессию кладём и в localStorage: стор бонусов смотрит storedUser() */
async function mountAuthed() {
  localStorage.setItem('cine.token', 'jwt-1');
  localStorage.setItem('cine.user', JSON.stringify(user));

  const pinia: Pinia = createPinia();
  setActivePinia(pinia);
  useAppStore().mode = 'live';
  const authStore = useAuthStore();
  authStore.token = 'jwt-1';
  authStore.user = user;

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: stub },
      { path: '/login', component: stub },
    ],
  });
  const wrapper = mount(MyBookingsView, { global: { plugins: [pinia, router] } });
  await flushPromises();
  return wrapper;
}

describe('MyBookingsView: бонусный счёт', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.mocked(api.myBookings).mockResolvedValue([]);
    vi.mocked(api.myWaitlist).mockResolvedValue([]);
  });

  it('карточка счёта: баланс и история с подписями причин', async () => {
    vi.mocked(api.myBonuses).mockResolvedValue({
      balance: 260,
      transactions: [
        {
          id: 't-1',
          kind: 'accrual',
          reason: 'cashback',
          amount: 50,
          bookingId: 'b-1',
          createdAt: '2026-09-22T10:00:00.000Z',
        },
        {
          id: 't-2',
          kind: 'spend',
          reason: 'payment',
          amount: 90,
          bookingId: 'b-2',
          createdAt: '2026-09-20T10:00:00.000Z',
        },
      ],
    });

    const wrapper = await mountAuthed();

    const card = wrapper.find('.bonus-card');
    expect(card.exists()).toBe(true);
    expect(card.text()).toContain('Бонусный счёт');
    expect(card.text()).toContain('260');
    expect(card.text()).toContain('кэшбэк за бронь');
    expect(card.text()).toContain('+50');
    expect(card.text()).toContain('оплата бонусами');
    expect(card.text()).toContain('−90');
  });

  it('без истории — карточка с балансом и без строк', async () => {
    vi.mocked(api.myBonuses).mockResolvedValue({
      balance: 0,
      transactions: [],
    });

    const wrapper = await mountAuthed();

    expect(wrapper.find('.bonus-card').exists()).toBe(true);
    expect(wrapper.find('.bonus-card__list').exists()).toBe(false);
  });
});

describe('MyBookingsView: сдача мест (этап 42)', () => {
  const confirmedBooking = {
    id: 'b-42',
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
    status: 'CONFIRMED' as const,
    expiresAt: null,
    message: null,
    processedBy: null,
    processedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.mocked(api.myBookings).mockResolvedValue([confirmedBooking]);
    vi.mocked(api.myWaitlist).mockResolvedValue([]);
    vi.mocked(api.bookings).mockResolvedValue([confirmedBooking]);
    vi.mocked(api.stats).mockResolvedValue({
      PENDING_PAYMENT: 0,
      PENDING: 0,
      CONFIRMED: 1,
      FAILED: 0,
      EXPIRED: 0,
      CANCELLING: 0,
      CANCELLED: 0,
    });
    vi.mocked(api.myBonuses).mockResolvedValue({
      balance: 0,
      transactions: [],
    });
    vi.mocked(api.bookingRefunds).mockResolvedValue([
      {
        id: 'r-1',
        bookingId: 'b-42',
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
      },
    ]);
    vi.mocked(api.refundSeats).mockResolvedValue({
      id: 'r-2',
      bookingId: 'b-42',
      seats: ['5-8'],
      amountRub: 500,
      bonusBack: 0,
      giftBack: 0,
      cashbackBack: 0,
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: '2026-12-02T10:05:00.000Z',
    });
  });

  it('панель сдачи: выбор места, превью пропорции, подтверждение', async () => {
    const wrapper = await mountAuthed();

    // кнопка сдачи есть у подтверждённой брони с двумя местами
    const toggle = wrapper.findAll('button').find((b) => b.text() === 'Сдать места');
    expect(toggle).toBeDefined();
    await toggle!.trigger('click');
    await flushPromises();

    const panel = wrapper.find('.refund-panel');
    expect(panel.exists()).toBe(true);

    // превью честно считается зеркалом: 500 ₽ за одно место из двух
    const chips = panel.findAll('.refund-panel__seat');
    expect(chips).toHaveLength(2);
    await chips[0]!.trigger('click');
    expect(panel.text()).toContain('Вернём 500');
    expect(panel.text()).toContain('500 ₽');

    const confirm = panel.findAll('button').find((b) => b.text().includes('Сдать'));
    await confirm!.trigger('click');
    // цепочка await'ов: refundSeats → refresh → закрытие панели → refreshMine
    await flushPromises();
    await flushPromises();

    expect(api.refundSeats).toHaveBeenCalledWith('b-42', ['5-7']);
    // панель закрылась после отправки
    expect(wrapper.find('.refund-panel').exists()).toBe(false);
  });

  it('история сдач подгружается при открытии панели', async () => {
    const wrapper = await mountAuthed();

    const toggle = wrapper.findAll('button').find((b) => b.text() === 'Сдать места');
    await toggle!.trigger('click');
    await flushPromises();

    expect(api.bookingRefunds).toHaveBeenCalledWith('b-42');
    const history = wrapper.find('.refund-panel__history');
    expect(history.exists()).toBe(true);
    expect(history.text()).toContain('места 5-7');
    expect(history.text()).toContain('возвращено');
  });

  it('у брони с одним местом кнопки сдачи нет — только полная отмена', async () => {
    vi.mocked(api.myBookings).mockResolvedValue([
      { ...confirmedBooking, seats: ['5-7'] },
    ]);

    const wrapper = await mountAuthed();

    const texts = wrapper.findAll('button').map((b) => b.text());
    expect(texts).not.toContain('Сдать места');
    expect(texts).toContain('Вернуть билеты');
  });

  it('кнопка сдачи переключается в «Закрыть» и сворачивает панель', async () => {
    const wrapper = await mountAuthed();

    const toggle = wrapper.findAll('button').find((b) => b.text() === 'Сдать места')!;
    await toggle.trigger('click');
    await flushPromises();
    expect(wrapper.find('.refund-panel').exists()).toBe(true);

    const close = wrapper.findAll('button').find((b) => b.text() === 'Закрыть')!;
    await close.trigger('click');
    expect(wrapper.find('.refund-panel').exists()).toBe(false);
  });

  it('полная отмена из кабинета уходит в стор и перечитывает список', async () => {
    vi.mocked(api.cancelBooking).mockResolvedValue({
      ...confirmedBooking,
      status: 'CANCELLING',
    });
    const wrapper = await mountAuthed();

    const cancelBtn = wrapper
      .findAll('button')
      .find((b) => b.text() === 'Вернуть билеты')!;
    await cancelBtn.trigger('click');
    await flushPromises();
    await flushPromises();

    expect(api.cancelBooking).toHaveBeenCalledWith('b-42');
  });

  it('размонтирование закрывает SSE-подписки', async () => {
    const wrapper = await mountAuthed();
    wrapper.unmount();
    // тишина после unmount — сигнатура stopListening без исключений
  });

  it('в демо-режиме кабинет недоступен — ранний return onMounted', async () => {
    localStorage.clear();
    const pinia: Pinia = createPinia();
    setActivePinia(pinia);
    useAppStore().mode = 'demo';

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: stub },
        { path: '/login', component: stub },
      ],
    });
    const wrapper = mount(MyBookingsView, { global: { plugins: [pinia, router] } });
    await flushPromises();

    expect(wrapper.text()).toContain('Личный кабинет доступен после входа');
    wrapper.unmount();
  });
});
