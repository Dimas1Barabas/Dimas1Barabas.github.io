<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import StatusBadge from '@/entities/booking/ui/StatusBadge.vue';
import { api, ApiError } from '@/shared/api/client';
import { demoEngine } from '@/shared/api/demo-engine';
import { trackAnalytics } from '@/shared/api/analytics';
import { useAppStore } from '@/shared/api/app-mode';
import { useAuthStore } from '@/entities/viewer/model/store';
import { useBookingsStore } from '@/entities/booking/model/store';
import { useSplitStore } from '@/entities/split/model/store';
import { useBonusStore } from '@/entities/bonus/model/store';
import { useGiftStore } from '@/entities/gift/model/store';
import type { BookingShare, PromoPreview } from '@/shared/api/types';
import {
  formatCountdown,
  formatPrice,
  formatSeats,
  formatSession,
} from '@/shared/lib/format';
import { PROMO_CODE_RE } from '@/shared/lib/promo';
import { normalizeGiftCode } from '@/shared/lib/gift';
import { spendCap } from '@/shared/lib/bonus';
import { clearSplitHint, loadSplitHint, normalizePayerName } from '@/shared/lib/split';

/**
 * Экран оплаты брони: места уже зарезервированы за клиентом на окно оплаты
 * (expires_at), таймер тикает до дедлайна. Статусы не флипаем сами —
 * вердикт воркера и EXPIRED приходят по SSE (wait-очередь RabbitMQ →
 * booking.expired); на нуле таймера только блокируем кнопку «Оплатить».
 * Разделённая бронь («Скинулись», этап 41) вместо кассы показывает панель
 * долей с ссылками-приглашениями: чек собирают плательщики по долям.
 */
const route = useRoute();
const app = useAppStore();
const auth = useAuthStore();
const store = useBookingsStore();
const split = useSplitStore();
const bonuses = useBonusStore();
const gifts = useGiftStore();

const bookingId = computed(() => String(route.params.bookingId ?? ''));
const booking = computed(
  () =>
    store.mine.find((b) => b.id === bookingId.value) ??
    store.bookings.find((b) => b.id === bookingId.value) ??
    null,
);

/** списки загружены — можно отличить «не нашли» от «ещё грузим» */
const loaded = ref(false);
const paying = ref(false);
const error = ref<string | null>(null);

/** промокод: превью без списания — активация уйдёт в момент оплаты */
const promoInput = ref('');
const applying = ref(false);
const applied = ref<PromoPreview | null>(null);
const promoError = ref<string | null>(null);

/** бонусы: сколько списать при оплате (валидацию повторит API) */
const useBonus = ref(false);
const bonusSpend = ref(0);
const bonusError = ref<string | null>(null);

/** гифт-сертификат: код своей живой карты (валидацию повторит API) */
const giftInput = ref('');
const giftError = ref<string | null>(null);

/** «Скинулись»: форма деления чека (до создания долей) */
const splitFormOpen = ref(false);
const payers = ref<{ name: string }[]>([]);
/** место → индекс плательщика в payers */
const seatOwner = ref<Record<string, number>>({});
const splitFormError = ref<string | null>(null);
/** код доли, чья ссылка сейчас в буфере (подпись на кнопке) */
const copiedCode = ref<string | null>(null);
/** копирование недоступно — ссылку показываем полем, выделяется руками */
const copyFailedCode = ref<string | null>(null);

const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;
/** демо: «друг» платит свою долю, пока панель ждёт остальных */
let friendTick: ReturnType<typeof setInterval> | null = null;

