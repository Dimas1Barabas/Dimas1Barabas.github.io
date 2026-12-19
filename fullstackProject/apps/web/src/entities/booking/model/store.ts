import { defineStore } from 'pinia';
import { ApiError, api, apiUrl, storedUser } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import type {
  Booking,
  BookingRefund,
  BookingStats,
  BookingStreamPayload,
  BookingTransfer,
  BookingReseat,
  BookingExtend,
  CheckoutPayload,
  CreateBookingPayload,
} from '@/shared/api/types';
import { useAppStore } from '@/shared/api/app-mode';

/** сообщение из тела 409/400-ответа API об отмене */
function cancelErrorMessage(err: ApiError): string {
  try {
    const body = JSON.parse(err.body) as { message?: string };
    if (body.message) return String(body.message);
  } catch {
    // тело не JSON — покажем общий текст
  }
  return 'Не удалось отменить бронь';
}

export const useBookingsStore = defineStore('bookings', {
  state: () => ({
    bookings: [] as Booking[],
    /** личный кабинет: брони вошедшего пользователя (GET /bookings/my) */
    mine: [] as Booking[],
    mineError: null as string | null,
    stats: {
      PENDING_PAYMENT: 0,
      PENDING: 0,
      CONFIRMED: 0,
      FAILED: 0,
      EXPIRED: 0,
      CANCELLING: 0,
      CANCELLED: 0,
    } as BookingStats,
    lastUpdated: null as number | null,
    error: null as string | null,
    creating: false,
    /** id броней, по которым летит запрос отмены (кнопка «Отменить») */
    cancelling: [] as string[],
    /** id броней, по которым летит запрос оплаты (кнопка «Оплатить») */
    paying: [] as string[],
    /** id броней, по которым летит запрос сдачи мест (этап 42) */
    refunding: [] as string[],
    /** история сдач по bookingId — панель кабинета читает по требованию */
    refunds: {} as Record<string, BookingRefund[]>,
    /** id броней, по которым летит запрос переноса (этап 43) */
    transferring: [] as string[],
    /** история переносов по bookingId — панель читает по требованию */
    transfers: {} as Record<string, BookingTransfer[]>,
    /** id броней, по которым летит запрос пересадки (этап 45) */
    reseating: [] as string[],
    /** история пересадок по bookingId — панель читает по требованию */
    reseats: {} as Record<string, BookingReseat[]>,
    /** id броней, по которым летит запрос дополнения (этап 47) */
    extending: [] as string[],
    /** история дополнений по bookingId — панель читает по требованию */
    extends: {} as Record<string, BookingExtend[]>,
    /** живое SSE-соединение (live-режим) */
    source: null as EventSource | null,
    unsubscribe: null as (() => void) | null,
  }),
  actions: {
    async refresh(): Promise<void> {
      const app = useAppStore();
      if (app.mode === 'demo') {
        // копии строк движка: движок мутирует свои объекты на месте — вне
        // реактивности; свежие идентичности заставляют computed и рендеры
        // увидеть новый статус (как JSON по проводу в live-режиме)
        this.bookings = demoEngine.list().map((b) => ({ ...b }));
        this.stats = demoEngine.stats();
        this.lastUpdated = Date.now();
        return;
      }
      try {
        const [bookings, stats] = await Promise.all([
          api.bookings(),
          api.stats(),
        ]);
        this.bookings = bookings;
        this.stats = stats;
        this.lastUpdated = Date.now();
        this.error = null;
      } catch (err) {
        this.error = err instanceof Error ? err.message : 'Ошибка загрузки';
      }
    },

    async create(payload: CreateBookingPayload): Promise<Booking> {
      this.creating = true;
      const app = useAppStore();
      try {
        const booking =
          app.mode === 'demo'
            ? demoEngine.create(payload)
            : await api.createBooking(payload);
        await this.refresh();
        return booking;
      } finally {
        this.creating = false;
      }
    },

    /**
     * Мгновенный чекаут — новый поток оплаты за флагом checkout.new_flow:
     * бронь и оплата одним вызовом, статус ответа PENDING, вердикт воркера
     * прилетит по SSE. Ошибки — те же, что у create/pay (409 места/промо/
     * бонусы, 429 лимит): их разруливает вызывающий экран, как у create.
     */
    async checkout(payload: CheckoutPayload): Promise<Booking> {
      this.creating = true;
      const app = useAppStore();
      try {
        const booking =
          app.mode === 'demo'
            ? demoEngine.checkout(payload)
            : await api.checkoutBooking(payload);
        await this.refresh();
        return booking;
      } finally {
        this.creating = false;
      }
    },

    /**
     * Запуск саги отмены: статус → CANCELLING, воркер делает возврат.
     * 409 «не CONFIRMED» (двойной клик, гонка) показываем как ошибку списка.
     */
    async cancel(id: string): Promise<void> {
      const app = useAppStore();
      this.cancelling.push(id);
      try {
        if (app.mode === 'demo') {
          demoEngine.cancel(id);
        } else {
          await api.cancelBooking(id);
        }
        this.error = null;
      } catch (err) {
        this.error =
          err instanceof ApiError
            ? cancelErrorMessage(err)
            : 'Не удалось отменить бронь';
      } finally {
        this.cancelling = this.cancelling.filter((x) => x !== id);
      }
      await this.refresh();
    },

    /**
     * Оплата брони: PENDING_PAYMENT → PENDING, дальше вердикт прилетит по SSE.
     * 409 «уже не ждёт» (двойной клик, гонка с таймаутом) — как ошибка списка.
     * Возвращает обновлённую бронь (экрану оплаты нужен её статус).
     */
    async pay(
      id: string,
      promoCode?: string,
      useBonuses?: number,
      giftCode?: string,
    ): Promise<Booking> {
      const app = useAppStore();
      this.paying.push(id);
      try {
        const booking =
          app.mode === 'demo'
            ? demoEngine.pay(id, promoCode, useBonuses, giftCode)
            : await api.payBooking(id, promoCode, useBonuses, giftCode);
        this.error = null;
        return booking;
      } catch (err) {
        this.error =
          err instanceof ApiError
            ? cancelErrorMessage(err)
            : 'Не удалось оплатить бронь';
        throw err;
      } finally {
        this.paying = this.paying.filter((x) => x !== id);
      }
    },

    /**
     * Сдача части мест подтверждённой брони (этап 42): строка PENDING,
     * вердикт воркера прилетит по SSE — бронь худеет на месте. Причины
     * отказа показываем как у отмены (те же 409-тела).
     */
    async refundSeats(id: string, seats: string[]): Promise<void> {
      const app = useAppStore();
      this.refunding.push(id);
      try {
        if (app.mode === 'demo') {
          demoEngine.refundSeats(id, seats);
        } else {
          await api.refundSeats(id, seats);
        }
        this.error = null;
      } catch (err) {
        this.error =
          err instanceof ApiError
            ? cancelErrorMessage(err)
            : 'Не удалось сдать места';
      } finally {
        this.refunding = this.refunding.filter((x) => x !== id);
      }
      await this.refresh();
    },

    /** история сдач брони — панель кабинета загружает по требованию */
    async loadRefunds(id: string): Promise<void> {
      const app = useAppStore();
      const rows =
        app.mode === 'demo'
          ? demoEngine.refundHistory(id)
          : await api.bookingRefunds(id);
      this.refunds = { ...this.refunds, [id]: rows };
    },

    /**
     * Перенос брони на другой сеанс того же фильма (этап 43): строка
     * PENDING, вердикт воркера прилетит по SSE — бронь переедет на
     * месте (сеанс, зал, чек ± дельта). Причины отказа — как у отмены:
     * те же 400/409-тела с кодом.
     */
    async transferSession(id: string, sessionId: string): Promise<void> {
      const app = useAppStore();
      this.transferring.push(id);
      try {
        if (app.mode === 'demo') {
          demoEngine.transfer(id, sessionId);
        } else {
          await api.transferBooking(id, sessionId);
        }
        this.error = null;
      } catch (err) {
        this.error =
          err instanceof ApiError
            ? cancelErrorMessage(err)
            : 'Не удалось перенести бронь';
      } finally {
        this.transferring = this.transferring.filter((x) => x !== id);
      }
      await this.refresh();
    },

    /** история переносов брони — панель загружает по требованию */
    async loadTransfers(id: string): Promise<void> {
      const app = useAppStore();
      const rows =
        app.mode === 'demo'
          ? demoEngine.transferHistory(id)
          : await api.bookingTransfers(id);
      this.transfers = { ...this.transfers, [id]: rows };
    },

    /**
     * Пересадка в рамках сеанса (этап 45): строка PENDING, вердикт
     * воркера прилетит мгновенно (сага безденежная) — места сменятся
     * по SSE/движку. Причины отказа — те же тела с кодом, что у отмены.
     */
    async reseatSeats(id: string, seats: string[]): Promise<void> {
      const app = useAppStore();
      this.reseating.push(id);
      try {
        if (app.mode === 'demo') {
          demoEngine.reseat(id, seats);
        } else {
          await api.reseatBooking(id, seats);
        }
        this.error = null;
      } catch (err) {
        this.error =
          err instanceof ApiError
            ? cancelErrorMessage(err)
            : 'Не удалось пересесть';
      } finally {
        this.reseating = this.reseating.filter((x) => x !== id);
      }
      await this.refresh();
    },

    /** история пересадок брони — панель загружает по требованию */
    async loadReseats(id: string): Promise<void> {
      const app = useAppStore();
      const rows =
        app.mode === 'demo'
          ? demoEngine.reseatHistory(id)
          : await api.bookingReseats(id);
      this.reseats = { ...this.reseats, [id]: rows };
    },

    /**
     * Дополнение брони местами того же сеанса (этап 47): строка PENDING,
     * «банк» проводит доплату — вердикт прилетит по SSE/движку и добавит
     * места в состав. Причины отказа — те же тела с кодом, что у отмены.
     */
    async extendSeats(id: string, seats: string[]): Promise<void> {
      const app = useAppStore();
      this.extending.push(id);
      try {
        if (app.mode === 'demo') {
          demoEngine.extend(id, seats);
        } else {
          await api.extendBooking(id, seats);
        }
        this.error = null;
      } catch (err) {
        this.error =
          err instanceof ApiError
            ? cancelErrorMessage(err)
            : 'Не удалось дополнить бронь';
      } finally {
        this.extending = this.extending.filter((x) => x !== id);
      }
      await this.refresh();
    },

    /** история дополнений брони — панель загружает по требованию */
    async loadExtends(id: string): Promise<void> {
      const app = useAppStore();
      const rows =
        app.mode === 'demo'
          ? demoEngine.extendHistory(id)
          : await api.bookingExtends(id);
      this.extends = { ...this.extends, [id]: rows };
    },

    /**
     * Живые обновления без опроса: в live-режиме — SSE /bookings/stream
     * (браузер сам переподключается при обрыве, по onopen делаем resync),
     * в демо-режиме — подписка на локальный движок.
     */
    startListening(): void {
      this.stopListening();
      const app = useAppStore();
      if (app.mode === 'demo') {
        void this.refresh();
        this.unsubscribe = demoEngine.onChange(() => void this.refresh());
        return;
      }
      const source = new EventSource(apiUrl('/bookings/stream'));
      source.onopen = () => void this.refresh(); // catch-up после (пере)подключения
      source.addEventListener('booking', (event) => {
        // по проводам data идёт JSON-строкой — парсим в контракта события
        this.applyStreamEvent(
          JSON.parse((event as MessageEvent).data as string) as BookingStreamPayload,
        );
      });
      this.source = source;
    },

    stopListening(): void {
      if (this.source) {
        this.source.close();
        this.source = null;
      }
      if (this.unsubscribe) {
        this.unsubscribe();
        this.unsubscribe = null;
      }
    },

    /** событие SSE «booking»: upsert брони в списке + свежая статистика */
    applyStreamEvent(payload: BookingStreamPayload): void {
      const idx = this.bookings.findIndex((b) => b.id === payload.booking.id);
      if (idx === -1) {
        this.bookings.unshift(payload.booking);
      } else {
        this.bookings.splice(idx, 1, payload.booking);
      }
      // личный кабинет: своя бронь обновляется так же мгновенно;
      // владельца берём из localStorage, чтобы не тянуть auth-стор (цикл)
      const meId = storedUser()?.id;
      if (meId && payload.booking.userId === meId) {
        const mineIdx = this.mine.findIndex((b) => b.id === payload.booking.id);
        if (mineIdx === -1) {
          this.mine.unshift(payload.booking);
        } else {
          this.mine.splice(mineIdx, 1, payload.booking);
        }
      }
      this.stats = payload.stats;
      this.lastUpdated = Date.now();
      this.error = null;
    },

    /** личный кабинет: загрузить свои брони (только live + вошедший) */
    async refreshMine(): Promise<void> {
      try {
        this.mine = await api.myBookings();
        this.mineError = null;
      } catch (err) {
        this.mineError = err instanceof Error ? err.message : 'Ошибка загрузки';
      }
    },
  },
});
