import type { PromoKind } from '../lib/promo';

/** сеанс фильма: зал + время (у фильма их много) */
export interface MovieSession {
  id: string;
  hall: string;
  startsAt: string;
}

/** внешний блок фильма (этап 37): появился — карточка синкнута
 *  с кино-справочником; поля нет — витрина живёт как жила (деградация) */
export interface ExternalMovieInfo {
  /** рейтинг справочника по его шкале 0..10 */
  rating: number;
  votes: number;
  year: number;
  genres: string[];
  country: string;
  director: string;
  actors: string[];
  ageRating: string;
  trailerUrl: string;
  /** ISO-время последнего успешного синка */
  syncedAt: string;
}

/** результат админского синка POST /movies/:id/external-sync */
export interface ExternalSyncResult {
  movieId: string;
  matched: boolean;
  reason?: 'not_found';
  external?: ExternalMovieInfo;
  /** постер перезалит в S3 этим синком (false — был свой/не скачался) */
  posterSynced: boolean;
}

export interface Movie {
  id: string;
  title: string;
  description: string;
  genre: string;
  genreIcon: string;
  durationMin: number;
  priceRub: number;
  /** оттенок градиентного постера (HSL hue) */
  hue: number;
  /** средняя оценка отзывов (0 — отзывов ещё нет) */
  ratingAvg: number;
  ratingCount: number;
  /** внешний блок — опционален: нет синка, нет поля */
  external?: ExternalMovieInfo;
  /** расписание фильма, отсортировано по времени */
  sessions: MovieSession[];
}

/** подсказка поиска: карточка-миниатюра из GET /search/movies (этап 30) */
export interface SearchSuggestion {
  id: string;
  title: string;
  genre: string;
  genreIcon: string;
  /** оттенок градиентного чипа (HSL hue) */
  hue: number;
  ratingAvg: number;
}

/** ответ поиска: источник честно виден, как у каталога (cache|db);
 *  db — движка нет или молчит, подсказки посчитаны подстрокой в базе */
export interface SearchEnvelope {
  source: 'meilisearch' | 'db';
  data: SearchSuggestion[];
}

export type BookingStatus =
  | 'PENDING_PAYMENT'
  | 'PENDING'
  | 'CONFIRMED'
  | 'FAILED'
  | 'EXPIRED'
  | 'CANCELLING'
  | 'CANCELLED';

/** карта занятости зала сеанса — GET /api/sessions/:id/seats */
export interface SeatMap {
  sessionId: string;
  layout: { rows: number; seatsPerRow: number };
  /** коды занятых мест «ряд-место» */
  occupied: string[];
  free: number;
}

/** кадр ws-канала живой карты: полный снапшот занятости сеанса */
export interface SeatSnapshotFrame {
  type: 'snapshot';
  data: SeatMap;
}

/** кадр ошибки ws-канала (мусор/неизвестный сеанс) */
export interface SeatErrorFrame {
  type: 'error';
  message: string;
}

export type SeatFrame = SeatSnapshotFrame | SeatErrorFrame;

/** участник группы «Идём вместе»: цвет — пометки его выбора на карте */
export interface GroupParticipant {
  id: string;
  name: string;
  color: string;
  seats: string[];
  ready: boolean;
  booked: boolean;
}

/** состояние группы — REST GET /groups/:code и основа WS-кадров */
export interface GroupState {
  code: string;
  sessionId: string;
  status: 'picking' | 'fixed' | 'disbanded';
  /** дедлайн распада (эпоха, мс): активность в picking, фиксация в fixed */
  expiresAt: number;
  /** места, оспариваемые несколькими участниками */
  conflicts: string[];
  participants: GroupParticipant[];
}

/** комнатный кадр WS /api/groups: + занятость сеанса внешними бронями,
 *  + онлайн-состав, + «кто я» в этом сокете */
export interface GroupRoomState extends GroupState {
  occupied: string[];
  you: string | null;
  participants: (GroupParticipant & { online: boolean })[];
}

/** кадр ws-канала комнаты группы */
export type GroupFrame =
  | { type: 'state'; data: GroupRoomState }
  | { type: 'error'; message: string };

