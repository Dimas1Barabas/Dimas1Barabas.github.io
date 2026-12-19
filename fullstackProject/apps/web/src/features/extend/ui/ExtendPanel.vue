<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import { useAppStore } from '@/shared/api/app-mode';
import { useBookingsStore } from '@/entities/booking/model/store';
import type {
  Booking,
  BookingExtend,
  BookingExtendStatus,
} from '@/shared/api/types';
import {
  DEFAULT_EXTEND_MIN_HOURS_BEFORE,
  planSeatExtend,
  type SeatExtendPlan,
} from '@/shared/lib/extend';
import { formatPrice, formatSeats } from '@/shared/lib/format';

/**
 * Панель дополнения (этап 47): карта зала своего сеанса — свои места
 * подсвечены, но не кликабельны (добавить своё нельзя), чужие занятые
 * заблокированы. Выбрать можно любое число свободных мест; превью —
 * зеркало planSeatExtend (доплата = цена места × добавляемые места).
 * Общий для кабинета «Мои билеты» (live) и демо-табло «Бронирования»:
 * в демо кабинет недоступен — дополнение живёт там же, где отмена,
 * сдача, перенос и пересадка. Вердикт «банка» добавит места по
 * SSE/движку; отказ оставит прежний состав — можно повторить.
 */
const props = defineProps<{ booking: Booking }>();
const emit = defineEmits<{ done: [] }>();

const store = useBookingsStore();
const app = useAppStore();

/** карта зала сеанса брони */
const layout = ref<{ rows: number; seatsPerRow: number } | null>(null);
const occupiedByOthers = ref<string[]>([]);
/** цена места сеанса — превью доплаты (null — Тарификатор молчит) */
const pricePerSeatRub = ref<number | null>(null);
const loading = ref(true);
const selected = ref<string[]>([]);

/** человекочитаемые статусы строк истории дополнений */
const STATUS_LABELS: Record<BookingExtendStatus, string> = {
  PENDING: 'ждёт вердикта',
  SETTLED: 'добавили',
  FAILED: 'не добавили',
};

onMounted(() => {
  // история грузится при открытии панели (компонент создан = панель открыта)
  void store.loadExtends(props.booking.id);
  void loadMap();
});

