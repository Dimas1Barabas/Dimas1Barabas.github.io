/**
 * Общая основа HTTP-интеграционных тестов: реальный HTTP-стек Nest (роутинг,
 * ValidationPipe, контроллеры → сервисы), но с in-memory фейками
 * Postgres/RabbitMQ/Redis. Кэш — настоящий RedisService поверх Map, т.е.
 * логика кэширования живая. Фейковая «транзакция» выполняет callback с
 * эмуляцией EntityManager; INSERT дубля в seat_occupancy падает кодом 23505 —
 * как pg-констрейнт.
 *
 * Раньше всё это было шапкой одного большого http.int.spec.ts — по образцу
 * bookings.service.harness.ts вынесено для доменных спек: movies.int /
 * bookings.int / bookings-cancel.int. Каждый спек поднимает своё приложение
 * (свой посев каталога и свои токены) — состояние между файлами не течёт.
 */
import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { INestApplication, NotFoundException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../src/auth/jwt-auth.guard';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { RolesGuard } from '../src/auth/roles.guard';
import request from 'supertest';
import { DataSource, FindOperator } from 'typeorm';
import { BookingsController } from '../src/bookings/bookings.controller';
import { BookingStream } from '../src/bookings/booking-stream';
import { SeatStream } from '../src/bookings/seat-stream';
import { BookingsService } from '../src/bookings/bookings.service';
import { EnrichmentController } from '../src/enrichment/enrichment.controller';
import { EnrichmentService } from '../src/enrichment/enrichment.service';
import { GiftsService } from '../src/gifts/gifts.service';
import { FeatureFlagGuard } from '../src/flags/feature-flag.guard';
import { FlagsEvaluator } from '../src/flags/flags.evaluator';
import { SeatsController } from '../src/bookings/seats.controller';
import { HealthController } from '../src/health/health.controller';
import { Movie } from '../src/movies/movie.entity';
import { Session } from '../src/movies/session.entity';
import { MoviesController } from '../src/movies/movies.controller';
import { MoviesService } from '../src/movies/movies.service';
import { RedisService } from '../src/redis/redis.service';
import { REDIS_CLIENT } from '../src/redis/redis.tokens';
import { STREAM_BUS } from '../src/redis/stream-bus';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Booking } from '../src/bookings/booking.entity';
import { BookingShare } from '../src/bookings/booking-share.entity';
import { BookingRefund } from '../src/bookings/booking-refund.entity';
import { BookingTransfer } from '../src/bookings/booking-transfer.entity';
import { BookingReseat } from '../src/bookings/booking-reseat.entity';
import { BookingExtend } from '../src/bookings/booking-extend.entity';
import { SplitController } from '../src/bookings/split.controller';
import { SplitService } from '../src/bookings/split.service';
import { SeatOccupancy } from '../src/bookings/seat-occupancy.entity';
import { OutboxMessage } from '../src/outbox/outbox-message.entity';
import { OutboxRelayClient } from '../src/outbox/outbox-relay.client';
import { Promo } from '../src/promos/promo.entity';
import { PricingClient } from '../src/pricing/pricing.client';
import { DetectiveClient } from '../src/fraud/detective.client';
import { RateLimiterClient } from '../src/ratelimiter/ratelimiter.client';
import { RemindersClient } from '../src/reminders/reminders.client';
import { LoyaltyService } from '../src/loyalty/loyalty.service';
import { PostersService } from '../src/posters/posters.service';
import { SearchService } from '../src/search/search.service';
import { setupHelmet } from '../src/security/helmet';
import { User } from '../src/users/user.entity';
import { WaitlistEntry } from '../src/waitlist/waitlist.entity';
import { randomUUID } from 'node:crypto';

/** gRPC-клиент напоминаний: вердиктные хуки зовут его fire-and-forget */
export function remindersFake() {
  return {
    schedule: jest.fn(async () => ({ status: 'SCHEDULED', dueAt: '2026-09-25T17:00:00Z' })),
    cancel: jest.fn(async () => ({ status: 'CANCELLED' })),
  };
}

/** gRPC-клиент Тарификатора: базовая цена без факторов (ценовые кейсы — в
 *  pricing.int; спеки переноса подменяют цену целевого сеанса по sessionId) */
export function pricingFake() {
  return {
    quote: jest.fn(async (input: { sessionId?: string; basePriceRub: number }) => ({ priceRub: input.basePriceRub, basePriceRub: input.basePriceRub, factors: [], occupied: 0, capacity: 80 })),
  };
}

/** gRPC-клиент «Детектива»: антифрод всё разрешает (fraud-кейсы — в
 *  bookings-checkout.int переключают вердикт точечно) */
export function detectiveFake() {
  return {
    score: jest.fn(
      async (): Promise<{ verdict: string; score: number; reasons: string[] }> => ({
        verdict: 'allow',
        score: 0,
        reasons: [],
      }),
    ),
    resolve: jest.fn(async () => ({ resolved: true, status: 'approved' })),
  };
}

/** Map-фейк Redis-клиента: get/set/del/ping поверх переданного store.
 *  publish + duplicate — под шину кросс-подовых событий (RedisStreamBus):
 *  в одном процессе подписчику некого получать чужие кадры, поэтому
 *  duplicate() отдаёт подписчика-заглушку без доставки */
export function redisFake(store: Map<string, string>) {
  return {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    del: async (...keys: string[]) => {
      keys.forEach((k) => store.delete(k));
    },
    ping: async () => 'PONG',
    publish: async () => 1,
    duplicate: () => ({
      on: () => undefined,
      subscribe: async () => 'OK',
      disconnect: () => undefined,
    }),
  };
}

