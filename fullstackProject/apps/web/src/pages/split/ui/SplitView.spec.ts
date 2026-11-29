import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PAYMENT_TIMEOUT_MS, demoEngine } from '@/shared/api/demo-engine';
import { api, ApiError } from '@/shared/api/client';
import { useAppStore } from '@/shared/api/app-mode';
import type { SeatMap, SharePreview } from '@/shared/api/types';
import SplitView from '@/pages/split/ui/SplitView.vue';

/** страница плательщика доли: демо-режим, настоящий роутер /split/:code */

/** EventSource-двойник: живой SSE-кадр по брони доли */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  closed = false;
  onopen: (() => void) | null = null;
  private listeners = new Map<string, Set<(ev: { data: string }) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: { data: string }) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }

  close(): void {
    this.closed = true;
  }

  dispatch(type: string, payload: unknown): void {
    this.listeners
      .get(type)
      ?.forEach((cb) => cb({ data: JSON.stringify(payload) }));
  }
}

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
  const booking = demoEngine.create({
    sessionId: session.id,
    customerName: 'Организатор',
    seats,
  });
  const created = demoEngine.createShares(booking.id, {
    shares: [
      { seats: [booking.seats[0]!], payerName: 'Аня' },
      { seats: [booking.seats[1]!], payerName: 'Организатор' },
    ],
  });
  return { booking, created };
}

