<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import { useAppStore } from '@/shared/api/app-mode';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useMoviesStore } from '@/entities/movie/model/movies.store';
import type {
  Booking,
  BookingTransfer,
  BookingTransferStatus,
  MovieSession,
} from '@/shared/api/types';
import {
  DEFAULT_TRANSFER_MIN_HOURS_BEFORE,
  planSeatTransfer,
  type SeatTransferPlan,
} from '@/shared/lib/transfer';
import {
  formatDayShort,
  formatPrice,
  formatSeats,
  formatTime,
} from '@/shared/lib/format';

/**
 * Панель переноса брони (этап 43): выбор целевого сеанса того же фильма,
 * превью дельты (зеркало planSeatTransfer), подтверждение и история
 * переносов. Общий для кабинета «Мои билеты» (live) и демо-табло
 * «Бронирования»: в демо кабинет недоступен — перенос живёт там же,
 * где отмена и сдача. Цену и занятость кандидатам панели дают витрины
 * Тарификатора и живой карты; финальную раскладку кладёт API в строку
 * переноса — с уровнем «Киномана» владельца, превью может отличаться
 * на перк, чек подтверждает история.
 */
const props = defineProps<{ booking: Booking }>();
const emit = defineEmits<{ done: [] }>();

const store = useBookingsStore();
const movies = useMoviesStore();
const app = useAppStore();

/** расписание фильма брони (сеансы откуда/куда) */
const sessions = ref<MovieSession[]>([]);
/** витринная цена места по сеансам-кандидатам */
const prices = ref<Record<string, number>>({});
/** места брони, занятые на сеансе другими зрителями */
const takenSeats = ref<Record<string, string[]>>({});
const loading = ref(true);
const selectedId = ref<string | null>(null);

/** человекочитаемые статусы строк истории переносов */
const STATUS_LABELS: Record<BookingTransferStatus, string> = {
  PENDING: 'ждёт вердикта',
  SETTLED: 'перенесено',
  FAILED: 'не перенеслось',
};

onMounted(() => {
  // история грузится при открытии панели (компонент создан = панель открыта)
  void store.loadTransfers(props.booking.id);
  void loadSessions();
});

/** расписание фильма + витрины цены и занятости по будущим сеансам */
async function loadSessions(): Promise<void> {
  try {
    let list: MovieSession[] | undefined;
    let basePrice = 0;
    if (app.mode === 'demo') {
      const movie = demoEngine
        .movies()
        .data.find((m) => m.id === props.booking.movieId);
      list = movie?.sessions;
      basePrice = movie?.priceRub ?? 0;
    } else {
      if (!movies.movies.length) await movies.load();
      const movie = movies.movies.find((m) => m.id === props.booking.movieId);
      list = movie?.sessions;
      basePrice = movie?.priceRub ?? 0;
    }
    sessions.value = list ?? [];
    prices.value = { [props.booking.sessionId]: basePrice };
    takenSeats.value = {};

    // будущие сеансы того же фильма, кроме текущего: по каждому — квот
    // Тарификатора и живая карта; в live витрины не обязаны отвечать —
    // деградируем к базовой цене и «не проверено» (гвард решит на API)
    const upcoming = sessions.value.filter(
      (s) => s.id !== props.booking.sessionId && Date.parse(s.startsAt) > Date.now(),
    );
    const [quotes, maps] = await Promise.all([
      Promise.all(
        upcoming.map((s) =>
          app.mode === 'demo'
            ? Promise.resolve(demoEngine.quote(s.id))
            : api.sessionQuote(s.id).catch(() => null),
        ),
      ),
      Promise.all(
        upcoming.map((s) =>
          app.mode === 'demo'
            ? Promise.resolve(demoEngine.seatMap(s.id))
            : api.seatMap(s.id).catch(() => null),
        ),
      ),
    ]);
    upcoming.forEach((s, i) => {
      const quote = quotes[i];
      if (quote) prices.value = { ...prices.value, [s.id]: quote.priceRub };
      const map = maps[i];
      if (map) {
        const occupied = new Set(map.occupied);
        takenSeats.value = {
          ...takenSeats.value,
          [s.id]: props.booking.seats.filter((seat) => occupied.has(seat)),
        };
      }
    });
  } finally {
    loading.value = false;
  }
}

