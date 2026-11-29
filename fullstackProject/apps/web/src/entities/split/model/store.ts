import { defineStore } from 'pinia';
import { api } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import type {
  BookingShare,
  CreateSharesPayload,
  SharePreview,
  SplitCreated,
  Ticket,
} from '@/shared/api/types';
import { useAppStore } from '@/shared/api/app-mode';

/**
 * Доли «Скинулись» (этап 41): панель владельца на экране оплаты
 * (список/создание) и публичные операции по коду-приглашению
 * (превью/оплата/билеты) — страница плательщика живёт гостем.
 */
export const useSplitStore = defineStore('split', {
  state: () => ({
    /** доли текущей брони экрана оплаты */
    shares: [] as BookingShare[],
    loading: false,
    error: null as string | null,
    creating: false,
  }),
  getters: {
    /** прогресс оплаты долей — «Оплачено N из M» */
    progress(state): { paid: number; total: number; allPaid: boolean } {
      const paid = state.shares.filter((s) => s.status === 'PAID').length;
      const total = state.shares.length;
      return { paid, total, allPaid: total > 0 && paid === total };
    },
  },
  actions: {
    /** панель владельца: доли брони (пустой список — бронь ещё не делили) */
    async refresh(bookingId: string): Promise<void> {
      const app = useAppStore();
      this.loading = true;
      try {
        this.shares =
          app.mode === 'demo'
            ? demoEngine.listShares(bookingId)
            : await api.bookingShares(bookingId);
        this.error = null;
      } catch (err) {
        this.error = err instanceof Error ? err.message : 'Ошибка загрузки';
      } finally {
        this.loading = false;
      }
    },

    /** поделить бронь: коды-приглашения появляются в ответе и в панели */
    async create(
      bookingId: string,
      payload: CreateSharesPayload,
    ): Promise<SplitCreated> {
      const app = useAppStore();
      this.creating = true;
      try {
        const created =
          app.mode === 'demo'
            ? demoEngine.createShares(bookingId, payload)
            : await api.createShares(bookingId, payload);
        this.shares = created.shares;
        this.error = null;
        return created;
      } finally {
        this.creating = false;
      }
    },

    /** публичное превью доли по коду — страница плательщика */
    async preview(code: string): Promise<SharePreview> {
      const app = useAppStore();
      return app.mode === 'demo'
        ? demoEngine.sharePreview(code)
        : api.sharePreview(code);
    },

    /** оплата доли гостем по коду: последняя запускает проведение.
     *  Оплаченная доля обновляется в панели, если она там показана */
    async payByCode(code: string): Promise<SharePreview> {
      const app = useAppStore();
      const preview =
        app.mode === 'demo' ? demoEngine.payShare(code) : await api.payShare(code);
      const idx = this.shares.findIndex((s) => s.code === code);
      if (idx !== -1) {
        this.shares.splice(idx, 1, {
          ...this.shares[idx]!,
          status: preview.status,
          paidAt: preview.paidAt,
        });
      }
      return preview;
    },

    /** билеты мест доли: QR плательщика после подтверждения брони */
    async ticketsByCode(code: string): Promise<Ticket[]> {
      const app = useAppStore();
      return app.mode === 'demo'
        ? demoEngine.shareTickets(code)
        : api.shareTickets(code);
    },
  },
});