onMounted(async () => {
  // шаг воронки: открыт экран оплаты (дальше — транзакционные события брокера)
  trackAnalytics('payment_opened', { bookingId: bookingId.value });
  store.startListening();
  await store.refresh();
  if (app.mode === 'live' && auth.isAuthed) {
    await store.refreshMine();
    await bonuses.refresh();
    void gifts.refresh();
  } else if (app.mode === 'demo') {
    await bonuses.refresh();
    void gifts.refresh();
    friendTick = setInterval(() => {
      const id = booking.value?.id;
      if (
        id &&
        booking.value?.isSplit &&
        booking.value?.status === 'PENDING_PAYMENT' &&
        demoEngine.splitFriendStep(id)
      ) {
        void split.refresh(id);
      }
    }, 5000);
  }
  loaded.value = true;
  tick = setInterval(() => (now.value = Date.now()), 1000);
});

onUnmounted(() => {
  store.stopListening();
  if (tick) clearInterval(tick);
  if (friendTick) clearInterval(friendTick);
});

// доли брони перечитываем на вход и на каждый кадр SSE: статусы меняются
// по мере оплат плательщиков (последняя доля переключит бронь в PENDING)
watch(
  () =>
    [booking.value?.id, booking.value?.status, booking.value?.isSplit] as const,
  ([id, status]) => {
    if (id && status === 'PENDING_PAYMENT') void split.refresh(id);
  },
  { immediate: true },
);

const remainingMs = computed(() =>
  booking.value?.expiresAt
    ? Date.parse(booking.value.expiresAt) - now.value
    : 0,
);
const timeLeft = computed(() => formatCountdown(remainingMs.value));
/** время вышло, но EXPIRED от брокера ещё в пути — не врём, а «проверяем» */
const overdue = computed(
  () => booking.value?.status === 'PENDING_PAYMENT' && remainingMs.value <= 0,
);

/** сумма после промокода — база лимита бонусов («половина чека») */
const afterPromo = computed(
  () => (booking.value?.totalRub ?? 0) - (applied.value?.discountRub ?? 0),
);

/** максимум бонусов к списанию: половина чека после промо и баланс */
const bonusCap = computed(() => spendCap(afterPromo.value, bonuses.balance));

/** блок бонусов есть смысл показывать, когда списать что-то можно */
const bonusAvailable = computed(() => bonusCap.value > 0);

/** сколько реально спишем: ручной ввод зажимаем в [0, cap] */
const clampedSpend = computed(() => {
  const raw = Number(bonusSpend.value);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.floor(raw), bonusCap.value);
});

// промо и баланс меняют потолок — зажимаем введённое
watch(bonusCap, (cap) => {
  if (bonusSpend.value > cap) bonusSpend.value = cap;
});
// включили бонусы — по умолчанию предлагаем максимум
watch(useBonus, (on) => {
  if (on) bonusSpend.value = bonusCap.value;
});
// вердикт CONFIRMED принёс кэшбэк — освежим счёт
watch(
  () => booking.value?.status,
  (status, prev) => {
    if (status === 'CONFIRMED' && status !== prev) void bonuses.refresh();
  },
);

/** итог с учётом промокода и бонусов */
const totalDue = computed(
  () => afterPromo.value - (useBonus.value ? clampedSpend.value : 0),
);

/** своя живая карта по введённому коду (null — код не из моих карт) */
const giftCard = computed(() => {
  const code = normalizeGiftCode(giftInput.value);
  if (!code.startsWith('GIFT-')) return null;
  return (
    gifts.account?.cards.find(
      (c) =>
        c.code === code &&
        c.status === 'active' &&
        Date.parse(c.expiresAt) > Date.now(),
    ) ?? null
  );
});

/** карта закрывает хвост после промокода и бонусов — частично или целиком */
const giftPlanned = computed(() =>
  giftCard.value
    ? Math.max(0, Math.min(giftCard.value.remainingRub, totalDue.value))
    : 0,
);

/** финальный чек: что реально уйдёт «на кассу» после карты */
const grandDue = computed(() => totalDue.value - giftPlanned.value);

const PROMO_HINTS: Record<string, string> = {
  promoNotFound: 'Промокод не найден',
  promoExpired: 'Срок действия промокода истёк',
  promoExhausted: 'Лимит активаций промокода исчерпан',
};