/** кандидаты: будущие сеансы того же фильма, свежими по времени */
const candidates = computed(() =>
  sessions.value
    .filter(
      (s) => s.id !== props.booking.sessionId && Date.parse(s.startsAt) > Date.now(),
    )
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
    .map((s) => ({
      session: s,
      priceRub: prices.value[s.id] ?? 0,
      taken: takenSeats.value[s.id] ?? [],
    })),
);

/** превью дельты — зеркало planSeatTransfer; пусто, пока сеанс не выбран */
const preview = computed<SeatTransferPlan | null>(() => {
  const candidate = candidates.value.find(
    (c) => c.session.id === selectedId.value,
  );
  if (!candidate || candidate.taken.length > 0 || candidate.priceRub <= 0) {
    return null;
  }
  try {
    return planSeatTransfer(
      {
        sessionId: props.booking.sessionId,
        movieId: props.booking.movieId,
        sessionAt: props.booking.sessionAt,
        seats: props.booking.seats,
        totalRub: props.booking.totalRub,
        bonusSpent: props.booking.bonusSpent ?? 0,
        giftSpent: props.booking.giftSpent ?? 0,
      },
      {
        sessionId: candidate.session.id,
        movieId: props.booking.movieId,
        sessionAt: candidate.session.startsAt,
        pricePerSeatRub: candidate.priceRub,
      },
      new Date(),
      DEFAULT_TRANSFER_MIN_HOURS_BEFORE,
    );
  } catch {
    return null;
  }
});

/** превью одной строкой: доплата / возврат по источникам / без денег */
const previewText = computed<string | null>(() => {
  const plan = preview.value;
  if (!plan) return null;
  if (plan.payRub > 0) {
    return `Доплата ${formatPrice(plan.payRub)} картой — места переносятся на выбранный сеанс`;
  }
  if (plan.moneyBackRub > 0) {
    const parts = [formatPrice(plan.moneyBackRub)];
    if (plan.bonusBackRub > 0) parts.push(`+ ${plan.bonusBackRub} бонусов`);
    if (plan.giftBackRub > 0) {
      parts.push(`+ ${formatPrice(plan.giftBackRub)} на гифт-карту`);
    }
    return `Вернём ${parts.join(' ')} — места переносятся на выбранный сеанс`;
  }
  return 'Цены сеансов равны — перенос без денег';
});

/** маршрут строки истории: «сегодня 19:00 → завтра 12:00» */
const sessionsById = computed(() =>
  new Map(sessions.value.map((s) => [s.id, s])),
);

function routeOf(row: BookingTransfer): string {
  const from = sessionsById.value.get(row.fromSessionId);
  const to = sessionsById.value.get(row.toSessionId);
  const label = (s?: MovieSession) =>
    s ? `${formatDayShort(s.startsAt)} ${formatTime(s.startsAt)}` : '—';
  return `${label(from)} → ${label(to)}`;
}

/** дельта строки истории: «доплата 200 ₽» / «возврат 400 ₽» / «без денег» */
function deltaOf(row: BookingTransfer): string {
  if (row.deltaRub > 0) return `доплата ${formatPrice(row.deltaRub)}`;
  if (row.deltaRub < 0) return `возврат ${formatPrice(-row.deltaRub)}`;
  return 'без денег';
}

function isTransferring(): boolean {
  return store.transferring.includes(props.booking.id);
}

function pick(sessionId: string): void {
  selectedId.value = selectedId.value === sessionId ? null : sessionId;
}

async function confirm(): Promise<void> {
  if (!selectedId.value || isTransferring()) return;
  await store.transferSession(props.booking.id, selectedId.value);
  selectedId.value = null;
  emit('done');
}
</script>

