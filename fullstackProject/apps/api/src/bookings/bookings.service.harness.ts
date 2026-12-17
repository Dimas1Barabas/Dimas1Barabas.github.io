/**
 * Харнесс юнит-спек BookingsService (доменные файлы bookings.*.spec.ts):
 * фикстуры и полный набор фейков (репозитории, транзакция-EntityManager,
 * gRPC-клиенты, шины) — тот же сетап, что был общим beforeEach
 * одного большого файла. Каждый доменный спек деструктурирует нужное.
 */
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthUser } from '../auth/auth-user';
import { BonusTransaction } from '../bonus/bonus-transaction.entity';
import { OutboxMessage } from '../outbox/outbox-message.entity';
import { Movie } from '../movies/movie.entity';
import { Promo } from '../promos/promo.entity';
import { PricingClient } from '../pricing/pricing.client';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { RemindersClient } from '../reminders/reminders.client';
import { DetectiveClient } from '../fraud/detective.client';
import { FlagsEvaluator } from '../flags/flags.evaluator';
import { GiftsService } from '../gifts/gifts.service';
import { User } from '../users/user.entity';
import { WaitlistEntry } from '../waitlist/waitlist.entity';
import { Session } from '../movies/session.entity';
import { OutboxRelayClient } from '../outbox/outbox-relay.client';
import { Booking } from './booking.entity';
import { BookingRefund } from './booking-refund.entity';
import { BookingTransfer } from './booking-transfer.entity';
import { BookingReseat } from './booking-reseat.entity';
import { BookingExtend } from './booking-extend.entity';
import { BookingStream } from './booking-stream';
import { BookingsService } from './bookings.service';
import { SeatStream } from './seat-stream';
import { SeatOccupancy } from './seat-occupancy.entity';

export const movieFixture: Movie = {
  id: 'movie-1',
  title: 'Рекурсия',
  description: 'desc',
  genre: 'хоррор',
  genreIcon: '🌀',
  durationMin: 112,
  priceRub: 400,
  hue: 275,
  sessions: [],
  ratingAvg: 0,
  ratingCount: 0,
  createdAt: new Date('2026-09-01T00:00:00Z'),
};

export const sessionFixture: Session = {
  id: 'session-1',
  movieId: 'movie-1',
  movie: movieFixture,
  hall: 'IMAX',
  startsAt: new Date('2026-09-05T19:00:00Z'),
  createdAt: new Date('2026-09-01T00:00:00Z'),
};

/** владелец брони из JWT (совпадает с userId фикстуры) */
export const authUser: AuthUser = {
  id: 'user-1',
  email: 'dmitry@example.com',
  name: 'Дмитрий',
  role: 'user',
};

export function bookingFixture(): Booking {
  return {
    id: 'booking-1',
    movieId: movieFixture.id,
    movie: movieFixture,
    sessionId: sessionFixture.id,
    session: sessionFixture,
    customerName: 'Дмитрий',
    userId: 'user-1',
    seats: ['5-7', '5-8', '5-9'],
    totalRub: 1200,
    promoCode: null,
    discountRub: null,
    bonusSpent: null,
    giftCode: null,
    giftSpent: null,
    fraudHold: false,
    isSplit: false,
    status: 'PENDING',
    expiresAt: new Date('2026-09-03T12:15:00Z'),
    message: null,
    processedBy: null,
    processedAt: null,
    createdAt: new Date('2026-09-03T12:00:00Z'),
    updatedAt: new Date('2026-09-03T12:00:00Z'),
  };
}