/** ответ POST /groups: код-приглашение + личность создателя */
export interface CreateGroupResult {
  code: string;
  participantId: string;
  state: GroupState;
}

/** фактор раскладки цены — как PriceFactor Тарификатора (gRPC) */
export interface SessionPriceFactor {
  code: string;
  /** «вечерний прайм +20%» — подпись идентична Go-домену */
  label: string;
  /** вклад фактора, %: −20 … +25 */
  percent: number;
}

/**
 * Цена места сеанса — GET /api/sessions/:id/price. dynamic=false —
 * Тарификатор недоступен, показываем базовую цену (деградация, не ошибка).
 */
export interface SessionQuote {
  sessionId: string;
  sessionAt: string;
  basePriceRub: number;
  /** после факторов, кратно 10 ₽ */
  priceRub: number;
  factors: SessionPriceFactor[];
  dynamic: boolean;
}

export interface Booking {
  id: string;
  movieId: string;
  movieTitle: string;
  movieHue: number;
  movieGenreIcon: string;
  /** сеанс, на который куплены места */
  sessionId: string;
  sessionAt: string;
  hall: string;
  customerName: string;
  /** владелец брони (null — досимвольные брони без владельца) */
  userId: string | null;
  /** коды мест «ряд-место», например ["5-7", "5-8"] */
  seats: string[];
  totalRub: number;
  /** промокод, применённый при оплате (null — без промокода) */
  promoCode: string | null;
  /** скидка применённого промокода, ₽ (null — без промокода) */
  discountRub: number | null;
  /** сколько бонусов списано при оплате (null — без бонусов), 1 бонус = 1 ₽ */
  bonusSpent: number | null;
  /** гифт-сертификат, закрывший хвост чека (null — без карты) */
  giftCode: string | null;
  /** сколько рублей снято с сертификата при оплате */
  giftSpent: number | null;
  /** бронь на ручной проверке антифрода — оплата ждёт решения (этап 36) */
  fraudHold: boolean;
  /** бронь разделена на доли «Скинулись» — платится по ссылкам (этап 41) */
  isSplit: boolean;
  status: BookingStatus;
  /** дедлайн оплаты (актуален для PENDING_PAYMENT), ISO */
  expiresAt: string | null;
  message: string | null;
  processedBy: string | null;
  processedAt: string | null;
  createdAt: string;
}

export interface BookingStats {
  PENDING_PAYMENT: number;
  PENDING: number;
  CONFIRMED: number;
  FAILED: number;
  EXPIRED: number;
  CANCELLING: number;
  CANCELLED: number;
}

/** статус сдачи мест: ждёт вердикта → деньги вернулись / банк отказал (этап 42) */
export type BookingRefundStatus = 'PENDING' | 'REFUNDED' | 'FAILED';

/** строка сдачи части мест брони с пропорциональным раскладом денег */
export interface BookingRefund {
  id: string;
  bookingId: string;
  /** сданные места, коды «ряд-место» */
  seats: string[];
  /** возвращено «картных» денег через шлюз, ₽ */
  amountRub: number;
  /** возвращено бонусов в ledger */
  bonusBack: number;
  /** возвращено на гифт-карту, ₽ */
  giftBack: number;
  /** погашено кэшбэка (план; факт капитит баланс) */
  cashbackBack: number;
  status: BookingRefundStatus;
  message: string | null;
  processedBy: string | null;
  processedAt: string | null;
  createdAt: string;
}

/** статус переноса: ждёт вердикта → бронь переехала / «банк» отказал (этап 43) */
export type BookingTransferStatus = 'PENDING' | 'SETTLED' | 'FAILED';

