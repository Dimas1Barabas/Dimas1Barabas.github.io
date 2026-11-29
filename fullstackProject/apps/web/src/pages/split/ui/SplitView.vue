<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import QrCode from '@/shared/ui/QrCode.vue';
import { ApiError } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import { useAppStore } from '@/shared/api/app-mode';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useSplitStore } from '@/entities/split/model/store';
import {
  formatCountdown,
  formatPrice,
  formatSeats,
  formatSession,
} from '@/shared/lib/format';
import { ticketQrOf } from '@/shared/lib/ticket';
import type { SharePreview, Ticket } from '@/shared/api/types';

/**
 * Страница плательщика доли «Скинулись» (этап 41): публична — код из
 * ссылки и есть полномочие, регистрация не нужна. Гость видит контекст
 * брони и свою сумму, платит одним кликом и ждёт остальных: прогресс
 * обновляется кадрами SSE (live) или движком (демо), вердикт превращает
 * страницу в QR-билеты его мест.
 */
const route = useRoute();
const app = useAppStore();
const split = useSplitStore();
const bookings = useBookingsStore();

const code = computed(() => String(route.params.code ?? ''));

const preview = ref<SharePreview | null>(null);
const tickets = ref<Ticket[]>([]);
const loading = ref(true);
const notFound = ref(false);
const error = ref<string | null>(null);
const paying = ref(false);
const payError = ref<string | null>(null);

const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;
let unsubscribeEngine: (() => void) | null = null;
let stopWatch: (() => void) | null = null;