/** даём fire-and-forget промисам (планирование напоминания) доделать тик */
export const flushAsync = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface BookingsHarness {
  service: BookingsService;
  bookingsRepo: {
    save: jest.Mock;
    find: jest.Mock;
    findOneBy: jest.Mock;
    findOneByOrFail: jest.Mock;
    update: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  moviesRepo: { findOneByOrFail: jest.Mock };
  sessionsRepo: { findOneByOrFail: jest.Mock };
  occupancyRepo: { find: jest.Mock; delete: jest.Mock };
  promosRepo: { findOneBy: jest.Mock };
  waitlistRepo: { update: jest.Mock };
  /** email адресата «письма»-напоминания (scheduleReminder) */
  usersRepo: { findOneByOrFail: jest.Mock };
  /** gRPC-клиент напоминаний: спаем schedule/call'ы вердиктных хуков */
  reminders: { schedule: jest.Mock; cancel: jest.Mock };
  /** gRPC-клиент Тарификатора: по умолчанию отвечает базовой ценой */
  pricing: { quote: jest.Mock };
  /** уровни «Киномана» (этап 38): по умолчанию Новичок (tier 0) —
   *  кейсы кэшбэка/квот переключают мок точечно */
  loyalty: { tierIndexOfUser: jest.Mock };
  /** траты «Киномана» (этап 38) для вердиктного цикла: userId → ₽ */
  loyaltySpent: Record<string, number>;
  /** gRPC-клиент «Детектива»: по умолчанию вердикт allow — спеки
   *  чекаута переключают на review/block точечно */
  detective: { score: jest.Mock; resolve: jest.Mock };
  /** что enqueueOutbox записал в outbox внутри транзакций */
  outboxInsert: jest.Mock;
  /** будильник Курьера: poke() после каждого коммита с outbox-записью */
  outboxPoke: jest.Mock;
  /** SSE-шина: спаем, что после мутаций ушли события */
  stream: { emit: jest.Mock };
  /** шина живой карты мест: сигнал на каждое изменение занятости */
  seatStream: { emit: jest.Mock };
  /** «Суфлёр»: конверсия эксперимента checkout.new_flow после чекаута */
  flagsEvaluator: { reportConversion: jest.Mock; reportExposure: jest.Mock };
  /**
   * Гифт-сертификаты: spendInTx по умолчанию проводит списание (кейсы
   * оплаты переключают мок точечно), reverseForBooking — тихий ноль,
   * findByCode — нет карты (маппинг отказа).
   */
  gifts: {
    spendInTx: jest.Mock;
    reverseForBooking: jest.Mock;
    /** частичный разворот трат гифта при сдаче мест (этап 42) */
    reversePartialForBooking: jest.Mock;
    findByCode: jest.Mock;
  };
  /** что «INSERT INTO seat_occupancy» сделал внутри транзакции */
  emInsert: jest.Mock;
  /** что «UPDATE …» сделал внутри транзакции (pay: статус + скидка) */
  emUpdate: jest.Mock;
  /** что сырые SQL-запросы вернули внутри транзакции (промо/баланс) */
  emQuery: jest.Mock;
  /** фейковая таблица booking_refunds: строки сдач мест (этап 42) */
  refundRows: Array<{
    id: string;
    bookingId: string;
    seats: string[];
    amountRub: number;
    bonusBack: number;
    giftBack: number;
    cashbackBack: number;
    status: string;
    message: string | null;
    processedBy: string | null;
    processedAt: Date | null;
    createdAt: Date;
  }>;
  /**
   * Фейковый репозиторий сдач: find — история брони, findOne — гвард
   * «одна сдача в полёте» (транзакция), остальное — как у долей.
   */
  refundsRepo: {
    find: jest.Mock;
    findOne: jest.Mock;
    findOneByOrFail: jest.Mock;
    insert: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  /** фейковая таблица booking_transfers: строки переносов (этап 43) */
  transferRows: Array<{
    id: string;
    bookingId: string;
    fromSessionId: string;
    toSessionId: string;
    seats: string[];
    newTotalRub: number;
    deltaRub: number;
    payRub: number;
    moneyBackRub: number;
    bonusBackRub: number;
    giftBackRub: number;
    status: string;
    message: string | null;
    processedBy: string | null;
    processedAt: Date | null;
    createdAt: Date;
  }>;
  /**
   * Фейковый репозиторий переносов: find — история брони, findOne —
   * гвард «один перенос в полёте» (транзакция), остальное — как у сдач.
   */
  transfersRepo: {
    find: jest.Mock;
    findOne: jest.Mock;
    findOneByOrFail: jest.Mock;
    insert: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  /** фейковая таблица booking_reseats: строки пересадок (этап 45) */
  reseatRows: Array<{
    id: string;
    bookingId: string;
    sessionId: string;
    fromSeats: string[];
    toSeats: string[];
    status: string;
    message: string | null;
    processedBy: string | null;
    processedAt: Date | null;
    createdAt: Date;
  }>;
  /**
   * Фейковый репозиторий пересадок: find — история брони, findOne —
   * гвард «одна пересадка в полёте» (транзакция), findOneByOrFail —
   * копия строки (как у переносов: мутация без save не «применяется»),
   * остальное — как у сдач.
   */
  reseatsRepo: {
    find: jest.Mock;
    findOne: jest.Mock;
    findOneByOrFail: jest.Mock;
    insert: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  /** фейковая таблица booking_extends: строки дополнений (этап 47) */
  extendRows: Array<{
    id: string;
    bookingId: string;
    sessionId: string;
    fromSeats: string[];
    addSeats: string[];
    payRub: number;
    status: string;
    message: string | null;
    processedBy: string | null;
    processedAt: Date | null;
    createdAt: Date;
  }>;
  /**
   * Фейковый репозиторий дополнений: find — история брони, findOne —
   * гвард «одно дополнение в полёте» (транзакция), findOneByOrFail —
   * копия строки (как у переносов/пересадок: мутация без save не
   * «применяется»), остальное — как у сдач.
   */
  extendsRepo: {
    find: jest.Mock;
    findOne: jest.Mock;
    findOneByOrFail: jest.Mock;
    insert: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  /** фейковый ledger: строки bonus_transactions «в БД» */
  bonusRows: Array<{
    userId: string;
    bookingId: string;
    kind: string;
    reason: string;
    amount: number;
  }>;
  /**
   * Фейковая таблица users для реферального захвата: атомарный
   * UPDATE referral_rewarded_at ... RETURNING по этим строкам.
   * Пусто по умолчанию — реферальные кейсы наполняют точечно.
   */
  usersRows: Array<{
    id: string;
    referredBy: string | null;
    referralRewardedAt: Date | null;
    /** адрес письма о новом уровне «Киномана» (этап 38) */
    email?: string;
  }>;
}

export async function buildBookingsHarness(): Promise<BookingsHarness> {
  const bookingsRepo: BookingsHarness['bookingsRepo'] = {
    // merge с фикстурой эмулирует БД: проставляет createdAt/updatedAt
    save: jest.fn(async (x: Partial<Booking>) => ({ ...bookingFixture(), ...x })),
    find: jest.fn(),
    // verifyTicket ищет мягко: не нашёл — вердикт bookingNotFound, не 404
    findOneBy: jest.fn(),
    findOneByOrFail: jest.fn(),
    // условный UPDATE … WHERE status='CONFIRMED' по умолчанию проходит
    update: jest.fn(async () => ({ affected: 1 })),
    // GROUP BY по статусам: по умолчанию пустая выборка
    createQueryBuilder: jest.fn(() => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    })),
  };
  const moviesRepo: BookingsHarness['moviesRepo'] = {
    findOneByOrFail: jest.fn(async () => movieFixture),
  };
  const sessionsRepo: BookingsHarness['sessionsRepo'] = {
    findOneByOrFail: jest.fn(async () => sessionFixture),
  };
  const occupancyRepo: BookingsHarness['occupancyRepo'] = {
    find: jest.fn(async () => []),
    delete: jest.fn(),
  };
  const promosRepo: BookingsHarness['promosRepo'] = {
    findOneBy: jest.fn(async () => null),
  };
  const waitlistRepo: BookingsHarness['waitlistRepo'] = {
    update: jest.fn(async () => ({ affected: 0 })),
  };
  const usersRepo: BookingsHarness['usersRepo'] = {
    findOneByOrFail: jest.fn(async () => ({
      id: 'user-1',
      email: 'dmitry@example.com',
    })),
  };
  const reminders: BookingsHarness['reminders'] = {
    schedule: jest.fn(async () => ({ status: 'SCHEDULED', dueAt: '2026-09-25T17:00:00Z' })),
    cancel: jest.fn(async () => ({ status: 'CANCELLED' })),
  };
  // «Суфлёр»: отчёты метрик fire-and-forget — конверсия чекаута уходит
  // после успешной оплаты, спеки могут точечно переключать моки
  const flagsEvaluator: BookingsHarness['flagsEvaluator'] = {
    reportConversion: jest.fn(),
    reportExposure: jest.fn(),
  };
  // гифт-сертификаты: списание/возврат/чтение — спеки переключают моки
  // точечно; дефолт — успешное списание нуля и отсутствие карты
  const gifts: BookingsHarness['gifts'] = {
    spendInTx: jest.fn(),
    reverseForBooking: jest.fn(async () => 0),
    // частичный разворот гифта (сдача мест): по умолчанию тихий ноль
    reversePartialForBooking: jest.fn(async () => 0),
    findByCode: jest.fn(async () => null),
  };
  // Тарификатор по умолчанию «прозрачен»: базовая цена без факторов —
  // кейсы ценообразования переключают мок точечно
  const pricing: BookingsHarness['pricing'] = {
    quote: jest.fn(async () => ({
      priceRub: movieFixture.priceRub,
      basePriceRub: movieFixture.priceRub,
      factors: [],
      occupied: 0,
      capacity: 80,
    })),
  };
  // уровень «Киномана» по умолчанию Новичок: квот без перка, кэшбэк
  // базовый (сумма трат в вердиктном цикле читается em-фейком: 0)
  const loyalty: BookingsHarness['loyalty'] = {
    tierIndexOfUser: jest.fn(async () => 0),
  };
  // Детектив по умолчанию всё разрешает: скоринг не должен мешать
  // остальным кейсам чекаута; fraud-спеки переключают мок точечно
  const detective: BookingsHarness['detective'] = {
    score: jest.fn(async () => ({ verdict: 'allow', score: 0, reasons: [] })),
    resolve: jest.fn(async () => ({ resolved: true, status: 'approved' })),
  };
  // outbox-записи бизнес-событий (booking.payment.wait, booking.created):
  // enqueueOutbox идёт через em.getRepository(OutboxMessage).insert
  const outboxInsert = jest.fn(async () => undefined);
  // будильник Курьера (fire-and-forget): мок — молча съедает poke
  const outboxPoke = jest.fn();
  const stream: BookingsHarness['stream'] = { emit: jest.fn() };
  const seatStream: BookingsHarness['seatStream'] = { emit: jest.fn() };
  const emInsert = jest.fn(async () => undefined);
  // условный UPDATE по умолчанию проходит (affected = 1)
  const emUpdate = jest.fn(async () => ({ affected: 1 }));
  const bonusRows: BookingsHarness['bonusRows'] = [];
  const usersRows: BookingsHarness['usersRows'] = [];
  // сдачи мест: пустая таблица; спеки вердиктов наполняют точечно
  const refundRows: BookingsHarness['refundRows'] = [];
  const refundsRepo: BookingsHarness['refundsRepo'] = {
    find: jest.fn(
      async (opts?: {
        where?: { bookingId?: string; status?: string };
      }) =>
        refundRows.filter(
          (r) =>
            (!opts?.where?.bookingId ||
              r.bookingId === opts.where.bookingId) &&
            (!opts?.where?.status || r.status === opts.where.status),
        ),
    ),
    findOne: jest.fn(async () => null),
    // вердикт сдачи ищет строку по id: нет — ошибка, как NotFoundException
    findOneByOrFail: jest.fn(async (x: { id: string }) => {
      const row = refundRows.find((r) => r.id === x.id);
      if (!row) throw new Error(`нет сдачи ${x.id}`);
      return row;
    }),
    insert: jest.fn(async () => undefined),
    // вердиктный цикл сдач сохраняет строки через em.save(BookingRefund):
    // храним в refundRows — upsert по id
    save: jest.fn(async (x: Partial<BookingRefund> & { id: string }) => {
      const idx = refundRows.findIndex((r) => r.id === x.id);
      if (idx >= 0) {
        refundRows[idx] = { ...refundRows[idx], ...x };
        return refundRows[idx];
      }
      const row = { createdAt: new Date(), ...x } as (typeof refundRows)[number];
      refundRows.push(row);
      return row;
    }),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  // переносы сеансов: пустая таблица; спеки наполняют точечно
  const transferRows: BookingsHarness['transferRows'] = [];
  const transfersRepo: BookingsHarness['transfersRepo'] = {
    find: jest.fn(
      async (opts?: {
        where?: { bookingId?: string; status?: string };
      }) =>
        transferRows.filter(
          (t) =>
            (!opts?.where?.bookingId ||
              t.bookingId === opts.where.bookingId) &&
            (!opts?.where?.status || t.status === opts.where.status),
        ),
    ),
    findOne: jest.fn(async () => null),
    // вердикт переноса ищет строку по id: нет — ошибка, как NotFoundException.
    // Отдаём КОПИЮ, а не живой объект: в настоящем PG хендлер получил бы
    // отдельную сущность, и без em.save мутации исчезли бы с транзакцией —
    // ран 496 прожил три красных рана именно потому, что живая ссылка
    // маскировала пропавший save (мутация = «состояние БД»). Теперь
    // строка меняется только через save — как в продакшене
    findOneByOrFail: jest.fn(async (x: { id: string }) => {
      const row = transferRows.find((t) => t.id === x.id);
      if (!row) throw new Error(`нет переноса ${x.id}`);
      return { ...row, seats: [...row.seats] } as (typeof transferRows)[number];
    }),
    insert: jest.fn(async () => undefined),
    // вердиктный цикл переносов сохраняет строки через em.save
    save: jest.fn(async (x: Partial<BookingTransfer> & { id: string }) => {
      const idx = transferRows.findIndex((t) => t.id === x.id);
      if (idx >= 0) {
        transferRows[idx] = { ...transferRows[idx], ...x };
        return transferRows[idx];
      }
      const row = { createdAt: new Date(), ...x } as (typeof transferRows)[number];
      transferRows.push(row);
      return row;
    }),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  // пересадки мест: пустая таблица; спеки наполняют точечно
  const reseatRows: BookingsHarness['reseatRows'] = [];
  const reseatsRepo: BookingsHarness['reseatsRepo'] = {
    find: jest.fn(
      async (opts?: {
        where?: { bookingId?: string; status?: string };
      }) =>
        reseatRows.filter(
          (r) =>
            (!opts?.where?.bookingId ||
              r.bookingId === opts.where.bookingId) &&
            (!opts?.where?.status || r.status === opts.where.status),
        ),
    ),
    findOne: jest.fn(async () => null),
    // вердикт пересадки ищет строку по id: нет — ошибка, как NotFoundException.
    // Отдаём КОПИЮ, а не живой объект (тот же урок рана 496, что у
    // переносов): строка меняется только через save — как в продакшене
    findOneByOrFail: jest.fn(async (x: { id: string }) => {
      const row = reseatRows.find((r) => r.id === x.id);
      if (!row) throw new Error(`нет пересадки ${x.id}`);
      return {
        ...row,
        fromSeats: [...row.fromSeats],
        toSeats: [...row.toSeats],
      } as (typeof reseatRows)[number];
    }),
    insert: jest.fn(async () => undefined),
    // вердиктный цикл пересадок сохраняет строки через em.save
    save: jest.fn(async (x: Partial<BookingReseat> & { id: string }) => {
      const idx = reseatRows.findIndex((r) => r.id === x.id);
      if (idx >= 0) {
        reseatRows[idx] = { ...reseatRows[idx], ...x };
        return reseatRows[idx];
      }
      const row = { createdAt: new Date(), ...x } as (typeof reseatRows)[number];
      reseatRows.push(row);
      return row;
    }),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  // дополнения мест: пустая таблица; спеки наполняют точечно
  const extendRows: BookingsHarness['extendRows'] = [];
  const extendsRepo: BookingsHarness['extendsRepo'] = {
    find: jest.fn(
      async (opts?: {
        where?: { bookingId?: string; status?: string };
      }) =>
        extendRows.filter(
          (e) =>
            (!opts?.where?.bookingId ||
              e.bookingId === opts.where.bookingId) &&
            (!opts?.where?.status || e.status === opts.where.status),
        ),
    ),
    findOne: jest.fn(async () => null),
    // вердикт дополнения ищет строку по id: нет — ошибка, как NotFoundException.
    // Отдаём КОПИЮ, а не живой объект (тот же урок рана 496, что у
    // переносов и пересадок): строка меняется только через save
    findOneByOrFail: jest.fn(async (x: { id: string }) => {
      const row = extendRows.find((e) => e.id === x.id);
      if (!row) throw new Error(`нет дополнения ${x.id}`);
      return {
        ...row,
        fromSeats: [...row.fromSeats],
        addSeats: [...row.addSeats],
      } as (typeof extendRows)[number];
    }),
    insert: jest.fn(async () => undefined),
    // вердиктный цикл дополнений сохраняет строки через em.save
    save: jest.fn(async (x: Partial<BookingExtend> & { id: string }) => {
      const idx = extendRows.findIndex((e) => e.id === x.id);
      if (idx >= 0) {
        extendRows[idx] = { ...extendRows[idx], ...x };
        return extendRows[idx];
      }
      const row = { createdAt: new Date(), ...x } as (typeof extendRows)[number];
      extendRows.push(row);
      return row;
    }),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  // UPDATE … RETURNING промокода — кортеж [строки, число затронутых]
  // траты «Киномана» по юзеру для вердиктного цикла (этап 38):
  // спеки кэшбэка уровня наполняют перед handleProcessed
  const loyaltySpent: Record<string, number> = {};

  const emQuery = jest.fn(async (sql: string, params: unknown[]) => {
    // накопительная запись ledger (сдача мест): повторный реверс той же
    // причины ДОБАВЛЯЕТ сумму к существующей строке (ON CONFLICT DO UPDATE)
    if (/INSERT INTO bonus_transactions/.test(sql) && /ON CONFLICT/.test(sql)) {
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
    // срез истории для скоринга: пустая выборка → спокойный дефолт
    // (fraud-спеки наполняют точечно, остальным достаточно дефолта);
    // SQL многострочный — матчим без привязки к переводу строки
    if (/FROM users u\b/.test(sql) && /WHERE u\.id/.test(sql)) {
      return [];
    }
    if (/FROM bonus_transactions WHERE user_id/.test(sql)) {
      const balance = bonusRows
        .filter((r) => r.userId === params[0])
        .reduce((s, r) => s + (r.kind === 'accrual' ? r.amount : -r.amount), 0);
      return [{ balance: String(balance) }];
    }
    if (/FROM bonus_transactions/.test(sql) && /reason = 'cashback'/.test(sql)) {
      // начисленный по брони кэшбэк (сдача мест): сумма accrual-строк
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
    if (/FROM bonus_transactions WHERE booking_id/.test(sql)) {
      return bonusRows
        .filter((r) => r.bookingId === params[0])
        .map((r) => ({
          user_id: r.userId,
          reason: r.reason,
          amount: r.amount,
        }));
    }
    // реферальный захват «первенца»: метка на строке друга, RETURNING —
    // ровно один вызов из гонки, повторные видят метку и получают пусто.
    // Формат как у PostgresQueryRunner: UPDATE возвращает [rows, affected]
    // (не массив строк — фейк с [{referred_by}] прятал граблю run a1f2c83b)
    if (/UPDATE users SET referral_rewarded_at/.test(sql)) {
      const friend = usersRows.find(
        (r) =>
          r.id === params[0] &&
          r.referredBy !== null &&
          r.referralRewardedAt === null,
      );
      if (!friend) return [[], 0];
      friend.referralRewardedAt = new Date();
      return [[{ referred_by: friend.referredBy }], 1];
    }
    // траты уровня «Киноман»: SUM(total_rub) CONFIRMED-броней —
    // loyalty-спеки наполняют карту, остальным достаточно нуля
    if (/FROM bookings/.test(sql) && /'CONFIRMED'/.test(sql)) {
      return [{ spent: String(loyaltySpent[params[0] as string] ?? 0) }];
    }
    // адрес письма о новом уровне: есть в usersRows или пусто
    if (/SELECT email FROM users/.test(sql)) {
      return [
        {
          email:
            usersRows.find((r) => r.id === params[0])?.email ?? 'user@test.local',
        },
      ];
    }
    return [[], 0];
  });

  // «транзакция» сразу выполняет callback с эмуляцией EntityManager:
  // insert может упасть с pg-кодом 23505 — как настоящий констрейнт
  const em: {
    findOneByOrFail: (
      entity: unknown,
      where: { id: string },
    ) => Promise<unknown>;
    /** мягкий поиск в транзакции: гвард PENDING-сдачи (этап 42) */
    findOne: (
      entity: unknown,
      criteria: { where: { bookingId?: string; status?: string } },
    ) => Promise<unknown>;
    /** финальная перепроверка занятости в вердикте переноса (этап 43) */
    find: (
      entity: unknown,
      opts?: { where?: { sessionId?: string; seat?: unknown } },
    ) => Promise<unknown[]>;
    create: (entity: unknown, x: Partial<Booking>) => Partial<Booking>;
    save: (entity: unknown, x: Booking) => Promise<Booking>;
    insert: jest.Mock;
    update: jest.Mock;
    /** гашение занятости в транзакции (handleExpired) */
    delete: (
      entity: unknown,
      criteria: { bookingId: string },
    ) => Promise<unknown>;
    query: jest.Mock;
    /** outbox-записи бизнес-событий (enqueueOutbox в транзакции) */
    getRepository: (entity: unknown) => { insert: jest.Mock };
    createQueryBuilder: (entity: unknown) => unknown;
  } = {
    findOneByOrFail: (entity, where) =>
      entity === Booking
        ? bookingsRepo.findOneByOrFail(where)
        : entity === BookingRefund
          ? refundsRepo.findOneByOrFail(where)
          : entity === BookingTransfer
            ? transfersRepo.findOneByOrFail(where)
            : entity === BookingReseat
              ? reseatsRepo.findOneByOrFail(where)
              : entity === BookingExtend
                ? extendsRepo.findOneByOrFail(where)
                : entity === Session
                  ? sessionsRepo.findOneByOrFail(where)
                  : moviesRepo.findOneByOrFail(where),
    /** гварды «одна сдача/перенос/пересадка в полёте» — первая PENDING-строка брони */
    findOne: (
      entity: unknown,
      criteria: { where: { bookingId?: string; status?: string } },
    ): Promise<unknown> =>
      entity === BookingRefund
        ? Promise.resolve(
            refundRows.find(
              (r) =>
                (!criteria.where?.bookingId ||
                  r.bookingId === criteria.where.bookingId) &&
                (!criteria.where?.status || r.status === criteria.where.status),
            ) ?? null,
          )
        : entity === BookingTransfer
          ? Promise.resolve(
              transferRows.find(
                (t) =>
                  (!criteria.where?.bookingId ||
                    t.bookingId === criteria.where.bookingId) &&
                  (!criteria.where?.status ||
                    t.status === criteria.where.status),
              ) ?? null,
            )
          : entity === BookingReseat
            ? Promise.resolve(
                reseatRows.find(
                  (r) =>
                    (!criteria.where?.bookingId ||
                      r.bookingId === criteria.where.bookingId) &&
                    (!criteria.where?.status ||
                      r.status === criteria.where.status),
                ) ?? null,
              )
            : entity === BookingExtend
              ? Promise.resolve(
                  extendRows.find(
                    (e) =>
                      (!criteria.where?.bookingId ||
                        e.bookingId === criteria.where.bookingId) &&
                      (!criteria.where?.status ||
                        e.status === criteria.where.status),
                  ) ?? null,
                )
              : Promise.reject(
                  new Error(`Неожиданный findOne в тесте: ${String(entity)}`),
                ),
    /** вердикт переноса перепроверяет занятость целевого сеанса (этап 43) */
    find: (
      entity: unknown,
      opts?: { where?: { sessionId?: string; seat?: unknown } },
    ): Promise<unknown[]> =>
      entity === SeatOccupancy
        ? occupancyRepo.find(opts)
        : Promise.reject(
            new Error(`Неожиданный find в тесте: ${String(entity)}`),
          ),
    create: (_entity, x) => x,
    save: (entity: unknown, x: unknown) =>
      entity === BookingRefund
        ? refundsRepo.save(x)
        : entity === BookingTransfer
          ? transfersRepo.save(x)
          : entity === BookingReseat
            ? reseatsRepo.save(x)
            : entity === BookingExtend
              ? extendsRepo.save(x)
              : bookingsRepo.save(x as Booking),
    insert: emInsert,
    update: emUpdate,
    // handleExpired гасит занятость в общей транзакции со статусом
    delete: (_entity: unknown, criteria: { bookingId: string }) =>
      occupancyRepo.delete(criteria),
    query: emQuery,
    // outbox-события create/pay: репозиторий записи из транзакции
    getRepository: (entity: unknown) => {
      if (entity !== OutboxMessage) {
        throw new Error(
          `Неожиданный getRepository в тесте: ${String(entity)}`,
        );
      }
      return { insert: outboxInsert };
    },
    // INSERT INTO bonus_transactions … ON CONFLICT DO NOTHING:
    // orIgnore-цепочка пишет строку в фейковый ledger
    createQueryBuilder: () => ({
      insert: () => ({
        into: (entity: unknown) => {
          if (entity !== BonusTransaction) {
            throw new Error(
              `Неожиданный insert-QB в тесте: ${String(entity)}`,
            );
          }
          return {
            values: (v: (typeof bonusRows)[number]) => ({
              orIgnore: () => ({
                execute: async () => {
                  bonusRows.push(v);
                },
              }),
            }),
          };
        },
      }),
    }),
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      BookingsService,
      {
        provide: DataSource,
        // manager — для перечитывания баланса в сообщении отказа;
        // query — срез истории покупателя для антифрод-скоринга
        useValue: {
          transaction: (cb: (e: typeof em) => unknown) => cb(em),
          manager: { query: emQuery },
          query: emQuery,
        },
      },
      { provide: getRepositoryToken(Booking), useValue: bookingsRepo },
      { provide: getRepositoryToken(BookingRefund), useValue: refundsRepo },
      { provide: getRepositoryToken(BookingTransfer), useValue: transfersRepo },
      { provide: getRepositoryToken(BookingReseat), useValue: reseatsRepo },
      { provide: getRepositoryToken(BookingExtend), useValue: extendsRepo },
      { provide: getRepositoryToken(Movie), useValue: moviesRepo },
      { provide: getRepositoryToken(Session), useValue: sessionsRepo },
      { provide: getRepositoryToken(SeatOccupancy), useValue: occupancyRepo },
      { provide: getRepositoryToken(Promo), useValue: promosRepo },
      // create() гасит запись листа ожидания — фейку достаточно update
      { provide: getRepositoryToken(WaitlistEntry), useValue: waitlistRepo },
      // email адресата напоминания
      { provide: getRepositoryToken(User), useValue: usersRepo },
      { provide: RemindersClient, useValue: reminders },
      { provide: PricingClient, useValue: pricing },
      { provide: LoyaltyService, useValue: loyalty },
      { provide: DetectiveClient, useValue: detective },
      { provide: OutboxRelayClient, useValue: { poke: outboxPoke } },
      { provide: BookingStream, useValue: stream },
      { provide: SeatStream, useValue: seatStream },
      { provide: FlagsEvaluator, useValue: flagsEvaluator },
      { provide: GiftsService, useValue: gifts },
    ],
  }).compile();

  return {
    service: moduleRef.get(BookingsService),
    bookingsRepo,
    moviesRepo,
    sessionsRepo,
    occupancyRepo,
    promosRepo,
    waitlistRepo,
    usersRepo,
    loyalty,
    loyaltySpent,
    reminders,
    pricing,
    detective,
    outboxInsert,
    outboxPoke,
    stream,
    seatStream,
    flagsEvaluator,
    gifts,
    emInsert,
    emUpdate,
    emQuery,
    refundRows,
    refundsRepo,
    transferRows,
    transfersRepo,
    reseatRows,
    reseatsRepo,
    extendRows,
    extendsRepo,
    bonusRows,
    usersRows,
  };
}