/** строка переноса брони на другой сеанс с раскладкой дельты цены */
export interface BookingTransfer {
  id: string;
  bookingId: string;
  /** исходный сеанс — от него отсчитывалось окно правил */
  fromSessionId: string;
  /** целевой сеанс того же фильма */
  toSessionId: string;
  /** переносящиеся места, коды «ряд-место» */
  seats: string[];
  /** полный новый чек: цена места целевого сеанса × места, ₽ */
  newTotalRub: number;
  /** дельта к старому чеку, со знаком: +доплата / −возврат */
  deltaRub: number;
  /** доплата «картой» через шлюз, ₽ (0 — перенос с возвратом или без денег) */
  payRub: number;
  /** возврат «картных» денег, ₽ (0 — при доплате) */
  moneyBackRub: number;
  /** возврат бонусов в ledger (0 — без бонусов в чеке) */
  bonusBackRub: number;
  /** возврат на гифт-карту, ₽ (0 — без сертификата) */
  giftBackRub: number;
  status: BookingTransferStatus;
  /** вердикт воркера: детали доплаты/возврата или причина отказа */
  message: string | null;
  processedBy: string | null;
  processedAt: string | null;
  createdAt: string;
}

/** статус пересадки: ждёт вердикта → места сменились / гонка мест (этап 45) */
export type BookingReseatStatus = 'PENDING' | 'SETTLED' | 'FAILED';

/** строка пересадки брони на другие места того же сеанса (без денег) */
export interface BookingReseat {
  id: string;
  bookingId: string;
  /** сеанс-рамка: пересадка живёт в его пределах */
  sessionId: string;
  /** прежние места, коды «ряд-место» */
  fromSeats: string[];
  /** новые места — того же размера */
  toSeats: string[];
  status: BookingReseatStatus;
  /** вердикт воркера или причина отказа (гонка мест) */
  message: string | null;
  processedBy: string | null;
  processedAt: string | null;
  createdAt: string;
}

/** статус дополнения: ждёт вердикта → места добавились / банк отказал (этап 47) */
export type BookingExtendStatus = 'PENDING' | 'SETTLED' | 'FAILED';

/** строка дополнения брони местами того же сеанса (доплата «картой») */
export interface BookingExtend {
  id: string;
  bookingId: string;
  /** сеанс-рамка: дополнение живёт в его пределах */
  sessionId: string;
  /** прежние места брони на момент запроса, коды «ряд-место» */
  fromSeats: string[];
  /** добавляемые места — без пересечения с прежними */
  addSeats: string[];
  /** доплата «картой» за добавляемые места, ₽ */
  payRub: number;
  status: BookingExtendStatus;
  /** вердикт воркера или причина отказа (банк / гонка мест) */
  message: string | null;
  processedBy: string | null;
  processedAt: string | null;
  createdAt: string;
}

/** статус доли «Скинулись»: ждёт → оплачена; реверсы — окно/возврат */
export type BookingShareStatus = 'WAITING' | 'PAID' | 'RELEASED' | 'REFUNDED';

/** доля брони: часть мест со своим плательщиком и кодом-приглашением */
export interface BookingShare {
  id: string;
  bookingId: string;
  seats: string[];
  amountRub: number;
  status: BookingShareStatus;
  payerName: string;
  /** ссылка плательщика строится как /#/split/<код> */
  code: string;
  paidAt: string | null;
  createdAt: string;
}

/** ответ «поделить бронь»: бронь с isSplit + доли с кодами */
export interface SplitCreated {
  booking: Booking;
  shares: BookingShare[];
}

/** контекст брони в превью доли: что покупает плательщик */
export interface ShareBookingContext {
  id: string;
  status: BookingStatus;
  movieTitle: string;
  movieHue: number;
  movieGenreIcon: string;
  sessionId: string;
  sessionAt: string;
  hall: string;
  expiresAt: string | null;
  totalRub: number;
}

/** превью доли по коду-приглашению: страница плательщика /#/split/<код> */
export interface SharePreview {
  code: string;
  status: BookingShareStatus;
  seats: string[];
  amountRub: number;
  payerName: string;
  paidAt: string | null;
  booking: ShareBookingContext;
  progress: { paid: number; total: number };
}

/** тело POST /bookings/:id/shares: доли покрывают места брони ровно раз */
export interface CreateSharesPayload {
  shares: { seats: string[]; payerName: string }[];
}