<template>
  <div class="transfer-panel">
    <p class="transfer-panel__title">
      Перенести на другой сеанс — места сохраняются, цена пересчитается
    </p>

    <p v-if="loading" class="transfer-panel__hint">Смотрим расписание…</p>
    <div v-else-if="candidates.length" class="transfer-panel__sessions">
      <button
        v-for="c in candidates"
        :key="c.session.id"
        type="button"
        class="transfer-panel__session"
        :class="{ 'transfer-panel__session--picked': selectedId === c.session.id }"
        :disabled="c.taken.length > 0"
        @click="pick(c.session.id)"
      >
        <span class="transfer-panel__when">
          {{ formatDayShort(c.session.startsAt) }}
          {{ formatTime(c.session.startsAt) }}
        </span>
        <span class="transfer-panel__hall">{{ c.session.hall }}</span>
        <span v-if="c.taken.length > 0" class="transfer-panel__taken">
          места заняты
        </span>
        <span v-else-if="c.priceRub > 0" class="transfer-panel__price">
          {{ formatPrice(c.priceRub) }}/место
        </span>
      </button>
    </div>
    <p v-else class="transfer-panel__hint">
      Будущих сеансов этого фильма нет — переносить некуда.
    </p>

    <p v-if="previewText" class="transfer-panel__preview">{{ previewText }}</p>
    <button
      class="btn btn--sm"
      type="button"
      :disabled="!preview || isTransferring()"
      @click="confirm"
    >
      {{ isTransferring() ? '…' : 'Перенести' }}
    </button>

    <ul v-if="store.transfers[booking.id]?.length" class="transfer-panel__history">
      <li
        v-for="row in store.transfers[booking.id]"
        :key="row.id"
        class="transfer-panel__row"
      >
        <span class="transfer-panel__route">
          {{ routeOf(row) }} · места {{ formatSeats(row.seats) }} · {{ deltaOf(row) }}
        </span>
        <span
          class="transfer-panel__status"
          :class="`transfer-panel__status--${row.status}`"
        >
          {{ STATUS_LABELS[row.status] }}
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.transfer-panel {
  flex-basis: 100%;
  margin-top: 10px;
  padding: 12px 14px;
  border: 1px dashed var(--chip-overlay, rgba(148, 163, 184, 0.35));
  border-radius: 10px;
}

.transfer-panel__title {
  margin: 0 0 10px;
  font-size: 0.88rem;
  color: var(--text-muted, #9aa4b2);
}

.transfer-panel__hint {
  margin: 0 0 10px;
  font-size: 0.85rem;
  color: var(--text-muted, #9aa4b2);
}

.transfer-panel__sessions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.transfer-panel__session {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: transparent;
  color: var(--text, inherit);
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
}

.transfer-panel__session:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.transfer-panel__session--picked {
  border-color: var(--cyan);
}

.transfer-panel__session--picked .transfer-panel__when {
  color: var(--cyan);
}

.transfer-panel__when {
  font-weight: 600;
}

.transfer-panel__hall {
  color: var(--text-muted, #9aa4b2);
}

.transfer-panel__taken {
  color: var(--danger, hsl(0 70% 60%));
}

.transfer-panel__price {
  color: var(--text-muted, #9aa4b2);
  font-variant-numeric: tabular-nums;
}

.transfer-panel__preview {
  margin: 0 0 10px;
  font-size: 0.85rem;
  color: var(--text-muted, #9aa4b2);
}

.transfer-panel__history {
  list-style: none;
  margin: 12px 0 0;
  padding: 10px 0 0;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.transfer-panel__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 0.85rem;
}

.transfer-panel__route {
  color: var(--text-muted, #9aa4b2);
}

.transfer-panel__status--SETTLED {
  color: var(--cyan);
}

.transfer-panel__status--FAILED {
  color: var(--danger, hsl(0 70% 60%));
}

.transfer-panel__status--PENDING {
  color: var(--text-muted, #9aa4b2);
}
</style>
