<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import StatusBadge from '@/entities/booking/ui/StatusBadge.vue';
import { useAppStore } from '@/shared/api/app-mode';
import { useBookingsStore } from '@/entities/booking/model/store';
import ReminderBanner from '@/entities/reminder/ui/ReminderBanner.vue';
import { useReminderStore } from '@/entities/reminder/model/store';
import { useWaitlistStore } from '@/entities/waitlist/model/store';
import RefundPanel from '@/features/refund/ui/RefundPanel.vue';
import TransferPanel from '@/features/transfer/ui/TransferPanel.vue';
import ReseatPanel from '@/features/reseat/ui/ReseatPanel.vue';
import ExtendPanel from '@/features/extend/ui/ExtendPanel.vue';
import {
  DEFAULT_TRANSFER_MIN_HOURS_BEFORE,
  transferWindowOpen,
} from '@/shared/lib/transfer';
import {
  DEFAULT_RESEAT_MIN_HOURS_BEFORE,
  reseatWindowOpen,
} from '@/shared/lib/reseat';
import {
  DEFAULT_EXTEND_MIN_HOURS_BEFORE,
  extendWindowOpen,
} from '@/shared/lib/extend';
import type { Booking } from '@/shared/api/types';
import {
  formatPrice,
  formatSeats,
  formatSession,
  timeAgo,
} from '@/shared/lib/format';

const store = useBookingsStore();
const waitlist = useWaitlistStore();
const reminder = useReminderStore();
const app = useAppStore();
const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  store.startListening();
  // демо-гость: его лист ожидания живёт здесь (в live — в «Моих билетах»)
  if (app.mode === 'demo') {
    waitlist.startListening();
    void waitlist.refresh();
    // и его напоминания «скоро сеанс» — письма движка, как SSE в live
    reminder.startListening();
  }
  tick = setInterval(() => (now.value = Date.now()), 1000);
});

onUnmounted(() => {
  store.stopListening();
  if (app.mode === 'demo') {
    waitlist.stopListening();
    reminder.stopListening();
  }
  if (tick) clearInterval(tick);
});

const updatedAgo = computed(() => timeAgo(store.lastUpdated));

const liveHint = computed(() =>
  app.mode === 'live'
    ? 'Статусы приходят мгновенно — Server-Sent Events, без опроса'
    : 'Статусы приходят мгновенно — локальная симуляция воркера',
);

function isCancelling(id: string): boolean {
  return store.cancelling.includes(id);
}

// ── Сдача мест (этап 42): панель RefundPanel, общая с кабинетом ─────

/** бронь с открытой панелью сдачи (null — панель закрыта) */
const refundPanelId = ref<string | null>(null);

/** сдача доступна подтверждённой брони, у которой есть что остать */
function refundable(booking: { status: string; seats: string[] }): boolean {
  return booking.status === 'CONFIRMED' && booking.seats.length > 1;
}

function isRefunding(id: string): boolean {
  return store.refunding.includes(id);
}

function toggleRefundPanel(id: string): void {
  refundPanelId.value = refundPanelId.value === id ? null : id;
}

// ── Перенос брони (этап 43): панель TransferPanel, общая с кабинетом ─

/** бронь с открытой панелью переноса (null — панель закрыта) */
const transferPanelId = ref<string | null>(null);

/** перенос доступен подтверждённой не-сплит брони в открытом окне правил */
function transferable(booking: Booking): boolean {
  return (
    booking.status === 'CONFIRMED' &&
    !booking.isSplit &&
    transferWindowOpen(booking.sessionAt, new Date(), DEFAULT_TRANSFER_MIN_HOURS_BEFORE)
  );
}

function isTransferring(id: string): boolean {
  return store.transferring.includes(id);
}

function toggleTransferPanel(id: string): void {
  transferPanelId.value = transferPanelId.value === id ? null : id;
}

// ── Пересадка (этап 45): панель ReseatPanel, общая с кабинетом ──────

/** бронь с открытой панелью пересадки (null — панель закрыта) */
const reseatPanelId = ref<string | null>(null);

/** пересадка доступна подтверждённой не-сплит брони в открытом окне правил */
function reseatable(booking: Booking): boolean {
  return (
    booking.status === 'CONFIRMED' &&
    !booking.isSplit &&
    reseatWindowOpen(booking.sessionAt, new Date(), DEFAULT_RESEAT_MIN_HOURS_BEFORE)
  );
}