async function refreshPreview(): Promise<void> {
  try {
    preview.value = await split.preview(code.value);
    error.value = null;
    if (
      preview.value.booking.status === 'CONFIRMED' &&
      tickets.value.length === 0
    ) {
      try {
        tickets.value = await split.ticketsByCode(code.value);
      } catch {
        // 409 — бронь ещё не в CONFIRMED по свежему чтению, QR придёт позже
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      notFound.value = true;
    } else {
      error.value = err instanceof Error ? err.message : 'Ошибка загрузки';
    }
  }
}

const PAY_HINTS: Record<string, string> = {
  shareAlreadyPaid: 'Эта доля уже оплачена',
  shareClosed: 'Окно оплаты этой доли уже закрыто',
  bookingNotPayable: 'Окно оплаты этой брони уже закрыто',
};

async function pay(): Promise<void> {
  if (!preview.value || paying.value) return;
  paying.value = true;
  payError.value = null;
  try {
    preview.value = await split.payByCode(code.value);
  } catch (err) {
    if (err instanceof ApiError) {
      try {
        const body = JSON.parse(err.body) as { code?: string; message?: string };
        payError.value =
          (body.code && PAY_HINTS[body.code]) ?? body.message ?? 'Не удалось оплатить';
      } catch {
        payError.value = 'Не удалось оплатить';
      }
      // статус мог измениться под нами — перечитываем превью
      await refreshPreview();
    } else {
      payError.value = 'Не удалось оплатить';
    }
  } finally {
    paying.value = false;
  }
}

onMounted(async () => {
  await refreshPreview();
  loading.value = false;
  tick = setInterval(() => (now.value = Date.now()), 1000);
  if (app.mode === 'demo') {
    unsubscribeEngine = demoEngine.onChange(() => void refreshPreview());
  } else {
    bookings.startListening();
    // SSE-кадр по нашей брони — перечитываем прогресс и статус
    stopWatch = watch(
      () =>
        bookings.bookings.find((b) => b.id === preview.value?.booking.id)
          ?.status,
      () => void refreshPreview(),
    );
  }
});

onUnmounted(() => {
  if (tick) clearInterval(tick);
  unsubscribeEngine?.();
  stopWatch?.();
  if (app.mode !== 'demo') bookings.stopListening();
});

const booking = computed(() => preview.value?.booking ?? null);

/** можно платить: доля ждёт и окно брони ещё открыто */
const payable = computed(
  () =>
    preview.value?.status === 'WAITING' &&
    booking.value?.status === 'PENDING_PAYMENT',
);

/** свою долю закрыл, бронь собирает остальных */
const waitingOthers = computed(
  () =>
    preview.value?.status === 'PAID' &&
    booking.value?.status === 'PENDING_PAYMENT',
);

const remainingMs = computed(() =>
  booking.value?.expiresAt
    ? Date.parse(booking.value.expiresAt) - now.value
    : 0,
);

const reversed = computed(() => {
  if (preview.value?.status === 'RELEASED') {
    return 'Окно оплаты истекло — деньги вернулись на карту';
  }
  if (preview.value?.status === 'REFUNDED') {
    return 'Бронь не состоялась — деньги возвращены плательщикам';
  }
  return null;
});

function qrOf(ticket: Ticket): string {
  return ticketQrOf(ticket);
}
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <h1 class="page-title">Доля брони</h1>
        <p class="page-sub">
          «Скинулись»: каждый платит свою часть — вместе дешевле и веселее
        </p>
      </div>
    </div>

    <div v-if="loading" class="empty">
      <p class="empty__icon">⏳</p>
      <p>Загружаем долю…</p>
    </div>

    <div v-else-if="notFound" class="empty">
      <p class="empty__icon">🤝</p>
      <p>Доля не найдена — проверьте ссылку-приглашение.</p>
      <RouterLink to="/" class="btn">В афишу</RouterLink>
    </div>

    <div v-else-if="error" class="empty">
      <p class="empty__icon">⚠️</p>
      <p>{{ error }}</p>
    </div>

    <div v-else-if="preview && booking" class="pay-card">
      <div class="booking-row">
        <div
          class="booking-row__poster"
          :style="{
            background: `linear-gradient(140deg, hsl(${booking.movieHue} 70% 50%), hsl(${booking.movieHue + 55} 60% 28%))`,
          }"
        >
          {{ booking.movieGenreIcon }}
        </div>
        <div class="booking-row__main">
          <h2 class="booking-row__title">{{ booking.movieTitle }}</h2>
          <p class="booking-row__meta">
            {{ booking.hall }}, {{ formatSession(booking.sessionAt) }}
          </p>
        </div>
      </div>

      <div class="pay-card__summary">
        <span>Ваша доля · {{ preview.payerName }}</span>
        <strong class="pay-card__total" data-testid="split-amount">
          {{ formatPrice(preview.amountRub) }}
        </strong>
      </div>
      <p class="page-sub" data-testid="split-seats">
        места {{ formatSeats(preview.seats) }} · вся бронь
        {{ formatPrice(booking.totalRub) }}
      </p>

      <!-- можно платить -->
      <template v-if="payable">
        <p class="pay-timer">
          оплата в течение {{ formatCountdown(remainingMs) }}
        </p>
        <div class="pay-actions">
          <button
            class="btn"
            :class="{ 'btn--loading': paying }"
            :disabled="paying"
            :aria-busy="paying"
            data-testid="split-pay"
            @click="pay"
          >
            <span v-if="paying" class="spinner"></span>
            {{ paying ? 'Платим…' : `Оплатить ${formatPrice(preview.amountRub)}` }}
          </button>
        </div>
      </template>

      <!-- ждём остальных -->
      <div v-else-if="waitingOthers" class="empty">
        <p class="empty__icon">🤝</p>
        <p data-testid="split-waiting">
          Вы оплатили свою долю — ждём остальных
          ({{ preview.progress.paid }} из {{ preview.progress.total }})
        </p>
        <p class="page-sub">
          Последний платёж запустит проведение, билеты появятся здесь же
        </p>
      </div>

      <!-- проведение -->
      <div v-else-if="booking.status === 'PENDING'" class="empty">
        <p class="empty__icon">💳</p>
        <p>Все доли закрыты — проводим платёж…</p>
      </div>

      <!-- вердикт: билеты мест доли -->
      <div v-else-if="booking.status === 'CONFIRMED'">
        <p class="empty__icon">✅</p>
        <p>Оплата прошла — вот ваши билеты:</p>
        <ul class="share-tickets" data-testid="split-tickets">
          <li v-for="t in tickets" :key="t.seat" class="share-ticket">
            <QrCode :value="qrOf(t)" :pixels="132" />
            <div class="share-ticket__meta">
              <span class="share-ticket__no">{{ t.ticketNo }}</span>
              <span class="share-ticket__seat">ряд/место {{ t.seat }}</span>
            </div>
          </li>
        </ul>
        <p class="page-sub">Покажите QR контролёру у входа в зал</p>
      </div>

      <!-- реверсы и закрытые окна -->
      <div v-else-if="reversed" class="empty">
        <p class="empty__icon">↩️</p>
        <p data-testid="split-reversed">{{ reversed }}</p>
        <RouterLink to="/" class="btn">Выбрать места заново</RouterLink>
      </div>

      <div v-else-if="booking.status === 'FAILED'" class="empty">
        <p class="empty__icon">✖</p>
        <p>Проведение не удалось — деньги вернулись плательщикам.</p>
        <p class="page-sub">Места снова в продаже</p>
        <RouterLink to="/" class="btn">В афишу</RouterLink>
      </div>

      <div v-else class="empty">
        <p class="empty__icon">⌛</p>
        <p>Окно оплаты этой брони закрыто.</p>
        <RouterLink to="/" class="btn">В афишу</RouterLink>
      </div>

      <!-- подсказка ошибки оплаты видна в любом состоянии (гонка 409) -->
      <p v-if="payError" class="hint hint--error" data-testid="split-pay-error">
        {{ payError }}
      </p>
    </div>
  </section>
</template>

<style scoped>
.share-tickets {
  list-style: none;
  margin: 1rem 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  justify-content: center;
}

.share-ticket {
  display: grid;
  gap: 0.5rem;
  justify-items: center;
  padding: 0.85rem;
  border-radius: 14px;
  background: #fff;
}

.share-ticket__meta {
  display: grid;
  gap: 0.15rem;
  text-align: center;
  color: #111;
}

.share-ticket__no {
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.share-ticket__seat {
  font-size: 0.85rem;
  color: #444;
}
</style>
