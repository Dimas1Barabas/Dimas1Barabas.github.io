<script setup lang="ts">
import { computed, ref } from 'vue';
import { useBookingsStore } from '@/entities/booking/model/store';
import type { Booking, BookingRefundStatus } from '@/shared/api/types';
import { planSeatRefund } from '@/shared/lib/refund';
import { formatPrice, formatSeats } from '@/shared/lib/format';

/**
 * Панель сдачи мест (этап 42): выбор мест чипами, превью пропорции
 * (зеркало planSeatRefund), подтверждение и история сдач брони.
 * Общий для кабинета «Мои билеты» (live) и демо-табло «Бронирования»:
 * в демо кабинет недоступен — сдача живёт там же, где отмена.
 */
const props = defineProps<{ booking: Booking }>();
const emit = defineEmits<{ done: [] }>();

const store = useBookingsStore();
const selected = ref<string[]>([]);

// история сдач грузим при открытии панели (компонент создан = панель открыта)
void store.loadRefunds(props.booking.id);

/** превью денег — зеркало planSeatRefund; пусто, пока ничего не выбрано */
const preview = computed(() => {
  if (selected.value.length === 0) return null;
  try {
    return planSeatRefund(
      {
        seats: props.booking.seats,
        totalRub: props.booking.totalRub,
        bonusSpent: props.booking.bonusSpent ?? 0,
        giftSpent: props.booking.giftSpent ?? 0,
      },
      selected.value,
    );
  } catch {
    return null;
  }
});

/** человекочитаемые статусы строк истории сдач */
const STATUS_LABELS: Record<BookingRefundStatus, string> = {
  PENDING: 'ждёт вердикта',
  REFUNDED: 'возвращено',
  FAILED: 'банк отказал',
};

function isRefunding(): boolean {
  return store.refunding.includes(props.booking.id);
}

function toggleSeat(seat: string): void {
  selected.value = selected.value.includes(seat)
    ? selected.value.filter((s) => s !== seat)
    : [...selected.value, seat];
}

async function confirm(): Promise<void> {
  if (selected.value.length === 0 || isRefunding()) return;
  await store.refundSeats(props.booking.id, [...selected.value]);
  selected.value = [];
  emit('done');
}
</script>

<template>
  <div class="refund-panel">
    <p class="refund-panel__title">
      Сдать часть мест — деньги, бонусы и кэшбэк вернутся пропорционально
    </p>
    <div class="refund-panel__seats">
      <button
        v-for="seat in booking.seats"
        :key="seat"
        type="button"
        class="refund-panel__seat"
        :class="{ 'refund-panel__seat--picked': selected.includes(seat) }"
        @click="toggleSeat(seat)"
      >
        {{ seat }}
      </button>
    </div>
    <p v-if="preview" class="refund-panel__preview">
      Вернём {{ formatPrice(preview.moneyRub) }}<template v-if="preview.bonusRub > 0">
        + {{ preview.bonusRub }} бонусов</template><template v-if="preview.giftRub > 0">
        + {{ formatPrice(preview.giftRub) }} на гифт-карту</template> ·
      остальное место работает как работало
    </p>
    <button
      class="btn btn--sm"
      type="button"
      :disabled="!preview || selected.length === 0 || isRefunding()"
      @click="confirm"
    >
      {{ isRefunding() ? '…' : `Сдать ${selected.length || ''}` }}
    </button>
    <ul v-if="store.refunds[booking.id]?.length" class="refund-panel__history">
      <li v-for="row in store.refunds[booking.id]" :key="row.id" class="refund-panel__row">
        <span class="refund-panel__seats-inline">
          места {{ formatSeats(row.seats) }} · {{ formatPrice(row.amountRub) }}
        </span>
        <span class="refund-panel__status" :class="`refund-panel__status--${row.status}`">
          {{ STATUS_LABELS[row.status] }}
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.refund-panel {
  flex-basis: 100%;
  margin-top: 10px;
  padding: 12px 14px;
  border: 1px dashed var(--chip-overlay, rgba(148, 163, 184, 0.35));
  border-radius: 10px;
}

.refund-panel__title {
  margin: 0 0 10px;
  font-size: 0.88rem;
  color: var(--text-muted, #9aa4b2);
}

.refund-panel__seats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.refund-panel__seat {
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text, inherit);
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
}

.refund-panel__seat--picked {
  border-color: var(--cyan);
  color: var(--cyan);
}

.refund-panel__preview {
  margin: 0 0 10px;
  font-size: 0.85rem;
  color: var(--text-muted, #9aa4b2);
}

.refund-panel__history {
  list-style: none;
  margin: 12px 0 0;
  padding: 10px 0 0;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.refund-panel__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 0.85rem;
}

.refund-panel__seats-inline {
  color: var(--text-muted, #9aa4b2);
}

.refund-panel__status--REFUNDED {
  color: var(--cyan);
}

.refund-panel__status--FAILED {
  color: var(--danger, hsl(0 70% 60%));
}

.refund-panel__status--PENDING {
  color: var(--text-muted, #9aa4b2);
}
</style>