/** валидный по формату uuid, которого нет в фейк-репозитории */
export function validUuid(): string {
  return '00000000-0000-4000-8000-000000000001';
}

/** фейк «Суфлёра»: вердикты по умолчанию выключены (как при 0% раскатки) —
 *  спеки флаг-маршрутов переключают isEnabled точечно mockResolvedValue */
export function flagsEvaluatorFake() {
  return {
    isEnabled: jest.fn(async () => ({
      enabled: false,
      reason: 'off',
      percentage: 0,
      variant: '',
    })),
    list: jest.fn(async () => []),
    refresh: jest.fn(async () => undefined),
    // отчёты метрик экспериментов: fire-and-forget, спеки могут проверять вызовы
    reportExposure: jest.fn(),
    reportConversion: jest.fn(),
  };
}

/** фейк сервиса постеров: in-memory бакет Map<ключ, {байты, тип, etag}> —
 *  как настоящий стор, но без S3; спеки постеров проверяют вызовы и объекты */
export function postersServiceFake() {
  const objects = new Map<
    string,
    { buffer: Buffer; contentType: string; etag: string }
  >();
  return {
    enabled: true,
    upload: jest.fn(
      async (movieId: string, body: Buffer, contentType: string) => {
        const key = `posters/${movieId}`;
        objects.set(key, {
          buffer: body,
          contentType,
          etag: `"${body.length.toString(16)}"`,
        });
        return { key, size: body.length };
      },
    ),
    poster: jest.fn(
      async (movieId: string) => objects.get(`posters/${movieId}`) ?? null,
    ),
    remove: jest.fn(async (movieId: string) =>
      objects.delete(`posters/${movieId}`),
    ),
    objects,
  };
}

/** фейк внешних метаданных (этап 37): Map строк вместо external_movies,
 *  decorate/sync повторяют семантику настоящего сервиса — int-спеки
 *  проверяют HTTP-контракт; живой SQL — live-int и e2e. exists — сверка
 *  с фейковым каталогом, чтобы 404 несуществующего фильма работал как
 *  в настоящем сервисе (до похода в справочник) */
export function enrichmentFake(exists: (id: string) => boolean = () => true) {
  const rows = new Map<
    string,
    { rating: number; year: number; syncedAt: string }
  >();
  return {
    enabled: true,
    rows,
    decorate: jest.fn(
      async <T extends { id: string }>(dtos: T[]) =>
        dtos.map((d) =>
          rows.has(d.id) ? { ...d, external: rows.get(d.id) } : d,
        ),
    ),
    syncMovie: jest.fn(async (movieId: string) => {
      if (!exists(movieId)) throw new NotFoundException('Фильм не найден');
      const external = { rating: 8.3, year: 2025, syncedAt: new Date().toISOString() };
      rows.set(movieId, external);
      return { movieId, matched: true, external, posterSynced: false };
    }),
    status: jest.fn(async () => ({
      enabled: true,
      breaker: { state: 'closed', failures: 0 },
      enrichedMovies: rows.size,
    })),
  };
}

/** каталог из /api/movies (DTO с sessions[]) */
export type MovieDtoJson = {
  id: string;
  title: string;
  priceRub: number;
  sessions: { id: string; hall: string; startsAt: string }[];
};

export async function requestCatalog(app: INestApplication): Promise<MovieDtoJson[]> {
  const res = await request(app.getHttpServer()).get('/api/movies');
  return res.body.data;
}

/** «фильм с сеансами», как приходит из сидов/админского create */
type MovieWithSessionSeeds = Partial<Movie> & {
  sessions?: { hall: string; startsAt: Date }[];
};

export class FakeMovieRepo {
  rows: Movie[] = [];

  async count(): Promise<number> {
    return this.rows.length;
  }

  async find(_opts?: { relations?: unknown }): Promise<Movie[]> {
    return [...this.rows];
  }

  create(x: MovieWithSessionSeeds): Movie {
    return x as Movie;
  }

  /** save эмулирует cascade: сеансы фильма становятся строками Session */
  async save(
    entities: Movie | Movie[],
  ): Promise<Movie | Movie[]> {
    const list = Array.isArray(entities) ? entities : [entities];
    for (const e of list) {
      // id-uuid, чтобы проходить @IsUUID() в DTO
      if (!e.id) e.id = randomUUID();
      if (!e.createdAt) e.createdAt = new Date();
      // сюда всегда приходят «сырые» сеансы {hall, startsAt} — из сидов
      // и из админского create; раздуваем их в полноценные Session
      e.sessions = (e.sessions ?? []).map((s) => ({
        id: randomUUID(),
        movieId: e.id,
        movie: e,
        hall: s.hall,
        startsAt: s.startsAt,
        createdAt: new Date(),
      }));
      if (!this.rows.includes(e)) this.rows.push(e);
    }
    return entities;
  }

  async findOneByOrFail(where: { id: string }): Promise<Movie> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Фильм не найден');
    return found;
  }

  /** findOneOrFail с relations — как настоящий репозиторий: фейковые
   *  строки уже несут sessions (save раздувает их), фильтруем только по id.
   *  Poster-эндпоинты MoviesController зовут MoviesService.findOne → сюда */
  async findOneOrFail(opts: { where: { id: string } }): Promise<Movie> {
    return this.findOneByOrFail(opts.where);
  }
}

export class FakeSessionRepo {
  rows: Session[] = [];

  async findOneByOrFail(where: { id: string }): Promise<Session> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Сеанс не найден');
    return found;
  }
}