const BONUS_HINTS: Record<string, string> = {
  bonusOverLimit: 'Бонусами можно закрыть не больше половины чека',
  bonusInsufficient: 'Не хватает бонусов на счету',
  bonusUnavailable: 'Гостевые брони нельзя оплатить бонусами',
};

const GIFT_HINTS: Record<string, string> = {
  giftNotFound: 'Сертификат с таким кодом не найден',
  giftNotYours: 'Код не активирован — активируйте его на странице «Подарки»',
  giftExpired: 'Срок действия сертификата истёк',
  giftExhausted: 'Сертификат потрачен полностью',
  giftNothingToPay: 'Чек уже закрыт промокодом и бонусами — карта не нужна',
  giftUnavailable: 'Гостевые брони нельзя оплатить сертификатом',
};

/** текст-подсказка из кода ошибки API (null — это не про промокод) */
function promoHintOf(err: ApiError): string | null {
  try {
    const code = (JSON.parse(err.body) as { code?: string }).code;
    return code && PROMO_HINTS[code] ? PROMO_HINTS[code] : null;
  } catch {
    return null;
  }
}

/** то же для бонусов (null — ошибка не про них) */
function bonusHintOf(err: ApiError): string | null {
  try {
    const code = (JSON.parse(err.body) as { code?: string }).code;
    return code && BONUS_HINTS[code] ? BONUS_HINTS[code] : null;
  } catch {
    return null;
  }
}

/** и для гифт-карты (null — ошибка не про неё) */
function giftHintOf(err: ApiError): string | null {
  try {
    const code = (JSON.parse(err.body) as { code?: string }).code;
    return code && GIFT_HINTS[code] ? GIFT_HINTS[code] : null;
  } catch {
    return null;
  }
}

function isCancelling(id: string): boolean {
  return store.cancelling.includes(id);
}

async function applyPromo(): Promise<void> {
  const code = promoInput.value.trim();
  if (!booking.value || !code || applying.value) return;
  if (!PROMO_CODE_RE.test(code)) {
    promoError.value = 'Код: 3–32 символа — латиница, цифры и дефис';
    return;
  }
  applying.value = true;
  promoError.value = null;
  try {
    applied.value =
      app.mode === 'demo'
        ? demoEngine.validatePromo({ code, bookingId: booking.value.id })
        : await api.validatePromo({ code, bookingId: booking.value.id });
    promoInput.value = '';
  } catch (err) {
    if (err instanceof ApiError) {
      promoError.value = promoHintOf(err) ?? 'Промокод не подошёл';
    } else {
      promoError.value = 'Не удалось проверить промокод';
    }
  } finally {
    applying.value = false;
  }
}

function removePromo(): void {
  applied.value = null;
  promoError.value = null;
}

async function pay(): Promise<void> {
  if (!booking.value) return;
  paying.value = true;
  error.value = null;
  bonusError.value = null;
  giftError.value = null;
  try {
    const spend = useBonus.value && clampedSpend.value > 0 ? clampedSpend.value : undefined;
    const gift = giftInput.value.trim() ? normalizeGiftCode(giftInput.value) : undefined;
    await store.pay(booking.value.id, applied.value?.code, spend, gift);
    // списание ушло — счёты уже изменились (кэшбэк доначислит вердикт)
    void bonuses.refresh();
    void gifts.refresh();
  } catch (err) {
    if (err instanceof ApiError) {
      // код могли исчерпать между превью и оплатой: транзакция откатилась,
      // бронь всё ещё payable — снимаем промокод и подсказываем
      const hint = promoHintOf(err);
      if (hint) {
        applied.value = null;
        promoError.value = hint;
        return;
      }
      // баланс могли потратить в другом окне: откатилась вся оплата —
      // освежаем счёт, зажимаем ввод и подсказываем
      const bonusHint = bonusHintOf(err);
      if (bonusHint) {
        await bonuses.refresh();
        bonusSpend.value = bonusCap.value;
        bonusError.value = bonusHint;
        return;
      }
      // карту могли списать параллельной оплатой: откатилась вся оплата —
      // чистим поле и подсказываем
      const giftHint = giftHintOf(err);
      if (giftHint) {
        giftInput.value = '';
        await gifts.refresh();
        giftError.value = giftHint;
        return;
      }
      // 409 «уже PENDING» — платёж ушёл с первого клика, ждём вердикт по SSE
      try {
        const body = JSON.parse(err.body) as { status?: string };
        if (body.status === 'PENDING') return;
      } catch {
        // тело не JSON — покажем общий текст
      }
    }
    error.value = err instanceof Error ? err.message : 'Не удалось оплатить';
  } finally {
    paying.value = false;
  }
}

