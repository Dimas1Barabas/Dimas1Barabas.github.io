import type {
  AdminStats,
  AdminStatsEnvelope,
  BehaviorInsights,
  BehaviorInsightsEnvelope,
  BarMenuItem,
  BarOrder,
  Booking,
  BookingRefund,
  BookingShare,
  BookingStats,
  BookingTransfer,
  BookingReseat,
  BookingExtend,
  BonusAccount,
  CreateBarOrderPayload,
  BonusKind,
  BonusReason,
  BonusTransaction,
  CheckoutPayload,
  CreateBookingPayload,
  CreateGroupResult,
  CreateSharesPayload,
  SharePreview,
  SplitCreated,
  GroupRoomState,
  GroupState,
  CreatePromoPayload,
  CreateReviewPayload,
  ExternalMovieInfo,
  FlagVerdict,
  Gift,
  GiftsMy,
  LoginResult,
  LoyaltyMy,
  Movie,
  SearchEnvelope,
  MovieSession,
  Promo,
  PromoPreview,
  RecommendationsDto,
  ReferralMy,
  RegisterPayload,
  ReminderStreamEvent,
  Review,
  SeatMap,
  SessionQuote,
  Ticket,
  TicketVerifyResult,
  TwoFactorChallenge,
  TwoFactorSetup,
  TwoFactorStatus,
  TrustedDevice,
  UpdateProfilePayload,
  User,
  ValidatePromoPayload,
  MyWaitlistEntry,
  WaitlistEntry,
  WaitlistStatus,
} from '@/shared/api/types';
import { ApiError } from '@/shared/api/client';
import {
  initialStatus as fraudInitialStatus,
  scoreFraud,
  type FraudDecision,
  type FraudDecisionStatus,
  type FraudFacts,
} from '@/shared/lib/fraud';
import {
  generateBackupCode,
  generateTotpSecret,
  normalizeBackupCode,
  otpauthUri,
  totp,
  verifyTotp,
} from '@/shared/lib/totp';
import {
  HALL_CAPACITY,
  HALL_ROWS,
  HALL_SEATS_PER_ROW,
  allSeatCodes,
  compareSeats,
  isValidSeat,
} from '@/shared/lib/hall';
import {
  RefundPlanError,
  planSeatRefund,
  type SeatRefundPlan,
} from '@/shared/lib/refund';
import {
  DEFAULT_TRANSFER_MIN_HOURS_BEFORE,
  TransferPlanError,
  planSeatTransfer,
  type SeatTransferPlan,
} from '@/shared/lib/transfer';
import {
  DEFAULT_RESEAT_MIN_HOURS_BEFORE,
  ReseatPlanError,
  planSeatReseat,
  type SeatReseatPlan,
} from '@/shared/lib/reseat';
import {
  DEFAULT_EXTEND_MIN_HOURS_BEFORE,
  ExtendPlanError,
  planSeatExtend,
  type SeatExtendPlan,
} from '@/shared/lib/extend';
import {
  MAX_PARTICIPANTS,
  colorFor,
  everyoneReady,
  generateGroupCode,
  isValidSelection,
  normalizeName,
  selectionConflicts,
} from '@/shared/lib/group';
import { BONUS_SPEND_LIMIT, cashbackFor } from '@/shared/lib/bonus';
import { quoteSession } from '@/shared/lib/pricing';
import {
  rankRecommendations,
  type RecSignal,
} from '@/shared/lib/recommendation';
import {
  PROMO_CODE_RE,
  normalizePromoCode,
  promoDiscount,
} from '@/shared/lib/promo';
import {
  generateGiftCode,
  giftExpired,
  giftSpendAmount,
  nominalError,
  normalizeGiftCode,
} from '@/shared/lib/gift';
import {
  parseTicketQr,
  signTicket,
  ticketCanonical,
  ticketNoOf,
  ticketSignatureMatches,
} from '@/shared/lib/ticket';
import {
  adminTotals,
  countByStatus,
  ratingAgg,
  revenueByDay,
  sessionOccupancy,
  topMovies,
} from '@/shared/lib/admin-stats';

/**
 * Демо-режим: браузерная симуляция бэкенда для GitHub Pages.
 * Повторяет поведение реального стенда:
 *  - фильмы с расписанием сеансов (зал + время) и пометкой источника
 *    «кэш»/«БД» (как Redis-кэш API);
 *  - карта занятости зала сеанса, детерминированно посеянная при первом
 *    заходе (в живом стенде места занимают брони в Postgres);
 *  - созданная бронь рождается в PENDING_PAYMENT и держит выбранные места;
 *    конфликт мест — 409, как уникальный констрейнт (session_id, seat)
 *    в API; одно место в разных сеансах одного фильма — независимо;
 *  - pay() запускает «воркера»: через 1,2–2,8 с (те же тайминги и
 *    вероятность успеха, что у Go ticket-worker) выносится вердикт;
 *    при FAILED места освобождаются;
 *  - неоплаченная за окно оплаты бронь истекает: EXPIRED, места свободны
 *    (в живом стенде это TTL wait-очереди RabbitMQ → booking.expired);
 *  - сага отмены: CONFIRMED → CANCELLING → возврат 0,8–1,6 с с той же
 *    вероятностью успеха, что у воркера; места освобождаются при успехе.
 *  - отмена неоплаченной — сразу CANCELLED без воркера.
 *  - отзывы: сид-отзывы «других зрителей», право гостя на отзыв — своя
 *    CONFIRMED-бронь (403 иначе), дубль — 409, агрегат рейтинга на фильме
 *    пересчитывается сразу; как reviews-модуль API;
 *  - сид-брони «других зрителей» за последние 2 недели — живое табло
 *    и данные для аналитики; их места держатся в картах сеансов;
 *  - админ-аналитика adminStats(): те же агрегаты, что GET /api/admin/stats,
 *    с «кэшем» на 30 c — миниатюра Redis-кэша боевого эндпоинта;
 *  - аккаунт: вход/регистрация/профиль/смена пароля/восстановление —
 *    симуляция auth-модуля с теми же кодами ошибок (401/403/409/400);
 *    демо-сессия живёт в памяти до перезагрузки, «письмо» сброса
 *    печатает сама страница (токен одноразовый, как в API).
 */

import {
  planShares,
  SplitPlanError,
  SHARE_CODE_ALPHABET,
} from '@/shared/lib/split';

const SUCCESS_RATE = 0.9;
const MIN_MS = 1200;
const MAX_MS = 2800;
/** сага отмены — те же тайминги/вероятность, что у возврата в Go-воркере */
const REFUND_SUCCESS_RATE = 0.9;
const REFUND_MIN_MS = 800;
const REFUND_MAX_MS = 1600;
/** окно оплаты демо — паритет с PAYMENT_TIMEOUT_MS docker-стенда (2 мин) */
export const DEMO_PAYMENT_TIMEOUT_MS = 120_000;
/** кэшбэк демо — как дефолт BONUS_CASHBACK_PERCENT у API */
const DEMO_CASHBACK_PERCENT = 5;
/**
 * Лестница «Киномана» демо — зеркало loyalty.levels.ts API: продовые
 * пороги и перки. Траты — CONFIRMED-брони гостя демо (userId null),
 * сид-«другие зрители» не в счёте.
 */
const DEMO_LOYALTY_TIERS = [
  {
    code: 'newcomer',
    name: 'Новичок',
    minSpentRub: 0,
    cashbackBonusPercent: 0,
    barDiscountPercent: 0,
    demandMarkupWaived: false,
  },
  {
    code: 'viewer',
    name: 'Зритель',
    minSpentRub: 3000,
    cashbackBonusPercent: 2,
    barDiscountPercent: 5,
    demandMarkupWaived: false,
  },
  {
    code: 'cinephile',
    name: 'Киноман',
    minSpentRub: 10000,
    cashbackBonusPercent: 5,
    barDiscountPercent: 10,
    demandMarkupWaived: true,
  },
  {
    code: 'legend',
    name: 'Легенда экрана',
    minSpentRub: 30000,
    cashbackBonusPercent: 10,
    barDiscountPercent: 15,
    demandMarkupWaived: true,
  },
] as const;

/** ступень по тратам — ровно на пороге уже новый уровень (как в API) */
function loyaltyTierOf(spentRub: number): (typeof DEMO_LOYALTY_TIERS)[number] {
  let tier: (typeof DEMO_LOYALTY_TIERS)[number] = DEMO_LOYALTY_TIERS[0];
  for (const step of DEMO_LOYALTY_TIERS) {
    if (spentRub >= step.minSpentRub) tier = step;
  }
  return tier;
}

/** скидка уровня в рублях — floor до рубля, как barDiscountRub в API */
function barDiscountRub(totalRub: number, discountPercent: number): number {
  if (discountPercent <= 0) return 0;
  return Math.floor((totalRub * discountPercent) / 100);
}
/** реферальное зеркало: системный код демо и размеры бонусов (как API) */
const DEMO_REFERRAL_CODE = 'DEM0C0DE';
const DEMO_REFERRAL_BONUS_INVITER = 300;
const DEMO_REFERRAL_BONUS_FRIEND = 100;
/** витрина «кого я пригласил» — фиксированные демо-друзья */
const DEMO_REFERRAL_FRIENDS: ReferralMy['invited'] = [
  {
    name: 'Мария',
    email: 'm***@example.com',
    registeredAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
    paid: true,
  },
  {
    name: 'Пётр',
    email: 'p***@example.com',
    registeredAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    paid: false,
  },
];
/** окно напоминания демо — паритет с REMINDER_LEAD_MINUTES стенда (2 мин) */
const DEMO_REMINDER_LEAD_MS = 120_000;
/** …но задержку зажимаем в 3–60 с: сид-сеансы через часы и дни,
 *  а письмо должно прийти за один визит в демо */
const REMINDER_DELAY_MIN_MS = 3_000;
const REMINDER_DELAY_MAX_MS = 60_000;

/**
 * Каталог кинобара демо — зеркало BAR_CATALOG сидов API (те же позиции,
 * цены и остатки: у воды нарочно 3 порции — дефицит виден и в демо).
 */
const DEMO_BAR_ITEMS: BarMenuItem[] = [
  { id: 'demo-bar-popcorn-salted', slug: 'popcorn-salted', name: 'Попкорн солёный', category: 'popcorn', priceRub: 320, stock: 40, soldOut: false },
  { id: 'demo-bar-popcorn-caramel', slug: 'popcorn-caramel', name: 'Попкорн карамельный', category: 'popcorn', priceRub: 340, stock: 35, soldOut: false },
  { id: 'demo-bar-popcorn-cheese', slug: 'popcorn-cheese', name: 'Попкорн сырный', category: 'popcorn', priceRub: 350, stock: 20, soldOut: false },
  { id: 'demo-bar-cola-05', slug: 'cola-05', name: 'Кола 0,5 л', category: 'drinks', priceRub: 220, stock: 30, soldOut: false },
  { id: 'demo-bar-cola-1', slug: 'cola-1', name: 'Кола 1 л', category: 'drinks', priceRub: 330, stock: 12, soldOut: false },
  { id: 'demo-bar-water', slug: 'water-sparkling', name: 'Вода газированная 0,5 л', category: 'drinks', priceRub: 150, stock: 3, soldOut: false },
  { id: 'demo-bar-nachos', slug: 'nachos-cheese', name: 'Начос с сырным соусом', category: 'snacks', priceRub: 380, stock: 18, soldOut: false },
  { id: 'demo-bar-combo-classic', slug: 'combo-classic', name: 'Комбо: попкорн солёный + кола 0,5', category: 'combo', priceRub: 490, stock: 25, soldOut: false },
  { id: 'demo-bar-combo-family', slug: 'combo-family', name: 'Комбо семейное: 2 попкорна + 2 колы', category: 'combo', priceRub: 890, stock: 8, soldOut: false },
];
/** темп «Бармена» демо: шаг статуса за 4 с — NEW виден, готовность
 *  успевает прилететь за один визит (в живом стенде жмут руками) */
const BARMAN_STEP_MS = 4_000;

/**
 * Тестовая сборка демо (vite build --mode demo-test, .env.demo-test) для
 * браузерных тестов Playwright: вердикты оплаты/возврата всегда успешны,
 * «зритель» живой карты только занимает место — вероятности витрины
 * Pages не должны играть в тестах. Движок при этом открыт на
 * window.__cineDemo (низ файла) — тест водит витрину руками.
 */
export const DEMO_TEST_BUILD = import.meta.env.VITE_DEMO_TEST === '1';

/** сид бонусного счёта: история прошлых броней «гостя демо», баланс 350 */
function seedBonusLedger(): BonusTransaction[] {
  const daysAgo = (d: number) =>
    new Date(Date.now() - d * 86_400_000).toISOString();
  return [
    {
      id: 'demo-bonus-1',
      kind: 'accrual',
      reason: 'cashback',
      amount: 140,
      bookingId: 'demo-booking-seed-1',
      createdAt: daysAgo(10),
    },
    {
      id: 'demo-bonus-2',
      kind: 'spend',
      reason: 'payment',
      amount: 90,
      bookingId: 'demo-booking-seed-2',
      createdAt: daysAgo(6),
    },
    {
      id: 'demo-bonus-3',
      kind: 'accrual',
      reason: 'cashback',
      amount: 300,
      bookingId: 'demo-booking-seed-3',
      createdAt: daysAgo(2),
    },
  ];
}

function inDays(days: number, hour: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
}

/** сеансы демо-фильма: «завтра» обязателен, чтобы демо не пустовало ночью */
function sessionsOf(
  movieId: string,
  defs: [days: number, hour: number, hall: string][],
): MovieSession[] {
  return defs.map(([days, hour, hall], i) => ({
    id: `${movieId}-s${i + 1}`,
    hall,
    startsAt: inDays(days, hour),
  }));
}

const DEMO_MOVIE_SEEDS: Omit<Movie, 'ratingAvg' | 'ratingCount'>[] = [
  {
    id: 'demo-milky-way',
    title: 'Млечный Путь: Операция «Туманность»',
    description:
      'Космофлот теряет связь с колонией Туманность. Экипаж разведчика «Скиталец» должен выяснить, что произошло, — и постараться не сойти с ума по дороге.',
    genre: 'фантастика',
    genreIcon: '🚀',
    durationMin: 132,
    priceRub: 450,
    hue: 220,
    sessions: sessionsOf('demo-milky-way', [
      [0, 19, 'IMAX'],
      [1, 12, 'Красный'],
      [2, 21, 'IMAX'],
    ]),
  },
  {
    id: 'demo-last-debug',
    title: 'Последний дебаг',
    description:
      'За сутки до релиза в проде плавает баг, который воспроизводится только у джуниора. Он ещё не знает: это не баг, а фича. Чужая.',
    genre: 'триллер',
    genreIcon: '🐞',
    durationMin: 98,
    priceRub: 320,
    hue: 160,
    sessions: sessionsOf('demo-last-debug', [
      [1, 21, 'Красный'],
      [3, 15, 'Красный'],
    ]),
  },
  {
    id: 'demo-cache-lady',
    title: 'Госпожа Кэш',
    description:
      'Богатейшая женщина города раздаёт долги незнакомцам. Но у каждого подарка есть цена, и она не измеряется деньгами.',
    genre: 'драма',
    genreIcon: '💰',
    durationMin: 141,
    priceRub: 380,
    hue: 330,
    sessions: sessionsOf('demo-cache-lady', [
      [0, 21, 'Красный'],
      [1, 18, 'IMAX'],
    ]),
  },
  {
    id: 'demo-recursion',
    title: 'Рекурсия',
    description:
      'Функция вызывает саму себя, чтобы пережить один и тот же вечер снова и снова. Рано или поздно стек переполнится.',
    genre: 'хоррор',
    genreIcon: '🌀',
    durationMin: 112,
    priceRub: 400,
    hue: 275,
    sessions: sessionsOf('demo-recursion', [
      [1, 23, 'IMAX'],
      [2, 22, 'Красный'],
    ]),
  },
  {
    id: 'demo-old-repo',
    title: 'Тайна старого репозитория',
    description:
      'Археолог находит заброшенный git-репозиторий 2009 года. В истории коммитов спрятано послание, которое меняет всё.',
    genre: 'приключения',
    genreIcon: '🗺️',
    durationMin: 124,
    priceRub: 350,
    hue: 30,
    sessions: sessionsOf('demo-old-repo', [
      [2, 15, 'Красный'],
      [3, 13, 'IMAX'],
      [3, 20, 'Красный'],
    ]),
  },
  {
    id: 'demo-49th-stream',
    title: 'Сорок девятый поток',
    description:
      'Год жизни курса веб-разработчиков: от «hello world» до оффера. Без монтажа, без купюр.',
    genre: 'документальный',
    genreIcon: '🎬',
    durationMin: 76,
    priceRub: 250,
    hue: 200,
    sessions: sessionsOf('demo-49th-stream', [
      [1, 14, 'Красный'],
      [2, 18, 'Красный'],
    ]),
  },
];

/** демо-афиша; рейтинг пересчитывается из отзывов при инициализации */
/**
 * Сид-сигналы КиноСоветника: демо-зритель «раньше» ходил на фантастику
 * и высоко её оценил — блок «Вам понравится» сразу показывает profile-ветку.
 */
function seedSignals(): RecSignal[] {
  return [
    {
      movieId: 'demo-milky-way',
      genre: 'фантастика',
      kind: 'booking',
      rating: 0,
      dedupKey: 'seed:booking:demo-milky-way',
    },
    {
      movieId: 'demo-milky-way',
      genre: 'фантастика',
      kind: 'review',
      rating: 5,
      dedupKey: 'seed:review:demo-milky-way',
    },
  ];
}

/**
 * Внешние метаданные демо-афиши (этап 37): зеркало каталога мока kinoapi
 * (mocks/kinoapi/server.js) — те же рейтинги/годы/трейлеры. Два фильма
 * без блока: «Госпожа Кэш» (справочник не знает) и «Сорок девятый
 * поток» (синк не гоняли) — деградация видна рядом с обогащением.
 */
const DEMO_EXTERNAL: Record<string, Omit<ExternalMovieInfo, 'syncedAt'>> = {
  'demo-milky-way': {
    rating: 8.3,
    votes: 120450,
    year: 2025,
    genres: ['фантастика', 'драма'],
    country: 'Россия',
    director: 'А. Режиссёр',
    actors: ['И. Актёр', 'Е. Актриса', 'Ю. Второйплан'],
    ageRating: '16+',
    trailerUrl: 'https://trailers.example/milky-way-nebula',
  },
  'demo-last-debug': {
    rating: 7.1,
    votes: 42100,
    year: 2024,
    genres: ['триллер', 'детектив'],
    country: 'Россия',
    director: 'Б. Постановщик',
    actors: ['Д. Джуниор', 'С. Сеньор'],
    ageRating: '12+',
    trailerUrl: 'https://trailers.example/last-debug',
  },
  'demo-recursion': {
    rating: 7.9,
    votes: 65300,
    year: 2025,
    genres: ['хоррор', 'фантастика'],
    country: 'Россия',
    director: 'А. Режиссёр',
    actors: ['Ф. Функция', 'Б. Базовыйслучай'],
    ageRating: '18+',
    trailerUrl: 'https://trailers.example/recursion',
  },
  'demo-old-repo': {
    rating: 7.4,
    votes: 15800,
    year: 2022,
    genres: ['приключения'],
    country: 'Россия',
    director: 'Г. Археологов',
    actors: ['Л. Легаси', 'К. Коммитов'],
    ageRating: '6+',
    trailerUrl: 'https://trailers.example/old-repo-secret',
  },
};

/** фиксированный момент синка — демо детерминирован, часы не участвуют */
const DEMO_SYNCED_AT = '2026-11-22T10:00:00.000Z';

const DEMO_MOVIES: Movie[] = DEMO_MOVIE_SEEDS.map((m) => ({
  ...m,
  ratingAvg: 0,
  ratingCount: 0,
  // внешний блок (этап 37) — у части фильмов, как после неполного синка:
  // витрина демо честно показывает ОБА состояния карточки (с блоком и без)
  ...(DEMO_EXTERNAL[m.id]
    ? { external: { ...DEMO_EXTERNAL[m.id], syncedAt: DEMO_SYNCED_AT } }
    : {}),
}));

/** «текущий пользователь» демо: авторизации нет, все его отзывы — гостевые */
const DEMO_GUEST_ID = 'demo-guest';
const DEMO_GUEST_NAME = 'Гость';
/** паритет с политиками Привратника (RATE_*_PER_MIN Go-сервиса) */
const DEMO_RATE_BOOKINGS_PER_MIN = 10;
const DEMO_RATE_LOGIN_PER_MIN = 5;