/** событие SSE «booking» из /bookings/stream: изменённая бронь + статистика */
export interface BookingStreamPayload {
  booking: Booking;
  stats: BookingStats;
}

export interface HealthResponse {
  status: 'ok' | 'degraded';
  checks: Record<string, 'up' | 'down'>;
  uptimeSec: number;
  timestamp: string;
}

export interface CreateBookingPayload {
  /** бронь привязана к сеансу; фильм бэкенд выводит из сеанса */
  sessionId: string;
  /** в live-режиме не передаём — имя берёт из JWT на бэкенде */
  customerName?: string;
  seats: string[];
}

/**
 * Мгновенный чекаут (новый поток оплаты за флагом checkout.new_flow):
 * поля брони те же, поля оплаты — опциональные промокод, бонусы и
 * гифт-сертификат.
 */
export interface CheckoutPayload extends CreateBookingPayload {
  promoCode?: string;
  useBonuses?: number;
  giftCode?: string;
}

/**
 * Витринный вердикт флага (GET /flags/:key): показывать ли точку
 * применения. Процент раскатки наружу не идёт — только вкл/причина.
 * У A/B-эксперимента причина variant/base и вариант сущности
 * (пустая строка — база, контрольный опыт).
 */
export interface FlagVerdict {
  key: string;
  enabled: boolean;
  reason:
    | 'on'
    | 'percentage'
    | 'variant'
    | 'base'
    | 'flag_off'
    | 'kill_switch'
    | 'not_found';
  variant: string;
}

export type UserRole = 'user' | 'admin';

/** UserDto из POST /auth/register */
export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: string;
}

/** ответ POST /auth/login */
export interface LoginResult {
  accessToken: string;
  user: User;
}

/** ответ POST /auth/login при включённой 2FA: пары нет, ждём код */
export interface TwoFactorChallenge {
  twoFactorRequired: true;
  ticket: string;
}

/** GET /users/me/2fa */
export interface TwoFactorStatus {
  enabled: boolean;
  /** секрет сгенерирован, ждёт подтверждения кодом из приложения */
  pending: boolean;
}

/** POST /users/me/2fa/setup — секрет и otpauth-ссылка для QR */
export interface TwoFactorSetup {
  secret: string;
  otpauthUri: string;
}

/** строка витрины доверенных устройств */
export interface TrustedDevice {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  /** демо: движок — один браузер, своё устройство помечает сам;
   *  в live метку считает фронт по нечувствительной куке cine.device.id */
  isCurrent?: boolean;
}

export interface RegisterPayload {
  email: string;
  password: string;
  name: string;
  /** код пригласившего — опционален, привязка насовсем */
  referralCode?: string;
}

/** PATCH /users/me — оба поля опциональны, но хотя бы одно нужно */
export interface UpdateProfilePayload {
  email?: string;
  name?: string;
}

/** PUT /users/me/password — старый обязателен, смена ревокает все сессии */
export interface ChangePasswordPayload {
  currentPassword: string;
  newPassword: string;
}

/** POST /auth/reset-password — одноразовый токен из письма */
export interface ResetPasswordPayload {
  token: string;
  newPassword: string;
}

/** новый фильм в афишу — POST /api/movies (только админ), сразу с сеансами */
export interface CreateMoviePayload {
  title: string;
  description: string;
  genre: string;
  genreIcon: string;
  durationMin: number;
  priceRub: number;
  hue: number;
  /** хотя бы один сеанс */
  sessions: { hall: string; startsAt: string }[];
}

/** отзыв на фильм — GET /movies/:id/reviews (публично) */
export interface Review {
  id: string;
  movieId: string;
  userId: string;
  authorName: string;
  /** оценка 1–5 */
  rating: number;
  text: string;
  createdAt: string;
  updatedAt: string;
}

/** POST /movies/:id/reviews: право на отзыв проверяет бэкенд по брони */
export interface CreateReviewPayload {
  rating: number;
  text: string;
}