async function cancel(): Promise<void> {
  if (!booking.value) return;
  await store.cancel(booking.value.id);
  if (app.mode === 'live' && auth.isAuthed) {
    await store.refreshMine();
  }
}

// ── «Скинулись»: деление чека и панель долей (этап 41) ─────────────

const SHARE_STATUS_LABELS: Record<BookingShare['status'], string> = {
  WAITING: 'ждёт оплаты',
  PAID: 'оплачена',
  RELEASED: 'деньги вернулись',
  REFUNDED: 'возврат',
};

/** открыть форму деления: из группы — плательщики с их местами, иначе двое по кругу */
function openSplitForm(): void {
  const bookingSeats = booking.value?.seats ?? [];
  // «Скинулись за всех» из комнаты группы: форма уже подписана участниками
  // и местами, которые они зафиксировали (подсказка живёт до создания долей)
  const hinted = (loadSplitHint(booking.value?.id ?? '') ?? [])
    .map((p) => ({ name: p.name, seats: p.seats.filter((s) => bookingSeats.includes(s)) }))
    .filter((p) => p.seats.length > 0 && normalizePayerName(p.name) !== null);
  if (hinted.length >= 2) {
    payers.value = hinted.map((p) => ({ name: p.name }));
    seatOwner.value = {};
    hinted.forEach((payer, i) => {
      for (const seat of payer.seats) seatOwner.value[seat] = i;
    });
    // места вне подсказки (если группа не поделила всё) — по кругу
    bookingSeats.forEach((seat, i) => {
      if (!(seat in seatOwner.value)) seatOwner.value[seat] = i % hinted.length;
    });
    splitFormError.value = null;
    splitFormOpen.value = true;
    return;
  }
  const me =
    booking.value?.customerName?.trim() ||
    (auth.isAuthed ? auth.user?.name : '') ||
    'Я';
  payers.value = [{ name: me }, { name: 'Друг' }];
  seatOwner.value = {};
  const seats = booking.value?.seats ?? [];
  seats.forEach((seat, i) => {
    seatOwner.value[seat] = i % payers.value.length;
  });
  splitFormError.value = null;
  splitFormOpen.value = true;
}

function addPayer(): void {
  if (payers.value.length >= 8) return;
  payers.value.push({ name: `Плательщик ${payers.value.length + 1}` });
}

function removePayer(i: number): void {
  if (payers.value.length <= 2) return;
  payers.value.splice(i, 1);
  // места осиротевшего плательщика уходят первому
  const seats = booking.value?.seats ?? [];
  for (const seat of seats) {
    if ((seatOwner.value[seat] ?? 0) >= payers.value.length) {
      seatOwner.value[seat] = 0;
    }
  }
}

/** превью суммы плательщика: цена места × его места (сверит API) */
function payerAmount(i: number): number {
  const all = booking.value?.seats.length ?? 1;
  const per = Math.floor((booking.value?.totalRub ?? 0) / all);
  const count = (booking.value?.seats ?? []).filter(
    (s) => (seatOwner.value[s] ?? 0) === i,
  ).length;
  return per * count;
}