/** карта зала своего сеанса и цена места — превью считает как API */
async function loadMap(): Promise<void> {
  try {
    if (app.mode === 'demo') {
      const map = demoEngine.seatMap(props.booking.sessionId);
      const quote = demoEngine.quote(props.booking.sessionId);
      layout.value = map.layout;
      pricePerSeatRub.value = quote.priceRub;
      const mine = new Set(props.booking.seats);
      occupiedByOthers.value = map.occupied.filter((s) => !mine.has(s));
    } else {
      const [map, quote] = await Promise.all([
        api.seatMap(props.booking.sessionId).catch(() => null),
        api.sessionQuote(props.booking.sessionId).catch(() => null),
      ]);
      if (map) layout.value = map.layout;
      if (quote) pricePerSeatRub.value = quote.priceRub;
      if (map) {
        const mine = new Set(props.booking.seats);
        occupiedByOthers.value = map.occupied.filter((s) => !mine.has(s));
      }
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

function stateOf(
  row: number,
  num: number,
): 'taken' | 'mine' | 'selected' | 'free' {
  const code = `${row}-${num}`;
  if (othersSet.value.has(code)) return 'taken';
  if (selectedSet.value.has(code)) return 'selected';
  if (mineSet.value.has(code)) return 'mine';
  return 'free';
}

function toggle(row: number, num: number): void {
  const code = `${row}-${num}`;
  // занято чужаком или уже в брони — не кликабельно
  if (othersSet.value.has(code) || mineSet.value.has(code)) return;
  const next = new Set(selected.value);
  if (next.has(code)) next.delete(code);
  else next.add(code);
  selected.value = [...next].sort(
    (a, b) =>
      Number(a.split('-')[0]) - Number(b.split('-')[0]) ||
      Number(a.split('-')[1]) - Number(b.split('-')[1]),
  );
}

/** превью дополнения — зеркало planSeatExtend; пусто, пока нечего добавлять */
const preview = computed<SeatExtendPlan | null>(() => {
  if (selected.value.length === 0 || pricePerSeatRub.value === null) {
    return null;
  }
  try {
    return planSeatExtend(
      {
        sessionId: props.booking.sessionId,
        sessionAt: props.booking.sessionAt,
        seats: props.booking.seats,
      },
      { seats: selected.value, pricePerSeatRub: pricePerSeatRub.value },
      new Date(),
      DEFAULT_EXTEND_MIN_HOURS_BEFORE,
    );
  } catch {
    return null;
  }
});

/** превью одной строкой: честная доплата «картой» за добавляемые места */
const previewText = computed<string | null>(() => {
  const plan = preview.value;
  if (!plan) return null;
  return `Доплата ${formatPrice(plan.payRub)} — добавятся ${formatSeats(plan.addSeats)}`;
});

function isExtending(): boolean {
  return store.extending.includes(props.booking.id);
}

async function confirm(): Promise<void> {
  if (!preview.value || isExtending()) return;
  await store.extendSeats(props.booking.id, selected.value);
  selected.value = [];
  emit('done');
}

/** строка истории: «+ 5-9, 6-1 · 840 ₽» */
function routeOf(row: BookingExtend): string {
  return `+ ${formatSeats(row.addSeats)} · ${formatPrice(row.payRub)}`;
}
</script>

<template>
  <div class="extend-panel">
    <p class="extend-panel__title">
      Дополнить бронь местами того же сеанса — приехал друг, места рядом
    </p>

    <p v-if="loading" class="extend-panel__hint">Загружаем карту зала…</p>
    <template v-else-if="layout">
      <p class="extend-panel__counter">
        Выбрано {{ selected.length }} —
        {{ selected.length > 0 ? 'можно подтверждать' : 'отметьте свободные места' }}
      </p>
      <div class="extend-panel__hall" role="group" aria-label="Карта зала своего сеанса">
        <div class="extend-panel__screen">экран</div>
        <div v-for="r in grid" :key="r.row" class="extend-panel__row">
          <span class="extend-panel__row-label">{{ r.row }}</span>
          <button
            v-for="num in r.seats"
            :key="num"
            type="button"
            class="extend-panel__seat"
            :class="`extend-panel__seat--${stateOf(r.row, num)}`"
            :disabled="stateOf(r.row, num) === 'taken' || stateOf(r.row, num) === 'mine'"
            :aria-label="`Ряд ${r.row}, место ${num}`"
            :title="`Ряд ${r.row}, место ${num}`"
            @click="toggle(r.row, num)"
          >
            {{ num }}
          </button>
        </div>
        <p class="extend-panel__legend">
          <span><span class="extend-panel__dot extend-panel__dot--mine" /> ваши</span>
          <span><span class="extend-panel__dot extend-panel__dot--selected" /> добавляем</span>
          <span><span class="extend-panel__dot extend-panel__dot--taken" /> занято</span>
        </p>
      </div>
    </template>
    <p v-else class="extend-panel__hint">
      Карта зала недоступна — занятость проверит API при подтверждении.
    </p>

    <p v-if="previewText" class="extend-panel__preview">{{ previewText }}</p>
    <button
      class="btn btn--sm"
      type="button"
      :disabled="!preview || isExtending()"
      @click="confirm"
    >
      {{ isExtending() ? '…' : 'Дополнить' }}
    </button>

    <ul v-if="store.extends[booking.id]?.length" class="extend-panel__history">
      <li
        v-for="row in store.extends[booking.id]"
        :key="row.id"
        class="extend-panel__row-line"
      >
        <span class="extend-panel__route">
          {{ routeOf(row) }}
        </span>
        <span
          class="extend-panel__status"
          :class="`extend-panel__status--${row.status}`"
        >
          {{ STATUS_LABELS[row.status] }}
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.extend-panel {
  flex-basis: 100%;
  margin-top: 10px;
  padding: 12px 14px;
  border: 1px dashed var(--chip-overlay, rgba(148, 163, 184, 0.35));
  border-radius: 10px;
}

.extend-panel__title {
  margin: 0 0 10px;
  font-size: 0.88rem;
  color: var(--text-muted, #9aa4b2);
}

.extend-panel__hint,
.extend-panel__counter,
.extend-panel__preview {
  margin: 0 0 10px;
  font-size: 0.85rem;
  color: var(--text-muted, #9aa4b2);
}

.extend-panel__hall {
  margin-bottom: 10px;
}

.extend-panel__screen {
  margin: 0 auto 8px;
  padding: 2px 18px;
  border: 1px solid var(--border);
  border-radius: 6px 6px 12px 12px;
  font-size: 0.7rem;
  color: var(--text-muted, #9aa4b2);
  text-align: center;
  width: fit-content;
}

.extend-panel__row {
  display: flex;
  align-items: center;
  gap: 3px;
  margin-bottom: 3px;
}

.extend-panel__row-label {
  width: 16px;
  font-size: 0.7rem;
  color: var(--text-muted, #9aa4b2);
}

.extend-panel__seat {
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

.extend-panel__seat--taken {
  opacity: 0.45;
  cursor: not-allowed;
}

/* свои текущие места: уже в чеке — добавить нельзя, не кликабельны */
.extend-panel__seat--mine {
  border-color: var(--cyan);
  box-shadow: inset 0 0 0 1px var(--cyan);
  cursor: not-allowed;
  opacity: 0.7;
}

/* добавляемые места */
.extend-panel__seat--selected {
  background: var(--cyan);
  border-color: var(--cyan);
  color: var(--bg, #0b1220);
  font-weight: 600;
}

.extend-panel__legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 8px 0 0;
  font-size: 0.72rem;
  color: var(--text-muted, #9aa4b2);
}

.extend-panel__dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 4px;
  border-radius: 3px;
  border: 1px solid var(--border);
  vertical-align: -1px;
}

.extend-panel__dot--mine {
  border-color: var(--cyan);
  box-shadow: inset 0 0 0 1px var(--cyan);
  opacity: 0.7;
}

.extend-panel__dot--selected {
  background: var(--cyan);
  border-color: var(--cyan);
}

.extend-panel__dot--taken {
  opacity: 0.45;
}

.extend-panel__history {
  list-style: none;
  margin: 12px 0 0;
  padding: 10px 0 0;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.extend-panel__row-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 0.85rem;
}

.extend-panel__route {
  color: var(--text-muted, #9aa4b2);
}

.extend-panel__status--SETTLED {
  color: var(--cyan);
}

.extend-panel__status--FAILED {
  color: var(--danger, hsl(0 70% 60%));
}

.extend-panel__status--PENDING {
  color: var(--text-muted, #9aa4b2);
}
</style>