/** GET /api/admin/stats — агрегаты админ-дашборда (только роль admin) */
export interface AdminTotals {
  bookingsTotal: number;
  confirmed: number;
  /** выручка по CONFIRMED-броням, ₽ */
  revenueRub: number;
  avgTicketRub: number;
  seatsSold: number;
  /** средняя заполняемость предстоящих сеансов, % */
  upcomingOccupancyPct: number;
  moviesCount: number;
  reviewsCount: number;
  avgRating: number;
}

export type AdminStatusCounts = Record<BookingStatus, number>;

export interface AdminTopMovie {
  movieId: string;
  title: string;
  bookings: number;
  seats: number;
  revenueRub: number;
}

export interface AdminSessionOccupancy {
  sessionId: string;
  movieTitle: string;
  hall: string;
  startsAt: string;
  occupied: number;
  capacity: number;
  occupancyPct: number;
}

export interface AdminDayRevenue {
  /** локальный день YYYY-MM-DD */
  day: string;
  bookings: number;
  revenueRub: number;
}

export interface AdminStats {
  totals: AdminTotals;
  byStatus: AdminStatusCounts;
  topMovies: AdminTopMovie[];
  upcomingSessions: AdminSessionOccupancy[];
  revenueByDay: AdminDayRevenue[];
}

/** конверт: источник агрегатов виден бейджем «из кэша» (Redis, TTL 30 c) */
export interface AdminStatsEnvelope {
  source: 'cache' | 'db';
  data: AdminStats;
}

/** ── Витрина «Поведение» (Go-Аналитик через GET /api/analytics/insights) ── */

/** шаг воронки пути зрителя */
export interface BehaviorFunnelRow {
  step: string;
  count: number;
}

/** интерес к фильму: открытия модалки против оплаченных броней */
export interface BehaviorMovieRow {
  movieId: string;
  opens: number;
  bookings: number;
  conversionPercent: number;
}

/** маршрут: просмотры и среднее активное время */
export interface BehaviorPageRow {
  route: string;
  views: number;
  avgDwellMs: number;
}

/** клик по месту зала — тепловая карта популярности */
export interface BehaviorSeatRow {
  hall: string;
  seat: string;
  clicks: number;
}

/** время в модалке по глубине пройденного пути */
export interface BehaviorModalRow {
  deepest: 'session' | 'seats' | 'created' | string;
  events: number;
  avgMs: number;
}

export interface BehaviorInsights {
  funnel: BehaviorFunnelRow[];
  movies: BehaviorMovieRow[];
  pages: BehaviorPageRow[];
  seats: BehaviorSeatRow[];
  modal: BehaviorModalRow[];
}

/** конверт прокси: Аналитик недоступен — available:false, страница рисует заглушку */
export interface BehaviorInsightsEnvelope {
  available: boolean;
  data?: BehaviorInsights;
}

/** промокод — GET/POST /api/promos (админ) */
export interface Promo {
  id: string;
  code: string;
  kind: PromoKind;
  /** проценты (1–99) или рубли — по kind */
  value: number;
  maxActivations: number;
  usedCount: number;
  expiresAt: string;
  createdAt: string;
}

export interface CreatePromoPayload {
  code: string;
  kind: PromoKind;
  value: number;
  maxActivations: number;
  expiresAt: string;
}

export interface ValidatePromoPayload {
  code: string;
  bookingId: string;
}

/** превью промокода на брони — POST /api/promos/validate (без списания) */
export interface PromoPreview {
  code: string;
  kind: PromoKind;
  value: number;
  /** скидка, ₽ */
  discountRub: number;
  /** итог после скидки, ₽ */
  totalRub: number;
}

/**
 * Билет на место — GET /api/bookings/:id/tickets. Производная брони:
 * выдаётся только по CONFIRMED, живёт, пока бронь жива. QR-строку
 * «на вход в зал» фронт собирает из полей сам (shared/lib/ticket).
 */
export interface Ticket {
  bookingId: string;
  /** код «ряд-место» */
  seat: string;
  /** номер билета — детерминирован (бронь + место + сеанс) */
  ticketNo: string;
  /** HMAC-SHA256 канонической строки, первые 128 бит (hex) */
  signature: string;
  movieTitle: string;
  movieHue: number;
  movieGenreIcon: string;
  sessionAt: string;
  hall: string;
  customerName: string;
}