async function submitSplit(): Promise<void> {
  if (!booking.value || split.creating) return;
  // группируем места по плательщикам; пустых долей не шлём
  const byPayer = new Map<number, string[]>();
  for (const seat of booking.value.seats) {
    const owner = seatOwner.value[seat] ?? 0;
    const list = byPayer.get(owner) ?? [];
    list.push(seat);
    byPayer.set(owner, list);
  }
  const shares = [...byPayer.entries()]
    .filter(([i, seats]) => seats.length > 0 && payers.value[i])
    .map(([i, seats]) => ({
      seats,
      payerName: (payers.value[i]?.name ?? '').trim(),
    }));
  if (shares.length < 2) {
    splitFormError.value = 'Нужны хотя бы две доли с местами';
    return;
  }
  if (shares.some((s) => !normalizePayerName(s.payerName))) {
    splitFormError.value = 'Имя плательщика — от 2 до 60 символов';
    return;
  }
  splitFormError.value = null;
  try {
    const created = await split.create(booking.value.id, { shares });
    // в демо бронь в списке обновится движком; в live — SSE-кадром
    if (app.mode === 'demo') await store.refresh();
    // подсказка группы своё отработала — доли созданы
    clearSplitHint(booking.value.id);
    splitFormOpen.value = false;
    void created;
  } catch (err) {
    splitFormError.value =
      err instanceof ApiError
        ? (() => {
            try {
              const body = JSON.parse(err.body) as { message?: string };
              if (body.message) return String(body.message);
            } catch {
              /* тело не JSON */
            }
            return 'Не удалось поделить бронь';
          })()
        : 'Не удалось поделить бронь';
  }
}

/** ссылка плательщика: origin + hash-маршрут, как приглашение группы */
function shareLinkOf(share: BookingShare): string {
  return `${location.origin}${location.pathname}#/split/${share.code}`;
}