export class FakeBookingRepo {
  rows: Booking[] = [];

  create(x: Partial<Booking>): Booking {
    return x as Booking;
  }

  async save(booking: Booking): Promise<Booking> {
    if (!booking.id) booking.id = randomUUID();
    if (!booking.createdAt) booking.createdAt = new Date();
    booking.updatedAt = new Date();
    // как дефолт колонки в живой PG: сервис create() поле не задаёт
    if (booking.isSplit === undefined) booking.isSplit = false;
    if (!this.rows.includes(booking)) {
      this.rows.unshift(booking); // новые сверху — как ORDER BY created_at DESC
    }
    return booking;
  }

  async find(opts?: { where?: { userId?: string } }): Promise<Booking[]> {
    let rows = [...this.rows];
    const userId = opts?.where?.userId;
    if (userId) rows = rows.filter((r) => r.userId === userId);
    return rows;
  }

  async findOneByOrFail(where: { id: string }): Promise<Booking> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Бронь не найдена');
    return found;
  }

  /** сканер QR ищет бронь мягко: не нашёл — вердикт bookingNotFound */
  async findOneBy(where: { id: string }): Promise<Booking | null> {
    return this.rows.find((r) => r.id === where.id) ?? null;
  }

  /** условный UPDATE … WHERE id = ? AND status = ? (сага отмены) */
  async update(
    criteria: { id?: string; status?: string },
    patch: Partial<Booking>,
  ): Promise<{ affected: number }> {
    let affected = 0;
    for (const row of this.rows) {
      const byId = !criteria.id || row.id === criteria.id;
      const byStatus = !criteria.status || row.status === criteria.status;
      if (byId && byStatus) {
        Object.assign(row, patch);
        affected++;
      }
    }
    return { affected };
  }

  createQueryBuilder() {
    const self = this;
    const qb: Record<string, unknown> = {};
    const chain = () => qb;
    qb.select = chain;
    qb.addSelect = chain;
    qb.groupBy = chain;
    qb.getRawMany = async () => {
      const counts = new Map<string, number>();
      for (const row of self.rows) {
        counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
      }
      return [...counts.entries()].map(([status, count]) => ({
        status,
        count: String(count),
      }));
    };
    return qb;
  }
}

export class FakeOccupancyRepo {
  rows: SeatOccupancy[] = [];

  async find(opts?: {
    where?: {
      sessionId?: string;
      bookingId?: string | FindOperator<string>;
      seat?: string | FindOperator<string>;
    };
  }): Promise<SeatOccupancy[]> {
    let rows = [...this.rows];
    const w = opts?.where ?? {};
    if (w.sessionId) rows = rows.filter((r) => r.sessionId === w.sessionId);
    if (w.bookingId) {
      if (w.bookingId instanceof FindOperator) {
        // Not(bookingId) — исключить строки своей брони: пересадка может
        // оставлять свои места (этап 45), занятость смотрит только на чужие
        if (w.bookingId.type === 'not') {
          const excluded = w.bookingId.value as string;
          rows = rows.filter((r) => r.bookingId !== excluded);
        }
      } else {
        rows = rows.filter((r) => r.bookingId === w.bookingId);
      }
    }
    if (w.seat) {
      if (w.seat instanceof FindOperator) {
        // In(seats) — массив допустимых значений
        const list = w.seat.value as unknown as string[];
        rows = rows.filter((r) => list.includes(r.seat));
      } else {
        rows = rows.filter((r) => r.seat === w.seat);
      }
    }
    return rows;
  }

  async delete(criteria: {
    bookingId?: string;
    sessionId?: string;
    seat?: string | FindOperator<string>;
  }): Promise<{ affected: number }> {
    const before = this.rows.length;
    const seatList = criteria.seat
      ? criteria.seat instanceof FindOperator
        ? // In(seats) — массив допустимых значений
          (criteria.seat.value as unknown as string[])
        : [criteria.seat]
      : null;
    this.rows = this.rows.filter((r) => {
      // частичное гашение: конкретные места брони (сдача мест, этап 42)
      if (criteria.bookingId && seatList) {
        return !(
          criteria.bookingId === r.bookingId && seatList.includes(r.seat)
        );
      }
      return !(
        (criteria.bookingId && r.bookingId === criteria.bookingId) ||
        (criteria.sessionId &&
          seatList &&
          r.sessionId === criteria.sessionId &&
          seatList.includes(r.seat))
      );
    });
    return { affected: before - this.rows.length };
  }

  /** INSERT: дубль (sessionId, seat) падает кодом 23505 — как uq-констрейнт */
  insert(
    rows: { sessionId: string; seat: string; bookingId: string }[],
  ): Promise<void> {
    for (const r of rows) {
      if (
        this.rows.some((x) => x.sessionId === r.sessionId && x.seat === r.seat)
      ) {
        return Promise.reject(Object.assign(new Error('dup'), { code: '23505' }));
      }
    }
    this.rows.push(
      ...rows.map((r) => ({ id: randomUUID(), createdAt: new Date(), ...r })),
    );
    return Promise.resolve();
  }
}

export class FakeShareRepo {
  rows: BookingShare[] = [];

  async find(opts?: { where?: { bookingId?: string } }): Promise<BookingShare[]> {
    let rows = [...this.rows];
    const bookingId = opts?.where?.bookingId;
    if (bookingId) rows = rows.filter((r) => r.bookingId === bookingId);
    return rows;
  }

  async findOneBy(where: { code?: string }): Promise<BookingShare | null> {
    return this.rows.find((r) => r.code === where.code) ?? null;
  }
}