export type TicketRefusalReason =
  | 'malformedPayload'
  | 'badSignature'
  | 'bookingNotFound'
  | 'bookingNotConfirmed'
  | 'seatMismatch'
  | 'seatRefunded'
  | 'sessionPassed';

/** вердикт сканера на входе — POST /api/bookings/tickets/verify (admin) */
export interface TicketVerifyResult {
  valid: boolean;
  reason: TicketRefusalReason | null;
  bookingId: string | null;
  seat: string | null;
  movieTitle: string | null;
  sessionAt: string | null;
  hall: string | null;
  customerName: string | null;
}

/** статусы записи в листе ожидания полного сеанса */
export type WaitlistStatus = 'WAITING' | 'NOTIFIED' | 'LEFT';

/** запись в листе ожидания — ответ POST /api/waitlist/:sessionId */
export interface WaitlistEntry {
  id: string;
  sessionId: string;
  userId: string;
  status: WaitlistStatus;
  /** позиция среди WAITING (1 — голова); null, если уже не в очереди */
  position: number | null;
  queuedAt: string;
  notifiedAt: string | null;
  createdAt: string;
}

/** запись с контекстом сеанса — элемент GET /api/waitlist/my */
export interface MyWaitlistEntry extends WaitlistEntry {
  movieId: string;
  movieTitle: string;
  hall: string;
  startsAt: string;
}

/** «место освободилось» — SSE-событие waitlist (фильтрация «моё» на клиенте) */
export interface WaitlistStreamEvent {
  userId: string;
  sessionId: string;
  movieId: string;
  movieTitle: string;
  hall: string;
  sessionAt: string;
  seats: string[];
  notifiedAt: string;
}

/** «скоро сеанс» — SSE-событие reminder (фильтрация «моё» на клиенте) */
export interface ReminderStreamEvent {
  userId: string;
  bookingId: string;
  movieId: string;
  movieTitle: string;
  hall: string;
  sessionAt: string;
  seats: string[];
  remindedAt: string;
}

/** направления движений бонусного счёта: accrual — начисление, spend — списание */
export type BonusKind = 'accrual' | 'spend';

/**
 * Причины движений — почему изменился баланс. Одна операция одного типа
 * по бронь не задваивается (uq в Postgres).
 */
export type BonusReason =
  | 'cashback'
  | 'payment'
  | 'payment_failed'
  | 'refund'
  | 'transfer'
  | 'clawback'
  | 'referral'
  | 'referral_welcome';

/** движение счёта — элемент истории GET /api/bonuses/my */
export interface BonusTransaction {
  id: string;
  kind: BonusKind;
  reason: BonusReason;
  /** сколько бонусов (положительное целое; направление — в kind) */
  amount: number;
  /** бронь-источник движения */
  bookingId: string;
  createdAt: string;
}

/** бонусный счёт — GET /api/bonuses/my: баланс от источника + история */
export interface BonusAccount {
  balance: number;
  transactions: BonusTransaction[];
}

/** строка списка «Пригласить»: email замаскирован на бэкенде */
export interface ReferralInvited {
  name: string;
  email: string;
  registeredAt: string;
  /** первая бронь оплачена — бонусы обеим сторонам начислены */
  paid: boolean;
}

/** реферальный счёт — GET /api/referrals/my */
export interface ReferralMy {
  code: string;
  bonusInviter: number;
  bonusFriend: number;
  totals: { invited: number; paid: number; earned: number };
  invited: ReferralInvited[];
}

/** перки уровня одним блоком — что получает зритель прямо сейчас */
export interface LoyaltyPerks {
  /** кэшбэк с этой покупки, %: базовый env-процент + прибавка уровня */
  cashbackPercent: number;
  /** скидка на заказ кинобара, % */
  barDiscountPercent: number;
  /** надбавки спроса (demand_high/full) не действуют — цена без наценки */
  demandMarkupWaived: boolean;
}