/** сид-отзывы: у части фильмов, от «других зрителей» */
const DEMO_REVIEW_SEEDS: {
  movieId: string;
  authorName: string;
  rating: number;
  text: string;
  daysAgo: number;
}[] = [
  {
    movieId: 'demo-milky-way',
    authorName: 'Ольга',
    rating: 5,
    text: 'Визуально щедро до неприличия, а финал не стыдный. Идём второй раз.',
    daysAgo: 3,
  },
  {
    movieId: 'demo-milky-way',
    authorName: 'Игорь',
    rating: 4,
    text: 'Затягивает как чёрная дыра, но темп во второй половине проседает.',
    daysAgo: 1,
  },
  {
    movieId: 'demo-last-debug',
    authorName: 'Катя',
    rating: 5,
    text: 'Хохотал весь зал, а я узнала свой продакшен в каждом кадре. Больно и точно.',
    daysAgo: 2,
  },
  {
    movieId: 'demo-recursion',
    authorName: 'Марк',
    rating: 4,
    text: 'Атмосфера давит правильно, но концовку угадал заранее. Всё равно мурашки.',
    daysAgo: 4,
  },
];

/** свежие объекты сид-отзывов (reset возвращает движок к ним) */
function seedReviews(): Review[] {
  return DEMO_REVIEW_SEEDS.map((s, i) => {
    const at = new Date(Date.now() - s.daysAgo * 86_400_000).toISOString();
    return {
      id: `demo-seed-r${i + 1}`,
      movieId: s.movieId,
      userId: `demo-seed-${i + 1}`,
      authorName: s.authorName,
      rating: s.rating,
      text: s.text,
      createdAt: at,
      updatedAt: at,
    };
  });
}

