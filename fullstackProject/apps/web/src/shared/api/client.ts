import type {
  AdminStatsEnvelope,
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
  ReferralMy,
  LoyaltyMy,
  ChangePasswordPayload,
  CheckoutPayload,
  CreateBarOrderPayload,
  CreateBookingPayload,
  CreateMoviePayload,
  CreatePromoPayload,
  CreateReviewPayload,
  CreateSharesPayload,
  ExternalSyncResult,
  FlagVerdict,
  Gift,
  GiftsMy,
  HealthResponse,
  LoginResult,
  Movie,
  CreateGroupResult,
  GroupState,
  Promo,
  PromoPreview,
  RecommendationsDto,
  RegisterPayload,
  ResetPasswordPayload,
  Review,
  SearchEnvelope,
  SeatMap,
  SessionQuote,
  SharePreview,
  SplitCreated,
  Ticket,
  TwoFactorChallenge,
  TwoFactorSetup,
  TwoFactorStatus,
  TrustedDevice,
  UpdateProfilePayload,
  User,
  ValidatePromoPayload,
  WaitlistEntry,
  MyWaitlistEntry,
} from '@/shared/api/types';
import type { FraudDecision } from '@/shared/lib/fraud';

/** Базовый URL API. По умолчанию — тот же origin (vite-proxy / nginx) */
const BASE: string = import.meta.env.VITE_API_URL ?? '/api';

/** ключи localStorage для сессии (токен + пользователь) */
const TOKEN_KEY = 'cine.token';
const USER_KEY = 'cine.user';

/** полный URL эндпоинта — для EventSource, которому нужен обычный путь */
export function apiUrl(path: string): string {
  return `${BASE}${path}`;
}

/** ws/wss URL для WebSocket (живая карта мест): https→wss, свой origin→host */
export function wsUrl(path: string): string {
  if (/^https?:\/\//.test(BASE)) return `${BASE.replace(/^http/, 'ws')}${path}`;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}${BASE}${path}`;
}

/** URL постера фильма (S3 за API) — для <img src>: байты, кэш и ETag
 *  отдаёт эндпоинт; 404 значит «постера нет» → градиентный фолбэк */
export function posterUrl(movieId: string): string {
  return apiUrl(`/movies/${encodeURIComponent(movieId)}/poster`);
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

/** retryAfterSec из тела 429-ответа Привратника (код rateLimited); нет — null */
export function retryAfterFrom(err: unknown): number | null {
  if (err instanceof ApiError) {
    try {
      const body = JSON.parse(err.body) as {
        code?: string;
        retryAfterSec?: unknown;
      };
      if (body.code === 'rateLimited' && typeof body.retryAfterSec === 'number') {
        return Math.max(1, Math.ceil(body.retryAfterSec));
      }
    } catch {
      /* тело не JSON — не наш отказ */
    }
  }
  return null;
}

/** сохранённый accessToken (после login) или null */
export function storedToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

/** сохранённый пользователь сессии или null */
export function storedUser(): User | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as User) : null;
  } catch {
    return null;
  }
}

/** токен и пользователь после успешного login */
export function saveAuth(token: string, user: User): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