/** уровень «Киномана» — GET /api/loyalty/my (этап 38): пожизненные траты
 *  CONFIRMED-броней → Новичок → Зритель → Киноман → Легенда экрана */
export interface LoyaltyMy {
  /** slug: newcomer | viewer | cinephile | legend */
  code: string;
  name: string;
  lifetimeSpentRub: number;
  perks: LoyaltyPerks;
  /** следующая ступень; null — уже вершина лестницы */
  next: { name: string; toNextRub: number; progressPercent: number } | null;
}

/** жизненный цикл карты: ждёт активации → можно тратить → потрачена */
export type GiftStatus = 'purchased' | 'active' | 'exhausted';

/** гифт-сертификат — POST /api/gifts, /api/gifts/activate, строка GET /api/gifts/my */
export interface Gift {
  id: string;
  /** «GIFT-XXXXXXXX» — нормализуется в верхний регистр */
  code: string;
  /** номинал при покупке, ₽ */
  nominalRub: number;
  /** остаток, ₽ */
  remainingRub: number;
  status: GiftStatus;
  /** когда получатель активировал код (null — ещё не активирована) */
  activatedAt: string | null;
  /** срок: после него тратить и активировать нельзя, ISO */
  expiresAt: string;
  createdAt: string;
}

/** мои сертификаты — GET /api/gifts/my */
export interface GiftsMy {
  /** активированные мной карты (живые и потраченные), свежие сверху */
  cards: Gift[];
  /** купленные мной коды, ожидающие получателя */
  given: Gift[];
  totals: { availableRub: number; cards: number; given: number };
}

/** позиция топа «Вам понравится» — GET /api/recommendations/my */
export interface RecommendationItem {
  movieId: string;
  title: string;
  genre: string;
  /** нормализованный скор 0..1 */
  score: number;
  /** причина на русском: «вы часто смотрите «фантастика»» */
  reason: string;
}

/**
 * На чём построен топ: profile — по сигналам зрителя, popular — холодный
 * старт по рейтингу, empty — советовать нечего; unavailable — КиноСоветник
 * не ответил, блок на витрине скрывается (это не ошибка запроса).
 */
export type RecommendationsBasis =
  | 'profile'
  | 'popular'
  | 'empty'
  | 'unavailable';

/** ответ КиноСоветника */
export interface RecommendationsDto {
  items: RecommendationItem[];
  basis: RecommendationsBasis;
}

/** категории витрины кинобара — порядок как в GET /api/bar/menu */
export type BarCategory = 'popcorn' | 'drinks' | 'snacks' | 'combo';

/** позиция каталога кинобара — элемент GET /api/bar/menu */
export interface BarMenuItem {
  id: string;
  slug: string;
  name: string;
  category: BarCategory;
  priceRub: number;
  /** порций на складе; 0 — продано */
  stock: number;
  soldOut: boolean;
}

/**
 * Статусы заказа кинобара. NEW создаёт API, дальше переходы гоняет
 * Бармен (экран бара); CANCELLED — владелец отменил, пока не выдали.
 */
export type BarOrderStatus =
  | 'NEW'
  | 'PREPARING'
  | 'READY'
  | 'PICKED_UP'
  | 'CANCELLED';

/** позиция заказа — снимок имени/цены на момент оформления */
export interface BarOrderItem {
  itemId: string;
  name: string;
  priceRub: number;
  qty: number;
}

/** заказ кинобара — POST /api/bar/orders и элемент GET /api/bar/orders/my */
export interface BarOrder {
  id: string;
  status: BarOrderStatus;
  /** сеанс, к которому приготовить; null — забрать на стойке */
  sessionId: string | null;
  hall: string | null;
  sessionAt: string | null;
  totalRub: number;
  /** скидка уровня «Киноман», снимок на момент оформления, % (0 — Новичок);
   *  позиции хранят полные цены: сумма позиций − скидка = totalRub */
  loyaltyDiscountPercent: number;
  items: BarOrderItem[];
  createdAt: string;
}

/** оформление предзаказа — POST /api/bar/orders */
export interface CreateBarOrderPayload {
  items: { itemId: string; qty: number }[];
  sessionId?: string;
}