async function copyShareLink(share: BookingShare): Promise<void> {
  try {
    await navigator.clipboard.writeText(shareLinkOf(share));
    copiedCode.value = share.code;
    copyFailedCode.value = null;
    setTimeout(() => {
      if (copiedCode.value === share.code) copiedCode.value = null;
    }, 2000);
  } catch {
    // clipboard API нет (небезопасный контекст) — покажем ссылку полем
    copyFailedCode.value = share.code;
  }
}
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <h1 class="page-title">Оплата брони</h1>
        <p class="page-sub">
          Места держатся за вами до конца окна оплаты, затем бронь истечёт
        </p>
      </div>
    </div>

    <!-- грузим списки, чтобы найти бронь -->
    <div v-if="!booking && !loaded" class="empty">
      <p class="empty__icon">⏳</p>
      <p>Загружаем бронь…</p>
    </div>

    <!-- deep-link на исчезнувшую бронь (список ограничен, GET /:id нет) -->
    <div v-else-if="!booking" class="empty">
      <p class="empty__icon">🎟️</p>
      <p>Бронь не найдена — возможно, она уже вне списков.</p>
      <RouterLink to="/my" class="btn">Мои билеты</RouterLink>
    </div>

    <!-- окно оплаты -->
    <div v-else-if="booking.status === 'PENDING_PAYMENT'" class="pay-card">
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
            {{ booking.hall }}, {{ formatSession(booking.sessionAt) }} · места
            {{ formatSeats(booking.seats) }}
          </p>
        </div>
        <div class="booking-row__side">
          <StatusBadge :status="booking.status" />
        </div>
      </div>

      <!-- «Скинулись»: бронь платится долями по ссылкам-приглашениям -->
      <template v-if="booking.isSplit">
        <div class="pay-card__summary">
          <span>Оплачено долей</span>
          <strong class="pay-card__total" data-testid="split-progress">
            {{ split.progress.paid }} из {{ split.progress.total }}
          </strong>
        </div>
        <ul class="share-list" data-testid="share-list">
          <li
            v-for="share in split.shares"
            :key="share.id"
            class="share-card"
            :class="{ 'share-card--paid': share.status === 'PAID' }"
          >
            <div class="share-card__main">
              <span class="share-card__payer">{{ share.payerName }}</span>
              <span class="share-card__seats">
                места {{ formatSeats(share.seats) }}
              </span>
            </div>
            <strong class="share-card__amount">
              {{ formatPrice(share.amountRub) }}
            </strong>
            <span class="share-card__status">
              {{ SHARE_STATUS_LABELS[share.status] }}
            </span>
            <button
              v-if="share.status === 'WAITING'"
              class="btn btn--ghost btn--sm"
              data-testid="share-copy"
              @click="copyShareLink(share)"
            >
              {{ copiedCode === share.code ? 'Скопировано ✓' : 'Ссылка' }}
            </button>
            <input
              v-if="copyFailedCode === share.code"
              class="field__input share-card__link"
              readonly
              :value="shareLinkOf(share)"
              @focus="($event.target as HTMLInputElement).select()"
            />
          </li>
        </ul>
        <p class="page-sub">
          Каждый платит свою долю по ссылке — последний платёж запустит
          проведение, вердикт придёт сюда же
        </p>
      </template>

      <!-- обычная касса: промокод, бонусы, сертификат — целиком -->
      <template v-else>
      <div class="pay-card__summary">
        <span>К оплате</span>
        <strong class="pay-card__total">{{ formatPrice(grandDue) }}</strong>
      </div>

      <!-- промокод: превью пересчитывает сумму, активация — в момент оплаты -->
      <div v-if="!applied" class="pay-promo">
        <input
          v-model="promoInput"
          class="field__input pay-promo__input"
          placeholder="Промокод, например CINE10"
          :disabled="applying || paying"
          @keydown.enter.prevent="applyPromo"
        />
        <button
          class="btn btn--ghost"
          :disabled="applying || paying || !promoInput.trim()"
          @click="applyPromo"
        >
          {{ applying ? 'Проверяем…' : 'Применить' }}
        </button>
      </div>
      <div v-else class="promo-applied">
        <span class="promo-applied__code">🎟️ {{ applied.code }}</span>
        <s class="promo-applied__base">{{ formatPrice(booking.totalRub) }}</s>
        <span class="promo-applied__discount">
          −{{ formatPrice(applied.discountRub) }}
        </span>
        <button
          class="btn btn--ghost btn--sm"
          :disabled="paying"
          @click="removePromo"
        >
          Убрать
        </button>
      </div>
      <p v-if="promoError" class="hint hint--error">{{ promoError }}</p>

      <!-- бонусы: списание не больше половины чека, активация — в оплате -->
      <div v-if="bonusAvailable" class="pay-bonus">
        <label class="pay-bonus__toggle">
          <input v-model="useBonus" type="checkbox" :disabled="paying" />
          <span>
            Списать бонусы
            <span class="pay-bonus__balance">
              {{ bonuses.balance }} на счету · кэшбэк 5% с подтверждённой
              брони
            </span>
          </span>
        </label>
        <div v-if="useBonus" class="pay-bonus__controls">
          <input
            v-model.number="bonusSpend"
            class="field__input pay-bonus__input"
            type="number"
            inputmode="numeric"
            min="0"
            :max="bonusCap"
            :disabled="paying"
          />
          <span class="pay-bonus__cap">
            максимум {{ bonusCap }} — не больше половины чека, курс 1 бонус
            = 1 ₽
          </span>
        </div>
      </div>
      <p v-if="bonusError" class="hint hint--error">{{ bonusError }}</p>

      <!-- гифт-сертификат: карта списается последней, деньгами — закрывает
           хвост после промокода и бонусов частично или целиком -->
      <div v-if="!giftCard" class="pay-promo">
        <input
          v-model="giftInput"
          class="field__input pay-promo__input"
          placeholder="Гифт-сертификат, GIFT-…"
          data-testid="gift-input"
          :disabled="paying"
          @keydown.enter.prevent
        />
        <RouterLink to="/gifts" class="btn btn--ghost" tabindex="-1">
          Подарки
        </RouterLink>
      </div>
      <div v-else class="promo-applied" data-testid="gift-applied">
        <span class="promo-applied__code">🎁 {{ giftCard.code }}</span>
        <span class="promo-applied__discount">
          −{{ formatPrice(giftPlanned) }}
        </span>
        <span class="pay-gift__rest">
          на карте {{ formatPrice(giftCard.remainingRub - giftPlanned) }}
        </span>
        <button
          class="btn btn--ghost btn--sm"
          :disabled="paying"
          data-testid="gift-remove"
          @click="giftInput = ''"
        >
          Убрать
        </button>
      </div>
      <p v-if="giftError" class="hint hint--error" data-testid="gift-error">
        {{ giftError }}
      </p>

      <!-- «Скинуться»: делим чек по плательщикам до оплаты -->
      <div v-if="!splitFormOpen" class="pay-split-entry">
        <button
          class="btn btn--ghost"
          data-testid="split-open"
          :disabled="paying"
          @click="openSplitForm"
        >
          🤝 Скинуться — поделить чек
        </button>
      </div>
      <div v-else class="pay-split-form" data-testid="split-form">
        <p class="page-sub">
          Подпишите доли и раздайте места — каждый плательщик получит свою
          ссылку на оплату
        </p>
        <div
          v-for="(payer, i) in payers"
          :key="i"
          class="split-payer"
          data-testid="split-payer"
        >
          <input
            v-model="payer.name"
            class="field__input split-payer__name"
            placeholder="Имя плательщика"
            maxlength="60"
          />
          <span class="split-payer__sum" data-testid="split-payer-sum">
            {{ formatPrice(payerAmount(i)) }}
          </span>
          <button
            v-if="payers.length > 2"
            class="btn btn--ghost btn--sm"
            type="button"
            @click="removePayer(i)"
          >
            ✕
          </button>
        </div>
        <button
          v-if="payers.length < 8"
          class="btn btn--ghost btn--sm"
          type="button"
          @click="addPayer"
        >
          + плательщик
        </button>
        <ul class="split-seats">
          <li v-for="seat in booking.seats" :key="seat" class="split-seat">
            <span class="split-seat__code">{{ seat }}</span>
            <select v-model.number="seatOwner[seat]" class="field__input">
              <option v-for="(p, i) in payers" :key="i" :value="i">
                {{ p.name.trim() || `№${i + 1}` }}
              </option>
            </select>
          </li>
        </ul>
        <p v-if="splitFormError" class="hint hint--error" data-testid="split-error">
          {{ splitFormError }}
        </p>
        <div class="pay-actions">
          <button
            class="btn"
            :class="{ 'btn--loading': split.creating }"
            :disabled="split.creating"
            data-testid="split-submit"
            @click="submitSplit"
          >
            {{ split.creating ? 'Делим…' : 'Поделить и разослать ссылки' }}
          </button>
          <button
            class="btn btn--ghost"
            type="button"
            :disabled="split.creating"
            @click="splitFormOpen = false"
          >
            Отмена
          </button>
        </div>
      </div>
      </template>

      <p class="pay-timer" :class="{ 'pay-timer--overdue': overdue }">
        <template v-if="overdue">время вышло — проверяем статус…</template>
        <template v-else>оплата в течение {{ timeLeft }}</template>
      </p>

      <p v-if="error" class="hint hint--error">{{ error }}</p>
      <p v-else-if="store.error" class="hint hint--error">{{ store.error }}</p>

      <div class="pay-actions">
        <button
          v-if="!booking.isSplit"
          class="btn"
          :class="{ 'btn--loading': paying }"
          :disabled="paying || overdue"
          :aria-busy="paying"
          @click="pay"
        >
          <span v-if="paying" class="spinner"></span>
          {{ paying ? 'Отправляем…' : `Оплатить ${formatPrice(grandDue)}` }}
        </button>
        <button
          class="btn btn--danger"
          :disabled="isCancelling(booking.id)"
          @click="cancel"
        >
          {{ isCancelling(booking.id) ? '…' : 'Отменить бронь' }}
        </button>
      </div>
    </div>

    <!-- платёж в полёте -->
    <div v-else-if="booking.status === 'PENDING'" class="empty">
      <p class="empty__icon">💳</p>
      <p>Проводим платёж — Go-воркер решает судьбу брони…</p>
      <StatusBadge :status="booking.status" />
    </div>

    <!-- вердикты -->
    <div v-else-if="booking.status === 'CONFIRMED'" class="empty">
      <p class="empty__icon">✅</p>
      <p>Оплата прошла — билеты ваши!</p>
      <p v-if="booking.message" class="page-sub">{{ booking.message }}</p>
      <RouterLink :to="`/ticket/${booking.id}`" class="btn">
        Показать QR-билеты
      </RouterLink>
      <RouterLink to="/my" class="btn btn--ghost">Мои билеты</RouterLink>
    </div>

    <div v-else-if="booking.status === 'FAILED'" class="empty">
      <p class="empty__icon">✖</p>
      <p>Платёж отклонён — места вернулись в продажу.</p>
      <p v-if="booking.message" class="page-sub">{{ booking.message }}</p>
      <RouterLink to="/" class="btn">Выбрать другие места</RouterLink>
    </div>

    <div v-else-if="booking.status === 'EXPIRED'" class="empty">
      <p class="empty__icon">⌛</p>
      <p>Время оплаты истекло — бронь отменена, места снова в продаже.</p>
      <p v-if="booking.message" class="page-sub">{{ booking.message }}</p>
      <RouterLink to="/" class="btn">Выбрать места заново</RouterLink>
    </div>

    <div v-else class="empty">
      <p class="empty__icon">🚫</p>
      <p>Бронь отменена.</p>
      <p v-if="booking.message" class="page-sub">{{ booking.message }}</p>
      <RouterLink to="/" class="btn">В афишу</RouterLink>
    </div>
  </section>