function isReseating(id: string): boolean {
  return store.reseating.includes(id);
}

function toggleReseatPanel(id: string): void {
  reseatPanelId.value = reseatPanelId.value === id ? null : id;
}

// ── Дополнение (этап 47): панель ExtendPanel, общая с кабинетом ─────

/** бронь с открытой панелью дополнения (null — панель закрыта) */
const extendPanelId = ref<string | null>(null);

/** дополнение доступно подтвержденной не-сплит брони в открытом окне правил */
function extendable(booking: Booking): boolean {
  return (
    booking.status === 'CONFIRMED' &&
    !booking.isSplit &&
    extendWindowOpen(booking.sessionAt, new Date(), DEFAULT_EXTEND_MIN_HOURS_BEFORE)
  );
}

function isExtending(id: string): boolean {
  return store.extending.includes(id);
}

function toggleExtendPanel(id: string): void {
  extendPanelId.value = extendPanelId.value === id ? null : id;
}
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <h1 class="page-title">Мои брони</h1>
        <p class="page-sub">{{ liveHint }}</p>
      </div>
      <span class="chip">обновлено: {{ updatedAgo }}</span>
    </div>

    <div class="stat-row">
      <div class="stat stat--pending_payment">
        <span class="stat__num">{{ store.stats.PENDING_PAYMENT }}</span>
        <span class="stat__label">ждут оплаты</span>
      </div>
      <div class="stat stat--pending">
        <span class="stat__num">{{ store.stats.PENDING }}</span>
        <span class="stat__label">оплата проводится</span>
      </div>
      <div class="stat stat--confirmed">
        <span class="stat__num">{{ store.stats.CONFIRMED }}</span>
        <span class="stat__label">подтверждено</span>
      </div>
      <div class="stat stat--failed">
        <span class="stat__num">{{ store.stats.FAILED }}</span>
        <span class="stat__label">отказов</span>
      </div>
      <div class="stat stat--expired">
        <span class="stat__num">{{ store.stats.EXPIRED }}</span>
        <span class="stat__label">истекло</span>
      </div>
      <div class="stat stat--cancelling">
        <span class="stat__num">{{ store.stats.CANCELLING }}</span>
        <span class="stat__label">возвраты</span>
      </div>
      <div class="stat stat--cancelled">
        <span class="stat__num">{{ store.stats.CANCELLED }}</span>
        <span class="stat__label">отменено</span>
      </div>
    </div>

    <p v-if="store.error" class="hint hint--error">{{ store.error }}</p>

    <!-- демо-гость: лист ожидания показываем здесь, своего кабинета нет -->
    <div v-if="app.mode === 'demo' && waitlist.lastNotified" class="waitlist-banner" role="status">
      <span class="waitlist-banner__icon" aria-hidden="true">🔔</span>
      <p class="waitlist-banner__text">
        Место освободилось:
        <strong>{{ waitlist.lastNotified.movieTitle }}</strong>,
        {{ waitlist.lastNotified.hall }},
        {{ formatSession(waitlist.lastNotified.sessionAt) }} — успей забронировать!
      </p>
      <RouterLink
        class="btn btn--sm"
        :to="{ path: '/', query: { movie: waitlist.lastNotified.movieId } }"
        @click="waitlist.dismissNotified()"
      >
        Выбрать места
      </RouterLink>
    </div>

    <!-- демо-зеркало письма «скоро сеанс» (в live живёт в «Моих билетах») -->
    <ReminderBanner
      v-if="app.mode === 'demo' && reminder.lastReminded"
      :event="reminder.lastReminded"
      @dismiss="reminder.dismissReminded()"
    />

    <div v-if="app.mode === 'demo' && waitlist.entries.length" class="waitlist-strip">
      <span class="page-sub">Лист ожидания (демо):</span>
      <span
        v-for="entry in waitlist.entries"
        :key="entry.id"
        class="chip"
      >
        {{ entry.movieTitle }} ·
        <template v-if="entry.status === 'WAITING'">
          в очереди<template v-if="entry.position">, {{ entry.position }}-й</template>
        </template>
        <template v-else>место освобождалось!</template>
      </span>
    </div>

    <div v-if="store.bookings.length" class="booking-list">
      <TransitionGroup name="list">
        <article
          v-for="booking in store.bookings"
          :key="booking.id"
          class="booking-row"
        >
          <div
            class="booking-row__poster"
            :style="{
              background: `linear-gradient(140deg, hsl(${booking.movieHue} 70% 50%), hsl(${booking.movieHue + 55} 60% 28%))`,
            }"
          >
            {{ booking.movieGenreIcon }}
          </div>

          <div class="booking-row__main">
            <h3 class="booking-row__title">{{ booking.movieTitle }}</h3>
            <p class="booking-row__meta">
              {{ booking.customerName }} · {{ booking.hall }},
              {{ formatSession(booking.sessionAt) }} · места
              {{ formatSeats(booking.seats) }} · {{ formatPrice(booking.totalRub) }}
            </p>
            <p
              v-if="booking.message"
              class="booking-row__message"
              :class="{ 'booking-row__message--failed': booking.status === 'FAILED' }"
            >
              {{ booking.message }}
              <span v-if="booking.processedBy" class="booking-row__worker">
                · {{ booking.processedBy }}
              </span>
            </p>
          </div>

          <div class="booking-row__side">
            <RouterLink
              v-if="booking.status === 'CONFIRMED'"
              class="btn btn--sm"
              :to="`/ticket/${booking.id}`"
            >
              QR-билеты
            </RouterLink>
            <button
              v-if="refundable(booking)"
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="isRefunding(booking.id)"
              @click="toggleRefundPanel(booking.id)"
            >
              {{ refundPanelId === booking.id ? 'Закрыть' : 'Сдать места' }}
            </button>
            <button
              v-if="transferable(booking)"
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="isTransferring(booking.id)"
              @click="toggleTransferPanel(booking.id)"
            >
              {{ transferPanelId === booking.id ? 'Закрыть' : 'Перенести' }}
            </button>
            <button
              v-if="reseatable(booking)"
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="isReseating(booking.id)"
              @click="toggleReseatPanel(booking.id)"
            >
              {{ reseatPanelId === booking.id ? 'Закрыть' : 'Пересесть' }}
            </button>
            <button
              v-if="extendable(booking)"
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="isExtending(booking.id)"
              @click="toggleExtendPanel(booking.id)"
            >
              {{ extendPanelId === booking.id ? 'Закрыть' : 'Дополнить' }}
            </button>
            <button
              v-if="booking.status === 'PENDING_PAYMENT' || booking.status === 'CONFIRMED'"
              class="btn btn--danger btn--sm"
              :disabled="isCancelling(booking.id)"
              @click="store.cancel(booking.id)"
            >
              {{ isCancelling(booking.id) ? '…' : 'Отменить' }}
            </button>
            <StatusBadge :status="booking.status" />
          </div>

          <!-- панель сдачи: выбор мест, превью возврата, история -->
          <RefundPanel
            v-if="refundPanelId === booking.id"
            :booking="booking"
            @done="refundPanelId = null"
          />

          <!-- панель переноса: выбор сеанса, превью дельты, история -->
          <TransferPanel
            v-if="transferPanelId === booking.id"
            :booking="booking"
            @done="transferPanelId = null"
          />

          <!-- панель пересадки: карта зала своего сеанса, история -->
          <ReseatPanel
            v-if="reseatPanelId === booking.id"
            :booking="booking"
            @done="reseatPanelId = null"
          />

          <!-- панель дополнения: карта зала, превью доплаты, история -->
          <ExtendPanel
            v-if="extendPanelId === booking.id"
            :booking="booking"
            @done="extendPanelId = null"
          />
        </article>
      </TransitionGroup>
    </div>

    <div v-else-if="!store.error" class="empty">
      <p class="empty__icon">🍿</p>
      <p>Броней пока нет.</p>
      <RouterLink to="/" class="btn">Выбрать фильм</RouterLink>
    </div>
  </section>
</template>

<style scoped>
/* панель сдачи мест (RefundPanel) переносится на новую строку поверх
   флекс-ряда брони: в глобальных стилях ряд без переноса */
.booking-row {
  flex-wrap: wrap;
}

.waitlist-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  margin: 0 0 14px;
  padding: 12px 16px;
  border: 1px solid hsl(190 80% 50% / 0.45);
  border-radius: 12px;
  background: hsl(190 80% 50% / 0.12);
}

.waitlist-banner__icon {
  font-size: 1.2rem;
}

.waitlist-banner__text {
  margin: 0;
  flex: 1 1 260px;
  line-height: 1.45;
}

.waitlist-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0 0 16px;
}
</style>