async function mountSplit(code: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useAppStore().mode = 'demo';
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: { render: () => null } },
      { path: '/split/:code', name: 'split-pay', component: SplitView },
    ],
  });
  await router.push(`/split/${code}`);
  await router.isReady();
  const wrapper = mount(SplitView, { global: { plugins: [pinia, router] } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.useFakeTimers();
  demoEngine.reset();
  FakeEventSource.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SplitView: страница плательщика доли', () => {
  it('превью: фильм, своя сумма и места, кнопка оплаты', async () => {
    const { booking, created } = createSplittable();
    const wrapper = await mountSplit(created.shares[0]!.code);

    expect(wrapper.text()).toContain(booking.movieTitle);
    expect(wrapper.find('[data-testid="split-amount"]').text()).toContain(
      created.shares[0]!.amountRub.toLocaleString('ru-RU'),
    );
    expect(wrapper.find('[data-testid="split-seats"]').text()).toContain(
      booking.seats[0]!,
    );
    expect(wrapper.find('[data-testid="split-pay"]').exists()).toBe(true);
  });

  it('оплата своей доли: ждём остальных (1 из 2)', async () => {
    const { created } = createSplittable();
    const wrapper = await mountSplit(created.shares[0]!.code);

    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="split-pay"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="split-waiting"]').text()).toContain(
      '1 из 2',
    );
  });

  it('последняя доля и вердикт: QR-билеты мест доли', async () => {
    const { booking, created } = createSplittable();
    // вердикт «воркера» детерминированно успешен (спай — после создания
    // долей: постоянный random склеил бы коды-приглашения)
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    demoEngine.payShare(created.shares[1]!.code);
    const wrapper = await mountSplit(created.shares[0]!.code);

    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await vi.advanceTimersByTimeAsync(3000);
    await flushPromises();
    randomSpy.mockRestore();

    const tickets = wrapper.findAll('[data-testid="split-tickets"] li');
    expect(tickets).toHaveLength(1);
    expect(wrapper.text()).toContain(booking.seats[0]!);
    // QR — svg с матрицей билета
    expect(wrapper.find('[data-testid="split-tickets"] svg').exists()).toBe(true);
  });

  it('окно истекло: оплаченная доля разворачивается, деньги вернулись', async () => {
    const { created } = createSplittable();
    demoEngine.payShare(created.shares[0]!.code);
    const wrapper = await mountSplit(created.shares[0]!.code);

    await vi.advanceTimersByTimeAsync(DEMO_PAYMENT_TIMEOUT_MS + 1000);
    await flushPromises();

    expect(wrapper.find('[data-testid="split-reversed"]').text()).toContain(
      'деньги вернулись',
    );
  });

  it('незнакомый код — честное «не найдена»', async () => {
    const wrapper = await mountSplit('ZZZZZZ');
    expect(wrapper.text()).toContain('Доля не найдена');
  });

  it('вердикт FAILED: деньги вернулись плательщикам', async () => {
    const { created } = createSplittable();
    // подмена случайности — только на вердикт «воркера»: при создании
    // долей постоянный random склеил бы коды-приглашения
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    demoEngine.payShare(created.shares[1]!.code);
    const wrapper = await mountSplit(created.shares[0]!.code);

    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await vi.advanceTimersByTimeAsync(3000);
    await flushPromises();
    randomSpy.mockRestore();

    expect(wrapper.text()).toContain('деньги возвращены');
  });

  it('гонка: долю оплатили между превью и кликом — подсказка и свежий статус', async () => {
    const { created } = createSplittable();
    const wrapper = await mountSplit(created.shares[0]!.code);

    // параллельное окно оплатило эту же долю — наш клик получит 409
    demoEngine.payShare(created.shares[0]!.code);
    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="split-pay-error"]').text()).toContain(
      'Эта доля уже оплачена',
    );
    // превью перечитано — страница уже в состоянии «ждём остальных»
    expect(wrapper.find('[data-testid="split-waiting"]').exists()).toBe(true);
  });

  it('live-режим: превью из api, SSE-кадр по брони перечитывает прогресс', async () => {
    const { booking, created } = createSplittable();
    const base: SharePreview = demoEngine.sharePreview(created.shares[0]!.code);
    let paid = 0;
    const previewSpy = vi
      .spyOn(api, 'sharePreview')
      .mockImplementation(async () => ({
        ...base,
        status: paid > 0 ? 'PAID' : 'WAITING',
        progress: { paid, total: 2 },
      }));
    vi.spyOn(api, 'payShare').mockImplementation(async () => {
      paid += 1;
      return { ...base, status: 'PAID', progress: { paid, total: 2 } };
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    useAppStore().mode = 'live';

    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { render: () => null } },
        { path: '/split/:code', name: 'split-pay', component: SplitView },
      ],
    });
    await router.push(`/split/${created.shares[0]!.code}`);
    await router.isReady();
    const wrapper = mount(SplitView, { global: { plugins: [pinia, router] } });
    await flushPromises();

    expect(wrapper.find('[data-testid="split-pay"]').exists()).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);

    // SSE-кадр по нашей брони — страница перечитывает превью
    paid = 1;
    FakeEventSource.instances[0]!.dispatch('booking', {
      booking: { id: booking.id, status: 'PENDING_PAYMENT' },
      stats: {},
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="split-waiting"]').exists()).toBe(true);
    expect(previewSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('live-режим: сбой сети без 404 — честная ошибка загрузки', async () => {
    const { created } = createSplittable();
    const base: SharePreview = demoEngine.sharePreview(created.shares[0]!.code);
    vi.spyOn(api, 'sharePreview').mockRejectedValue(new Error('сеть'));
    vi.stubGlobal('EventSource', FakeEventSource);
    useAppStore().mode = 'live';
    void base;

    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { render: () => null } },
        { path: '/split/:code', name: 'split-pay', component: SplitView },
      ],
    });
    await router.push(`/split/${created.shares[0]!.code}`);
    await router.isReady();
    const wrapper = mount(SplitView, { global: { plugins: [pinia, router] } });
    await flushPromises();

    expect(wrapper.text()).toContain('сеть');
  });

  it('live-режим: не-API сбой оплаты — общий текст подсказки', async () => {
    const { created } = createSplittable();
    const base: SharePreview = demoEngine.sharePreview(created.shares[0]!.code);
    vi.spyOn(api, 'sharePreview').mockResolvedValue(base);
    vi.spyOn(api, 'payShare').mockRejectedValue(new Error('бой шлюза'));
    vi.stubGlobal('EventSource', FakeEventSource);
    useAppStore().mode = 'live';

    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { render: () => null } },
        { path: '/split/:code', name: 'split-pay', component: SplitView },
      ],
    });
    await router.push(`/split/${created.shares[0]!.code}`);
    await router.isReady();
    const wrapper = mount(SplitView, { global: { plugins: [pinia, router] } });
    await flushPromises();

    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="split-pay-error"]').text()).toContain(
      'Не удалось оплатить',
    );
  });

  it('live-режим: незнакомый код отказа и не-JSON тело — понятный текст', async () => {
    const { created } = createSplittable();
    const base: SharePreview = demoEngine.sharePreview(created.shares[0]!.code);
    const paySpy = vi.spyOn(api, 'payShare');
    vi.spyOn(api, 'sharePreview').mockResolvedValue(base);
    vi.stubGlobal('EventSource', FakeEventSource);
    useAppStore().mode = 'live';

    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { render: () => null } },
        { path: '/split/:code', name: 'split-pay', component: SplitView },
      ],
    });
    await router.push(`/split/${created.shares[0]!.code}`);
    await router.isReady();
    const wrapper = mount(SplitView, { global: { plugins: [pinia, router] } });
    await flushPromises();

    // незнакомый код отказа — показываем message из тела
    paySpy.mockRejectedValueOnce(
      new ApiError('HTTP 409', 409, JSON.stringify({ code: 'strange', message: 'Шлюз молчит' })),
    );
    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="split-pay-error"]').text()).toContain('Шлюз молчит');

    // тело не JSON — общий текст, кнопка остаётся живой
    paySpy.mockRejectedValueOnce(new ApiError('HTTP 500', 500, 'not json'));
    await wrapper.find('[data-testid="split-pay"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="split-pay-error"]').text()).toContain('Не удалось оплатить');
    expect(wrapper.find('[data-testid="split-pay"]').exists()).toBe(true);
  });
});