</template>

<style scoped>
.pay-gift__rest {
  color: var(--muted);
  font-size: 0.85rem;
}

/* «Скинулись»: панель долей и форма деления */
.share-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.5rem;
}

.share-card {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--border, #2a2f3a);
  border-radius: 10px;
  flex-wrap: wrap;
}

.share-card--paid {
  border-color: var(--ok, #34d399);
}

.share-card__main {
  display: grid;
  gap: 0.15rem;
  flex: 1;
  min-width: 9rem;
}

.share-card__payer {
  font-weight: 600;
}

.share-card__seats {
  color: var(--muted);
  font-size: 0.85rem;
}

.share-card__amount {
  white-space: nowrap;
}

.share-card__status {
  color: var(--muted);
  font-size: 0.85rem;
  white-space: nowrap;
}

.share-card__link {
  flex-basis: 100%;
  font-size: 0.85rem;
}

.pay-split-entry {
  margin: 0.75rem 0;
}

.pay-split-form {
  display: grid;
  gap: 0.6rem;
  margin: 0.75rem 0;
  padding: 0.85rem;
  border: 1px dashed var(--border, #2a2f3a);
  border-radius: 12px;
}

.split-payer {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.split-payer__name {
  flex: 1;
}

.split-payer__sum {
  white-space: nowrap;
  font-weight: 600;
}

.split-seats {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(10.5rem, 1fr));
  gap: 0.5rem;
}

.split-seat {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.split-seat__code {
  font-variant-numeric: tabular-nums;
  min-width: 3rem;
}
</style>