/** выход: стираем сессию */
export function clearAuth(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

/**
 * Транспорт: fetch + Bearer + refresh-кука. Протухший access (TTL 2 ч)
 * продлевается сам: 401 → один POST /auth/refresh (refresh-токен живёт
 * в httpOnly-cookie) → повтор исходного запроса ровно один раз.
 */
async function rawRequest<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = 6000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = storedToken();
    const headers = new Headers(init?.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
      // refresh-кука ездит с каждым запросом (same-origin по умолчанию и так,
      // но явное include покрывает и VITE_API_URL на другой хост)
      credentials: 'include',
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ApiError(`HTTP ${res.status}`, res.status, body);
    }
    // 204 (удаление) приходит без тела — res.json() на нём падает
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** refresh в полёте один на всю пачку параллельных 401 (single-flight) */
let refreshInFlight: Promise<boolean> | null = null;

async function refreshSession(): Promise<boolean> {
  refreshInFlight ??= (async () => {
    try {
      const pair = await rawRequest<LoginResult>('/auth/refresh', {
        method: 'POST',
      });
      saveAuth(pair.accessToken, pair.user);
      return true;
    } catch {
      // refresh мёртв — сессии больше нет, выходим локально
      clearAuth();
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = 6000,
): Promise<T> {
  try {
    return await rawRequest<T>(path, init, timeoutMs);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    // auth-роуты не перехватываем: их 401 — приговор (неверный пароль,
    // дохлая сессия), а не повод обновляться
    if (path.startsWith('/auth/')) throw err;
    if (!(await refreshSession())) throw err;
    return rawRequest<T>(path, init, timeoutMs); // ровно один повтор
  }
}

export const api = {
  health: () => request<HealthResponse>('/health', undefined, 3500),
  movies: () =>
    request<{ source: 'cache' | 'db'; data: Movie[] }>('/movies'),
  /** подсказки поиска афиши (этап 30): Meilisearch за API; движка нет
   *  или он молчит — источник в ответе становится db (подстрока в
   *  Postgres), витрина поиск не теряет */
  searchMovies: (q: string, limit = 8) =>
    request<SearchEnvelope>(
      `/search/movies?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
  bookings: () => request<Booking[]>('/bookings'),
  stats: () => request<BookingStats>('/bookings/stats'),
  /** личный кабинет: свои брони по Bearer-токену */
  myBookings: () => request<Booking[]>('/bookings/my'),
  /** карта занятости зала сеанса (без кэша — всегда свежая) */
  seatMap: (sessionId: string) =>
    request<SeatMap>(`/sessions/${sessionId}/seats`),
  /** цена места сеанса с раскладкой факторов (dynamic=false — базовая) */
  sessionQuote: (sessionId: string) =>
    request<SessionQuote>(`/sessions/${sessionId}/price`),
  /** «Идём вместе»: создать группу на сеанс — код-приглашение в ответе
   *  (404 — сеанса нет); дальне́е — WS /api/groups */
  createGroup: (payload: { sessionId: string; name: string }) =>
    request<CreateGroupResult>('/groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** превью группы по коду из ссылки (404 — распалась/не существует) */
  groupPreview: (code: string) =>
    request<GroupState>(`/groups/${encodeURIComponent(code)}`),
  createBooking: (payload: CreateBookingPayload) =>
    request<Booking>('/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** витринный вердикт флага для вошедшего: показывать ли новую фичу
   *  (та же сущность бакетинга, что у гварда маршрута, — кнопка и POST
   *  за ней не расходятся; вне раскатки enabled=false, как будто фичи нет) */
  flag: (key: string) =>
    request<FlagVerdict>(`/flags/${encodeURIComponent(key)}`),
  /** мгновенный чекаут — новый поток за флагом checkout.new_flow:
   *  бронь + оплата одним вызовом, статус ответа PENDING, вердикт
   *  прилетит по SSE-стриму; вне раскатки маршрут скрыт (403) */
  checkoutBooking: (payload: CheckoutPayload) =>
    request<Booking>('/bookings/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** сага отмены: бронь уходит в CANCELLING, воркер возвращает платёж */
  cancelBooking: (id: string) =>
    request<Booking>(`/bookings/${id}/cancel`, {
      method: 'POST',
    }),
  /** оплата: PENDING_PAYMENT → PENDING, воркер проводит платёж;
   *  промокод, бонусы и гифт-сертификат активируются той же
   *  транзакцией (409 промо-исчерпан / bonusOverLimit /
   *  bonusInsufficient / giftExhausted в гонке) */
  payBooking: (
    id: string,
    promoCode?: string,
    useBonuses?: number,
    giftCode?: string,
  ) =>
    request<Booking>(`/bookings/${id}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(promoCode ? { promoCode } : {}),
        ...(useBonuses ? { useBonuses } : {}),
        ...(giftCode ? { giftCode } : {}),
      }),
    }),
  /** билеты брони: по одному на место (409 bookingNotConfirmed без CONFIRMED) */
  bookingTickets: (id: string) =>
    request<Ticket[]>(`/bookings/${id}/tickets`),
  /** сдача части мест (этап 42): вердикт воркера придёт по SSE;
   *  409 unknownSeats/refundInProgress/splitBooking, 400 refundAllSeats */
  refundSeats: (id: string, seats: string[]) =>
    request<BookingRefund>(`/bookings/${id}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seats }),
    }),
  /** история сдач брони: строки со статусами и раскладом денег */
  bookingRefunds: (id: string) =>
    request<BookingRefund[]>(`/bookings/${id}/refunds`),
  /** перенос брони на другой сеанс (этап 43): строка PENDING, вердикт
   *  воркера придёт по SSE — бронь переедет на месте; 400 sameSession/
   *  differentMovie, 409 windowClosed/targetInPast/seatsTaken/
   *  refundInProgress/transferInProgress */
  transferBooking: (id: string, sessionId: string) =>
    request<BookingTransfer>(`/bookings/${id}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    }),
  /** история переносов брони: строки со статусами и раскладкой дельт */
  bookingTransfers: (id: string) =>
    request<BookingTransfer[]>(`/bookings/${id}/transfers`),
  /** пересадка в рамках сеанса (этап 45): строка PENDING, вердикт
   *  воркера придёт по SSE — места сменятся; без денег; 400 sameSeats/
   *  badSeatCount/invalidSeats, 409 windowClosed/seatsTaken/
   *  refundInProgress/transferInProgress/reseatInProgress */
  reseatBooking: (id: string, seats: string[]) =>
    request<BookingReseat>(`/bookings/${id}/reseat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seats }),
    }),
  /** история пересадок брони: строки со старым/новым составом мест */
  bookingReseats: (id: string) =>
    request<BookingReseat[]>(`/bookings/${id}/reseats`),
  /** дополнение брони (этап 47): добавить места того же сеанса —
   *  доплату «картой» проводит «банк» (409 — не подтверждена /
   *  сплит-бронь / окно закрыто / места заняты / соседняя сага в полёте) */
  extendBooking: (id: string, seats: string[]) =>
    request<BookingExtend>(`/bookings/${id}/extend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seats }),
    }),
  /** история дополнений брони: строки с составами и доплатой */
  bookingExtends: (id: string) =>
    request<BookingExtend[]>(`/bookings/${id}/extends`),
  /** «Скинулись» (этап 41): поделить свою PENDING_PAYMENT-бронь на доли —
   *  коды-приглашения в ответе (409 — не ждёт оплаты / уже делена /
   *  доли не покрывают места ровно один раз) */
  createShares: (bookingId: string, payload: CreateSharesPayload) =>
    request<SplitCreated>(`/bookings/${bookingId}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** панель долей экрана оплаты: статусы и коды, только владельцу */
  bookingShares: (bookingId: string) =>
    request<BookingShare[]>(`/bookings/${bookingId}/shares`),
  /** превью доли по коду — публично: код и есть полномочие */
  sharePreview: (code: string) =>
    request<SharePreview>(`/shares/${encodeURIComponent(code)}`),
  /** оплатить долю гостем по коду; последняя доля запускает проведение */
  payShare: (code: string) =>
    request<SharePreview>(`/shares/${encodeURIComponent(code)}/pay`, {
      method: 'POST',
    }),
  /** билеты мест доли: QR плательщика после подтверждения брони */
  shareTickets: (code: string) =>
    request<Ticket[]>(`/shares/${encodeURIComponent(code)}/tickets`),
  /** встать в лист ожидания полного сеанса (409 waitlistAlready/sessionNotFull) */
  joinWaitlist: (sessionId: string) =>
    request<WaitlistEntry>(`/waitlist/${sessionId}`, {
      method: 'POST',
    }),
  /** выйти из листа ожидания; 204 без тела */
  leaveWaitlist: (sessionId: string) =>
    request<void>(`/waitlist/${sessionId}`, {
      method: 'DELETE',
    }),
  /** мои активные записи (WAITING/NOTIFIED) по будущим сеансам */
  myWaitlist: () => request<MyWaitlistEntry[]>('/waitlist/my'),
  /** бонусный счёт: баланс (SUM от источника) + история движений */
  myBonuses: () => request<BonusAccount>('/bonuses/my'),
  /** реферальный счёт: код приглашения + статистика приглашений */
  myReferrals: () => request<ReferralMy>('/referrals/my'),
  /** уровень «Киномана»: перки и прогресс до следующей ступени */
  myLoyalty: () => request<LoyaltyMy>('/loyalty/my'),
  /** купить гифт-сертификат (400 — номинал вне границ или не кратен 100) */
  buyGift: (nominalRub: number) =>
    request<Gift>('/gifts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nominalRub }),
    }),
  /** активировать код подаренной карты (409/404/410 — причина в message) */
  activateGift: (code: string) =>
    request<Gift>('/gifts/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
  /** мои сертификаты: карты + подаренные коды + живой остаток */
  myGifts: () => request<GiftsMy>('/gifts/my'),
  /** кинобар: каталог с остатками (публичная витрина) */
  barMenu: () => request<BarMenuItem[]>('/bar/menu'),
  /** оформить предзаказ кинобара (409 — остатка не хватило, message честный) */
  createBarOrder: (payload: CreateBarOrderPayload) =>
    request<BarOrder>('/bar/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** мои заказы кинобара: статусы приготовления приходят от Бармена */
  myBarOrders: () => request<BarOrder[]>('/bar/orders/my'),
  /** отменить заказ NEW/PREPARING — порции вернутся на склад (409 выдан) */
  cancelBarOrder: (id: string) =>
    request<BarOrder>(`/bar/orders/${id}/cancel`, {
      method: 'POST',
    }),
  /** персональный топ «Вам понравится» (КиноСоветник за gRPC) */
  recommendations: () => request<RecommendationsDto>('/recommendations/my'),
  /** регистрация: пароль хэшируется на бэкенде, вернётся UserDto */
  register: (payload: RegisterPayload) =>
    request<User>('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** вход: {accessToken, user}; при включённой 2FA — {twoFactorRequired, ticket} */
  login: (payload: { email: string; password: string }) =>
    request<LoginResult | TwoFactorChallenge>('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** второй шаг входа: код приложения или backup; trustDevice —
   *  токен доверия в httpOnly-cookie (30 дней без кода) */
  loginSecondFactor: (payload: {
    ticket: string;
    code: string;
    trustDevice?: boolean;
    deviceName?: string;
  }) =>
    request<LoginResult>('/auth/login/2fa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** статус 2FA для профиля */
  twoFactorStatus: () => request<TwoFactorStatus>('/users/me/2fa'),
  /** новый секрет + otpauth-ссылка (QR рисует фронт своим QrCode) */
  twoFactorSetup: () =>
    request<TwoFactorSetup>('/users/me/2fa/setup', { method: 'POST' }),
  /** включение кодом из приложения — backup-коды приходят один раз */
  twoFactorEnable: (code: string) =>
    request<{ backupCodes: string[] }>('/users/me/2fa/enable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
  /** выключение кодом приложения или backup-кодом */
  twoFactorDisable: (code: string) =>
    request<void>('/users/me/2fa/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
  /** доверенные устройства (живые, свежие сверху) */
  twoFactorDevices: () => request<TrustedDevice[]>('/users/me/2fa/devices'),
  /** отзыв доверенного устройства */
  revokeTwoFactorDevice: (id: string) =>
    request<void>(`/users/me/2fa/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  /** новый сеанс в афишу — только администратору (403 остальным) */
  createMovie: (payload: CreateMoviePayload) =>
    request<Movie>('/movies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** загрузить/заменить постер фильма (админ): multipart-поле poster,
   *  JPEG/PNG/WebP до 2 МБ — Content-Type ставит браузер (boundary) */
  uploadPoster: (movieId: string, file: File) => {
    const form = new FormData();
    form.append('poster', file, file.name);
    return request<{ key: string; size: number }>(
      `/movies/${encodeURIComponent(movieId)}/poster`,
      { method: 'POST', body: form },
      20_000,
    );
  },
  /** снять постер (админ): 204 без тела, идемпотентно — несуществующего тоже «нет» */
  deletePoster: (movieId: string) =>
    request<void>(`/movies/${encodeURIComponent(movieId)}/poster`, {
      method: 'DELETE',
    }),
  /** синк внешних метаданных фильма (админ, этап 37): справочник может
   *  молчать (502 — ретраи/breaker) и не знать фильма (matched:false) */
  syncExternalMovie: (movieId: string) =>
    request<ExternalSyncResult>(
      `/movies/${encodeURIComponent(movieId)}/external-sync`,
      { method: 'POST' },
      30_000, // ретраи с backoff могут занять секунды — не режем раньше API
    ),
  /** состояние модуля внешних метаданных (админ): гейт/цепь/счётчик */
  enrichmentStatus: () =>
    request<{
      enabled: boolean;
      breaker: { state: string; failures: number };
      enrichedMovies: number | null;
    }>('/admin/external-movies/status'),
  /** отзывы фильма — публичный список, свежие сверху */
  movieReviews: (movieId: string) =>
    request<Review[]>(`/movies/${movieId}/reviews`),
  /** написать отзыв: право даёт подтверждённая бронь (403 иначе, 409 дубль) */
  createReview: (movieId: string, payload: CreateReviewPayload) =>
    request<Review>(`/movies/${movieId}/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** удалить отзыв — свой или админ; 204 без тела */
  deleteReview: (movieId: string, id: string) =>
    request<void>(`/movies/${movieId}/reviews/${id}`, {
      method: 'DELETE',
    }),
  /** админ-аналитика: агрегаты дашборда (403 без роли admin) */
  adminStats: () => request<AdminStatsEnvelope>('/admin/stats'),
  /** витрина решений антифрода «Детектива» (этап 36): статус-фильтр
   *  опционален (pending_review — рабочая очередь ревью); 403 без admin */
  adminFraud: (status?: string) =>
    request<{ decisions: FraudDecision[] }>(
      `/admin/fraud${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),
  /** решение человека по брони из очереди ревью: approve — системная
   *  оплата, reject — отмена с возвратом мест */
  resolveFraud: (bookingId: string, action: 'approve' | 'reject') =>
    request<{ resolved: string; booking: Booking }>(
      `/admin/fraud/${encodeURIComponent(bookingId)}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      },
    ),
  behaviorInsights: () =>
    request<BehaviorInsightsEnvelope>('/analytics/insights'),
  /** список промокодов для админки (403 без роли admin) */
  adminPromos: () => request<Promo[]>('/promos'),
  /** создать промокод: процент или фикс, лимит активаций, срок */
  createPromo: (payload: CreatePromoPayload) =>
    request<Promo>('/promos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** превью промокода на брони — без списания активации */
  validatePromo: (payload: ValidatePromoPayload) =>
    request<PromoPreview>('/promos/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /** выход: гасит refresh-сессию на сервере (куку снимет API) */
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
  /** профиль: имя/email; ответ — свежая пара (в JWT живут клеймы) */
  updateProfile: (payload: UpdateProfilePayload) =>
    request<LoginResult>('/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** смена пароля: ревокает все сессии, это устройство получает новую пару */
  changePassword: (payload: ChangePasswordPayload) =>
    request<LoginResult>('/users/me/password', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  /** запрос письма сброса — всегда «отправлено», API не оракул */
  forgotPassword: (email: string) =>
    request<void>('/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    }),
  /** сброс по одноразовой ссылке из письма (TTL 30 минут) */
  resetPassword: (payload: ResetPasswordPayload) =>
    request<LoginResult>('/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
};