function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `b-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Сид-брони «других зрителей»: история за последние 2 недели, чтобы
 * демо-табло и админ-аналитика не пустовали (в live эти строки лежат
 * в Postgres). Статусы — терминальные: таймеров и воркеров у сидов нет.
 */
const DEMO_BOOKING_SEEDS: {
  movieId: string;
  sessionId: string;
  seats: string[];
  customerName: string;
  status: Booking['status'];
  daysAgo: number;
  /** минута вердикта относительно создания */
  verdictInMin: number;
  message?: string;
}[] = [
  { movieId: 'demo-milky-way', sessionId: 'demo-milky-way-s1', seats: ['4-3', '4-4'], customerName: 'Ольга', status: 'CONFIRMED', daysAgo: 13, verdictInMin: 5 },
  { movieId: 'demo-last-debug', sessionId: 'demo-last-debug-s1', seats: ['2-5'], customerName: 'Игорь', status: 'CONFIRMED', daysAgo: 12, verdictInMin: 5 },
  { movieId: 'demo-cache-lady', sessionId: 'demo-cache-lady-s1', seats: ['6-2', '6-3'], customerName: 'Катя', status: 'CONFIRMED', daysAgo: 11, verdictInMin: 5 },
  { movieId: 'demo-milky-way', sessionId: 'demo-milky-way-s1', seats: ['5-1', '5-2', '5-3'], customerName: 'Пётр', status: 'CONFIRMED', daysAgo: 10, verdictInMin: 5 },
  { movieId: 'demo-recursion', sessionId: 'demo-recursion-s1', seats: ['3-7'], customerName: 'Аня', status: 'FAILED', daysAgo: 9, verdictInMin: 5, message: 'Платёж отклонён банком (код 42). Бронь отменена, деньги не списаны.' },
  { movieId: 'demo-old-repo', sessionId: 'demo-old-repo-s1', seats: ['7-4', '7-5'], customerName: 'Сергей', status: 'CONFIRMED', daysAgo: 8, verdictInMin: 5 },
  { movieId: 'demo-cache-lady', sessionId: 'demo-cache-lady-s2', seats: ['1-6'], customerName: 'Настя', status: 'EXPIRED', daysAgo: 7, verdictInMin: 3, message: 'Время оплаты истекло. Бронь отменена, места снова в продаже.' },
  { movieId: 'demo-49th-stream', sessionId: 'demo-49th-stream-s1', seats: ['8-1', '8-2', '8-3', '8-4'], customerName: 'Дима', status: 'CONFIRMED', daysAgo: 6, verdictInMin: 5 },
  { movieId: 'demo-milky-way', sessionId: 'demo-milky-way-s2', seats: ['2-7', '2-8'], customerName: 'Вика', status: 'CONFIRMED', daysAgo: 5, verdictInMin: 5 },
  { movieId: 'demo-last-debug', sessionId: 'demo-last-debug-s2', seats: ['5-5', '5-6'], customerName: 'Юра', status: 'CANCELLED', daysAgo: 4, verdictInMin: 12, message: 'Возврат 640 ₽ зачислен. Места 5-5, 5-6 снова в продаже.' },
  { movieId: 'demo-old-repo', sessionId: 'demo-old-repo-s2', seats: ['3-2', '3-3', '3-4'], customerName: 'Марина', status: 'CONFIRMED', daysAgo: 3, verdictInMin: 5 },
  { movieId: 'demo-recursion', sessionId: 'demo-recursion-s2', seats: ['6-8'], customerName: 'Костя', status: 'CONFIRMED', daysAgo: 2, verdictInMin: 5 },
  { movieId: 'demo-milky-way', sessionId: 'demo-milky-way-s3', seats: ['7-7', '7-8'], customerName: 'Лена', status: 'CONFIRMED', daysAgo: 1, verdictInMin: 5 },
  { movieId: 'demo-49th-stream', sessionId: 'demo-49th-stream-s2', seats: ['4-6', '4-7'], customerName: 'Роман', status: 'CONFIRMED', daysAgo: 0, verdictInMin: 5 },
  // «аншлаг»: корпоратив выкупил зал целиком — сеанс демо-Рекурсия-s1
  // полный, на нём витрина листа ожидания (seats = все 80 мест)
  { movieId: 'demo-recursion', sessionId: 'demo-recursion-s1', seats: allSeatCodes(), customerName: 'КиноКлуб «Аншлаг»', status: 'CONFIRMED', daysAgo: 0, verdictInMin: 5 },
];

/** свежие объекты сид-броней: заголовки фильма — из афиши, суммы — из цены */
function seedBookings(): Booking[] {
  return DEMO_BOOKING_SEEDS.map((s, i) => {
    const movie = DEMO_MOVIES.find((m) => m.id === s.movieId)!;
    const session = movie.sessions.find((x) => x.id === s.sessionId)!;
    const createdAt = new Date(Date.now() - s.daysAgo * 86_400_000);
    // все сиды — терминальные статусы: вердикт «уже случился»
    const processedAt = new Date(createdAt.getTime() + s.verdictInMin * 60_000);
    const verdictMessage =
      s.message ??
      (s.status === 'CONFIRMED'
        ? `Оплата ${movie.priceRub * s.seats.length} ₽ прошла. Места ${s.seats.join(', ')}. Приятного просмотра!`
        : null);
    return {
      id: `demo-seed-b${i + 1}`,
      movieId: movie.id,
      movieTitle: movie.title,
      movieHue: movie.hue,
      movieGenreIcon: movie.genreIcon,
      sessionId: session.id,
      sessionAt: session.startsAt,
      hall: session.hall,
      customerName: s.customerName,
      // сиды — «другие зрители»: гость демо не может их отменить/отозвать
      userId: `demo-seed-${i + 1}`,
      seats: [...s.seats],
      totalRub: movie.priceRub * s.seats.length,
      promoCode: null,
      discountRub: null,
      bonusSpent: null,
      giftCode: null,
      giftSpent: null,
      fraudHold: false,
      isSplit: false,
      status: s.status,
      expiresAt: null,
      message: verdictMessage,
      processedBy: 'go-worker (демо)',
      processedAt: processedAt ? processedAt.toISOString() : null,
      createdAt: createdAt.toISOString(),
    } satisfies Booking;
  });
}

/**
 * Сид-промокоды демо: CINE10 — витринный процент; SUMMER300 — фикс
 * «почти исчерпан» (2 из 3), честный 409 на витрине; EXPIRED5 —
 * истёкший вчера, показывает 410. Как строки promos в Postgres.
 */
function seedPromos(): Promo[] {
  return [
    {
      id: 'demo-promo-cine10',
      code: 'CINE10',
      kind: 'percent',
      value: 10,
      maxActivations: 100,
      usedCount: 0,
      expiresAt: inDays(30, 12),
      createdAt: '2026-09-19T00:00:00.000Z',
    },
    {
      id: 'demo-promo-summer300',
      code: 'SUMMER300',
      kind: 'fixed',
      value: 300,
      maxActivations: 3,
      usedCount: 2,
      expiresAt: inDays(30, 12),
      createdAt: '2026-09-18T00:00:00.000Z',
    },
    {
      id: 'demo-promo-expired5',
      code: 'EXPIRED5',
      kind: 'percent',
      value: 5,
      maxActivations: 10,
      usedCount: 0,
      expiresAt: inDays(-1, 12),
      createdAt: '2026-08-01T00:00:00.000Z',
    },
  ];
}

type Listener = () => void;

/** участник демо-группы «Идём вместе» (личность переживает реконнект по id) */
interface DemoParticipant {
  id: string;
  name: string;
  colorIndex: number;
  seats: string[];
  ready: boolean;
  booked: boolean;
}

/** демо-группа: та же статус-машина, что у GroupsService API */
interface DemoGroup {
  code: string;
  sessionId: string;
  status: 'picking' | 'fixed' | 'disbanded';
  participants: Map<string, DemoParticipant>;
  activityDeadline: number;
  fixedAt: number | null;
}

/** запись листа ожидания в состоянии движка (как waitlist_entries в Postgres) */
interface DemoWaitlistEntry {
  id: string;
  sessionId: string;
  userId: string;
  status: WaitlistStatus;
  queuedAt: string;
  notifiedAt: string | null;
  createdAt: string;
}

/** карта в состоянии движка (как gift_certificates в Postgres) */
interface DemoGift extends Gift {
  /** кто активировал — в демо счёт один, метка различает «своя» карта */
  activatedByDemo: boolean;
  /** куплена в этой сессии демо (для списка «подаренные») */
  boughtByDemo: boolean;
}

/**
 * Сид-карта демо: активирована «гостем демо» месяц назад, номинал 1000 ₽,
 * остаток 500 ₽ — витрина «Подарки» сразу показывает живой баланс, а
 * поле гифт-кода в оплате может списать ровно его.
 */
function seedGifts(): DemoGift[] {
  return [
    {
      id: 'demo-gift-1',
      code: 'GIFT-DEM0CA11',
      nominalRub: 1000,
      remainingRub: 500,
      status: 'active',
      activatedAt: inDays(-30, 12),
      expiresAt: inDays(335, 12),
      createdAt: inDays(-30, 13),
      activatedByDemo: true,
      boughtByDemo: true,
    },
  ];
}

/** трата карты (как gift_spends): сумма и метка возврата — идемпотентность */
interface DemoGiftSpend {
  certificateId: string;
  bookingId: string;
  amount: number;
  reversedAt: string | null;
}

class DemoEngine {
  private bookings: Booking[] = [];
  /** доли «Скинулись» разделённых броней (зеркало booking_shares) */
  private shares: BookingShare[] = [];
  /** отзывы всех фильмов; «гость демо» — как user из JWT в live-режиме */
  private reviews: Review[] = seedReviews();
  private listeners = new Set<Listener>();
  private firstLoad = true;
  /** sessionId → занятые места (посев ленивый, при первом обращении) */
  private occupied = new Map<string, Set<string>>();
  /** sessionId → места, занятые симулянтом «других зрителей» живой карты
   *  (освобождать можно только их — сиды и брони пользователя неприкосновенны) */
  private viewerSeats = new Map<string, Set<string>>();
  /** группы «Идём вместе»: код → комната (в памяти, как у API; распад ленивый) */
  private groups = new Map<string, DemoGroup>();
  /** окна жизни демо-групп — поля, чтобы спеки не ждали настоящих минут */
  groupIdleMs = 15 * 60_000;
  groupFixedMs = 10 * 60_000;
  /** bookingId → таймер экспирации неоплаченной брони (wait-очередь демо) */
  private expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** «Redis-кэш» аналитики: значение + время расчёта (TTL как у API) */
  private statsCache: AdminStats | null = null;
  private statsAt = 0;
  /** демо-аккаунт (регистрация/вход) и открытая сессия — только в памяти */
  private account: {
    email: string;
    name: string;
    password: string;
    /** пришёл по системному коду — welcome после первой оплаты */
    invitedByReferral?: boolean;
    /** 2FA: секрет и факт включения — зеркало users.totp_* (этап 34) */
    totpSecret: string | null;
    totpEnabled: boolean;
  } | null = null;
  /** backup-коды 2FA: нормализованный код + расход — зеркало backup_codes */
  private backupCodes: { code: string; used: boolean }[] = [];
  /** доверенное устройство: движок = один браузер — зеркало trusted_devices */
  private trustedDevice: { id: string; name: string } | null = null;
  /** неверных кодов на текущий билет второго шага (лимит 5) */
  private challengeAttempts = 0;
  /** билет второго шага погашен (успех или лимит попыток) — новый даст логин */
  private challengeUsed = false;
  /** метка «первенца»: welcome-бонус одноразовый, как referral_rewarded_at */
  private referralRewarded = false;
  private session: User | null = null;
  /** промокоды демо: сиды + созданные в админке демо */
  private promos: Promo[] = seedPromos();
  /** лист ожидания: записи по сеансам (порядок очереди — по queuedAt) */
  private waitlist: DemoWaitlistEntry[] = [];
  /** бонусный счёт демо: ledger движений (баланс — SUM от источника) */
  private bonusLedger: BonusTransaction[] = seedBonusLedger();
  /** счётчик id строк ledger'а — детерминированные «demo-bonus-N» */
  private bonusSeq = seedBonusLedger().length;
  /** сигналы КиноСоветника: бронь CONFIRMED = «смотрел», отзыв = «оценил» */
  private signals: RecSignal[] = seedSignals();
  /** token-корзины лимитов «Привратника» — то же зеркало, что в Go-домене */
  private rateBuckets = new Map<string, { tokens: number; updatedAt: number }>();
  /** напоминания «скоро сеанс»: отправленные письма, свежими сверху */
  private remindersSent: ReminderStreamEvent[] = [];
  /** bookingId → таймер напоминания (как SCHEDULED-записи Go-сервиса) */
  private reminderTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** кинобар: каталог с остатками (копии — витрина не мутирует движок) */
  private barItems: BarMenuItem[] = DEMO_BAR_ITEMS.map((i) => ({ ...i }));
  /** заказы кинобара демо, свежими сверху */
  private barOrders: BarOrder[] = [];
  /** счётчик id заказов бара — детерминированные «demo-bar-N» */
  private barSeq = 0;
  /** orderId → цепочка таймеров «Бармена» (NEW → PREPARING → READY → PICKED_UP) */
  private barTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  /** гифт-сертификаты демо: сид-карта + купленные в сессии */
  private gifts: DemoGift[] = seedGifts();
  /** счётчик id карт — сид занял demo-gift-1 */
  private giftSeq = 1;
  /** траты карт (журнал gift_spends в миниатюре) */
  private giftSpends: DemoGiftSpend[] = [];
  /** сдачи мест (этап 42): строки booking_refunds в миниатюре */
  private refunds: BookingRefund[] = [];
  /** refundId → таймер вердикта «банка» (как refund-сага полной отмены) */
  private refundTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** переносы (этап 43): строки booking_transfers в миниатюре */
  private transfers: BookingTransfer[] = [];
  /** transferId → таймер вердикта «банка» (как transfer-сага воркера) */
  private transferTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** пересадки (этап 45): строки booking_reseats в миниатюре */
  private reseats: BookingReseat[] = [];
  /** reseatId → таймер вердикта (безденежная сага: вердикт мгновенный) */
  private reseatTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** дополнения (этап 47): строки booking_extends в миниатюре */
  private extends: BookingExtend[] = [];
  /** extendId → таймер вердикта «банка» (доплата — тайминги оплаты) */
  private extendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** решения антифрода «Детектива»: зеркало витрины сервиса, свежими сверху */
  private fraudDecisions: FraudDecision[] = [];
  /** счётчик id решений block — брони под ними не создаётся вовсе */
  private fraudSeq = 0;
  /** счёт гостя демо: сессия страницы = новый счёт (правило newAccount честно) */
  private readonly guestSince = new Date();

  /** «access-токен» демо-сессии — не JWT, просто маркер для стора */
  static readonly SESSION_TOKEN = 'demo-session';
  /** одноразовый токен «письма» сброса: страница показывает ссылку сама */
  static readonly RESET_TOKEN = 'demo-reset-token';
  /** билет второго шага 2FA (движок один — токен константа, попытки считаем) */
  static readonly CHALLENGE_TOKEN = 'demo-2fa-ticket';
  /** «занятый» email — витрина может показать честный 409 emailTaken */
  static readonly TAKEN_EMAIL = 'admin@cine.local';

  constructor() {
    // стартовые агрегаты рейтинга — из сид-отзывов (как recompute в tx API)
    DEMO_MOVIES.forEach((m) => this.recomputeMovie(m.id));
    this.applySeeds();
  }

  onChange(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private notify(): void {
    this.listeners.forEach((cb) => cb());
  }

  /**
   * token bucket в миниатюре — та же арифметика, что в domain.Check
   * Go-сервиса Привратника: первому визиту — полный бак, равномерный
   * долив perMin/60 в секунду, отказ токен не списывает. Отказ —
   * ApiError 429 с retryAfterSec, зеркально RateLimitGuard API.
   */
  private takeToken(action: string, key: string, perMin: number): void {
    const now = Date.now();
    const id = `${action}:${key}`;
    const b = this.rateBuckets.get(id) ?? { tokens: perMin, updatedAt: now };
    b.tokens = Math.min(perMin, b.tokens + ((now - b.updatedAt) / 1000) * (perMin / 60));
    b.updatedAt = now;
    this.rateBuckets.set(id, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return;
    }
    const retryAfterSec = Math.max(1, Math.ceil((1 - b.tokens) / (perMin / 60)));
    throw new ApiError(
      'HTTP 429',
      429,
      JSON.stringify({
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Слишком часто — попробуйте позже',
        code: 'rateLimited',
        retryAfterSec,
      }),
    );
  }

  // ── Флаги: витринные вердикты ──────────────────────────────────────
  // Миниатюра GET /flags/:key: демо не ходит в «Суфлёра», состояние
  // витрины решено статически — новый чекаут раскатан на демо целиком
  // (портфолио показывает фичу). Незнакомый ключ — fail-safe: выключен.

  /** витринные вердикты демо: что включено на Pages */
  private static readonly DEMO_FLAGS: Record<
    string,
    { enabled: boolean; reason: FlagVerdict['reason'] }
  > = {
    'checkout.new_flow': { enabled: true, reason: 'on' },
  };

  /**
   * Вердикт флага для витрины (кнопка новой фичи). Демо не эксперимен-
   * тирует — вариант пустой (база): точка применения варианта на витрине
   * появится вместе с живым A/B-экспериментом.
   */
  flag(key: string): FlagVerdict {
    const verdict = DemoEngine.DEMO_FLAGS[key] ?? {
      enabled: false,
      reason: 'not_found' as const,
    };
    return { key, ...verdict, variant: '' };
  }

  /** сброс состояния (тесты) */
  reset(): void {
    this.expiryTimers.forEach((t) => clearTimeout(t));
    this.expiryTimers.clear();
    this.reminderTimers.forEach((t) => clearTimeout(t));
    this.reminderTimers.clear();
    this.remindersSent = [];
    this.occupied.clear();
    this.viewerSeats.clear();
    this.groups.clear();
    this.shares = [];
    this.rateBuckets.clear();
    this.reviews = seedReviews();
    this.account = null;
    this.session = null;
    this.referralRewarded = false;
    this.backupCodes = [];
    this.trustedDevice = null;
    this.challengeAttempts = 0;
    this.promos = seedPromos();
    this.waitlist = [];
    this.bonusLedger = seedBonusLedger();
    this.bonusSeq = seedBonusLedger().length;
    this.gifts = seedGifts();
    this.giftSeq = 1;
    this.giftSpends = [];
    this.refundTimers.forEach((t) => clearTimeout(t));
    this.refundTimers.clear();
    this.refunds = [];
    this.transferTimers.forEach((t) => clearTimeout(t));
    this.transferTimers.clear();
    this.transfers = [];
    this.reseatTimers.forEach((t) => clearTimeout(t));
    this.reseatTimers.clear();
    this.reseats = [];
    this.extendTimers.forEach((t) => clearTimeout(t));
    this.extendTimers.clear();
    this.extends = [];
    this.fraudDecisions = [];
    this.fraudSeq = 0;
    this.signals = seedSignals();
    DEMO_MOVIES.forEach((m) => this.recomputeMovie(m.id));
    this.firstLoad = true;
    this.applySeeds();
  }

  // ── Аккаунт: симуляция auth-модуля API ────────────────────────────
  // Сессия живёт в памяти движка: перезагрузка страницы — как протухшая
  // сессия, выход. localStorage демо не трогает. Ошибки — те же ApiError
  // с теми же кодами и текстами, что у живого API.

  /** вход: любой email до первой регистрации; после — сверка пароля (401).
   *  Включённая 2FA спрашивает код: доверенное устройство (движок — один
   *  браузер) пропускает второй шаг, как живое устройство по cookie */
  login(email: string, password: string): LoginResult | TwoFactorChallenge {
    const normalized = email.trim().toLowerCase();
    // лимит до проверки пароля — как гвард API: неверные попытки тоже
    // едят корзину, брутфорс исчерпывает её раньше подбора
    this.takeToken('auth.login', normalized, DEMO_RATE_LOGIN_PER_MIN);
    if (
      this.account &&
      (this.account.email !== normalized || this.account.password !== password)
    ) {
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Неверный email или пароль' }),
      );
    }
    if (!this.account) {
      this.account = {
        email: normalized,
        name: 'Гость',
        password,
        totpSecret: null,
        totpEnabled: false,
      };
    }
    if (this.account.totpEnabled && !this.trustedDevice) {
      this.challengeAttempts = 0;
      this.challengeUsed = false;
      return { twoFactorRequired: true, ticket: DemoEngine.CHALLENGE_TOKEN };
    }
    return this.openSession();
  }

  /** второй шаг: код приложения или backup; 5 попыток — билет гасится.
   *  Сессии ещё нет — пароль верен, но вход не завершён; билет и есть
   *  доказательство первого шага (как stateless-сервер без сессии) */
  loginSecondFactor(input: {
    ticket: string;
    code: string;
    trustDevice?: boolean;
    deviceName?: string;
  }): LoginResult {
    if (!this.account) {
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Код неверен или билет входа истёк' }),
      );
    }
    if (
      input.ticket !== DemoEngine.CHALLENGE_TOKEN ||
      !this.account!.totpEnabled ||
      this.challengeAttempts >= 5 ||
      this.challengeUsed
    ) {
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Код неверен или билет входа истёк' }),
      );
    }
    if (!this.verifyCode(input.code)) {
      this.challengeAttempts++;
      if (this.challengeAttempts >= 5) this.challengeUsed = true;
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Код неверен или билет входа истёк' }),
      );
    }
    this.challengeAttempts = 0;
    this.challengeUsed = true;
    if (input.trustDevice) {
      this.trustedDevice = {
        id: 'demo-device-1',
        name: (input.deviceName ?? 'Браузер').trim().slice(0, 60) || 'Браузер',
      };
    }
    return this.openSession();
  }

  /** код приложения или backup-код (расход на месте) — как verifyLogin API */
  private verifyCode(rawCode: string): boolean {
    const code = rawCode.trim();
    const secret = this.account?.totpSecret;
    if (secret && verifyTotp(secret, code)) return true;
    const normalized = normalizeBackupCode(code);
    const backup = this.backupCodes.find((b) => b.code === normalized && !b.used);
    if (backup) {
      backup.used = true;
      return true;
    }
    return false;
  }

  /** регистрация: занятый email (свой или демо-админ) — 409 emailTaken */
  register(payload: RegisterPayload): User {
    const email = payload.email.trim().toLowerCase();
    if (this.account?.email === email || email === DemoEngine.TAKEN_EMAIL) {
      throw new ApiError(
        'HTTP 409',
        409,
        JSON.stringify({
          message: 'Этот email уже зарегистрирован',
          code: 'emailTaken',
        }),
      );
    }
    // код приглашения: системный демо-код принимает, опечатка — 400
    // (как UsersService.register: опечатка не теряет привязку молча)
    const code = payload.referralCode?.trim().toUpperCase();
    if (code && code !== DEMO_REFERRAL_CODE) {
      throw new ApiError(
        'HTTP 400',
        400,
        JSON.stringify({
          message: 'Код приглашения не найден',
          code: 'referralCodeUnknown',
        }),
      );
    }
    this.account = {
      email,
      name: payload.name.trim(),
      password: payload.password,
      invitedByReferral: Boolean(code),
      totpSecret: null,
      totpEnabled: false,
    };
    this.referralRewarded = false;
    return this.userOf();
  }

  // ── 2FA: настройки профиля — зеркало TwoFactorService API ─────────

  /** статус; в демо добавляем подсказку текущего кода (как «письма») */
  twoFactorStatus(): TwoFactorStatus & { demoCurrentCode?: string } {
    this.requireSession();
    const enabled = this.account?.totpEnabled ?? false;
    const pending = !enabled && this.account?.totpSecret != null;
    return {
      enabled,
      pending,
      ...(this.account?.totpSecret
        ? { demoCurrentCode: totp(this.account.totpSecret) }
        : {}),
    };
  }

  /** настройка: новый секрет + otpauth-ссылка (QR рисует фронт) */
  twoFactorSetup(): TwoFactorSetup {
    this.requireSession();
    if (this.account!.totpEnabled) {
      throw new ApiError(
        'HTTP 409',
        409,
        JSON.stringify({
          message: '2FA уже включена — отключите, чтобы перенастроить',
          code: 'twoFactorAlreadyOn',
        }),
      );
    }
    const secret = generateTotpSecret();
    this.account!.totpSecret = secret;
    return {
      secret,
      otpauthUri: otpauthUri({ secretBase32: secret, email: this.account!.email }),
    };
  }

  /** включение кодом: 10 backup-кодов наружу один раз */
  twoFactorEnable(rawCode: string): { backupCodes: string[] } {
    this.requireSession();
    const account = this.account!;
    if (!account.totpSecret) {
      throw new ApiError(
        'HTTP 400',
        400,
        JSON.stringify({
          message: 'Сначала запросите QR на странице профиля',
          code: 'twoFactorNotSetup',
        }),
      );
    }
    if (account.totpEnabled) {
      throw new ApiError(
        'HTTP 409',
        409,
        JSON.stringify({ message: '2FA уже включена', code: 'twoFactorAlreadyOn' }),
      );
    }
    if (!verifyTotp(account.totpSecret, rawCode.trim())) {
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Неверный код', code: 'totpInvalid' }),
      );
    }
    account.totpEnabled = true;
    this.backupCodes = Array.from({ length: 10 }, () => ({
      code: normalizeBackupCode(generateBackupCode()),
      used: false,
    }));
    return { backupCodes: this.backupCodes.map((b) => b.code) };
  }

  /** выключение кодом приложения или backup; гасит всё */
  twoFactorDisable(rawCode: string): void {
    this.requireSession();
    const account = this.account!;
    if (!account.totpEnabled) {
      throw new ApiError(
        'HTTP 409',
        409,
        JSON.stringify({ message: '2FA не включена', code: 'twoFactorOff' }),
      );
    }
    if (!this.verifyCode(rawCode)) {
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Неверный код', code: 'totpInvalid' }),
      );
    }
    this.resetTwoFactor();
  }

  /** витрина доверенных устройств (движок — максимум одно, оно и есть
   *  «это устройство»: браузер один, куки в демо нет) */
  twoFactorDevices(): TrustedDevice[] {
    this.requireSession();
    if (!this.trustedDevice) return [];
    const now = new Date();
    return [
      {
        id: this.trustedDevice.id,
        name: this.trustedDevice.name,
        createdAt: now.toISOString(),
        lastUsedAt: now.toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        isCurrent: true,
      },
    ];
  }

  /** отзыв устройства: чужой id — 404, как условный UPDATE API */
  revokeTwoFactorDevice(id: string): void {
    this.requireSession();
    if (!this.trustedDevice || this.trustedDevice.id !== id) {
      throw new ApiError(
        'HTTP 404',
        404,
        JSON.stringify({ message: 'Устройство не найдено', code: 'deviceNotFound' }),
      );
    }
    this.trustedDevice = null;
  }

  /** гашение 2FA-состояния (disable и recovery-сброс пароля) */
  private resetTwoFactor(): void {
    if (this.account) {
      this.account.totpSecret = null;
      this.account.totpEnabled = false;
    }
    this.backupCodes = [];
    this.trustedDevice = null;
    this.challengeAttempts = 0;
    this.challengeUsed = false;
  }

  /** демо-подсказка текущего кода — телефона-то нет, как «письма» сброса */
  demoTotpHint(): string | null {
    return this.account?.totpSecret && this.account.totpEnabled
      ? totp(this.account.totpSecret)
      : null;
  }

  logout(): void {
    this.session = null;
  }

  /** профиль: имя/email; ответ — «свежая пара», как PATCH /users/me */
  updateProfile(payload: UpdateProfilePayload): LoginResult {
    this.requireSession();
    const email = payload.email?.trim().toLowerCase();
    if (
      email &&
      email !== this.account?.email &&
      email === DemoEngine.TAKEN_EMAIL
    ) {
      throw new ApiError(
        'HTTP 409',
        409,
        JSON.stringify({
          message: 'Этот email уже зарегистрирован',
          code: 'emailTaken',
        }),
      );
    }
    if (email) this.account!.email = email;
    if (payload.name?.trim()) this.account!.name = payload.name.trim();
    this.session = this.userOf();
    return this.openSession();
  }

  /** смена пароля: неверный текущий — 403, как PUT /users/me/password */
  changePassword(currentPassword: string, newPassword: string): LoginResult {
    this.requireSession();
    if (currentPassword !== this.account!.password) {
      throw new ApiError(
        'HTTP 403',
        403,
        JSON.stringify({ message: 'Неверный текущий пароль' }),
      );
    }
    this.account!.password = newPassword;
    return this.openSession();
  }

  /** «письмо» сброса: движок отдаёт токен, страницу-письмо рисует фронт */
  forgotPassword(_email: string): string {
    return DemoEngine.RESET_TOKEN;
  }

  /** сброс по ссылке: одноразовый токен, мёртвый — 400 тем же текстом.
   *  Recovery-канал, как в API: 2FA и доверие устройств гасятся — иначе
   *  потерявший телефон зритель заперт */
  resetPassword(token: string, newPassword: string): LoginResult {
    if (!this.account || token !== DemoEngine.RESET_TOKEN) {
      throw new ApiError(
        'HTTP 400',
        400,
        JSON.stringify({ message: 'Ссылка недействительна или истекла' }),
      );
    }
    this.account.password = newPassword;
    this.resetTwoFactor();
    return this.openSession();
  }

  private requireSession(): void {
    if (!this.session || !this.account) {
      throw new ApiError(
        'HTTP 401',
        401,
        JSON.stringify({ message: 'Не авторизован' }),
      );
    }
  }

  private openSession(): LoginResult {
    this.session = this.userOf();
    return { accessToken: DemoEngine.SESSION_TOKEN, user: { ...this.session } };
  }

  private userOf(): User {
    const account = this.account!;
    return {
      id: DEMO_GUEST_ID,
      email: account.email,
      name: account.name,
      role: 'user',
      createdAt: new Date().toISOString(),
    };
  }

  /** сид-брони «других зрителей» + их места в картах сеансов */
  private applySeeds(): void {
    this.bookings = seedBookings();
    this.statsCache = null;
    this.statsAt = 0;
    // CONFIRMED-сиды держат места (как seat_occupancy в Postgres);
    // терминальные FAILED/EXPIRED/CANCELLED — освободили
    for (const b of this.bookings) {
      if (b.status === 'CONFIRMED') {
        b.seats.forEach((s) => this.occupiedFor(b.sessionId).add(s));
      }
    }
  }

  movies(): { source: 'cache' | 'db'; data: Movie[] } {
    const source = this.firstLoad ? 'db' : 'cache';
    this.firstLoad = false;
    // копии: движок мутирует агрегаты рейтинга на месте — вне реактивности;
    // свежие идентичности заставляют карточки увидеть новый рейтинг
    // (сеансы не мутируются, ими можно делиться)
    return { source, data: DEMO_MOVIES.map((m) => ({ ...m })) };
  }

  /** подсказки поиска афиши (этап 30): зеркало suggest API — подстрока
   *  в названии/описании/жанре без учёта регистра, сверху высокий
   *  рейтинг. Источник притворяется живым движком: бейджа «по подстроке»
   *  в демо нет, как нет и деградаций Meilisearch */
  searchMovies(q: string, limit = 8): SearchEnvelope {
    const needle = q.trim().toLowerCase();
    if (!needle) return { source: 'meilisearch', data: [] };
    const data = DEMO_MOVIES.filter((m) =>
      `${m.title} ${m.description} ${m.genre}`.toLowerCase().includes(needle),
    )
      .sort((a, b) => b.ratingAvg - a.ratingAvg || a.title.localeCompare(b.title))
      .slice(0, limit)
      .map((m) => ({
        id: m.id,
        title: m.title,
        genre: m.genre,
        genreIcon: m.genreIcon,
        hue: m.hue,
        ratingAvg: m.ratingAvg,
      }));
    return { source: 'meilisearch', data };
  }

  /** сеанс по id: {фильм, сеанс} или null */
  private findSession(sessionId: string): {
    movie: Movie;
    session: MovieSession;
  } | null {
    for (const movie of DEMO_MOVIES) {
      const session = movie.sessions.find((s) => s.id === sessionId);
      if (session) return { movie, session };
    }
    return null;
  }

  /**
   * Детерминированный «посев» занятости: без случайностей, чтобы демо
   * выглядело живым, а тесты — стабильными (~20% зала занято).
   * Ключ — sessionId: у каждого сеанса свой посев.
   */
  private occupiedFor(sessionId: string): Set<string> {
    let seats = this.occupied.get(sessionId);
    if (!seats) {
      seats = new Set<string>();
      let h = 0;
      for (const ch of sessionId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      for (const code of allSeatCodes()) {
        const [row, num] = code.split('-').map(Number);
        if ((h + row * 7 + num * 3) % 5 === 0) seats.add(code);
      }
      this.occupied.set(sessionId, seats);
    }
    return seats;
  }

  seatMap(sessionId: string): SeatMap {
    if (!this.findSession(sessionId)) {
      throw new Error('Сеанс не найден');
    }
    const occupied = [...this.occupiedFor(sessionId)].sort(compareSeats);
    return {
      sessionId,
      layout: { rows: HALL_ROWS, seatsPerRow: HALL_SEATS_PER_ROW },
      occupied,
      free: HALL_CAPACITY - occupied.length,
    };
  }

  /**
   * Цена места сеанса — зеркало GET /api/sessions/:id/price: правила
   * Тарификатора (shared/lib/pricing — векторы сверены с Go-тестами),
   * занятость — та же карта, что видит покупатель. В демо Тарификатор
   * «всегда доступен»: dynamic=true.
   */
  quote(sessionId: string): SessionQuote {
    const found = this.findSession(sessionId);
    if (!found) throw new Error('Сеанс не найден');
    const q = quoteSession({
      sessionId,
      startsAt: found.session.startsAt,
      basePriceRub: found.movie.priceRub,
      occupied: this.occupiedFor(sessionId).size,
      capacity: HALL_CAPACITY,
    });
    return { ...q, sessionAt: found.session.startsAt, dynamic: true };
  }

  /**
   * Живая карта в демо: «другой зритель» занимает или освобождает место,
   * пока открыта модалка выбора. Занимает только свободное — не сиды
   * и не выбор локального пользователя (avoid); освобождает — только
   * места симулянта (viewerSeats). Ветвь освобождения зовёт releaseWaitlist —
   * паритет с четырьмя точками освобождения живого API.
   */
  simulateOtherViewer(
    sessionId: string,
    avoid: string[],
  ): 'taken' | 'released' | 'none' {
    if (!this.findSession(sessionId)) return 'none';
    const releaseBranch = !DEMO_TEST_BUILD && Math.random() < 0.3;
    if (releaseBranch) {
      const mine = this.viewerSeats.get(sessionId);
      if (!mine || mine.size === 0) return 'none';
      const seat = [...mine][Math.floor(Math.random() * mine.size)];
      mine.delete(seat);
      if (mine.size === 0) this.viewerSeats.delete(sessionId);
      this.occupiedFor(sessionId).delete(seat);
      this.releaseWaitlist(sessionId);
      this.notify();
      return 'released';
    }
    const taken = this.occupiedFor(sessionId);
    const avoidSet = new Set(avoid);
    const free = allSeatCodes().filter(
      (code) => !taken.has(code) && !avoidSet.has(code),
    );
    if (free.length === 0) return 'none'; // аншлаг — симулянту нечего занимать
    const seat = free[Math.floor(Math.random() * free.length)];
    taken.add(seat);
    const mine = this.viewerSeats.get(sessionId) ?? new Set<string>();
    mine.add(seat);
    this.viewerSeats.set(sessionId, mine);
    this.notify();
    return 'taken';
  }

  // ── «Идём вместе»: группы в памяти, зеркало GroupsService API ──────
  // Те же правила: выбор ≤ 8 мест, смена выбора снимает готовность,
  // все-готовы без конфликтов → fixed (снятие готовности размораживает),
  // таймаут распадает группу лениво — при следующем обращении.

  /** создать группу на сеанс: создатель — первый участник */
  createGroup(sessionId: string, rawName: unknown): CreateGroupResult {
    if (!this.findSession(sessionId)) {
      throw new ApiError('HTTP 404', 404, '');
    }
    const name = normalizeName(rawName);
    if (name === null) throw new ApiError('HTTP 400', 400, '');
    const code = generateGroupCode();
    const participant: DemoParticipant = {
      id: uuid(),
      name,
      colorIndex: 0,
      seats: [],
      ready: false,
      booked: false,
    };
    const group: DemoGroup = {
      code,
      sessionId,
      status: 'picking',
      participants: new Map([[participant.id, participant]]),
      activityDeadline: Date.now() + this.groupIdleMs,
      fixedAt: null,
    };
    this.groups.set(code, group);
    this.notify();
    return { code, participantId: participant.id, state: this.groupState(group) };
  }

  /** превью по коду (страница приглашения); распавшаяся — ApiError 404 */
  groupPreview(code: string): GroupState {
    const group = this.liveGroup(code);
    if (!group) throw new ApiError('HTTP 404', 404, '');
    return this.groupState(group);
  }

  /** вход по коду: знакомый participantId — та же личность (реконнект) */
  groupJoin(code: string, rawName: unknown, participantId?: string): CreateGroupResult {
    const group = this.liveGroup(code);
    if (!group) throw new ApiError('HTTP 404', 404, '');
    if (participantId && group.participants.has(participantId)) {
      return { code, participantId, state: this.groupState(group) };
    }
    if (group.participants.size >= MAX_PARTICIPANTS) {
      throw new ApiError('HTTP 403', 403, '');
    }
    const name = normalizeName(rawName);
    if (name === null) throw new ApiError('HTTP 400', 400, '');
    const participant: DemoParticipant = {
      id: uuid(),
      name,
      colorIndex: group.participants.size,
      seats: [],
      ready: false,
      booked: false,
    };
    group.participants.set(participant.id, participant);
    this.touchGroup(group);
    this.notify();
    return { code, participantId: participant.id, state: this.groupState(group) };
  }

  /** заменить выбор целиком (только в picking; смена снимает готовность) */
  groupSelect(code: string, participantId: string, seats: string[]): GroupRoomState {
    const group = this.mutateGroup(code, participantId, (p, g) => {
      if (g.status === 'fixed') throw new ApiError('HTTP 409', 409, '');
      if (!isValidSelection(seats)) throw new ApiError('HTTP 400', 400, '');
      const changed = p.seats.join('|') !== seats.join('|');
      p.seats = [...seats];
      if (changed && p.ready) p.ready = false;
    });
    return this.roomStateOf(group, participantId);
  }

  /** готовность: true требует выбор; все готовы без конфликтов → fixed */
  groupReady(code: string, participantId: string, value: boolean): GroupRoomState {
    const group = this.mutateGroup(code, participantId, (p) => {
      if (value && p.seats.length === 0) throw new ApiError('HTTP 409', 409, '');
      p.ready = value;
    });
    return this.roomStateOf(group, participantId);
  }

  /** бейдж «забронировал» после оформления своих мест */
  groupBooked(code: string, participantId: string): GroupRoomState {
    const group = this.mutateGroup(code, participantId, (p) => {
      p.booked = true;
    });
    return this.roomStateOf(group, participantId);
  }

  /** выйти совсем; последним — распад (null) */
  groupLeave(code: string, participantId: string): GroupRoomState | null {
    const group = this.liveGroup(code);
    if (!group || !group.participants.has(participantId)) {
      throw new ApiError('HTTP 404', 404, '');
    }
    group.participants.delete(participantId);
    if (group.participants.size === 0) {
      this.groups.delete(code);
      this.notify();
      return null;
    }
    this.recomputeGroup(group);
    this.touchGroup(group);
    this.notify();
    return this.roomStateOf(group, participantId);
  }

  /** комнатное состояние для сокета-«участника» (демо: занятость из карты) */
  groupRoomState(code: string, participantId: string): GroupRoomState {
    const group = this.liveGroup(code);
    if (!group) throw new ApiError('HTTP 404', 404, '');
    return this.roomStateOf(group, participantId);
  }

  /**
   * Шаг симулированного друга «Ани» — по одному действию на вызов,
   * чтобы витрина и Playwright водили сценарий темпом страницы:
   * join → выбор двух мест (не моих и не занятых) → готовность.
   * avoid — места локального пользователя, их друг не оспаривает.
   */
  groupFriendStep(code: string, avoid: string[]): 'join' | 'select' | 'ready' | 'none' {
    const group = this.liveGroup(code);
    if (!group) return 'none';
    const friend = [...group.participants.values()].find((p) => p.id.startsWith('demo-friend'));
    if (!friend) {
      if (group.status === 'fixed') return 'none';
      const participant: DemoParticipant = {
        id: `demo-friend-${uuid()}`,
        name: 'Аня',
        colorIndex: group.participants.size,
        seats: [],
        ready: false,
        booked: false,
      };
      group.participants.set(participant.id, participant);
      this.touchGroup(group);
      this.notify();
      return 'join';
    }
    if (friend.seats.length === 0) {
      const taken = this.occupiedFor(group.sessionId);
      const avoidSet = new Set([...avoid, ...friend.seats]);
      const free = allSeatCodes().filter(
        (code2) => !taken.has(code2) && !avoidSet.has(code2),
      );
      const pick = free.slice(0, 2);
      if (pick.length === 0) return 'none';
      friend.seats = pick;
      this.touchGroup(group);
      this.notify();
      return 'select';
    }
    if (!friend.ready) {
      friend.ready = true;
      this.recomputeGroup(group);
      this.touchGroup(group);
      this.notify();
      return 'ready';
    }
    return 'none';
  }

  /** живая группа с ленивой экспирацией по таймауту */
  private liveGroup(code: string): DemoGroup | null {
    const group = this.groups.get(code);
    if (!group) return null;
    const deadline =
      group.status === 'fixed' && group.fixedAt !== null
        ? group.fixedAt + this.groupFixedMs
        : group.activityDeadline;
    if (Date.now() >= deadline) {
      this.groups.delete(code);
      this.notify();
      return null;
    }
    return group;
  }

  /** мутация участника с пересчётом статуса и тачем активности */
  private mutateGroup(
    code: string,
    participantId: string,
    op: (participant: DemoParticipant, group: DemoGroup) => void,
  ): DemoGroup {
    const group = this.liveGroup(code);
    if (!group) throw new ApiError('HTTP 404', 404, '');
    const participant = group.participants.get(participantId);
    if (!participant) throw new ApiError('HTTP 404', 404, '');
    op(participant, group);
    this.recomputeGroup(group);
    this.touchGroup(group);
    this.notify();
    return group;
  }

  /** статус-машина: все готовы без конфликтов → fixed, иначе picking */
  private recomputeGroup(group: DemoGroup): void {
    const participants = [...group.participants.values()];
    if (everyoneReady(participants) && selectionConflicts(participants).size === 0) {
      if (group.status !== 'fixed') group.fixedAt = Date.now();
      group.status = 'fixed';
    } else {
      group.status = 'picking';
      group.fixedAt = null;
    }
  }

  /** активность продлевает только picking-окно */
  private touchGroup(group: DemoGroup): void {
    if (group.status === 'picking') {
      group.activityDeadline = Date.now() + this.groupIdleMs;
    }
  }

  private groupState(group: DemoGroup): GroupState {
    const participants = [...group.participants.values()];
    const deadline =
      group.status === 'fixed' && group.fixedAt !== null
        ? group.fixedAt + this.groupFixedMs
        : group.activityDeadline;
    return {
      code: group.code,
      sessionId: group.sessionId,
      status: group.status,
      expiresAt: deadline,
      conflicts: [...selectionConflicts(participants).keys()],
      participants: participants.map((p) => ({
        id: p.id,
        name: p.name,
        color: colorFor(p.colorIndex),
        seats: [...p.seats],
        ready: p.ready,
        booked: p.booked,
      })),
    };
  }

  /** комнатное состояние: + занятость сеанса, + онлайн (в демо все живы) */
  private roomStateOf(group: DemoGroup, participantId: string): GroupRoomState {
    const base = this.groupState(group);
    const occupied = [...this.occupiedFor(group.sessionId)].sort(compareSeats);
    return {
      ...base,
      occupied,
      you: group.participants.has(participantId) ? participantId : null,
      participants: base.participants.map((p) => ({
        ...p,
        online: true,
      })),
    };
  }

  list(): Booking[] {
    // новые брони unshift-ятся, поэтому массив уже отсортирован по дате
    return [...this.bookings];
  }

  stats(): BookingStats {
    const stats: BookingStats = {
      PENDING_PAYMENT: 0,
      PENDING: 0,
      CONFIRMED: 0,
      FAILED: 0,
      EXPIRED: 0,
      CANCELLING: 0,
      CANCELLED: 0,
    };
    for (const b of this.bookings) stats[b.status] += 1;
    return stats;
  }

  // ── Админ-аналитика ─────────────────────────────────────────────────

  /** TTL «кэша» аналитики — как ADMIN_STATS_KEY в API (30 c) */
  private static STATS_TTL_MS = 30_000;

  /**
   * Миниатюра GET /api/admin/stats: агрегаты дашборда из состояния движка,
   * конверт {source, data} с «кэшем» 30 c — как Redis в боевом эндпоинте
   * (пересчёт и в live, и в демо виден не мгновенно, а по TTL).
   */
  adminStats(): AdminStatsEnvelope {
    const fresh =
      this.statsCache !== null && Date.now() - this.statsAt < DemoEngine.STATS_TTL_MS;
    if (this.statsCache && fresh) {
      return { source: 'cache', data: plainCopy(this.statsCache) };
    }
    const data = this.computeAdminStats();
    this.statsCache = data;
    this.statsAt = Date.now();
    return { source: 'db', data: plainCopy(data) };
  }

  private computeAdminStats(): AdminStats {
    const now = Date.now();
    // предстоящие сеансы всех фильмов по возрастанию времени
    const upcoming = DEMO_MOVIES.flatMap((m) =>
      m.sessions
        .filter((s) => Date.parse(s.startsAt) >= now)
        .map((s) => ({
          id: s.id,
          movieTitle: m.title,
          hall: s.hall,
          startsAt: new Date(s.startsAt),
        })),
    ).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());

    // занятость — та же карта, что видит покупатель в seatMap
    const occupiedBySession = new Map(
      upcoming.map((s) => [s.id, this.occupiedFor(s.id).size]),
    );
    const titles = new Map(DEMO_MOVIES.map((m) => [m.id, m.title]));
    const ratings = ratingAgg(this.reviews);
    const occ = sessionOccupancy(upcoming, occupiedBySession);

    return {
      totals: adminTotals(this.bookings, {
        moviesCount: DEMO_MOVIES.length,
        reviewsCount: ratings.count,
        avgRating: ratings.avg,
        upcomingAvgPct: occ.avgPct,
      }),
      byStatus: countByStatus(this.bookings),
      topMovies: topMovies(this.bookings, titles),
      upcomingSessions: occ.list,
      revenueByDay: revenueByDay(this.bookings),
    };
  }

  /**
   * Миниатюра GET /api/analytics/insights: витрина «Поведение» из
   * детерминированных чисел по сидам фильмов — на Pages-демо страница
   * живая, цифры стабильны между перезагрузками (конверт как у прокси).
   */
  behaviorInsights(): BehaviorInsightsEnvelope {
    return { available: true, data: plainCopy(demoBehavior()) };
  }

  // ── Промокоды: симуляция promos-модуля API ────────────────────────
  // Коды ошибок и тексты — те же, что у живого API: превью не списывает
  // активацию, списание — в pay, гонку за последний код решает счётчик.

  /** список для админки: свежие сверху, копии (движок не реактивен) */
  listPromos(): Promo[] {
    return [...this.promos]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((p) => ({ ...p }));
  }

  createPromo(payload: CreatePromoPayload): Promo {
    if (!PROMO_CODE_RE.test(payload.code.trim())) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        message: 'Код: 3–32 символа — латиница, цифры и дефис',
      }));
    }
    if (payload.kind === 'percent' && payload.value > 99) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        message: 'Процент скидки — не больше 99',
      }));
    }
    const expiresAt = new Date(payload.expiresAt);
    if (expiresAt.getTime() <= Date.now()) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        message: 'Срок действия промокода должен быть в будущем',
      }));
    }
    const code = normalizePromoCode(payload.code);
    if (this.promos.some((p) => p.code === code)) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Промокод ${code} уже существует`,
        code: 'promoExists',
      }));
    }
    const promo: Promo = {
      id: uuid(),
      code,
      kind: payload.kind,
      value: payload.value,
      maxActivations: payload.maxActivations,
      usedCount: 0,
      expiresAt: expiresAt.toISOString(),
      createdAt: new Date().toISOString(),
    };
    this.promos.push(promo);
    return { ...promo };
  }

  /** превью на брони без списания — как POST /promos/validate */
  validatePromo(payload: ValidatePromoPayload): PromoPreview {
    const booking = this.bookings.find((b) => b.id === payload.bookingId);
    if (!booking) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Бронь не найдена',
      }));
    }
    if (booking.status !== 'PENDING_PAYMENT') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Промокод применяется только к бронь, ждущей оплаты (сейчас: ${booking.status})`,
        status: booking.status,
      }));
    }
    const promo = this.activePromo(payload.code);
    const discountRub = promoDiscount(booking.totalRub, promo.kind, promo.value);
    return {
      code: promo.code,
      kind: promo.kind,
      value: promo.value,
      discountRub,
      totalRub: booking.totalRub - discountRub,
    };
  }

  /** активный промокод по коду либо ApiError-причина (404/410/409) */
  private activePromo(raw: string): Promo {
    const code = normalizePromoCode(raw);
    const promo = this.promos.find((p) => p.code === code);
    if (!promo) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Промокод не найден',
        code: 'promoNotFound',
      }));
    }
    if (Date.parse(promo.expiresAt) <= Date.now()) {
      throw new ApiError('HTTP 410', 410, JSON.stringify({
        statusCode: 410,
        error: 'Gone',
        message: `Срок действия промокода ${promo.code} истёк`,
        code: 'promoExpired',
      }));
    }
    if (promo.usedCount >= promo.maxActivations) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Лимит активаций промокода ${promo.code} исчерпан`,
        code: 'promoExhausted',
      }));
    }
    return promo;
  }

  create(payload: CreateBookingPayload): Booking {
    // лимит первым делом — как гвард API до валидации тела: 429 бьёт 400/409
    this.takeToken(
      'bookings.create',
      this.session?.id ?? DEMO_GUEST_ID,
      DEMO_RATE_BOOKINGS_PER_MIN,
    );
    const found = this.findSession(payload.sessionId);
    if (!found) throw new Error('Сеанс не найден');
    const { movie, session } = found;

    const seats = [...new Set(payload.seats)].sort(compareSeats);
    const invalid = seats.filter((s) => !isValidSeat(s));
    if (invalid.length > 0) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        statusCode: 400,
        message: `Некорректные места: ${invalid.join(', ')}`,
      }));
    }

    // уникальный констрейнт (session_id, seat) в миниатюре
    const occupied = this.occupiedFor(session.id);
    const seatsTaken = seats.filter((s) => occupied.has(s));
    if (seatsTaken.length > 0) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Места уже заняты: ${seatsTaken.join(', ')}`,
        seatsTaken,
      }));
    }
    // цена места — квот «Тарификатора» до занятия мест: чек фиксирует
    // цену момента брони (как create() в API — квот до транзакции)
    const quote = this.quote(session.id);

    seats.forEach((s) => occupied.add(s));

    const booking: Booking = {
      id: uuid(),
      movieId: movie.id,
      movieTitle: movie.title,
      movieHue: movie.hue,
      movieGenreIcon: movie.genreIcon,
      sessionId: session.id,
      sessionAt: session.startsAt,
      hall: session.hall,
      customerName: (payload.customerName ?? 'Гость').trim(),
      // демо-режим без токенов — владелец не привязывается (как брони до авторизации в API)
      userId: null,
      seats,
      totalRub: quote.priceRub * seats.length,
      promoCode: null,
      discountRub: null,
      bonusSpent: null,
      giftCode: null,
      giftSpent: null,
      fraudHold: false,
      isSplit: false,
      status: 'PENDING_PAYMENT',
      expiresAt: new Date(Date.now() + DEMO_PAYMENT_TIMEOUT_MS).toISOString(),
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.bookings.unshift(booking);
    // бронь создана — запись в листе ожидания этого сеанса больше не нужна
    for (const w of this.waitlist) {
      if (w.sessionId === session.id && w.userId === DEMO_GUEST_ID) {
        w.status = 'LEFT';
      }
    }
    this.notify();

    // wait-очередь демо: по истечении окна оплаты неоплаченная бронь гасится
    this.expiryTimers.set(
      booking.id,
      setTimeout(() => {
        this.expiryTimers.delete(booking.id);
        if (booking.status !== 'PENDING_PAYMENT') return; // успел заплатить/отменить
        booking.status = 'EXPIRED';
        booking.message = 'Время оплаты истекло. Бронь отменена, места снова в продаже.';
        booking.processedBy = 'go-worker (демо)';
        booking.processedAt = new Date().toISOString();
        const occupiedSet = this.occupiedFor(booking.sessionId);
        booking.seats.forEach((s) => occupiedSet.delete(s));
        // оплаченные к этому моменту доли «Скинулись» — деньги вернулись
        this.reverseShares(booking, 'RELEASED');
        this.releaseWaitlist(booking.sessionId);
        this.notify();
      }, DEMO_PAYMENT_TIMEOUT_MS),
    );

    return booking;
  }

  /**
   * Мгновенный чекаут — миниатюра POST /bookings/checkout (новый поток
   * оплаты за флагом checkout.new_flow): та же композиция create/pay,
   * что в API, — бронь и запуск оплаты одним вызовом, ответ уже PENDING,
   * вердикт вынесет «воркер». Отказ оплаты (промокод/бонусы) не
   * разворачивает бронь: она честно ждёт в PENDING_PAYMENT, старый
   * поток дооплатит отдельно. Гонку мест решает create (409 seatsTaken).
   *
   * Этап 36: перед бронёй — скоринг «Детектива» (зеркало правил Go).
   * block — 409 fraudBlocked, брони нет; review — бронь с fraudHold,
   * оплата не запускается, решение принимает человек в витрине админки;
   * allow — как раньше. Срез фактов — те же поля, что API шлёт по gRPC.
   */
  checkout(payload: CheckoutPayload): Booking {
    // оценка чека по базовой цене: для правил важен порядок величины
    const found = this.findSession(payload.sessionId);
    if (!found) throw new Error('Сеанс не найден');
    const seats = [...new Set(payload.seats)];
    const facts = this.fraudFacts(
      seats.length,
      found.movie.priceRub * seats.length,
    );
    const scored = scoreFraud(facts);

    if (scored.verdict === 'block') {
      // брони нет — решение в витрине под синтетическим id
      this.fraudSeq += 1;
      this.recordFraudDecision(`demo-fraud-${this.fraudSeq}`, facts, scored);
      this.notify();
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Антифрод отказал в покупке — обратитесь в поддержку',
        code: 'fraudBlocked',
        score: scored.score,
        reasons: scored.reasons,
      }));
    }

    const booking = this.create(payload);
    this.recordFraudDecision(booking.id, facts, scored);

    if (scored.verdict === 'review') {
      booking.fraudHold = true;
      booking.message =
        'Бронь на ручной проверке антифрода — оплата после решения';
      this.notify();
      return booking;
    }

    return this.pay(
      booking.id,
      payload.promoCode,
      payload.useBonuses,
      payload.giftCode,
    );
  }

  /** срез истории гостя для скоринга — зеркало fraudSnapshotOf в API */
  private fraudFacts(seatsCount: number, totalRub: number): FraudFacts {
    const dayAgo = Date.now() - 24 * 3_600_000;
    // брони гостя (userId null): сид-«другие зрители» не в счёте
    const own = this.bookings.filter(
      (b) => b.userId === null && Date.parse(b.createdAt) > dayAgo,
    );
    return {
      seatsCount,
      totalRub,
      accountAgeDays: Math.floor(
        (Date.now() - this.guestSince.getTime()) / 86_400_000,
      ),
      bookings24h: own.length,
      cancels24h: own.filter(
        (b) => b.status === 'CANCELLED' || b.status === 'EXPIRED',
      ).length,
      failed24h: own.filter((b) => b.status === 'FAILED').length,
    };
  }

  /** записать решение в витрину (свежими сверху), вернуть копию */
  private recordFraudDecision(
    bookingId: string,
    facts: FraudFacts,
    scored: ReturnType<typeof scoreFraud>,
  ): FraudDecision {
    const decision: FraudDecision = {
      bookingId,
      score: scored.score,
      verdict: scored.verdict,
      reasons: [...scored.reasons],
      facts: { ...facts },
      status: fraudInitialStatus(scored.verdict),
      resolvedBy: null,
      resolvedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.fraudDecisions.unshift(decision);
    return { ...decision, facts: { ...decision.facts } };
  }

  /**
   * Оплата: PENDING_PAYMENT → PENDING (условный переход — 409 иначе),
   * затем «воркер» проводит платёж. Миниатюра POST /bookings/:id/pay.
   * Промокод, бонусы и гифт-карта — как в транзакции API: сначала
   * валидация (промо жив, бонусы в лимите и на счету, карта активна и
   * не просрочена), потом «коммит» — отказ ничего не мутирует (бронь
   * остаётся payable, активация не списана). Бонусы списываются после
   * скидки: лимит «половина чека» — от остатка; карта — последней,
   * деньгами: закрывает хвост частично или целиком.
   *
   * Бронь на холде антифрода (fraudHold) плату не принимает — 409
   * fraudReview, как pay() в API; system-вызов (одобрение ревью) холд
   * обходит намеренно: его и снимает.
   */
  pay(
    id: string,
    promoCode?: string,
    useBonuses?: number,
    giftCode?: string,
    system = false,
  ): Booking {
    const booking = this.bookings.find((b) => b.id === id);
    if (!booking) throw new Error('Бронь не найдена');
    if (booking.fraudHold && booking.status === 'PENDING_PAYMENT' && !system) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь на ручной проверке антифрода — дождитесь решения',
        code: 'fraudReview',
      }));
    }
    if (booking.status !== 'PENDING_PAYMENT') {
      // как условный UPDATE … WHERE status='PENDING_PAYMENT' в API
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Оплатить можно только бронь, ждущую оплаты (сейчас: ${booking.status})`,
        status: booking.status,
      }));
    }
    // разделённая бронь платится долями — обычный путь закрыт (как payLoaded)
    if (booking.isSplit) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь разделена на доли — каждую платят по своей ссылке',
        code: 'splitBooking',
      }));
    }
    // валидация промокода — без мутаций (activePromo бросает 404/410/409)
    const promo = promoCode ? this.activePromo(promoCode) : null;
    const discountRub = promo
      ? promoDiscount(booking.totalRub, promo.kind, promo.value)
      : 0;
    const base = booking.totalRub - discountRub;

    // валидация бонусов: лимит половины чека (после промо) и баланс
    if (useBonuses && useBonuses > Math.floor(base * BONUS_SPEND_LIMIT)) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бонусами можно закрыть не больше половины чека',
        code: 'bonusOverLimit',
      }));
    }
    if (useBonuses && useBonuses > this.bonusBalance()) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Не хватает бонусов: на счету ${this.bonusBalance()}`,
        code: 'bonusInsufficient',
      }));
    }

    // валидация гифт-карты (демо-счёт один — гость и есть владелец,
    // поэтому giftUnavailable из API здесь не нужен): та же
    // последовательность отказов, что в spendInTx + fresh-read в API
    let gift: DemoGift | null = null;
    let giftAmount = 0;
    if (giftCode) {
      const code = normalizeGiftCode(giftCode);
      gift = this.gifts.find((g) => g.code === code) ?? null;
      if (!gift) {
        throw new ApiError('HTTP 404', 404, JSON.stringify({
          statusCode: 404,
          error: 'Not Found',
          message: 'Сертификат с таким кодом не найден',
          code: 'giftNotFound',
        }));
      }
      if (gift.status === 'purchased' || !gift.activatedByDemo) {
        throw new ApiError('HTTP 409', 409, JSON.stringify({
          statusCode: 409,
          error: 'Conflict',
          message: `Сертификат ${gift.code} ещё не активирован — активируйте код на странице «Подарки»`,
          code: 'giftNotYours',
        }));
      }
      if (giftExpired(gift.expiresAt)) {
        throw new ApiError('HTTP 410', 410, JSON.stringify({
          statusCode: 410,
          error: 'Gone',
          message: `Срок действия сертификата ${gift.code} истёк`,
          code: 'giftExpired',
        }));
      }
      if (gift.remainingRub <= 0) {
        throw new ApiError('HTTP 409', 409, JSON.stringify({
          statusCode: 409,
          error: 'Conflict',
          message: `Сертификат ${gift.code} потрачен полностью`,
          code: 'giftExhausted',
        }));
      }
      const rest = base - (useBonuses ?? 0);
      if (rest <= 0) {
        throw new ApiError('HTTP 409', 409, JSON.stringify({
          statusCode: 409,
          error: 'Conflict',
          message: `Чек уже закрыт промокодом и бонусами — сертификат ${gift.code} не нужен`,
          code: 'giftNothingToPay',
        }));
      }
      giftAmount = giftSpendAmount(gift.remainingRub, rest);
    }

    // «коммит транзакции»: активация, статус, списание, финальная сумма
    if (promo) promo.usedCount += 1; // атомарный инкремент в миниатюре
    const timer = this.expiryTimers.get(booking.id);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(booking.id);
    }
    booking.status = 'PENDING';
    if (promo) {
      booking.promoCode = promo.code;
      booking.discountRub = discountRub;
    }
    if (useBonuses) {
      booking.bonusSpent = useBonuses;
      this.pushBonus({
        kind: 'spend',
        reason: 'payment',
        amount: useBonuses,
        bookingId: booking.id,
      });
    }
    if (gift) {
      gift.remainingRub -= giftAmount;
      if (gift.remainingRub === 0) gift.status = 'exhausted';
      booking.giftCode = gift.code;
      booking.giftSpent = giftAmount;
      this.giftSpends.push({
        certificateId: gift.id,
        bookingId: booking.id,
        amount: giftAmount,
        reversedAt: null,
      });
    }
    booking.totalRub = base - (useBonuses ?? 0) - giftAmount;
    this.notify();

    this.scheduleVerdict(booking);
    return booking;
  }

  /** «Go-воркер»: та же задержка и вероятность успеха, что в services/ticket-worker */
  private scheduleVerdict(booking: Booking): void {
    const delay = MIN_MS + Math.random() * (MAX_MS - MIN_MS);
    setTimeout(() => {
      // тестовая сборка: вердикт всегда успешен — FAILED-ветка у драйвера
      const ok = DEMO_TEST_BUILD || Math.random() < SUCCESS_RATE;
      booking.status = ok ? 'CONFIRMED' : 'FAILED';
      booking.message = ok
        ? `Оплата ${booking.totalRub} ₽ прошла. Места ${booking.seats.join(', ')}. Приятного просмотра!`
        : `Платёж отклонён банком (код ${10 + Math.floor(Math.random() * 90)}). Бронь отменена, деньги не списаны.`;
      booking.processedBy = 'go-worker (демо)';
      booking.processedAt = new Date().toISOString();
      if (ok) {
        // кэшбэк: базовый процент + прибавка уровня «Киноман» — ставка
        // считается от трат, ВКЛЮЧАЯ эту оплату (бронь уже CONFIRMED),
        // покупка на пороге сразу зарабатывает новую ставку — как
        // handleProcessed в API
        const tier = loyaltyTierOf(this.loyaltySpentRub());
        const cashback = cashbackFor(
          booking.totalRub,
          DEMO_CASHBACK_PERCENT + tier.cashbackBonusPercent,
        );
        if (cashback > 0) {
          this.pushBonus({
            kind: 'accrual',
            reason: 'cashback',
            amount: cashback,
            bookingId: booking.id,
          });
        }
        // welcome по приглашению: первая оплаченная бронь — как захват
        // referral_rewarded_at в API; 300 пригласившему в демо некому
        // показать (счёт один), своя половина награды — вот она
        if (this.account?.invitedByReferral && !this.referralRewarded) {
          this.referralRewarded = true;
          this.pushBonus({
            kind: 'accrual',
            reason: 'referral_welcome',
            amount: DEMO_REFERRAL_BONUS_FRIEND,
            bookingId: booking.id,
          });
        }
        // КиноСоветник: «сходил на фильм» — сигнал профиля рекомендаций
        const movie = DEMO_MOVIES.find((m) => m.id === booking.movieId);
        if (movie) {
          this.pushSignal({
            movieId: booking.movieId,
            genre: movie.genre,
            kind: 'booking',
            rating: 0,
            dedupKey: `booking:${booking.id}`,
          });
        }
        // напоминание «скоро сеанс» — как ScheduleReminder gRPC в API:
        // письмо взводится вердиктом CONFIRMED, гасится возвратом
        this.armReminder(booking);
      } else {
        // оплата не прошла — места возвращаются в продажу (как в API),
        // списанные бонусы возвращаются на счёт
        const occupiedSet = this.occupiedFor(booking.sessionId);
        booking.seats.forEach((s) => occupiedSet.delete(s));
        // предоплаченные доли возвращаются плательщикам (как FAILED-вердикт API)
        this.reverseShares(booking, 'REFUNDED');
        this.releaseWaitlist(booking.sessionId);
        if (booking.bonusSpent) {
          this.pushBonus({
            kind: 'accrual',
            reason: 'payment_failed',
            amount: booking.bonusSpent,
            bookingId: booking.id,
          });
        }
        // деньги сертификата возвращаются на карту (идемпотентно —
        // помеченные траты не разворачиваются повторно)
        if (booking.giftSpent) this.reverseGiftSpends(booking.id);
      }
      this.notify();
    }, delay);
  }

  /**
   * Напоминание «скоро сеанс» — зеркало ScheduleReminder gRPC: таймер
   * на «сеанс − окно»; упущенное окно — не раньше минимума, дальний
   * сеанс — не позже максимума (сид-сеансы через часы и дни, а письмо
   * должно прийти за один визит в демо). Сработавший таймер проверяет
   * статус: возврат к этому моменту письмо уже погасил.
   */
  private armReminder(booking: Booking): void {
    const sessionAt = Date.parse(booking.sessionAt);
    if (!Number.isFinite(sessionAt) || sessionAt <= Date.now()) return; // сеанс прошёл
    const delay = Math.min(
      Math.max(sessionAt - DEMO_REMINDER_LEAD_MS - Date.now(), REMINDER_DELAY_MIN_MS),
      REMINDER_DELAY_MAX_MS,
    );
    const timer = setTimeout(() => {
      this.reminderTimers.delete(booking.id);
      if (booking.status !== 'CONFIRMED') return; // письмо погашено возвратом
      this.remindersSent.unshift({
        userId: booking.userId ?? DEMO_GUEST_ID,
        bookingId: booking.id,
        movieId: booking.movieId,
        movieTitle: booking.movieTitle,
        hall: booking.hall,
        sessionAt: booking.sessionAt,
        seats: [...booking.seats],
        remindedAt: new Date().toISOString(),
      });
      this.notify();
    }, delay);
    this.reminderTimers.set(booking.id, timer);
  }

  /** отправленные напоминания — копии, свежими сверху (стор витрины) */
  reminders(): ReminderStreamEvent[] {
    return this.remindersSent.map((r) => ({ ...r, seats: [...r.seats] }));
  }

  /**
   * Витрина решений антифрода — зеркало GET /admin/fraud: свежими
   * сверху, опциональный статус-фильтр (pending_review — рабочая
   * очередь). Копии: витрина не мутирует движок.
   */
  fraudDecisionsList(status?: FraudDecisionStatus): FraudDecision[] {
    const rows = status
      ? this.fraudDecisions.filter((d) => d.status === status)
      : this.fraudDecisions;
    return rows.map((d) => ({ ...d, facts: { ...d.facts } }));
  }

  /**
   * Решение человека по брони из очереди ревью — зеркало POST
   * /admin/fraud/:bookingId/resolve: сначала аудит (статус решения),
   * затем бизнес-шаг. approve — системная оплата (холд снимает само
   * действие), reject — отмена с возвратом мест. Гонку двух кликов
   * решает статус решения, бронь вне PENDING_PAYMENT — честный 409
   * fraudResolveConflict при зафиксированном решении.
   */
  resolveFraud(
    bookingId: string,
    action: 'approve' | 'reject',
    by: string,
  ): { resolved: string; booking: Booking } {
    const decision = this.fraudDecisions.find(
      (d) => d.bookingId === bookingId,
    );
    if (!decision) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Решение антифрода не найдено',
        code: 'fraudDecisionNotFound',
        bookingId,
      }));
    }
    if (decision.status !== 'pending_review') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Решение уже закрыто',
        code: 'fraudAlreadyResolved',
        bookingId,
      }));
    }

    // аудит решения — до бизнес-шага: конфликт ниже его не откатывает
    decision.status = action === 'approve' ? 'approved' : 'rejected';
    decision.resolvedBy = by;
    decision.resolvedAt = new Date().toISOString();

    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking || booking.status !== 'PENDING_PAYMENT') {
      this.notify();
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message:
          'Решение зафиксировано, но бронь уже закрыта иначе (таймаут резерва)',
        code: 'fraudResolveConflict',
        bookingId,
      }));
    }

    if (action === 'approve') {
      // системная оплата: pay с system=true обходит проверку холда
      const paid = this.pay(bookingId, undefined, undefined, undefined, true);
      return { resolved: 'approved', booking: paid };
    }
    const cancelled = this.cancel(bookingId);
    return { resolved: 'rejected', booking: cancelled };
  }

  /**
   * Отмена брони. Неоплаченная (PENDING_PAYMENT) закрывается сразу, без
   * «воркера» — возвращать нечего, места освобождаются немедленно.
   * Подтверждённая (CONFIRMED) запускает сагу: CANCELLING, затем «возврат
   * платежа» — те же тайминги и вероятность отказа, что у Go-воркера.
   * Успех освобождает места, отказ откатывает бронь в CONFIRMED.
   */
  cancel(id: string): Booking {
    const booking = this.bookings.find((b) => b.id === id);
    if (!booking) throw new Error('Бронь не найдена');
    if (booking.status === 'PENDING_PAYMENT') {
      const timer = this.expiryTimers.get(booking.id);
      if (timer) {
        clearTimeout(timer);
        this.expiryTimers.delete(booking.id);
      }
      booking.status = 'CANCELLED';
      booking.message = 'Бронь отменена до оплаты — места снова в продаже';
      const occupiedSet = this.occupiedFor(booking.sessionId);
      booking.seats.forEach((s) => occupiedSet.delete(s));
      // успевшие оплатиться доли разворачиваются (как cancelUnpaid в API)
      this.reverseShares(booking, 'RELEASED');
      this.releaseWaitlist(booking.sessionId);
      this.notify();
      return booking;
    }
    if (booking.status !== 'CONFIRMED') {
      // как условный UPDATE … WHERE status='CONFIRMED' в API
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Отменить можно только неоплаченную или подтверждённую бронь (сейчас: ${booking.status})`,
        status: booking.status,
      }));
    }
    if (
      this.refunds.some(
        (r) => r.bookingId === id && r.status === 'PENDING',
      )
    ) {
      // как в API: сдача в полёте — «банк» вернёт деньги дважды
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Сдача мест ещё ждёт вердикта воркера — отмена после него',
        code: 'refundInProgress',
      }));
    }
    booking.status = 'CANCELLING';
    this.notify();

    const delay = REFUND_MIN_MS + Math.random() * (REFUND_MAX_MS - REFUND_MIN_MS);
    setTimeout(() => {
      // тестовая сборка: возврат всегда проходит (как и оплата выше)
      const ok = DEMO_TEST_BUILD || Math.random() < REFUND_SUCCESS_RATE;
      booking.status = ok ? 'CANCELLED' : 'CONFIRMED';
      booking.message = ok
        ? `Возврат ${booking.totalRub} ₽ зачислен. Места ${booking.seats.join(', ')} снова в продаже.`
        : `Банк отклонил возврат (код ${10 + Math.floor(Math.random() * 90)}). Бронь остаётся подтверждённой, места держатся.`;
      booking.processedBy = 'go-worker (демо)';
      booking.processedAt = new Date().toISOString();
      if (ok) {
        // возврат прошёл — места снова в продаже (как booking.refunded
        // в API), бонусы разворачиваются: списанное вернулось, кэшбэк
        // погасился (но не в минус)
        const occupiedSet = this.occupiedFor(booking.sessionId);
        booking.seats.forEach((s) => occupiedSet.delete(s));
        this.releaseWaitlist(booking.sessionId);
        this.reverseBookingBonuses(booking);
        // предоплаченные доли «Скинулись» возвращаются плательщикам
        this.reverseShares(booking, 'REFUNDED');
        // гифт-деньги — на карту обратно (как reverseForBooking в API)
        this.reverseGiftSpends(booking.id);
        // билеты вернулись — напоминание гасим (как Cancel gRPC в API);
        // REFUND_FAILED-откат ниже по коду сюда не попадает — письмо ждёт
        const reminder = this.reminderTimers.get(booking.id);
        if (reminder) {
          clearTimeout(reminder);
          this.reminderTimers.delete(booking.id);
        }
      }
      this.notify();
    }, delay);

    return booking;
  }

  // ── Сдача мест: частичный возврат — зеркало refundSeats API (этап 42) ──

  /**
   * Сдать часть мест CONFIRMED-брони. Валидации те же, что в API:
   * только подтверждённая, не сплит, подмножество мест, хотя бы одно
   * место остаётся (вернуть все — полная отмена), одна сдача в полёте.
   * Пропорции денег — зеркалом planSeatRefund. Вердикт «банка» — те же
   * задержка и вероятность, что у полной саги отмены; успех худит бронь.
   */
  refundSeats(bookingId: string, rawSeats: string[]): BookingRefund {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Бронь не найдена',
      }));
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Сдавать места можно только у подтверждённой брони (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      }));
    }
    if (booking.isSplit) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message:
          'Бронь разделена на доли «Скинулись» — доли сдаются целиком, места по отдельности не сдать',
        code: 'splitBooking',
      }));
    }
    let plan: SeatRefundPlan;
    try {
      plan = planSeatRefund(
        {
          seats: booking.seats,
          totalRub: booking.totalRub,
          bonusSpent: booking.bonusSpent ?? 0,
          giftSpent: booking.giftSpent ?? 0,
          cashbackRub: this.cashbackOf(booking.id),
        },
        rawSeats,
      );
    } catch (err) {
      if (!(err instanceof RefundPlanError)) throw err;
      if (err.reason === 'unknownSeats') {
        throw new ApiError('HTTP 409', 409, JSON.stringify({
          statusCode: 409,
          error: 'Conflict',
          message: `Эти места брони не принадлежат: ${err.seats.join(', ')}`,
          code: 'unknownSeats',
          seats: err.seats,
        }));
      }
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        statusCode: 400,
        error: 'Bad Request',
        message:
          'Сдать можно часть мест — чтобы вернуть все, отмените бронь целиком',
        code: 'refundAllSeats',
      }));
    }
    if (
      this.refunds.some(
        (r) => r.bookingId === bookingId && r.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Предыдущая сдача мест ещё ждёт вердикта воркера',
        code: 'refundInProgress',
      }));
    }

    const row: BookingRefund = {
      id: `demo-refund-${uuid()}`,
      bookingId,
      seats: plan.seats,
      amountRub: plan.moneyRub,
      bonusBack: plan.bonusRub,
      giftBack: plan.giftRub,
      cashbackBack: plan.cashbackRub,
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.refunds.unshift(row);
    this.notify();

    // «банк»: те же тайминги и вероятность, что у полной саги отмены
    const delay =
      REFUND_MIN_MS + Math.random() * (REFUND_MAX_MS - REFUND_MIN_MS);
    const timer = setTimeout(() => {
      this.refundTimers.delete(row.id);
      this.applyRefundVerdict(row, booking);
    }, delay);
    this.refundTimers.set(row.id, timer);
    return { ...row, seats: [...row.seats] };
  }

  /** история сдач брони — свежими сверху (GET /bookings/:id/refunds) */
  refundHistory(bookingId: string): BookingRefund[] {
    return this.refunds
      .filter((r) => r.bookingId === bookingId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r, seats: [...r.seats] }));
  }

  /** вердикт «банка» по строке сдачи: успех худит бронь, отказ — нет */
  private applyRefundVerdict(row: BookingRefund, booking: Booking): void {
    row.processedBy = 'go-worker (демо)';
    row.processedAt = new Date().toISOString();
    const ok = DEMO_TEST_BUILD || Math.random() < REFUND_SUCCESS_RATE;
    if (!ok) {
      row.status = 'FAILED';
      row.message =
        `Банк отклонил возврат за места ${row.seats.join(', ')} ` +
        `(код ${10 + Math.floor(Math.random() * 90)}). Бронь цела — сдать можно заново.`;
      this.notify();
      return;
    }
    if (booking.status !== 'CONFIRMED') {
      // бронь закрылась, пока сдача летела (успела полная отмена)
      row.status = 'FAILED';
      row.message = 'Бронь уже закрыта — возврат не применён';
      this.notify();
      return;
    }
    row.status = 'REFUNDED';
    row.message =
      `Возврат ${row.amountRub} ₽ за места ${row.seats.join(', ')} зачислен. ` +
      'Остальные места брони работают как работали.';
    booking.seats = booking.seats.filter(
      (seat) => !row.seats.includes(seat),
    );
    booking.totalRub -= row.amountRub;
    if (row.bonusBack > 0) {
      booking.bonusSpent = (booking.bonusSpent ?? 0) - row.bonusBack;
      this.pushBonusAccumulate({
        kind: 'accrual',
        reason: 'refund',
        amount: row.bonusBack,
        bookingId: booking.id,
      });
    }
    if (row.giftBack > 0) {
      booking.giftSpent = (booking.giftSpent ?? 0) - row.giftBack;
      this.reverseGiftSpendsPartial(booking.id, row.giftBack);
    }
    if (row.cashbackBack > 0) {
      // кэшбэк гасится не в минус — забираем сколько есть на счету
      const amount = Math.min(row.cashbackBack, Math.max(this.bonusBalance(), 0));
      if (amount > 0) {
        this.pushBonusAccumulate({
          kind: 'spend',
          reason: 'clawback',
          amount,
          bookingId: booking.id,
        });
      }
    }
    // сданные места снова в продаже + сигнал листу ожидания
    const occupiedSet = this.occupiedFor(booking.sessionId);
    row.seats.forEach((seat) => occupiedSet.delete(seat));
    this.releaseWaitlist(booking.sessionId);
    this.notify();
  }

  // ── Перенос брони: другой сеанс того же фильма — зеркало transfer API (этап 43) ──

  /**
   * Перенести CONFIRMED-бронь на другой сеанс того же фильма. Валидации
   * те же, что в API: только подтверждённая, не сплит, целевой сеанс
   * в будущем, того же фильма и не текущий, окно правил по исходному
   * сеансу, места свободны на целевом, одна сага в полёте. Дельту
   * считает зеркалом planSeatTransfer по цене Тарификатора движка.
   * Вердикт «банка» — тайминги и вероятность той ветви, что тяжелее:
   * доплата идёт с параметрами оплаты, возврат — возврата; равные цены
   * банку не интересны — вердикт без задержки, как у Go-воркера.
   */
  transfer(bookingId: string, targetSessionId: string): BookingTransfer {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Бронь не найдена',
      }));
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Переносить можно только подтверждённую бронь (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      }));
    }
    if (booking.isSplit) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь разделена на доли «Скинулись» — перенос долей не поддерживается',
        code: 'splitBooking',
      }));
    }
    const from = this.findSession(booking.sessionId);
    const to = this.findSession(targetSessionId);
    if (!to) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Целевой сеанс не найден',
      }));
    }

    let plan: SeatTransferPlan;
    try {
      plan = planSeatTransfer(
        {
          sessionId: booking.sessionId,
          movieId: booking.movieId,
          sessionAt: booking.sessionAt,
          seats: booking.seats,
          totalRub: booking.totalRub,
          bonusSpent: booking.bonusSpent ?? 0,
          giftSpent: booking.giftSpent ?? 0,
        },
        {
          sessionId: to.session.id,
          movieId: to.movie.id,
          sessionAt: to.session.startsAt,
          pricePerSeatRub: this.quote(to.session.id).priceRub,
        },
        new Date(),
        DEFAULT_TRANSFER_MIN_HOURS_BEFORE,
      );
    } catch (err) {
      if (!(err instanceof TransferPlanError)) throw err;
      throw this.transferRefusal(err);
    }
    // места должны быть свободны на целевом сеансе — предварительная
    // проверка по живой карте (финальный гвард повторит её в вердикте)
    const taken = plan.seats
      .filter((s) => this.occupiedFor(to.session.id).has(s))
      .sort(compareSeats);
    if (taken.length > 0) {
      throw this.transferRefusal(new TransferPlanError('seatsTaken', taken));
    }
    if (
      this.refunds.some(
        (r) => r.bookingId === bookingId && r.status === 'PENDING',
      )
    ) {
      // деньги одной саги не летят поверх другой (как в API)
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Сдача мест ещё ждёт вердикта воркера — перенос после него',
        code: 'refundInProgress',
      }));
    }
    if (
      this.transfers.some(
        (t) => t.bookingId === bookingId && t.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Предыдущий перенос ещё ждёт вердикта воркера',
        code: 'transferInProgress',
      }));
    }

    const row: BookingTransfer = {
      id: `demo-transfer-${uuid()}`,
      bookingId,
      fromSessionId: from?.session.id ?? booking.sessionId,
      toSessionId: to.session.id,
      seats: plan.seats,
      newTotalRub: plan.newTotalRub,
      deltaRub: plan.deltaRub,
      payRub: plan.payRub,
      moneyBackRub: plan.moneyBackRub,
      bonusBackRub: plan.bonusBackRub,
      giftBackRub: plan.giftBackRub,
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.transfers.unshift(row);
    this.notify();

    // «банк» проводит дельту: доплата — тайминги оплаты, возврат —
    // возврата, безденежный перенос — 0 мс (вердикт без задержки)
    const bankless =
      row.payRub === 0 &&
      row.moneyBackRub === 0 &&
      row.bonusBackRub === 0 &&
      row.giftBackRub === 0;
    const delay = bankless
      ? 0
      : row.payRub > 0
        ? MIN_MS + Math.random() * (MAX_MS - MIN_MS)
        : REFUND_MIN_MS + Math.random() * (REFUND_MAX_MS - REFUND_MIN_MS);
    const timer = setTimeout(() => {
      this.transferTimers.delete(row.id);
      this.applyTransferVerdict(row, booking);
    }, delay);
    this.transferTimers.set(row.id, timer);
    return { ...row, seats: [...row.seats] };
  }

  /** история переносов брони — свежими сверху (GET /bookings/:id/transfers) */
  transferHistory(bookingId: string): BookingTransfer[] {
    return this.transfers
      .filter((t) => t.bookingId === bookingId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => ({ ...t, seats: [...t.seats] }));
  }

  /** план переноса не собрался — честный 400/409 с кодом (как в API) */
  private transferRefusal(err: TransferPlanError): ApiError {
    if (err.reason === 'sameSession' || err.reason === 'differentMovie') {
      return new ApiError('HTTP 400', 400, JSON.stringify({
        statusCode: 400,
        error: 'Bad Request',
        message:
          err.reason === 'sameSession'
            ? 'Бронь уже на этом сеансе'
            : 'Переносить можно только на сеанс того же фильма',
        code: err.reason,
      }));
    }
    if (err.reason === 'seatsTaken') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Места заняты на целевом сеансе: ${err.seats.join(', ')}`,
        code: 'seatsTaken',
        seats: err.seats,
      }));
    }
    if (err.reason === 'badPrice') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Тарификатор не дал цену целевого сеанса — попробуйте позже',
        code: 'badPrice',
      }));
    }
    return new ApiError('HTTP 409', 409, JSON.stringify({
      statusCode: 409,
      error: 'Conflict',
      message:
        err.reason === 'windowClosed'
          ? 'Окно переноса закрыто — до сеанса меньше минимума'
          : 'Целевой сеанс уже начался',
      code: err.reason,
    }));
  }

  /**
   * Вердикт «банка» по строке переноса: успех переезжает бронь (сеанс,
   * зал, чек ± дельта по источникам, занятость мест, письмо «скоро
   * сеанс» под новое время), отказ оставляет на исходном. Гварды
   * применения — как handleTransferSettled API: бронь могла закрыться,
   * места на целевом сеансе могли успеть занять.
   */
  private applyTransferVerdict(row: BookingTransfer, booking: Booking): void {
    row.processedBy = 'go-worker (демо)';
    row.processedAt = new Date().toISOString();
    const seatList = row.seats.join(', ');
    const to = this.findSession(row.toSessionId);
    const bankless =
      row.payRub === 0 &&
      row.moneyBackRub === 0 &&
      row.bonusBackRub === 0 &&
      row.giftBackRub === 0;

    if (booking.status !== 'CONFIRMED' || !to) {
      // бронь закрылась, пока вердикт летел (успела полная отмена)
      row.status = 'FAILED';
      row.message = 'Бронь уже закрыта — перенос не применён';
      this.notify();
      return;
    }
    // финальный гвард гонки «место заняли между запросом и вердиктом»
    const taken = row.seats
      .filter((s) => this.occupiedFor(row.toSessionId).has(s))
      .sort(compareSeats);
    if (taken.length > 0) {
      row.status = 'FAILED';
      row.message = `Места ${taken.join(', ')} успели занять на целевом сеансе — перенос не применён`;
      this.notify();
      return;
    }

    if (!bankless) {
      const ok =
        DEMO_TEST_BUILD ||
        (row.payRub > 0
          ? Math.random() < SUCCESS_RATE
          : Math.random() < REFUND_SUCCESS_RATE);
      if (!ok) {
        row.status = 'FAILED';
        row.message =
          row.payRub > 0
            ? `Банк отклонил доплату ${row.payRub} ₽ (код ${10 + Math.floor(Math.random() * 90)}). Бронь остаётся на сеансе ${booking.sessionAt} — перенос можно повторить.`
            : `Банк отклонил возврат ${row.moneyBackRub} ₽ (код ${10 + Math.floor(Math.random() * 90)}). Бронь остаётся на сеансе ${booking.sessionAt} — перенос можно повторить.`;
        this.notify();
        return;
      }
    }
    row.status = 'SETTLED';
    row.message = bankless
      ? `Цены сеансов равны — перенос без денег. Места ${seatList} закреплены за сеансом ${to.session.startsAt}.`
      : row.payRub > 0
        ? `Доплата ${row.payRub} ₽ прошла. Места ${seatList} переносятся на сеанс ${to.session.startsAt} (зал ${to.session.hall}).`
        : `Возврат ${row.moneyBackRub} ₽ зачислен на исходные источники. Места ${seatList} переносятся на сеанс ${to.session.startsAt} (зал ${to.session.hall}).`;

    // места исходного сеанса возвращаются в продажу ДО переключения:
    // событие листу ожидания берёт sessionId из брони (как в API)
    this.releaseWaitlist(booking.sessionId);

    booking.sessionId = row.toSessionId;
    booking.sessionAt = to.session.startsAt;
    booking.hall = to.session.hall;
    booking.totalRub += row.payRub - row.moneyBackRub;
    if (row.bonusBackRub > 0) {
      booking.bonusSpent = (booking.bonusSpent ?? 0) - row.bonusBackRub;
      this.pushBonusAccumulate({
        kind: 'accrual',
        reason: 'transfer',
        amount: row.bonusBackRub,
        bookingId: booking.id,
      });
    }
    if (row.giftBackRub > 0) {
      booking.giftSpent = (booking.giftSpent ?? 0) - row.giftBackRub;
      this.reverseGiftSpendsPartial(booking.id, row.giftBackRub);
    }
    // занятость переезжает: исходный сеанс теряет места, целевой занимает
    const fromSet = this.occupiedFor(row.fromSessionId);
    row.seats.forEach((s) => fromSet.delete(s));
    const toSet = this.occupiedFor(row.toSessionId);
    row.seats.forEach((s) => toSet.add(s));
    // письмо «скоро сеанс» пересоздаём под новое время (как в API):
    // старое гасим, новое планируем
    const reminder = this.reminderTimers.get(booking.id);
    if (reminder) {
      clearTimeout(reminder);
      this.reminderTimers.delete(booking.id);
    }
    this.armReminder(booking);
    this.notify();
  }

  // ── Пересадка в рамках сеанса: другие места того же сеанса — зеркало reseat API (этап 45) ──

  /**
   * Пересадить CONFIRMED-бронь на другие места того же сеанса. Валидации
   * те же, что в API: только подтверждённая, не сплит, коды мест в зале,
   * нового состава того же размера и он не совпадает с текущим, окно
   * правил по сеансу, места свободны (свои можно оставлять), одна сага
   * в полёте. Денег нет: цена места в сеансе едина, чек не меняется —
   * вердикт «воркера» мгновенный, без «банка» (как безденежный перенос).
   */
  reseat(bookingId: string, seats: string[]): BookingReseat {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Бронь не найдена',
      }));
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Пересаживаться можно только с подтверждённой бронью (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      }));
    }
    if (booking.isSplit) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь разделена на доли «Скинулись» — пересадка долей не поддерживается',
        code: 'splitBooking',
      }));
    }

    let plan: SeatReseatPlan;
    try {
      plan = planSeatReseat(
        {
          sessionId: booking.sessionId,
          sessionAt: booking.sessionAt,
          seats: booking.seats,
        },
        { seats },
        new Date(),
        DEFAULT_RESEAT_MIN_HOURS_BEFORE,
      );
    } catch (err) {
      if (!(err instanceof ReseatPlanError)) throw err;
      throw this.reseatRefusal(err);
    }
    // новые места должны быть свободны — предварительная проверка по
    // живой карте; СВОИ места не мешают (их можно оставить)
    const mine = new Set(booking.seats);
    const taken = plan.toSeats
      .filter((s) => this.occupiedFor(booking.sessionId).has(s) && !mine.has(s))
      .sort(compareSeats);
    if (taken.length > 0) {
      throw this.reseatRefusal(new ReseatPlanError('seatsTaken', taken));
    }
    if (
      this.refunds.some(
        (r) => r.bookingId === bookingId && r.status === 'PENDING',
      )
    ) {
      // деньги одной саги не летят поверх другой (как в API)
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Сдача мест ещё ждёт вердикта воркера — пересадка после него',
        code: 'refundInProgress',
      }));
    }
    if (
      this.transfers.some(
        (t) => t.bookingId === bookingId && t.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Перенос ещё ждёт вердикта воркера — пересадка после него',
        code: 'transferInProgress',
      }));
    }
    if (
      this.reseats.some(
        (r) => r.bookingId === bookingId && r.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Предыдущая пересадка ещё ждёт вердикта воркера',
        code: 'reseatInProgress',
      }));
    }

    const row: BookingReseat = {
      id: `demo-reseat-${uuid()}`,
      bookingId,
      sessionId: booking.sessionId,
      fromSeats: [...plan.fromSeats],
      toSeats: [...plan.toSeats],
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.reseats.unshift(row);
    this.notify();

    // безденежная сага: «банку» нечего проводить — вердикт мгновенный
    const timer = setTimeout(() => {
      this.reseatTimers.delete(row.id);
      this.applyReseatVerdict(row, booking);
    }, 0);
    this.reseatTimers.set(row.id, timer);
    return { ...row, fromSeats: [...row.fromSeats], toSeats: [...row.toSeats] };
  }

  /** история пересадок брони — свежими сверху (GET /bookings/:id/reseats) */
  reseatHistory(bookingId: string): BookingReseat[] {
    return this.reseats
      .filter((r) => r.bookingId === bookingId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r, fromSeats: [...r.fromSeats], toSeats: [...r.toSeats] }));
  }

  /** план пересадки не собрался — честный 400/409 с кодом (как в API) */
  private reseatRefusal(err: ReseatPlanError): ApiError {
    if (err.reason === 'seatsTaken') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Места заняты на сеансе: ${err.seats.join(', ')}`,
        code: 'seatsTaken',
        seats: err.seats,
      }));
    }
    if (err.reason === 'windowClosed') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Окно пересадки закрыто — до сеанса меньше минимума',
        code: 'windowClosed',
      }));
    }
    return new ApiError('HTTP 400', 400, JSON.stringify({
      statusCode: 400,
      error: 'Bad Request',
      message:
        err.reason === 'invalidSeats'
          ? `Таких мест в зале нет: ${err.seats.join(', ')}`
          : err.reason === 'badSeatCount'
            ? 'Пересадка меняет места, но не их число: лишние сначала сдайте, недостающие — новой бронью'
            : 'Эти места уже ваши — пересаживаться не на что',
      code: err.reason,
      ...(err.seats.length > 0 ? { seats: err.seats } : {}),
    }));
  }

  /**
   * Вердикт пересадки: успех переключает места брони и занятость (чек
   * цел — пересадка безденежна), освободившиеся места будят лист
   * ожидания, письмо «скоро сеанс» пересоздаётся с новыми местами.
   * Отказ — только гонка «место успели занять» (как handleReseatSettled
   * API): бронь остаётся на прежних местах.
   */
  private applyReseatVerdict(row: BookingReseat, booking: Booking): void {
    row.processedBy = 'go-worker (демо)';
    row.processedAt = new Date().toISOString();

    if (booking.status !== 'CONFIRMED') {
      // бронь закрылась, пока вердикт летел (успела полная отмена)
      row.status = 'FAILED';
      row.message = 'Бронь уже закрыта — пересадка не применена';
      this.notify();
      return;
    }
    // финальный гвард гонки «место заняли между запросом и вердиктом»;
    // свои места не считаются занятыми — их можно оставлять
    const mine = new Set(booking.seats);
    const taken = row.toSeats
      .filter(
        (s) => this.occupiedFor(row.sessionId).has(s) && !mine.has(s),
      )
      .sort(compareSeats);
    if (taken.length > 0) {
      row.status = 'FAILED';
      row.message = `Места ${taken.join(', ')} успели занять — пересадка не применена`;
      this.notify();
      return;
    }

    row.status = 'SETTLED';
    row.message = `Пересадка без доплаты: места ${row.fromSeats.join(', ')} → ${row.toSeats.join(', ')}.`;

    // освобождающиеся места будят лист ожидания ДО переключения
    // (не все старые: остающиеся за бронью, в продажу не уходят)
    const released = row.fromSeats.filter((s) => !row.toSeats.includes(s));
    if (released.length > 0) {
      this.releaseWaitlist(booking.sessionId);
    }

    booking.seats = [...row.toSeats];
    // занятость переключается: прежние места гасим, новые занимаем
    const set = this.occupiedFor(row.sessionId);
    row.fromSeats.forEach((s) => set.delete(s));
    row.toSeats.forEach((s) => set.add(s));
    // письмо «скоро сеанс» пересоздаётся с новыми местами (время то же)
    const reminder = this.reminderTimers.get(booking.id);
    if (reminder) {
      clearTimeout(reminder);
      this.reminderTimers.delete(booking.id);
    }
    this.armReminder(booking);
    this.notify();
  }

  // ── Дополнение брони: места того же сеанса — зеркало extend API (этап 47) ──

  /**
   * Дополнить CONFIRMED-бронь местами того же сеанса: приехал друг —
   * места рядом. Валидации те же, что в API: только подтверждённая,
   * не сплит, коды мест в зале, набор не пуст и не пересекается с
   * текущим, окно правил по сеансу, добавляемые места свободны (своих
   * в addSeats нет по построению — любая занятость конфликт), одна
   * сага в полёте. Доплата всегда «картой»: цена места (Тарификатор
   * сеанса) × добавляемые места — её проводит «банк» с таймингами
   * оплаты, вердикт SETTLED добавляет места в состав и чек.
   */
  extend(bookingId: string, seats: string[]): BookingExtend {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Бронь не найдена',
      }));
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Дополнять можно только подтверждённую бронь (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      }));
    }
    if (booking.isSplit) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь разделена на доли «Скинулись» — дополнение долей не поддерживается',
        code: 'splitBooking',
      }));
    }

    // цена места своего сеанса — у демо-Тарификатора (гость без уровня)
    const quote = this.quote(booking.sessionId);
    let plan: SeatExtendPlan;
    try {
      plan = planSeatExtend(
        {
          sessionId: booking.sessionId,
          sessionAt: booking.sessionAt,
          seats: booking.seats,
        },
        { seats, pricePerSeatRub: quote.priceRub },
        new Date(),
        DEFAULT_EXTEND_MIN_HOURS_BEFORE,
      );
    } catch (err) {
      if (!(err instanceof ExtendPlanError)) throw err;
      throw this.extendRefusal(err);
    }
    // добавляемые места должны быть свободны — исключения своих строк
    // нет (как в API): addSeats по построению не в составе брони
    const taken = plan.addSeats
      .filter((s) => this.occupiedFor(booking.sessionId).has(s))
      .sort(compareSeats);
    if (taken.length > 0) {
      throw this.extendRefusal(new ExtendPlanError('seatsTaken', taken));
    }
    if (
      this.refunds.some(
        (r) => r.bookingId === bookingId && r.status === 'PENDING',
      )
    ) {
      // деньги одной саги не летят поверх другой (как в API)
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Сдача мест ещё ждёт вердикта воркера — дополните после него',
        code: 'refundInProgress',
      }));
    }
    if (
      this.transfers.some(
        (t) => t.bookingId === bookingId && t.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Перенос ещё ждёт вердикта воркера — дополните после него',
        code: 'transferInProgress',
      }));
    }
    if (
      this.reseats.some(
        (r) => r.bookingId === bookingId && r.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Пересадка ещё ждёт вердикта воркера — дополните после неё',
        code: 'reseatInProgress',
      }));
    }
    if (
      this.extends.some(
        (e) => e.bookingId === bookingId && e.status === 'PENDING',
      )
    ) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Предыдущее дополнение ещё ждёт вердикта воркера',
        code: 'extendInProgress',
      }));
    }

    const row: BookingExtend = {
      id: `demo-extend-${uuid()}`,
      bookingId,
      sessionId: booking.sessionId,
      fromSeats: [...plan.fromSeats],
      addSeats: [...plan.addSeats],
      payRub: plan.payRub,
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.extends.unshift(row);
    this.notify();

    // «банк» проводит доплату — тайминги оплаты (не возврата)
    const delay = MIN_MS + Math.random() * (MAX_MS - MIN_MS);
    const timer = setTimeout(() => {
      this.extendTimers.delete(row.id);
      this.applyExtendVerdict(row, booking);
    }, delay);
    this.extendTimers.set(row.id, timer);
    return {
      ...row,
      fromSeats: [...row.fromSeats],
      addSeats: [...row.addSeats],
    };
  }

  /** история дополнений брони — свежими сверху (GET /bookings/:id/extends) */
  extendHistory(bookingId: string): BookingExtend[] {
    return this.extends
      .filter((e) => e.bookingId === bookingId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((e) => ({ ...e, fromSeats: [...e.fromSeats], addSeats: [...e.addSeats] }));
  }

  /** план дополнения не собрался — честный 400/409 с кодом (как в API) */
  private extendRefusal(err: ExtendPlanError): ApiError {
    if (err.reason === 'seatsTaken') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Места заняты на сеансе: ${err.seats.join(', ')}`,
        code: 'seatsTaken',
        seats: err.seats,
      }));
    }
    if (err.reason === 'windowClosed') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Окно дополнения закрыто — до сеанса меньше минимума',
        code: 'windowClosed',
      }));
    }
    if (err.reason === 'badPrice') {
      return new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Тарификатор не дал цену сеанса — попробуйте позже',
        code: 'badPrice',
      }));
    }
    return new ApiError('HTTP 400', 400, JSON.stringify({
      statusCode: 400,
      error: 'Bad Request',
      message:
        err.reason === 'invalidSeats'
          ? `Таких мест в зале нет: ${err.seats.join(', ')}`
          : err.reason === 'noNewSeats'
            ? 'Пустой набор — нечего добавлять'
            : 'Эти места уже в брони — дополнить можно только новыми',
      code: err.reason,
      ...(err.seats.length > 0 ? { seats: err.seats } : {}),
    }));
  }

  /**
   * Вердикт «банка» по строке дополнения: успех добавляет места в
   * состав и чек (занятость только прибавляется, прежние QR живы),
   * отказ оставляет бронь на прежнем составе — дополнение повторяется.
   * Гварды применения — как handleExtendSettled API: бронь могла
   * закрыться, добавляемые места могли успеть занять (своя строка
   * тоже конфликт — паранойя против дубля занятости).
   */
  private applyExtendVerdict(row: BookingExtend, booking: Booking): void {
    row.processedBy = 'go-worker (демо)';
    row.processedAt = new Date().toISOString();

    if (booking.status !== 'CONFIRMED') {
      // бронь закрылась, пока вердикт летел (успела полная отмена)
      row.status = 'FAILED';
      row.message = 'Бронь уже закрыта — дополнение не применено';
      this.notify();
      return;
    }
    // финальный гвард гонки «место заняли между запросом и вердиктом»:
    // исключения своих строк НЕТ — любая занятость на addSeats конфликт
    const taken = row.addSeats
      .filter((s) => this.occupiedFor(row.sessionId).has(s))
      .sort(compareSeats);
    if (taken.length > 0) {
      row.status = 'FAILED';
      row.message = `Места ${taken.join(', ')} успели занять — дополнение не применено`;
      this.notify();
      return;
    }

    const ok = DEMO_TEST_BUILD || Math.random() < SUCCESS_RATE;
    if (!ok) {
      row.status = 'FAILED';
      row.message = `Банк отклонил доплату ${row.payRub} ₽ (код ${10 + Math.floor(Math.random() * 90)}). Состав брони не изменился — дополнение можно повторить.`;
      this.notify();
      return;
    }

    row.status = 'SETTLED';
    row.message = `Доплата ${row.payRub} ₽ прошла. К составу добавлены места: ${row.addSeats.join(', ')}.`;

    // состав растёт ситом над ЖИВЫМ составом, а не снимком запроса
    // (как в API); чек += доплата
    booking.seats = [
      ...new Set([...booking.seats, ...row.addSeats]),
    ].sort(compareSeats);
    booking.totalRub += row.payRub;
    // занятость только добавляется: прежние строки живы
    const set = this.occupiedFor(row.sessionId);
    row.addSeats.forEach((s) => set.add(s));
    // письмо «скоро сеанс» пересоздаётся с выросшим составом
    const reminder = this.reminderTimers.get(booking.id);
    if (reminder) {
      clearTimeout(reminder);
      this.reminderTimers.delete(booking.id);
    }
    this.armReminder(booking);
    this.notify();
  }

  /** начисленный по брони кэшбэк — база пропорции гашения (ledger) */
  private cashbackOf(bookingId: string): number {
    return this.bonusLedger
      .filter(
        (r) =>
          r.bookingId === bookingId &&
          r.reason === 'cashback' &&
          r.kind === 'accrual',
      )
      .reduce((s, r) => s + r.amount, 0);
  }

  /**
   * Запись в ledger с накоплением — зеркало ON CONFLICT DO UPDATE API:
   * сдач по брони несколько, а уника тройки держит одну строку на
   * причину — повторный реверс добавляет сумму к существующей строке.
   */
  private pushBonusAccumulate(row: {
    kind: BonusKind;
    reason: BonusReason;
    amount: number;
    bookingId: string;
  }): void {
    const existing = this.bonusLedger.find(
      (r) => r.bookingId === row.bookingId && r.reason === row.reason,
    );
    if (existing) {
      existing.amount += row.amount;
      return;
    }
    this.bonusLedger.push({
      id: `demo-bonus-${++this.bonusSeq}`,
      createdAt: new Date().toISOString(),
      ...row,
    });
  }

  /**
   * Частичный возврат трат на карты — зеркало reversePartialForBooking:
   * строки журнала худеют на возвращаемое, обнуленная помечается
   * развёрнутой — полная отмена позже вернёт остаток без дублей.
   */
  private reverseGiftSpendsPartial(bookingId: string, rub: number): void {
    let need = rub;
    for (const spend of this.giftSpends) {
      if (need <= 0) break;
      if (
        spend.bookingId !== bookingId ||
        spend.reversedAt !== null ||
        spend.amount <= 0
      ) {
        continue;
      }
      const take = Math.min(need, spend.amount);
      spend.amount -= take;
      if (spend.amount <= 0) spend.reversedAt = new Date().toISOString();
      const gift = this.gifts.find((g) => g.id === spend.certificateId);
      if (gift) {
        gift.remainingRub += take;
        if (gift.status === 'exhausted') gift.status = 'active';
      }
      need -= take;
    }
  }

  // ── Бонусы: ledger движений в миниатюре ─────────────────────────────
  // Как bonus_transactions в Postgres: записи только добавляются, баланс
  // считается SUM'ом от источника; uq(booking_id, reason) — дубль
  // операции одного типа по бронь не вставляется (идемпотентность).

  /** счёт «гостя демо»: баланс + история свежими сверху */
  // ── КиноСоветник: рекомендации ─────────────────────────────────────
  // Тот же алгоритм, что в Go-сервисе: зеркало shared/lib/recommendation.
  // Сигналы копит движок (бронь CONFIRMED, отзыв), сиды дают истории
  // «прошлых просмотров», чтобы блок жил сразу после входа в демо.

  /** топ «Вам понравится» для демо-зрителя среди текущей афиши */
  recommendations(): RecommendationsDto {
    const candidates = this.movies().data.map((m) => ({
      movieId: m.id,
      title: m.title,
      genre: m.genre,
      ratingAvg: m.ratingAvg ?? 0,
      ratingCount: m.ratingCount ?? 0,
    }));
    const ranked = rankRecommendations(candidates, this.signals);
    return { items: ranked.items, basis: ranked.basis };
  }

  /** сигнал профиля: дубль по dedup-ключу не проходит (как uq в Postgres) */
  private pushSignal(signal: RecSignal): void {
    if (this.signals.some((s) => s.dedupKey === signal.dedupKey)) return;
    this.signals.push(signal);
  }

  myBonuses(limit = 20): BonusAccount {
    return {
      balance: this.bonusBalance(),
      transactions: [...this.bonusLedger]
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, limit)
        .map((t) => ({ ...t })),
    };
  }

  /** реферальная витрина: код + фиксированные демо-друзья */
  myReferrals(): ReferralMy {
    const paid = DEMO_REFERRAL_FRIENDS.filter((f) => f.paid).length;
    return {
      code: DEMO_REFERRAL_CODE,
      bonusInviter: DEMO_REFERRAL_BONUS_INVITER,
      bonusFriend: DEMO_REFERRAL_BONUS_FRIEND,
      totals: {
        invited: DEMO_REFERRAL_FRIENDS.length,
        paid,
        earned: paid * DEMO_REFERRAL_BONUS_INVITER,
      },
      invited: DEMO_REFERRAL_FRIENDS.map((f) => ({ ...f })),
    };
  }

  /** пожизненные траты «Киномана» — CONFIRMED-брони гостя демо; возврат
   *  понижает сумму сменой статуса, как LOYALTY_SPENT_SQL в API */
  private loyaltySpentRub(): number {
    return this.bookings
      .filter((b) => b.userId === null && b.status === 'CONFIRMED')
      .reduce((s, b) => s + b.totalRub, 0);
  }

  /** витрина уровня — зеркало LoyaltyService.my: перки и прогресс */
  myLoyalty(): LoyaltyMy {
    const spent = this.loyaltySpentRub();
    const index = DEMO_LOYALTY_TIERS.indexOf(loyaltyTierOf(spent));
    const tier = DEMO_LOYALTY_TIERS[index];
    const next = DEMO_LOYALTY_TIERS[index + 1] ?? null;
    const span = next ? next.minSpentRub - tier.minSpentRub : 0;
    return {
      code: tier.code,
      name: tier.name,
      lifetimeSpentRub: spent,
      perks: {
        cashbackPercent: DEMO_CASHBACK_PERCENT + tier.cashbackBonusPercent,
        barDiscountPercent: tier.barDiscountPercent,
        demandMarkupWaived: tier.demandMarkupWaived,
      },
      next: next
        ? {
            name: next.name,
            toNextRub: next.minSpentRub - spent,
            // floor, не round: 99,5% при нехватке 1 ₽ — не «100%»
            progressPercent: Math.min(
              100,
              Math.max(0, Math.floor(((spent - tier.minSpentRub) / span) * 100)),
            ),
          }
        : null,
    };
  }

  // ── Гифт-сертификаты: зеркала GiftsService в миниатюре ───────────────

  /** покупка: те же границы номинала и срок, что в API (400 при отказе) */
  buyGift(nominalRub: number): Gift {
    const problem = nominalError(nominalRub);
    if (problem) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({ message: problem }));
    }
    const gift: DemoGift = {
      id: `demo-gift-${(this.giftSeq += 1)}`,
      code: generateGiftCode(),
      nominalRub,
      remainingRub: nominalRub,
      status: 'purchased',
      activatedAt: null,
      expiresAt: inDays(365, 12),
      createdAt: new Date().toISOString(),
      activatedByDemo: false,
      boughtByDemo: true,
    };
    this.gifts.unshift(gift);
    this.notify();
    return this.giftDto(gift);
  }

  /** активация: одноразовая — та же последовательность отказов, что в API */
  activateGift(rawCode: string): Gift {
    const code = normalizeGiftCode(rawCode);
    const gift = this.gifts.find((g) => g.code === code);
    if (!gift) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Сертификат с таким кодом не найден',
        code: 'giftNotFound',
      }));
    }
    if (gift.status !== 'purchased' || gift.activatedByDemo) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Сертификат ${gift.code} уже активирован`,
        code: 'giftAlreadyActivated',
      }));
    }
    if (giftExpired(gift.expiresAt)) {
      throw new ApiError('HTTP 410', 410, JSON.stringify({
        statusCode: 410,
        error: 'Gone',
        message: `Срок действия сертификата ${gift.code} истёк`,
        code: 'giftExpired',
      }));
    }
    gift.status = 'active';
    gift.activatedByDemo = true;
    gift.activatedAt = new Date().toISOString();
    this.notify();
    return this.giftDto(gift);
  }

  /** витрина «Подарки»: свои карты, подаренные коды, живой остаток */
  myGifts(): GiftsMy {
    const mine = this.gifts.filter((g) => g.activatedByDemo);
    const given = this.gifts.filter(
      (g) => g.status === 'purchased' && g.boughtByDemo,
    );
    const live = mine.filter(
      (g) => g.status === 'active' && !giftExpired(g.expiresAt),
    );
    return {
      cards: mine.map((g) => this.giftDto(g)),
      given: given.map((g) => this.giftDto(g)),
      totals: {
        availableRub: live.reduce((acc, g) => acc + g.remainingRub, 0),
        cards: mine.length,
        given: given.length,
      },
    };
  }

  /** копия без служебных полей движка — как GiftDto из API */
  private giftDto(gift: DemoGift): Gift {
    return {
      id: gift.id,
      code: gift.code,
      nominalRub: gift.nominalRub,
      remainingRub: gift.remainingRub,
      status: gift.status,
      activatedAt: gift.activatedAt,
      expiresAt: gift.expiresAt,
      createdAt: gift.createdAt,
    };
  }

  /**
   * Возврат трат брони на карты — зеркало reverseForBooking: захват
   * непомеченных строк, деньги возвращаются ровно один раз, исчерпанная
   * карта оживает (active). Срок не продлевается — как в API.
   */
  private reverseGiftSpends(bookingId: string): void {
    let returned = 0;
    for (const spend of this.giftSpends) {
      if (spend.bookingId !== bookingId || spend.reversedAt !== null) {
        continue;
      }
      spend.reversedAt = new Date().toISOString();
      const gift = this.gifts.find((g) => g.id === spend.certificateId);
      if (!gift) continue;
      gift.remainingRub += spend.amount;
      if (gift.status === 'exhausted') gift.status = 'active';
      returned += spend.amount;
    }
    if (returned > 0) this.notify();
  }

  /** витрина кинобара: все позиции с остатками — проданное остаётся
   *  с soldOut: true (как GET /bar/menu API — «продано», не исчезло) */
  barMenu(): BarMenuItem[] {
    return this.barItems.map((i) => ({ ...i }));
  }

  /**
   * Оформить заказ кинобара — зеркало BarService.create: дубль позиции и
   * пустая корзина — 400, нехватка остатка — 409 с честным сообщением;
   * списание атомарно по строке (в демо один поток, семантика та же).
   * Дальше «Бармен» ведёт заказ таймерами: PREPARING → READY → PICKED_UP
   * (ready демонстрирует «письмо» notification в живом стенде; здесь —
   * статус в «Моих заказах»).
   */
  createBarOrder(payload: CreateBarOrderPayload): BarOrder {
    if (payload.items.length === 0) {
      throw new ApiError('HTTP 400', 400, '{"message":"Корзина пуста"}');
    }
    const seen = new Set<string>();
    for (const line of payload.items) {
      if (seen.has(line.itemId)) {
        throw new ApiError(
          'HTTP 400',
          400,
          '{"message":"Позиция заказа продублирована — укажите количество в qty одной строкой"}',
        );
      }
      seen.add(line.itemId);
      if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > 10) {
        throw new ApiError(
          'HTTP 400',
          400,
          '{"message":"Количество позиции должно быть целым от 1 до 10"}',
        );
      }
    }

    // валидация остатков до списания: отказ ничего не меняет (как откат tx)
    for (const line of payload.items) {
      const item = this.barItems.find((i) => i.id === line.itemId);
      if (!item) {
        throw new ApiError('HTTP 404', 404, '{"message":"Позиция не найдена"}');
      }
      if (item.stock < line.qty) {
        throw new ApiError(
          'HTTP 409',
          409,
          JSON.stringify({
            statusCode: 409,
            error: 'Conflict',
            message: `«${item.name}»: осталось ${item.stock} порц.`,
          }),
        );
      }
    }

    let sessionId: string | null = null;
    let hall: string | null = null;
    let sessionAt: string | null = null;
    if (payload.sessionId) {
      const session = DEMO_MOVIES.flatMap((m) =>
        m.sessions.map((s) => ({ movie: m, session: s })),
      ).find(({ session }) => session.id === payload.sessionId);
      if (!session) {
        throw new ApiError('HTTP 404', 404, '{"message":"Сеанс не найден"}');
      }
      sessionId = session.session.id;
      hall = session.session.hall;
      sessionAt = session.session.startsAt;
    }

    const items = payload.items.map((line) => {
      const item = this.barItems.find((i) => i.id === line.itemId)!;
      item.stock -= line.qty; // списание — сразу, компенсация при отмене
      item.soldOut = item.stock <= 0;
      return { itemId: item.id, name: item.name, priceRub: item.priceRub, qty: line.qty };
    });

    // скидка уровня «Киноман» — снимок перка на момент оформления,
    // как BarService.create: позиции с полными ценами, итог за вычетом
    const gross = items.reduce((s, i) => s + i.priceRub * i.qty, 0);
    const discountPercent = loyaltyTierOf(this.loyaltySpentRub()).barDiscountPercent;
    const order: BarOrder = {
      id: `demo-bar-${++this.barSeq}`,
      status: 'NEW',
      sessionId,
      hall,
      sessionAt,
      totalRub: gross - barDiscountRub(gross, discountPercent),
      loyaltyDiscountPercent: discountPercent,
      items,
      createdAt: new Date().toISOString(),
    };
    this.barOrders.unshift(order);
    this.notify();

    this.scheduleBarman(order);
    return { ...order };
  }

  /** «мои заказы» бара: свежие сверху, копии — как myWaitlist */
  myBarOrders(): BarOrder[] {
    return this.barOrders.map((o) => ({ ...o, items: o.items.map((i) => ({ ...i })) }));
  }

  /**
   * Отмена заказа — зеркало BarService.cancel: только NEW/PREPARING,
   * порции возвращаются на склад, таймеры Бармена гасятся. Выданный и
   * повторно отменяемый — 409, чужого в демо не бывает (счёт один).
   */
  cancelBarOrder(orderId: string): BarOrder {
    const order = this.barOrders.find((o) => o.id === orderId);
    if (!order) throw new ApiError('HTTP 404', 404, '{"message":"Заказ не найден"}');
    if (order.status === 'CANCELLED') {
      throw new ApiError('HTTP 409', 409, '{"message":"Заказ уже отменён"}');
    }
    if (order.status !== 'NEW' && order.status !== 'PREPARING') {
      throw new ApiError(
        'HTTP 409',
        409,
        '{"message":"Заказ уже выдан — отменить нельзя"}',
      );
    }

    this.clearBarTimers(orderId);
    for (const line of order.items) {
      const item = this.barItems.find((i) => i.id === line.itemId);
      if (item) {
        item.stock += line.qty;
        item.soldOut = false;
      }
    }
    order.status = 'CANCELLED';
    this.notify();
    return { ...order };
  }

  /** цепочка статусов «Бармена»: в работа → готов → выдан */
  private scheduleBarman(order: BarOrder): void {
    const steps: BarOrder['status'][] = ['PREPARING', 'READY', 'PICKED_UP'];
    let elapsed = 0;
    const timers = steps.map((status, i) => {
      elapsed += BARMAN_STEP_MS;
      return setTimeout(() => {
        if (order.status === 'CANCELLED') return; // отмена обогнала кнопку
        order.status = status;
        this.notify();
        if (i === steps.length - 1) this.barTimers.delete(order.id);
      }, elapsed);
    });
    this.barTimers.set(order.id, timers);
  }

  /** гасим цепочку таймеров заказа (отмена) */
  private clearBarTimers(orderId: string): void {
    const timers = this.barTimers.get(orderId);
    if (!timers) return;
    timers.forEach((t) => clearTimeout(t));
    this.barTimers.delete(orderId);
  }

  /** баланс: SUM(accrual) − SUM(spend) от источника-ledger */
  private bonusBalance(): number {
    return this.bonusLedger.reduce(
      (s, r) => s + (r.kind === 'accrual' ? r.amount : -r.amount),
      0,
    );
  }

  /** запись в ledger; дубль (booking_id + reason) молча игнорируется */
  private pushBonus(row: {
    kind: BonusKind;
    reason: BonusReason;
    amount: number;
    bookingId: string;
  }): void {
    const dup = this.bonusLedger.some(
      (r) => r.bookingId === row.bookingId && r.reason === row.reason,
    );
    if (dup) return;
    this.bonusLedger.push({
      id: `demo-bonus-${++this.bonusSeq}`,
      createdAt: new Date().toISOString(),
      ...row,
    });
  }

  /** разворот бонусов отменённой брони — как reverseBookingBonuses в API */
  private reverseBookingBonuses(booking: Booking): void {
    const rows = this.bonusLedger.filter((r) => r.bookingId === booking.id);
    const spent = rows.find((r) => r.reason === 'payment')?.amount;
    if (spent) {
      this.pushBonus({
        kind: 'accrual',
        reason: 'refund',
        amount: spent,
        bookingId: booking.id,
      });
    }
    const cashback = rows.find((r) => r.reason === 'cashback')?.amount;
    if (cashback) {
      const amount = Math.min(cashback, Math.max(this.bonusBalance(), 0));
      if (amount > 0) {
        this.pushBonus({
          kind: 'spend',
          reason: 'clawback',
          amount,
          bookingId: booking.id,
        });
      }
    }
  }

  // ── Лист ожидания: честная гонка в миниатюре ────────────────────────
  // Как waitlist_entries + api.waitlist.released в API: очередь по
  // queuedAt, уведомление голове при освобождении места, место НЕ
  // резервируется. «Письмо» демо не пишет — уведомление видно статусом
  // NOTIFIED в /my и всплывашкой (стор ловит переход по onChange).

  /** позиция среди WAITING сеанса (1 — голова); null — уже не в очереди */
  private toWaitlistDto(entry: DemoWaitlistEntry): WaitlistEntry {
    const queue = this.waitlistQueue(entry.sessionId);
    const position = queue.findIndex((w) => w.id === entry.id) + 1;
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      userId: entry.userId,
      status: entry.status,
      position: position || null,
      queuedAt: entry.queuedAt,
      notifiedAt: entry.notifiedAt,
      createdAt: entry.createdAt,
    };
  }

  /** очередь сеанса: WAITING от старейшей к новой (waitingQueue из API) */
  private waitlistQueue(sessionId: string): DemoWaitlistEntry[] {
    return this.waitlist
      .filter((w) => w.sessionId === sessionId && w.status === 'WAITING')
      .sort(
        (a, b) =>
          a.queuedAt.localeCompare(b.queuedAt) || (a.id < b.id ? -1 : 1),
      );
  }

  /** миниатюра POST /waitlist/:sessionId — гварды как в WaitlistService */
  joinWaitlist(sessionId: string): WaitlistEntry {
    const found = this.findSession(sessionId);
    if (!found) throw new Error('Сеанс не найден');
    if (Date.parse(found.session.startsAt) <= Date.now()) {
      throw new ApiError('HTTP 410', 410, JSON.stringify({
        statusCode: 410,
        error: 'Gone',
        message: 'Сеанс уже начался — лист ожидания закрыт',
        code: 'sessionPassed',
      }));
    }
    if (this.occupiedFor(sessionId).size < HALL_CAPACITY) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'На сеансе есть свободные места — лист ожидания не нужен',
        code: 'sessionNotFull',
      }));
    }
    // демо без JWT: записи «гостя демо» (как гостевые брони и отзывы)
    const existing = this.waitlist.find(
      (w) => w.sessionId === sessionId && w.userId === DEMO_GUEST_ID,
    );
    if (existing?.status === 'WAITING') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Вы уже в листе ожидания этого сеанса',
        code: 'waitlistAlready',
      }));
    }
    const now = new Date().toISOString();
    if (existing) {
      // повторный вход после NOTIFIED/LEFT — в конец очереди
      existing.status = 'WAITING';
      existing.queuedAt = now;
      existing.notifiedAt = null;
      this.notify();
      return this.toWaitlistDto(existing);
    }
    const entry: DemoWaitlistEntry = {
      id: uuid(),
      sessionId,
      userId: DEMO_GUEST_ID,
      status: 'WAITING',
      queuedAt: now,
      notifiedAt: null,
      createdAt: now,
    };
    this.waitlist.push(entry);
    this.notify();
    return this.toWaitlistDto(entry);
  }

  /** миниатюра DELETE /waitlist/:sessionId (404 — записи нет) */
  leaveWaitlist(sessionId: string): void {
    const existing = this.waitlist.find(
      (w) => w.sessionId === sessionId && w.userId === DEMO_GUEST_ID,
    );
    if (!existing || existing.status === 'LEFT') {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Запись в листе ожидания не найдена',
        code: 'waitlistEntryNotFound',
      }));
    }
    existing.status = 'LEFT';
    this.notify();
  }

  /** миниатюра GET /waitlist/my: активные записи по будущим сеансам */
  myWaitlist(): MyWaitlistEntry[] {
    return this.waitlist
      .filter((w) => w.userId === DEMO_GUEST_ID && w.status !== 'LEFT')
      .map((w) => {
        const found = this.findSession(w.sessionId)!;
        return {
          ...this.toWaitlistDto(w),
          movieId: found.movie.id,
          movieTitle: found.movie.title,
          hall: found.session.hall,
          startsAt: found.session.startsAt,
        };
      })
      .filter((w) => Date.parse(w.startsAt) > Date.now())
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  }

  /** места освободились — уведомить голову (консьюмер api.waitlist.released) */
  private releaseWaitlist(sessionId: string): void {
    const head = this.waitlistQueue(sessionId)[0];
    if (!head) return;
    head.status = 'NOTIFIED';
    head.notifiedAt = new Date().toISOString();
  }

  // ── QR-билеты: симуляция производной брони ─────────────────────────
  // Как GET /bookings/:id/tickets в API, движок ничего не хранит: билеты
  // выводятся из статуса брони и подписываются DEMO_TICKETS_SECRET
  // (не dev-секрет стенда — подписи демо и live не взаимозаменяемы).

  /** билеты брони: по одному на место; всё, что не CONFIRMED — 409 */
  tickets(bookingId: string): Ticket[] {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Бронь не найдена',
      }));
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Билеты выдаются только по подтверждённой брони (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      }));
    }
    return booking.seats.map((seat) => {
      const canonical = ticketCanonical(booking.id, seat, booking.sessionAt);
      return {
        bookingId: booking.id,
        seat,
        ticketNo: ticketNoOf(canonical),
        signature: signTicket(canonical),
        movieTitle: booking.movieTitle,
        movieHue: booking.movieHue,
        movieGenreIcon: booking.movieGenreIcon,
        sessionAt: booking.sessionAt,
        hall: booking.hall,
        customerName: booking.customerName,
      };
    });
  }

  // ── «Скинулись»: доли брони — зеркало SplitService API (этап 41) ────

  /** поделить свою PENDING_PAYMENT-бронь: план — зеркалом planShares,
   *  коды-приглашения из того же алфавита, что группы */
  createShares(bookingId: string, payload: CreateSharesPayload): SplitCreated {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking) throw new Error('Бронь не найдена');
    if (booking.status !== 'PENDING_PAYMENT') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Поделить можно только бронь, ждущую оплаты (сейчас: ${booking.status})`,
        code: 'bookingNotPayable',
        status: booking.status,
      }));
    }
    if (booking.isSplit) {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь уже разделена на доли',
        code: 'splitExists',
      }));
    }
    let plan: ReturnType<typeof planShares>;
    try {
      plan = planShares(booking.totalRub, booking.seats, payload.shares);
    } catch (err) {
      if (!(err instanceof SplitPlanError)) throw err;
      if (err.reason === 'coverage') {
        const parts: string[] = [];
        if (err.missing.length > 0) parts.push(`не распределены: ${err.missing.join(', ')}`);
        if (err.extra.length > 0) parts.push(`лишние или задвоенные: ${err.extra.join(', ')}`);
        throw new ApiError('HTTP 409', 409, JSON.stringify({
          statusCode: 409,
          error: 'Conflict',
          message: `Доли должны покрывать места брони ровно один раз (${parts.join('; ')})`,
          code: 'splitSeatsMismatch',
          missing: err.missing,
          extra: err.extra,
        }));
      }
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message:
          err.reason === 'sharesCount'
            ? '«Скинуться» — от двух до восьми долей'
            : 'Имя плательщика — от 2 до 60 символов, доля — хотя бы одно место',
        code: err.reason === 'sharesCount' ? 'splitSharesCount' : 'splitDraftInvalid',
      }));
    }

    booking.isSplit = true;
    const rows: BookingShare[] = plan.map((p) => ({
      id: `demo-share-${uuid()}`,
      bookingId: booking.id,
      seats: [...p.seats],
      amountRub: p.amountRub,
      payerName: p.payerName,
      code: this.freshShareCode(),
      status: 'WAITING',
      paidAt: null,
      createdAt: new Date().toISOString(),
    }));
    this.shares.push(...rows);
    this.notify();
    return { booking: plainCopy(booking), shares: rows.map((s) => ({ ...s })) };
  }

  /** панель долей экрана оплаты: копии строк, как по проводу в live */
  listShares(bookingId: string): BookingShare[] {
    return this.shares
      .filter((s) => s.bookingId === bookingId)
      .map((s) => ({ ...s }));
  }

  /** превью доли по коду — страница плательщика /#/split/<код> */
  sharePreview(code: string): SharePreview {
    const share = this.shares.find((s) => s.code === code);
    if (!share) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Доля не найдена',
      }));
    }
    return this.sharePreviewOf(share);
  }

  /** оплатить долю гостем; последняя запускает «воркера» — как в API */
  payShare(code: string): SharePreview {
    const share = this.shares.find((s) => s.code === code);
    if (!share) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Доля не найдена',
      }));
    }
    const booking = this.bookings.find((b) => b.id === share.bookingId)!;
    if (booking.status !== 'PENDING_PAYMENT') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: `Окно оплаты этой брони уже закрыто (сейчас: ${booking.status})`,
        code: 'bookingNotPayable',
        status: booking.status,
      }));
    }
    if (share.status !== 'WAITING') {
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message:
          share.status === 'PAID'
            ? 'Эта доля уже оплачена'
            : 'Окно оплаты этой доли уже закрыто',
        code: share.status === 'PAID' ? 'shareAlreadyPaid' : 'shareClosed',
        status: share.status,
      }));
    }
    share.status = 'PAID';
    share.paidAt = new Date().toISOString();
    const siblings = this.shares.filter((s) => s.bookingId === booking.id);
    if (siblings.every((s) => s.status === 'PAID')) {
      // последняя доля: окно резерва гасим, проведение запускает «воркер»
      const timer = this.expiryTimers.get(booking.id);
      if (timer) {
        clearTimeout(timer);
        this.expiryTimers.delete(booking.id);
      }
      booking.status = 'PENDING';
      this.scheduleVerdict(booking);
    }
    this.notify();
    return this.sharePreviewOf(share, booking);
  }

  /** билеты мест доли: та же подпись, что у владельца брони */
  shareTickets(code: string): Ticket[] {
    const share = this.shares.find((s) => s.code === code);
    if (!share) {
      throw new ApiError('HTTP 404', 404, JSON.stringify({
        statusCode: 404,
        error: 'Not Found',
        message: 'Доля не найдена',
      }));
    }
    return this.tickets(share.bookingId).filter((t) =>
      share.seats.includes(t.seat),
    );
  }

  /**
   * Шаг симулированного друга: платит одну чужую (не владельца) WAITING-долю
   * разделённой брони — по одному действию на вызов, как groupFriendStep.
   * Возвращает код оплаченной доли (null — платить некому).
   */
  splitFriendStep(bookingId: string): string | null {
    const booking = this.bookings.find((b) => b.id === bookingId);
    if (!booking || !booking.isSplit || booking.status !== 'PENDING_PAYMENT') {
      return null;
    }
    const share = this.shares.find(
      (s) =>
        s.bookingId === bookingId &&
        s.status === 'WAITING' &&
        s.payerName !== booking.customerName,
    );
    if (!share) return null;
    this.payShare(share.code);
    return share.code;
  }

  /** реверс оплаченных долей: окно истекло/отмена — RELEASED, возврат — REFUNDED */
  private reverseShares(
    booking: Booking,
    to: 'RELEASED' | 'REFUNDED',
  ): void {
    for (const s of this.shares) {
      if (s.bookingId === booking.id && s.status === 'PAID') s.status = to;
    }
  }

  private sharePreviewOf(share: BookingShare, booking?: Booking): SharePreview {
    const b = booking ?? this.bookings.find((x) => x.id === share.bookingId)!;
    const siblings = this.shares.filter((s) => s.bookingId === b.id);
    return {
      code: share.code,
      status: share.status,
      seats: [...share.seats],
      amountRub: share.amountRub,
      payerName: share.payerName,
      paidAt: share.paidAt,
      booking: {
        id: b.id,
        status: b.status,
        movieTitle: b.movieTitle,
        movieHue: b.movieHue,
        movieGenreIcon: b.movieGenreIcon,
        sessionId: b.sessionId,
        sessionAt: b.sessionAt,
        hall: b.hall,
        expiresAt: b.expiresAt,
        totalRub: b.totalRub,
      },
      progress: {
        paid: siblings.filter((s) => s.status === 'PAID').length,
        total: siblings.length,
      },
    };
  }

  /** код доли без коллизий с живыми (алфавит тот же, что у групп) */
  private freshShareCode(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let code = '';
      for (let i = 0; i < 6; i += 1) {
        code += SHARE_CODE_ALPHABET[Math.floor(Math.random() * SHARE_CODE_ALPHABET.length)]!;
      }
      if (!this.shares.some((s) => s.code === code)) return code;
    }
    return `S${Date.now().toString(36).toUpperCase().slice(-5)}`;
  }

  /** сканер на входе: тот же вердикт с причиной, что POST /bookings/tickets/verify */
  verifyTicket(payload: string): TicketVerifyResult {
    const none = {
      reason: null,
      bookingId: null,
      seat: null,
      movieTitle: null,
      sessionAt: null,
      hall: null,
      customerName: null,
    } satisfies Omit<TicketVerifyResult, 'valid'>;
    const parsed = parseTicketQr(payload);
    if (!parsed) return { valid: false, ...none, reason: 'malformedPayload' };
    if (!ticketSignatureMatches(parsed.canonical, parsed.signature)) {
      return { valid: false, ...none, reason: 'badSignature', bookingId: parsed.bookingId, seat: parsed.seat };
    }
    const booking = this.bookings.find((b) => b.id === parsed.bookingId);
    if (!booking) {
      return { valid: false, ...none, reason: 'bookingNotFound', bookingId: parsed.bookingId, seat: parsed.seat };
    }
    if (booking.status !== 'CONFIRMED') {
      return { valid: false, ...none, reason: 'bookingNotConfirmed', bookingId: booking.id, seat: parsed.seat };
    }
    if (!booking.seats.includes(parsed.seat)) {
      // место могло уйти частичным возвратом (этап 42) — честная причина
      const refunded = this.refunds.some(
        (r) =>
          r.bookingId === booking.id &&
          r.status === 'REFUNDED' &&
          r.seats.includes(parsed.seat),
      );
      return {
        valid: false,
        ...none,
        reason: refunded ? 'seatRefunded' : 'seatMismatch',
        bookingId: booking.id,
        seat: parsed.seat,
      };
    }
    const context = {
      bookingId: booking.id,
      seat: parsed.seat,
      movieTitle: booking.movieTitle,
      sessionAt: booking.sessionAt,
      hall: booking.hall,
    };
    if (Date.parse(booking.sessionAt) < Date.now()) {
      return { valid: false, ...none, reason: 'sessionPassed', ...context };
    }
    return { valid: true, ...none, ...context, customerName: booking.customerName };
  }

  // ── Отзывы и рейтинги ────────────────────────────────────────────────

  /** отзывы фильма, свежие сверху (миниатюра GET /movies/:id/reviews) */
  reviewsOf(movieId: string): Review[] {
    return this.reviews
      .filter((r) => r.movieId === movieId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** право на отзыв — своя CONFIRMED-бронь: гость демо без владельца
   *  (userId null); сиды «других зрителей» права не дают — как в API */
  canReview(movieId: string): boolean {
    return this.bookings.some(
      (b) => b.movieId === movieId && b.status === 'CONFIRMED' && !b.userId,
    );
  }

  /**
   * Новый отзыв гостя демо. Паритет с API: сначала валидация (400),
   * затем право по брони (403), дубль ловит «uq (user, movie)» — 409.
   * Агрегат фильма пересчитывается сразу, слушатели оповещаются.
   */
  createReview(movieId: string, payload: CreateReviewPayload): Review {
    const movie = DEMO_MOVIES.find((m) => m.id === movieId);
    if (!movie) throw new Error('Фильм не найден');

    const text = (payload.text ?? '').trim();
    if (
      !Number.isInteger(payload.rating) ||
      payload.rating < 1 ||
      payload.rating > 5
    ) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        statusCode: 400,
        message: 'Оценка — целое число от 1 до 5',
      }));
    }
    if (text.length < 10 || text.length > 1000) {
      throw new ApiError('HTTP 400', 400, JSON.stringify({
        statusCode: 400,
        message: 'Отзыв — от 10 до 1000 символов',
      }));
    }
    if (!this.canReview(movieId)) {
      throw new ApiError('HTTP 403', 403, JSON.stringify({
        statusCode: 403,
        message:
          'Отзыв можно оставить только о фильме, на который была подтверждённая бронь',
      }));
    }
    if (
      this.reviews.some(
        (r) => r.movieId === movieId && r.userId === DEMO_GUEST_ID,
      )
    ) {
      // uq (user_id, movie_id) в миниатюре
      throw new ApiError('HTTP 409', 409, JSON.stringify({
        statusCode: 409,
        error: 'Conflict',
        message: 'Вы уже оставили отзыв на этот фильм',
        code: 'reviewExists',
      }));
    }

    const now = new Date().toISOString();
    const review: Review = {
      id: uuid(),
      movieId,
      userId: DEMO_GUEST_ID,
      authorName: DEMO_GUEST_NAME,
      rating: payload.rating,
      text,
      createdAt: now,
      updatedAt: now,
    };
    this.reviews.unshift(review);
    this.recomputeMovie(movieId);
    // КиноСоветник: отзыв — сигнал сильнее брони, рейтинг взвешивает жанр
    this.pushSignal({
      movieId,
      genre: movie.genre,
      kind: 'review',
      rating: payload.rating,
      dedupKey: `review:${review.id}`,
    });
    this.notify();
    return review;
  }

  /** удаление отзыва (миниатюра DELETE): пересчёт рейтинга + оповещение */
  deleteReview(movieId: string, id: string): void {
    const idx = this.reviews.findIndex(
      (r) => r.id === id && r.movieId === movieId,
    );
    if (idx === -1) throw new Error('Отзыв не найден');
    this.reviews.splice(idx, 1);
    this.recomputeMovie(movieId);
    this.notify();
  }

  /** агрегат фильма: средняя и число отзывов — от источника, как в tx API */
  private recomputeMovie(movieId: string): void {
    const movie = DEMO_MOVIES.find((m) => m.id === movieId);
    if (!movie) return;
    const mine = this.reviews.filter((r) => r.movieId === movieId);
    movie.ratingCount = mine.length;
    movie.ratingAvg = mine.length
      ? mine.reduce((acc, r) => acc + r.rating, 0) / mine.length
      : 0;
  }
}

export const demoEngine = new DemoEngine();

if (DEMO_TEST_BUILD && typeof window !== 'undefined') {
  // браузерные тесты (Playwright) водят витриной напрямую: simulateOtherViewer,
  // seatMap, movies — без таймеров и вероятностей живой сборки
  (window as unknown as { __cineDemo: DemoEngine }).__cineDemo = demoEngine;
}

/** глубокая копия JSON-данных: движок живёт вне реактивности Vue —
 *  каждой выдаче нужны свежие идентичности (как JSON по проводам в live) */
function plainCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ── Витрина «Поведение» для демо: детерминированные правдоподобные числа ──
// Стабильный хеш id → доля интереса; воронка монотонно убывает, центр
// зала горячее краёв — как в жизни. Те же поля, что у Go-Аналитика.

/** детерминированный 31-битный хеш строки */
function stableHash(s: string): number {
  let h = 7;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function demoBehavior(): BehaviorInsights {
  const halls = ['Красный', 'Синий'];
  const movies = DEMO_MOVIES.map((m, i) => {
    const h = stableHash(m.id);
    const opens = 40 + (h % 55) + i * 3;
    const bookings = Math.max(1, Math.round(opens * (0.08 + ((h >> 3) % 17) / 100)));
    return {
      movieId: m.id,
      opens,
      bookings,
      conversionPercent: Math.round((bookings * 100) / opens),
    };
  }).sort((a, b) => b.opens - a.opens);

  const totalOpens = movies.reduce((acc, m) => acc + m.opens, 0);
  const paid = movies.reduce((acc, m) => acc + m.bookings, 0);
  const confirmed = Math.round(paid * 0.93);
  const funnel: BehaviorInsights['funnel'] = [
    { step: 'modal_open', count: totalOpens },
    { step: 'session_selected', count: Math.round(totalOpens * 0.71) },
    { step: 'seats_selected', count: Math.round(totalOpens * 0.44) },
    { step: 'booking_created', count: Math.round(totalOpens * 0.33) },
    { step: 'payment_opened', count: Math.round(totalOpens * 0.31) },
    { step: 'paid', count: paid },
    { step: 'confirmed', count: confirmed },
    { step: 'failed', count: paid - confirmed },
  ];

  const pages: BehaviorInsights['pages'] = [
    { route: 'home', views: 920 + (stableHash('home') % 80), avgDwellMs: 47_000 },
    { route: 'bookings', views: 260, avgDwellMs: 21_000 },
    { route: 'pay', views: 210, avgDwellMs: 33_000 },
    { route: 'my', views: 150, avgDwellMs: 12_000 },
    { route: 'ticket', views: 120, avgDwellMs: 9_000 },
    { route: 'login', views: 95, avgDwellMs: 15_000 },
  ];

  // тепловая карта: центр (ряды 4–6, места 4–8) кликают заметно чаще
  const seats: BehaviorInsights['seats'] = [];
  for (const hall of halls) {
    for (let row = 1; row <= 8; row++) {
      for (let seat = 1; seat <= 10; seat++) {
        const centerBonus =
          row >= 4 && row <= 6 && seat >= 4 && seat <= 8 ? 9 : 1;
        const clicks = (stableHash(`${hall}:${row}-${seat}`) % 6) + centerBonus;
        if (clicks > 2) seats.push({ hall, seat: `${row}-${seat}`, clicks });
      }
    }
  }
  seats.sort((a, b) => b.clicks - a.clicks);

  const modal: BehaviorInsights['modal'] = [
    { deepest: 'session', events: 310, avgMs: 14_000 },
    { deepest: 'seats', events: 205, avgMs: 52_000 },
    { deepest: 'created', events: 140, avgMs: 96_000 },
  ];

  return { funnel, movies, pages, seats, modal };
}
