<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import { useAppStore } from '@/shared/api/app-mode';
import { useBookingsStore } from '@/entities/booking/model/store';
import type {
  Booking,
  BookingReseat,
  BookingReseatStatus,
} from '@/shared/api/types';
import {
  DEFAULT_RESEAT_MIN_HOURS_BEFORE,
  planSeatReseat,
  type SeatReseatPlan,
} from '@/shared/lib/reseat';
import { formatSeats } from '@/shared/lib/format';

/**
 * Панель пересадки (этап 45): карта зала своего сеанса — свои места
 * подсвечены и кликабельны (можно оставить), чужие занятые заблокированы.
 * Выбрать нужно ровно столько мест, сколько держит бронь; превью —
 * зеркало planSeatReseat («без доплаты», какие места уйдут в продажу).
 * Общий для кабинета «Мои билеты» (live) и демо-табло «Бронирования»:
 * в демо кабинет недоступен — пересадка живёт там же, где отмена,
 * сдача и перенос. Вердикт безденежной саги приходит мгновенно —
 * строка брони меняет места по SSE/движку.
 */
const props = defineProps<{ booking: Booking }>();
const emit = defineEmits<{ done: [] }>();

const store = useBookingsStore();
const app = useAppStore();

/** карта зала сеанса брони */
const layout = ref<{ rows: number; seatsPerRow: number } | null>(null);
const occupiedByOthers = ref<string[]>([]);
const loading = ref(true);
const selected = ref<string[]>([]);

/** человекочитаемые статусы строк истории пересадок */
const STATUS_LABELS: Record<BookingReseatStatus, string> = {
  PENDING: 'ждёт вердикта',
  SETTLED: 'пересели',
  FAILED: 'не переселись',
};

onMounted(() => {
  // история грузится при открытии панели (компонент создан = панель открыта)
  void store.loadReseats(props.booking.id);
  void loadMap();
});

/** карта зала своего сеанса: занятость чужих — свои места кликабельны */
async function loadMap(): Promise<void> {
  try {
    const map =
      app.mode === 'demo'
        ? demoEngine.seatMap(props.booking.sessionId)
        : await api.seatMap(props.booking.sessionId).catch(() => null);
    if (map) {
      layout.value = map.layout;
      const mine = new Set(props.booking.seats);
      occupiedByOthers.value = map.occupied.filter((s) => !mine.has(s));
    }
  } finally {
    loading.value = false;
  }
}

/** сетка «ряд × место» для рендера */
const grid = computed(() => {
  const rows = layout.value?.rows ?? 8;
  const seatsPerRow = layout.value?.seatsPerRow ?? 10;
  return Array.from({ length: rows }, (_, r) => ({
    row: r + 1,
    seats: Array.from({ length: seatsPerRow }, (_, s) => s + 1),
  }));
});

const othersSet = computed(() => new Set(occupiedByOthers.value));
const mineSet = computed(() => new Set(props.booking.seats));
const selectedSet = computed(() => new Set(selected.value));
const max = computed(() => props.booking.seats.length);

function stateOf(row: number, num: number): 'taken' | 'mine' | 'selected' | 'free' {
  const code = `${row}-${num}`;
  if (othersSet.value.has(code)) return 'taken';
  if (selectedSet.value.has(code)) return 'selected';
  if (mineSet.value.has(code)) return 'mine';
  return 'free';
}

function toggle(row: number, num: number): void {
  const code = `${row}-${num}`;
  if (othersSet.value.has(code)) return;
  const next = new Set(selected.value);
  if (next.has(code)) next.delete(code);
  else if (next.size < max.value) next.add(code);
  else return;
  selected.value = [...next].sort(
    (a, b) =>
      Number(a.split('-')[0]) - Number(b.split('-')[0]) ||
      Number(a.split('-')[1]) - Number(b.split('-')[1]),
  );
}

/** превью пересадки — зеркало planSeatReseat; пусто, пока состав не собран */
const preview = computed<SeatReseatPlan | null>(() => {
  if (selected.value.length !== max.value) return null;
  try {
    return planSeatReseat(
      {
        sessionId: props.booking.sessionId,
        sessionAt: props.booking.sessionAt,
        seats: props.booking.seats,
      },
      { seats: selected.value },
      new Date(),
      DEFAULT_RESEAT_MIN_HOURS_BEFORE,
    );
  } catch {
    return null;
  }
});

/** превью одной строкой: без денег, но с честным списком освободившихся */
const previewText = computed<string | null>(() => {
  const plan = preview.value;
  if (!plan) return null;
  if (plan.releasedSeats.length === plan.fromSeats.length) {
    return 'Без доплаты — все места меняются, прежние уйдут в продажу';
  }
  return `Без доплаты — ${formatSeats(plan.releasedSeats)} уйдут в продажу`;
});

function isReseating(): boolean {
  return store.reseating.includes(props.booking.id);
}

async function confirm(): Promise<void> {
  if (!preview.value || isReseating()) return;
  await store.reseatSeats(props.booking.id, selected.value);
  selected.value = [];
  emit('done');
}

/** маршрут строки истории: «5-7, 5-8 → 5-8, 6-1» */
function routeOf(row: BookingReseat): string {
  return `${formatSeats(row.fromSeats)} → ${formatSeats(row.toSeats)}`;
}
</script>