/** сдачи мест (этап 42): строки booking_refunds с поиском по брони/статусу */
export class FakeRefundRepo {
  rows: BookingRefund[] = [];

  async find(opts?: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingRefund[]> {
    let rows = [...this.rows];
    const w = opts?.where ?? {};
    if (w.bookingId) rows = rows.filter((r) => r.bookingId === w.bookingId);
    if (w.status) rows = rows.filter((r) => r.status === w.status);
    return rows;
  }

  async findOne(criteria: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingRefund | null> {
    return (await this.find(criteria))[0] ?? null;
  }

  async findOneByOrFail(where: { id: string }): Promise<BookingRefund> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Сдача не найдена');
    return found;
  }

  async save(x: Partial<BookingRefund> & { id: string }): Promise<BookingRefund> {
    const idx = this.rows.findIndex((r) => r.id === x.id);
    if (idx >= 0) {
      this.rows[idx] = { ...this.rows[idx], ...x };
      return this.rows[idx];
    }
    const row = { createdAt: new Date(), ...x } as BookingRefund;
    this.rows.push(row);
    return row;
  }
}

/** переносы сеансов (этап 43): строки booking_transfers, история по брони */
export class FakeTransferRepo {
  rows: BookingTransfer[] = [];

  async find(opts?: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingTransfer[]> {
    let rows = [...this.rows];
    const w = opts?.where ?? {};
    if (w.bookingId) rows = rows.filter((r) => r.bookingId === w.bookingId);
    if (w.status) rows = rows.filter((r) => r.status === w.status);
    // transferHistory читает свежие первыми (order createdAt DESC)
    return rows.sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  async findOne(criteria: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingTransfer | null> {
    return (await this.find(criteria))[0] ?? null;
  }

  async findOneByOrFail(where: { id: string }): Promise<BookingTransfer> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Перенос не найден');
    return found;
  }

  async save(x: Partial<BookingTransfer> & { id: string }): Promise<BookingTransfer> {
    const idx = this.rows.findIndex((r) => r.id === x.id);
    if (idx >= 0) {
      this.rows[idx] = { ...this.rows[idx], ...x };
      return this.rows[idx];
    }
    const row = { createdAt: new Date(), ...x } as BookingTransfer;
    this.rows.push(row);
    return row;
  }
}

/** пересадки мест (этап 45): строки booking_reseats, история по брони */
export class FakeReseatRepo {
  rows: BookingReseat[] = [];

  async find(opts?: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingReseat[]> {
    let rows = [...this.rows];
    const w = opts?.where ?? {};
    if (w.bookingId) rows = rows.filter((r) => r.bookingId === w.bookingId);
    if (w.status) rows = rows.filter((r) => r.status === w.status);
    // reseatHistory читает свежие первыми (order createdAt DESC)
    return rows.sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  async findOne(criteria: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingReseat | null> {
    return (await this.find(criteria))[0] ?? null;
  }

  async findOneByOrFail(where: { id: string }): Promise<BookingReseat> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Пересадка не найдена');
    return found;
  }

  async save(x: Partial<BookingReseat> & { id: string }): Promise<BookingReseat> {
    const idx = this.rows.findIndex((r) => r.id === x.id);
    if (idx >= 0) {
      this.rows[idx] = { ...this.rows[idx], ...x };
      return this.rows[idx];
    }
    const row = { createdAt: new Date(), ...x } as BookingReseat;
    this.rows.push(row);
    return row;
  }
}

/** дополнения брони (этап 47): строки booking_extends, история по брони */
export class FakeExtendRepo {
  rows: BookingExtend[] = [];

  async find(opts?: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingExtend[]> {
    let rows = [...this.rows];
    const w = opts?.where ?? {};
    if (w.bookingId) rows = rows.filter((r) => r.bookingId === w.bookingId);
    if (w.status) rows = rows.filter((r) => r.status === w.status);
    // extendHistory читает свежие первыми (order createdAt DESC)
    return rows.sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  async findOne(criteria: {
    where?: { bookingId?: string; status?: string };
  }): Promise<BookingExtend | null> {
    return (await this.find(criteria))[0] ?? null;
  }

  async findOneByOrFail(where: { id: string }): Promise<BookingExtend> {
    const found = this.rows.find((r) => r.id === where.id);
    if (!found) throw new NotFoundException('Дополнение не найдено');
    return found;
  }

  async save(x: Partial<BookingExtend> & { id: string }): Promise<BookingExtend> {
    const idx = this.rows.findIndex((r) => r.id === x.id);
    if (idx >= 0) {
      this.rows[idx] = { ...this.rows[idx], ...x };
      return this.rows[idx];
    }
    const row = { createdAt: new Date(), ...x } as BookingExtend;
    this.rows.push(row);
    return row;
  }
}

/** контекст доменного int-спека: приложение и всё, что нужно тестам */
export interface IntAppContext {
  app: INestApplication;
  moviesRepo: FakeMovieRepo;
  sessionsRepo: FakeSessionRepo;
  bookingsRepo: FakeBookingRepo;
  occupancyRepo: FakeOccupancyRepo;
  sharesRepo: FakeShareRepo;
  /** сдачи мест (этап 42): строки booking_refunds */
  refundsRepo: FakeRefundRepo;
  /** переносы сеансов (этап 43): строки booking_transfers */
  transfersRepo: FakeTransferRepo;
  /** пересадки мест (этап 45): строки booking_reseats */
  reseatsRepo: FakeReseatRepo;
  /** дополнения брони (этап 47): строки booking_extends */
  extendsRepo: FakeExtendRepo;
  promosRepo: { findOneBy: jest.Mock };
  redisStore: Map<string, string>;
  rabbitPublish: jest.Mock;
  /** outbox-записи бизнес-событий (booking.payment.wait, booking.created) */
  outboxRows: { routingKey: string; payload: object }[];
  bookingsService: BookingsService;
  /** вердикты флагов для @FeatureFlag-маршрутов (по умолчанию выключены) */
  flagsEvaluator: ReturnType<typeof flagsEvaluatorFake>;
  /** антифрод «Детектив»: вердикты чекаута (по умолчанию allow) */
  detective: ReturnType<typeof detectiveFake>;
  /** Тарификатор: цена сеанса (базовая по умолчанию; спеки переноса
   *  подменяют цену целевого сеанса точечно по sessionId) */
  pricing: ReturnType<typeof pricingFake>;
  /** постеры: in-memory бакет + моки upload/poster/remove */
  posters: ReturnType<typeof postersServiceFake>;
  /** внешние метаданные: Map строк + моки decorate/sync/status */
  enrichment: ReturnType<typeof enrichmentFake>;
  /** Authorization: владелец брони, чужак и администратор */
  bearer: string;
  bearerB: string;
  bearerAdmin: string;
}

/**
 * Поднимает приложение целиком (как делал beforeAll одного большого
 * http.int.spec.ts): фейковые репозитории, эм-транзакция с bonus-ledger,
 * JWT-модуль с тремя токенами, глобальные гварды. Посев каталога —
 * в onModuleInit MoviesService.
 */
export async function buildHttpIntApp(): Promise<IntAppContext> {
  /** совпадает с дефолтом JwtStrategy ('dev-cine-secret') — см. ConfigService-фейк */
  const AUTH_SECRET = 'dev-cine-secret';

  const moviesRepo = new FakeMovieRepo();
  const sessionsRepo = new FakeSessionRepo();
  const bookingsRepo = new FakeBookingRepo();
  const occupancyRepo = new FakeOccupancyRepo();
  const sharesRepo = new FakeShareRepo();
  const refundsRepo = new FakeRefundRepo();
  const transfersRepo = new FakeTransferRepo();
  const reseatsRepo = new FakeReseatRepo();
  const extendsRepo = new FakeExtendRepo();
  // промокоды: enough для pay — причина отказа после отката транзакции
  const promosRepo = { findOneBy: jest.fn(async () => null) };
  const redisStore = new Map<string, string>();
  const rabbitPublish = jest.fn();
  // вердикты флагов: по умолчанию всё скрыто (0% раскатки)
  const flagsEvaluator = flagsEvaluatorFake();
  // антифрод: по умолчанию всё разрешено (как при 0 скоринга)
  const detective = detectiveFake();
  // Тарификатор: базовая цена; спеки переноса подменяют цель по sessionId
  const pricing = pricingFake();
  // постеры: in-memory бакет (S3 — уровень live-int/e2e)
  const posters = postersServiceFake();
  // внешние метаданные: Map строк (справочник — live-int/e2e)
  const enrichment = enrichmentFake((id) => moviesRepo.rows.some((m) => m.id === id));
  // outbox-записи create/pay: enqueueOutbox пишет через em-транзакцию
  const outboxRows: { routingKey: string; payload: object }[] = [];

  // эмуляция EntityManager из DataSource.transaction
  // bonusRows — фейковый ledger: кэшбэк вердиктов и развороты при отмене
  const bonusRows: {
    userId: string;
    bookingId: string;
    kind: string;
    reason: string;
    amount: number;
  }[] = [];
  const em = {
    findOneByOrFail: (entity: unknown, where: { id: string }) => {
      if (entity === Movie) return moviesRepo.findOneByOrFail(where);
      if (entity === Session) return sessionsRepo.findOneByOrFail(where);
      // вердикты воркера перечитывают бронь внутри транзакции
      if (entity === Booking) return bookingsRepo.findOneByOrFail(where);
      // вердикт сдачи ищет свою строку (этап 42)
      if (entity === BookingRefund) return refundsRepo.findOneByOrFail(where);
      // вердикт переноса ищет свою строку (этап 43)
      if (entity === BookingTransfer) return transfersRepo.findOneByOrFail(where);
      // вердикт пересадки ищет свою строку (этап 45)
      if (entity === BookingReseat) return reseatsRepo.findOneByOrFail(where);
      // вердикт дополнения ищет свою строку (этап 47)
      if (entity === BookingExtend) return extendsRepo.findOneByOrFail(where);
      throw new Error('unexpected entity');
    },
    /** гварды «одна сдача/перенос/пересадка в полёте» — запрос и отмена брони */
    findOne: (
      entity: unknown,
      criteria: { where?: { bookingId?: string; status?: string } },
    ): Promise<BookingRefund | BookingTransfer | BookingReseat | BookingExtend | null> => {
      if (entity === BookingRefund) return refundsRepo.findOne(criteria);
      if (entity === BookingTransfer) return transfersRepo.findOne(criteria);
      if (entity === BookingReseat) return reseatsRepo.findOne(criteria);
      if (entity === BookingExtend) return extendsRepo.findOne(criteria);
      return Promise.reject(new Error('unexpected entity'));
    },
    /** вердикт переноса перепроверяет занятость целевого сеанса (этап 43):
     *  em.find(SeatOccupancy, {where: {sessionId, seat: In(seats)}}) */
    find: (
      entity: unknown,
      opts?: {
        where?: { sessionId?: string; seat?: string | FindOperator<string> };
      },
    ) => {
      if (entity === SeatOccupancy) return occupancyRepo.find(opts);
      return Promise.reject(new Error('unexpected entity'));
    },
    create: (_entity: unknown, x: Partial<Booking>) => x,
    save: (entity: unknown, x: Booking & Partial<BookingRefund> & Partial<BookingTransfer> & Partial<BookingReseat> & Partial<BookingExtend>) => {
      if (entity === BookingRefund) return refundsRepo.save(x);
      if (entity === BookingTransfer) return transfersRepo.save(x);
      if (entity === BookingReseat) return reseatsRepo.save(x);
      if (entity === BookingExtend) return extendsRepo.save(x);
      return bookingsRepo.save(x);
    },
    insert: (
      entity: unknown,
      rows:
        | { sessionId: string; seat: string; bookingId: string }
        | { sessionId: string; seat: string; bookingId: string }[],
    ) => {
      // TypeORM принимает и одну строку, и массив — нормализуем
      const list = Array.isArray(rows) ? rows : [rows];
      if (entity === SeatOccupancy) return occupancyRepo.insert(list);
      if (entity === BookingShare) {
        // строки долей получают метки БД, как настоящая вставка
        sharesRepo.rows.push(
          ...(list.map((r) => ({
            id: randomUUID(),
            createdAt: new Date(),
            ...r,
          })) as unknown as BookingShare[]),
        );
        return Promise.resolve();
      }
      if (entity === BookingRefund) {
        // строка сдачи получает метки БД, как настоящая вставка
        refundsRepo.rows.push(
          ...(list.map((r) => ({
            createdAt: new Date(),
            ...r,
          })) as unknown as BookingRefund[]),
        );
        return Promise.resolve();
      }
      if (entity === BookingTransfer) {
        // строка переноса рождается в транзакции запроса (этап 43)
        transfersRepo.rows.push(
          ...(list.map((r) => ({
            createdAt: new Date(),
            ...r,
          })) as unknown as BookingTransfer[]),
        );
        return Promise.resolve();
      }
      if (entity === BookingReseat) {
        // строка пересадки рождается в транзакции запроса (этап 45)
        reseatsRepo.rows.push(
          ...(list.map((r) => ({
            createdAt: new Date(),
            ...r,
          })) as unknown as BookingReseat[]),
        );
        return Promise.resolve();
      }
      if (entity === BookingExtend) {
        // строка дополнения рождается в транзакции запроса (этап 47)
        extendsRepo.rows.push(
          ...(list.map((r) => ({
            createdAt: new Date(),
            ...r,
          })) as unknown as BookingExtend[]),
        );
        return Promise.resolve();
      }
      throw new Error('unexpected entity');
    },
    // pay(): условный UPDATE статуса и запись скидки — как реальный em;
    // доля — условный UPDATE по коду и статусу (двойной клик гасится)
    update: (
      entity: unknown,
      criteria: { id?: string; status?: string; code?: string; bookingId?: string; isSplit?: boolean },
      patch: Partial<Booking> & Partial<BookingShare>,
    ) => {
      if (entity === Booking) {
        // createShares переключает is_split только по PENDING_PAYMENT
        const targets = bookingsRepo.rows.filter(
          (r) =>
            (!criteria.id || r.id === criteria.id) &&
            (!criteria.status || r.status === criteria.status) &&
            (criteria.isSplit === undefined || r.isSplit === criteria.isSplit),
        );
        for (const t of targets) Object.assign(t, patch);
        return Promise.resolve({ affected: targets.length });
      }
      if (entity === BookingShare) {
        const targets = sharesRepo.rows.filter(
          (r) =>
            (!criteria.code || r.code === criteria.code) &&
            (!criteria.bookingId || r.bookingId === criteria.bookingId) &&
            (!criteria.status || r.status === criteria.status),
        );
        for (const t of targets) Object.assign(t, patch);
        return Promise.resolve({ affected: targets.length });
      }
      throw new Error('unexpected entity');
    },
    // handleExpired(): гашение EXPIRED возвращает места — в той же транзакции
    delete: (entity: unknown, criteria: { bookingId: string }) => {
      if (entity === SeatOccupancy) return occupancyRepo.delete(criteria);
      throw new Error('unexpected entity');
    },
    // сырой UPDATE promos в оплате с промокодом; баланс/строки —
    // от фейкового ledger'а (SUM в pg — bigint, строкой)
    query: jest.fn(async (sql: string, params: string[]) => {
      // «Скинулись»: переключение брони последней долей — UPDATE с NOT
      // EXISTS по неоплаченным долям, честная семантика против фейк-строк
      if (sql.includes("UPDATE bookings SET status = 'PENDING'")) {
        const booking = bookingsRepo.rows.find((r) => r.id === params[0]);
        const waiting = sharesRepo.rows.some(
          (s) => s.bookingId === params[0] && s.status === 'WAITING',
        );
        if (booking && booking.status === 'PENDING_PAYMENT' && !waiting) {
          booking.status = 'PENDING';
          return [[{ id: booking.id }], 1];
        }
        return [[], 0];
      }
      if (sql.includes('FROM bonus_transactions WHERE user_id')) {
        const balance = bonusRows
          .filter((r) => r.userId === params[0])
          .reduce(
            (s, r) => s + (r.kind === 'accrual' ? r.amount : -r.amount),
            0,
          );
        return [{ balance: String(balance) }];
      }
      // начисленный кэшбэк брони (сдача мест): многострочный SQL —
      // не пересекается с однострочными паттернами выше
      if (
        sql.includes('FROM bonus_transactions') &&
        sql.includes("reason = 'cashback'")
      ) {
        const sum = bonusRows
          .filter(
            (r) =>
              r.bookingId === params[0] &&
              r.userId === params[1] &&
              r.reason === 'cashback' &&
              r.kind === 'accrual',
          )
          .reduce((s, r) => s + r.amount, 0);
        return [{ sum: String(sum) }];
      }
      // накопительный реверс сдачи: повторная сдача ДОБАВЛЯЕТ сумму
      // к существующей строке той же причины (уника тройки)
      if (
        sql.includes('INSERT INTO bonus_transactions') &&
        sql.includes('ON CONFLICT')
      ) {
        const [userId, bookingId, kind, reason, amount] = params as [
          string,
          string,
          string,
          string,
          number,
        ];
        const existing = bonusRows.find(
          (r) =>
            r.userId === userId &&
            r.bookingId === bookingId &&
            r.reason === reason,
        );
        if (existing) existing.amount += amount;
        else bonusRows.push({ userId, bookingId, kind, reason, amount });
        return undefined;
      }
      if (
        sql.includes('SELECT user_id, reason, amount FROM bonus_transactions')
      ) {
        return bonusRows
          .filter((r) => r.bookingId === params[0])
          .map((r) => ({
            user_id: r.userId,
            reason: r.reason,
            amount: r.amount,
          }));
      }
      // реферальный захват «первенца» при CONFIRMED: int-стенд без
      // users-таблицы — пустой RETURNING в формате драйвера [rows, 0],
      // referral-бонусы не начисляются
      if (sql.includes('UPDATE users SET referral_rewarded_at')) {
        return [[], 0];
      }
      return [[], 0];
    }),
    // enqueueOutbox: запись события в транзакции create/pay
    getRepository: (entity: unknown) => {
      if (entity !== OutboxMessage) {
        throw new Error(`unexpected entity: ${String(entity)}`);
      }
      return {
        insert: async (row: { routingKey: string; payload: object }) => {
          outboxRows.push(row);
        },
      };
    },
    // INSERT INTO bonus_transactions … ON CONFLICT (booking_id, reason)
    createQueryBuilder: () => ({
      insert: () => ({
        into: () => ({
          values: (
            v: {
              userId: string;
              bookingId: string;
              kind: string;
              reason: string;
              amount: number;
            },
          ) => ({
            orIgnore: () => ({
              execute: async () => {
                const dup = bonusRows.some(
                  (r) =>
                    r.bookingId === v.bookingId && r.reason === v.reason,
                );
                if (dup) return;
                bonusRows.push(v);
              },
            }),
          }),
        }),
      }),
    }),
  };

  const moduleRef = await Test.createTestingModule({
    imports: [
      // секрет должен совпадать с JwtStrategy (она читает ConfigService-фейк)
      JwtModule.register({ secret: AUTH_SECRET, signOptions: { expiresIn: '1h' } }),
    ],
    controllers: [
      MoviesController,
      BookingsController,
      SplitController,
      SeatsController,
      HealthController,
      EnrichmentController,
    ],
    providers: [
      MoviesService,
      BookingsService,
      SplitService,
      BookingStream,
      SeatStream,
      RedisService,
      { provide: REDIS_CLIENT, useValue: redisFake(redisStore) },
      // шина-заглушка: стримы в int-тестах живут локальным путём
      // (emit → subject), кросс-подовая доставка инертна — процесс один
      { provide: STREAM_BUS, useValue: { publish: () => undefined, subscribe: () => undefined } },
      { provide: getRepositoryToken(Movie), useValue: moviesRepo },
      { provide: getRepositoryToken(Session), useValue: sessionsRepo },
      { provide: getRepositoryToken(Booking), useValue: bookingsRepo },
      { provide: getRepositoryToken(BookingShare), useValue: sharesRepo },
      { provide: getRepositoryToken(BookingRefund), useValue: refundsRepo },
      { provide: getRepositoryToken(BookingTransfer), useValue: transfersRepo },
      { provide: getRepositoryToken(BookingReseat), useValue: reseatsRepo },
      { provide: getRepositoryToken(BookingExtend), useValue: extendsRepo },
      {
        provide: getRepositoryToken(SeatOccupancy),
        useValue: occupancyRepo,
      },
      { provide: getRepositoryToken(Promo), useValue: promosRepo },
      // create() гасит запись листа ожидания — фейку достаточно update
      { provide: getRepositoryToken(WaitlistEntry), useValue: { update: jest.fn(async () => ({ affected: 0 })) } },
      // email адресата «письма»-напоминания + gRPC-клиент reminder'ов
      { provide: getRepositoryToken(User), useValue: { findOneByOrFail: jest.fn() } },
      { provide: RemindersClient, useValue: remindersFake() },
      { provide: PricingClient, useValue: pricing },
      { provide: DetectiveClient, useValue: detective },
      // будильник Курьера — мок: poke() в int-тестах неинтересен
      { provide: OutboxRelayClient, useValue: { poke: jest.fn() } },
      // гифт-сертификаты: BookingsService инжектит GiftsService (этап 33),
      // но int-стенд без модуля gifts — спеки харнеса платят без giftCode,
      // spendInTx не звать (undefined.amount уронит pay заметно); цикл
      // покупки/траты/возврата — в gifts.int (свой модуль) и gifts.e2e
      {
        provide: GiftsService,
        useValue: {
          spendInTx: jest.fn(),
          findByCode: jest.fn(async () => null),
          reverseForBooking: jest.fn(async () => undefined),
          // частичный разворот гифта (сдача мест): int-стенд без гифтов
          reversePartialForBooking: jest.fn(async () => 0),
        },
      },
      // уровни «Киномана» (этап 38): BookingsService инжектит
      // LoyaltyService (квот берёт tier), Бар — перк скидки; int-стенд
      // без модуля loyalty и без трат — все Новички: tier 0 / 0%.
      // Лестница уровней — loyalty.levels.spec, живые запросы трат —
      // bookings.live-int и bar.e2e
      {
        provide: LoyaltyService,
        useValue: {
          tierIndexOfUser: jest.fn(async () => 0),
          barDiscountPercent: jest.fn(async () => 0),
        },
      },
      { provide: RateLimiterClient, useValue: { check: jest.fn(async () => ({ allowed: true })) } },
      { provide: AmqpConnection, useValue: { publish: rabbitPublish, connected: true } },
      {
        provide: DataSource,
        useValue: {
          query: jest.fn(async () => []),
          // как в promos.int: настоящая транзакция откатывает всё при
          // исключении — снимок строк на входе и откат при броске; иначе
          // отказ оплаты (промокод/бонусы) оставлял бы в фейках фантомный
          // PENDING, которого в живой БД нет
          transaction: async (cb: (e: typeof em) => unknown) => {
            const bookingsSnap = bookingsRepo.rows.map((r) => ({ ...r }));
            const occupancySnap = occupancyRepo.rows.map((r) => ({ ...r }));
            const sharesSnap = sharesRepo.rows.map((r) => ({ ...r }));
            const refundsSnap = refundsRepo.rows.map((r) => ({ ...r }));
            // строка переноса рождается в транзакции запроса (этап 43) —
            // откат обязан её убрать, как живой ROLLBACK
            const transfersSnap = transfersRepo.rows.map((r) => ({ ...r }));
            const outboxSnap = outboxRows.map((r) => ({ ...r }));
            // deep-копии: накопительный реверс сдачи мутирует существующие
            // строки ledger'а — откат обязан их вернуть
            const bonusSnap = bonusRows.map((r) => ({ ...r }));
            try {
              return await cb(em);
            } catch (err) {
              bookingsRepo.rows.splice(
                0,
                bookingsRepo.rows.length,
                ...bookingsSnap.map((r) => ({ ...r })),
              );
              occupancyRepo.rows.splice(
                0,
                occupancyRepo.rows.length,
                ...occupancySnap.map((r) => ({ ...r })),
              );
              sharesRepo.rows.splice(
                0,
                sharesRepo.rows.length,
                ...sharesSnap.map((r) => ({ ...r })),
              );
              refundsRepo.rows.splice(
                0,
                refundsRepo.rows.length,
                ...refundsSnap.map((r) => ({ ...r })),
              );
              transfersRepo.rows.splice(
                0,
                transfersRepo.rows.length,
                ...transfersSnap.map((r) => ({ ...r })),
              );
              outboxRows.splice(0, outboxRows.length, ...outboxSnap);
              bonusRows.splice(0, bonusRows.length, ...bonusSnap);
              throw err;
            }
          },
        },
      },
      // JwtStrategy берёт секрет из ConfigService; фейк отдаёт дефолт,
      // поэтому AUTH_SECRET объявлен равным 'dev-cine-secret'
      { provide: ConfigService, useValue: { get: (_k: string, def?: string) => def } },
      JwtStrategy,
      // «Суфлёр» для @FeatureFlag-маршрутов: вердикты из фейка, без
      // gRPC; FeatureFlagGuard инжектит Reflector (ядро) + этот эвалюатор
      { provide: FlagsEvaluator, useValue: flagsEvaluator },
      FeatureFlagGuard,
      // постеры фильмов: контроллер /movies/:id/poster ходит в мок-бакет
      { provide: PostersService, useValue: posters },
      // поиск (этап 30): MoviesService после create дергает индексацию
      // подсказок — мок, int-стенд без движка
      {
        provide: SearchService,
        useValue: { indexMovie: jest.fn(async () => undefined) },
      },
      // внешние метаданные (этап 37): decorate каталога и синк — фейк,
      // живой справочник — уровень live-int/e2e
      { provide: EnrichmentService, useValue: enrichment },
      // как в AppModule: все эндпоинты за JWT, витрина — @Public(),
      // следом RolesGuard сверяет @Roles(...) с ролью из токена
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  // как в main.ts: спеки доменных маршрутов видят те же security-заголовки
  setupHelmet(app);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true }),
  );
  await app.init(); // onModuleInit → посев фильмов (с сеансами, каскадом в фейке)

  // строки Session — после каскада в FakeMovieRepo.save
  sessionsRepo.rows = moviesRepo.rows.flatMap((m) => m.sessions ?? []);

  // три токена: владелец брони, «чужак» и администратор
  const jwt = moduleRef.get(JwtService);
  const sign = (sub: string, name: string, role: 'user' | 'admin') =>
    jwt.signAsync({ sub, email: `${sub}@test.local`, name, role });

  return {
    app,
    moviesRepo,
    sessionsRepo,
    bookingsRepo,
    occupancyRepo,
    sharesRepo,
    refundsRepo,
    transfersRepo,
    reseatsRepo,
    extendsRepo,
    promosRepo,
    redisStore,
    rabbitPublish,
    outboxRows,
    bookingsService: moduleRef.get(BookingsService),
    flagsEvaluator,
    detective,
    pricing,
    posters,
    enrichment,
    bearer: `Bearer ${await sign('user-a', 'Анна Тест', 'user')}`,
    bearerB: `Bearer ${await sign('user-b', 'Борис Чужой', 'user')}`,
    bearerAdmin: `Bearer ${await sign('admin-1', 'Админ Тестов', 'admin')}`,
  };
}