<template>
  <div class="reseat-panel">
    <p class="reseat-panel__title">
      Пересесть в рамках сеанса — чек не меняется, доплаты нет
    </p>

    <p v-if="loading" class="reseat-panel__hint">Загружаем карту зала…</p>
    <template v-else-if="layout">
      <p class="reseat-panel__counter">
        Выбрано {{ selected.length }} из {{ max }} —
        {{ max - selected.length > 0 ? 'можно ещё' : 'готово к пересадке' }}
      </p>
      <div class="reseat-panel__hall" role="group" aria-label="Карта зала своего сеанса">
        <div class="reseat-panel__screen">экран</div>
        <div v-for="r in grid" :key="r.row" class="reseat-panel__row">
          <span class="reseat-panel__row-label">{{ r.row }}</span>
          <button
            v-for="num in r.seats"
            :key="num"
            type="button"
            class="reseat-panel__seat"
            :class="`reseat-panel__seat--${stateOf(r.row, num)}`"
            :disabled="stateOf(r.row, num) === 'taken'"
            :aria-label="`Ряд ${r.row}, место ${num}`"
            :title="`Ряд ${r.row}, место ${num}`"
            @click="toggle(r.row, num)"
          >
            {{ num }}
          </button>
        </div>
        <p class="reseat-panel__legend">
          <span><span class="reseat-panel__dot reseat-panel__dot--mine" /> ваши</span>
          <span><span class="reseat-panel__dot reseat-panel__dot--selected" /> выбор</span>
          <span><span class="reseat-panel__dot reseat-panel__dot--taken" /> занято</span>
        </p>
      </div>
    </template>
    <p v-else class="reseat-panel__hint">
      Карта зала недоступна — занятость проверит API при подтверждении.
    </p>

    <p v-if="previewText" class="reseat-panel__preview">{{ previewText }}</p>
    <button
      class="btn btn--sm"
      type="button"
      :disabled="!preview || isReseating()"
      @click="confirm"
    >
      {{ isReseating() ? '…' : 'Пересесть' }}
    </button>

    <ul v-if="store.reseats[booking.id]?.length" class="reseat-panel__history">
      <li
        v-for="row in store.reseats[booking.id]"
        :key="row.id"
        class="reseat-panel__row-line"
      >
        <span class="reseat-panel__route">
          {{ routeOf(row) }}
        </span>
        <span
          class="reseat-panel__status"
          :class="`reseat-panel__status--${row.status}`"
        >
          {{ STATUS_LABELS[row.status] }}
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.reseat-panel {
  flex-basis: 100%;
  margin-top: 10px;
  padding: 12px 14px;
  border: 1px dashed var(--chip-overlay, rgba(148, 163, 184, 0.35));
  border-radius: 10px;
}

.reseat-panel__title {
  margin: 0 0 10px;
  font-size: 0.88rem;
  color: var(--text-muted, #9aa4b2);
}

.reseat-panel__hint,
.reseat-panel__counter,
.reseat-panel__preview {
  margin: 0 0 10px;
  font-size: 0.85rem;
  color: var(--text-muted, #9aa4b2);
}

.reseat-panel__hall {
  margin-bottom: 10px;
}

.reseat-panel__screen {
  margin: 0 auto 8px;
  padding: 2px 18px;
  border: 1px solid var(--border);
  border-radius: 6px 6px 12px 12px;
  font-size: 0.7rem;
  color: var(--text-muted, #9aa4b2);
  text-align: center;
  width: fit-content;
}

.reseat-panel__row {
  display: flex;
  align-items: center;
  gap: 3px;
  margin-bottom: 3px;
}

.reseat-panel__row-label {
  width: 16px;
  font-size: 0.7rem;
  color: var(--text-muted, #9aa4b2);
}

.reseat-panel__seat {
  width: 24px;
  height: 24px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--text, inherit);
  font: inherit;
  font-size: 0.7rem;
  cursor: pointer;
}

.reseat-panel__seat--taken {
  opacity: 0.45;
  cursor: not-allowed;
}

/* свои текущие места: кликабельны (можно оставить), подсвечены */
.reseat-panel__seat--mine {
  border-color: var(--cyan);
  box-shadow: inset 0 0 0 1px var(--cyan);
}

/* выбранные места нового состава */
.reseat-panel__seat--selected {
  background: var(--cyan);
  border-color: var(--cyan);
  color: var(--bg, #0b1220);
  font-weight: 600;
}

.reseat-panel__legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 8px 0 0;
  font-size: 0.72rem;
  color: var(--text-muted, #9aa4b2);
}

.reseat-panel__dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 4px;
  border-radius: 3px;
  border: 1px solid var(--border);
  vertical-align: -1px;
}

.reseat-panel__dot--mine {
  border-color: var(--cyan);
  box-shadow: inset 0 0 0 1px var(--cyan);
}

.reseat-panel__dot--selected {
  background: var(--cyan);
  border-color: var(--cyan);
}

.reseat-panel__dot--taken {
  opacity: 0.45;
}

.reseat-panel__history {
  list-style: none;
  margin: 12px 0 0;
  padding: 10px 0 0;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.reseat-panel__row-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 0.85rem;
}

.reseat-panel__route {
  color: var(--text-muted, #9aa4b2);
}

.reseat-panel__status--SETTLED {
  color: var(--cyan);
}

.reseat-panel__status--FAILED {
  color: var(--danger, hsl(0 70% 60%));
}

.reseat-panel__status--PENDING {
  color: var(--text-muted, #9aa4b2);
}
</style>
