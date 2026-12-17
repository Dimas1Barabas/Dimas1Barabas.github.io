import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, Not, Repository } from 'typeorm';
import { AuthUser } from '../auth/auth-user';
import { enqueueOutbox } from '../outbox/outbox';
import { OutboxRelayClient } from '../outbox/outbox-relay.client';
import {
  BONUS_BALANCE_SQL,
  BONUS_BOOKING_ROWS_SQL,
  BONUS_SPEND_LIMIT,
  cashbackFor,
} from '../bonus/bonus.logic';
import { cashbackPercent } from '../bonus/cashback-percent';
import {
  cashbackBonusPercent,
  loyaltyTiers,
  tierIndexForSpent,
} from '../loyalty/loyalty.levels';
import { LOYALTY_SPENT_SQL, LoyaltyService } from '../loyalty/loyalty.service';
import {
  referralBonusFriend,
  referralBonusInviter,
} from '../referrals/referral-bonuses';
import {
  BonusKind,
  BonusReason,
  BonusTransaction,
} from '../bonus/bonus-transaction.entity';
import { Movie } from '../movies/movie.entity';
import { Promo, PromoKind } from '../promos/promo.entity';
import {
  normalizePromoCode,
  promoDiscount,
  promoRefusalError,
} from '../promos/promo.logic';
import { normalizeGiftCode } from '../gifts/gift-code';
import { giftSpendRefusalError } from '../gifts/gifts.logic';
import { GiftRefusedError, GiftsService } from '../gifts/gifts.service';
import { Session } from '../movies/session.entity';
import {
  RecommendationBookingEvent,
} from '../recommendations/recommendation-events';
import { PricingClient } from '../pricing/pricing.client';
import { RemindersClient } from '../reminders/reminders.client';
import { FlagsEvaluator } from '../flags/flags.evaluator';
import {
  DetectiveClient,
  ScoreGrpcResponse,
  ScoreInput,
} from '../fraud/detective.client';
import { fraudSnapshotOf } from '../fraud/fraud-snapshot';
import { User } from '../users/user.entity';
import {
  WaitlistReleaseReason,
  WaitlistSeatReleasedEvent,
} from '../waitlist/waitlist-events';
import { WaitlistEntry } from '../waitlist/waitlist.entity';
import { BookingStream } from './booking-stream';
import { SeatStream } from './seat-stream';
import {
  BookingPartialRefundEvent,
  BookingPartialRefundedEvent,
  BookingCancelledEvent,
  BookingCreatedEvent,
  BookingExpiredEvent,
  BookingPaymentWaitEvent,
  BookingProcessedEvent,
  BookingRefundedEvent,
  BookingTransferRequestedEvent,
  BookingTransferSettledEvent,
  BookingReseatRequestedEvent,
  BookingReseatSettledEvent,
  BookingExtendRequestedEvent,
  BookingExtendSettledEvent,
  toBookingCreatedEvent,
} from './booking-events';
import { Booking, BookingDto, BookingStatus, toBookingDto } from './booking.entity';
import { BookingShare } from './booking-share.entity';
import {
  BookingRefund,
  BookingRefundDto,
  toRefundDto,
} from './booking-refund.entity';
import {
  BookingTransfer,
  BookingTransferDto,
  toTransferDto,
} from './booking-transfer.entity';
import {
  BookingReseat,
  BookingReseatDto,
  toReseatDto,
} from './booking-reseat.entity';
import {
  BookingExtend,
  BookingExtendDto,
  toExtendDto,
} from './booking-extend.entity';
import {
  RefundPlanError,
  SeatRefundPlan,
  planSeatRefund,
} from './refund.logic';
import {
  SeatTransferPlan,
  TransferPlanError,
  planSeatTransfer,
} from './transfer.logic';
import { transferMinHoursBefore } from './transfer-window';
import {
  SeatReseatPlan,
  ReseatPlanError,
  planSeatReseat,
} from './reseat.logic';
import { reseatMinHoursBefore } from './reseat-window';
import {
  SeatExtendPlan,
  ExtendPlanError,
  planSeatExtend,
} from './extend.logic';
import { extendMinHoursBefore } from './extend-window';
import {
  applyProcessed,
  applyRefunded,
  computeTotal,
  normalizeSeats,
} from './booking.logic';
import { paymentTimeoutMs } from './payment-timeout';
import {
  HALL_CAPACITY,
  HALL_ROWS,
  HALL_SEATS_PER_ROW,
  SeatMapDto,
  compareSeats,
} from './hall';
import { SeatOccupancy } from './seat-occupancy.entity';
import { CheckoutDto } from './dto/checkout.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import {
  PriceFactorDto,
  SessionQuoteDto,
} from './dto/session-quote.dto';
import {
  TicketDto,
  TicketVerifyResultDto,
  parseTicketQr,
  ticketCanonical,
  ticketSignatureMatches,
  toTicketDto,
} from './ticket.logic';

/**
 * Сигнал «место уже занято», проброшенный из транзакции наружу —
 * там он обогащается списком конфликтных мест и становится 409.
 */
class SeatsTakenError extends Error {
  constructor() {
    super('Места уже заняты');
  }
}

/**
 * Сигнал «активация промокода не прошла», проброшенный из транзакции
 * оплаты — там он обогащается причиной (не найден / истёк / исчерпан)
 * и превращается в 404/410/409. Транзакция при этом откатывается целиком:
 * бронь остаётся в PENDING_PAYMENT.
 */
class PromoRefusedError extends Error {
  constructor(readonly code: string) {
    super('Промокод не подошёл');
  }
}

/** причины отказа тратить бонусы при оплате */
type BonusRefusedReason =
  | 'bonusOverLimit'
  | 'bonusInsufficient'
  | 'bonusUnavailable';

/**
 * Сигнал «бонусы не подошли», проброшенный из транзакции оплаты:
 * лимит половины чека / не хватает баланса / гостевая бронь без счёта.
 * Наружу становится 409 с кодом причины; транзакция откатывается
 * целиком — бронь остаётся в PENDING_PAYMENT, промо-активация тоже.
 */
class BonusRefusedError extends Error {
  constructor(readonly reason: BonusRefusedReason) {
    super('Бонусы не подошли');
  }
}

/** unique_violation в Postgres */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  );
}

/**
 * Гостевые брони гифтом не оплачиваются: карта привязана к счёту
 * владельца — списание в gift_spends требует user_id. Прямой 409 без
 * разворота в причину по строке карты (как bonusUnavailable).
 */
function giftUnavailableError(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    message: 'Гостевые брони нельзя оплатить сертификатом',
    code: 'giftUnavailable',
  });
}

/** гифтом нечего закрывать: промокод и бонусы уже погасили чек */
function giftNothingError(code: string): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    message: `Чек уже закрыт промокодом и бонусами — сертификат ${code} не нужен`,
    code: 'giftNothingToPay',
  });
}

@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Booking)
    private readonly bookings: Repository<Booking>,
    @InjectRepository(BookingRefund)
    private readonly refunds: Repository<BookingRefund>,
    @InjectRepository(BookingTransfer)
    private readonly transfers: Repository<BookingTransfer>,
    @InjectRepository(BookingReseat)
    private readonly reseats: Repository<BookingReseat>,
    @InjectRepository(BookingExtend)
    private readonly extendsRepo: Repository<BookingExtend>,
    @InjectRepository(Movie)
    private readonly movies: Repository<Movie>,
    @InjectRepository(Session)
    private readonly sessions: Repository<Session>,
    @InjectRepository(SeatOccupancy)
    private readonly occupancy: Repository<SeatOccupancy>,
    @InjectRepository(Promo)
    private readonly promos: Repository<Promo>,
    // напрямую репозиторием: WaitlistModule импортирует BookingsModule,
    // обратной зависимости нет — так цикл модулей не возникает
    @InjectRepository(WaitlistEntry)
    private readonly waitlistEntries: Repository<WaitlistEntry>,
    // email адресата «письма»-напоминания — тот же приём
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly stream: BookingStream,
    private readonly seatStream: SeatStream,
    private readonly reminders: RemindersClient,
    private readonly pricing: PricingClient,
    // уровни «Киномана» (этап 38): tier в квот при создании брони
    private readonly loyalty: LoyaltyService,
    // будильник Курьера: записи закоммичены — доставка без poll-типа
    private readonly outboxRelay: OutboxRelayClient,
    // конверсия эксперимента checkout.new_flow: успешный чекаут — то самое
    // бизнес-событие, ради которого считаются экспозиции (fire-and-forget)
    private readonly flagsEvaluator: FlagsEvaluator,
    // гифт-сертификаты: списание в pay и возвраты в вердиктах —
    // транзакционные методы GiftsService (модуль импортирован ниже)
    private readonly gifts: GiftsService,
    // Детектив: вердикт антифрода перед чекаутом; сбой сервиса —
    // fail-open (покупка проходит без скоринга, как будто его нет)
    private readonly detective: DetectiveClient,
  ) {}

  /**
   * Места снова в продаже — событие листу ожидания в outbox текущей
   * транзакции: вердикт, гашение занятости и уведомление коммитятся
   * одной записью (доставит Курьер). Контекст фильма не прикладываем:
   * консьюмер сам перечитает сеанс из БД. Ределивери (краш до ack) может
   * уведомить следующего в очереди — это безопасно: уведомление не
   * резерв, гонка остаётся честной.
   */
  private async enqueueSeatsReleased(
    em: EntityManager,
    booking: Booking,
    reason: WaitlistReleaseReason,
    seats: string[] = booking.seats,
  ): Promise<void> {
    const event: WaitlistSeatReleasedEvent = {
      sessionId: booking.sessionId,
      bookingId: booking.id,
      seats,
      reason,
      releasedAt: new Date().toISOString(),
    };
    await enqueueOutbox(em, 'waitlist.seat.released', event);
  }

  /** толкает изменение брони подключённым SSE-клиентам */
  private async push(
    booking: Booking,
    movie: Movie,
    session: Session,
  ): Promise<void> {
    this.stream.emit({
      booking: toBookingDto(booking, movie, session),
      stats: await this.stats(),
    });
  }

  /** фильм и сеанс брони — findOneByOrFail не грузит relations */
  private async contextOf(
    booking: Booking,
  ): Promise<{ movie: Movie; session: Session }> {
    const [movie, session] = await Promise.all([
      this.movies.findOneByOrFail({ id: booking.movieId }),
      this.sessions.findOneByOrFail({ id: booking.sessionId }),
    ]);
    return { movie, session };
  }

  /**
   * Цена места сеанса у Тарификатора. Спрос сервис копит сам из событий
   * брони, сюда приезжает только расписание и ёмкость зала. Любой сбой —
   * деградация на базовую цену афиши с warn: бронь не должна ломаться
   * из-за ценообразования (паритет — напоминания у вердиктов).
   */
  private async quoteSession(
    session: Session,
    movie: Movie,
    opts?: { loyaltyTier?: number },
  ): Promise<{ priceRub: number; factors: PriceFactorDto[]; dynamic: boolean }> {
    try {
      const res = await this.pricing.quote({
        sessionId: session.id,
        sessionAt: session.startsAt.toISOString(),
        basePriceRub: movie.priceRub,
        capacity: HALL_CAPACITY,
        loyaltyTier: opts?.loyaltyTier ?? 0,
      });
      const priceRub = Number(res.priceRub ?? Number.NaN);
      if (!Number.isFinite(priceRub) || priceRub <= 0) {
        throw new Error(`некорректная цена в ответе: ${res.priceRub}`);
      }
      return { priceRub, factors: res.factors ?? [], dynamic: true };
    } catch (err) {
      this.logger.warn(
        `Тарификатор недоступен, сеанс ${session.id} — базовая цена ${movie.priceRub} ₽: ${String(err)}`,
      );
      return { priceRub: movie.priceRub, factors: [], dynamic: false };
    }
  }

  /** Витрина цены сеанса: GET /api/sessions/:sessionId/price */
  async sessionPrice(sessionId: string): Promise<SessionQuoteDto> {
    const session = await this.sessions.findOneByOrFail({ id: sessionId });
    const movie = await this.movies.findOneByOrFail({ id: session.movieId });
    const quote = await this.quoteSession(session, movie);
    return {
      sessionId,
      sessionAt: session.startsAt.toISOString(),
      basePriceRub: movie.priceRub,
      priceRub: quote.priceRub,
      factors: quote.factors,
      dynamic: quote.dynamic,
    };
  }

  /** событие «готова к проведению оплаты» — общий сборщик с долями */
  private createdEventOf(
    booking: Booking,
    movie: Movie,
    session: Session,
  ): BookingCreatedEvent {
    return toBookingCreatedEvent(booking, movie, session);
  }

  /**
   * Создаёт бронь со статусом PENDING_PAYMENT и запускает таймер резерва:
   * событие уходит в wait-очередь RabbitMQ, которая без потребителей держит
   * его ровно окно оплаты и по TTL (dead-letter) отдаёт в
   * «booking.payment.timeout» — оттуда её подхватывает Go-воркер.
   *
   * Цена места — у Тарификатора (gRPC), спрашиваем до транзакции:
   * сетевой вызов не должен держать её открытой; в чек ложится цена
   * момента брони. Недоступность сервиса — базовая цена афиши.
   * Владелец и имя покупателя — из JWT: customerName в теле опционален.
   * Фильм выводится из сеанса — истина о привязке хранится в одном месте.
   * Бронь и занятость мест пишутся одной транзакцией; уникальный
   * констрейнт (session_id, seat) не пускает двух клиентов на одно место:
   * проигравший в гонке получает 409 со списком занятых мест.
   */
  async create(
    dto: CreateBookingDto,
    user: AuthUser,
    opts?: { id?: string; fraudHold?: boolean; message?: string },
  ): Promise<BookingDto> {
    const seats = normalizeSeats(dto.seats);
    const customerName = (dto.customerName ?? user.name).trim();

    // квот до транзакции: сетевой вызов не должен держать её открытой;
    // в чек ложится цена момента брони, факт брони её фиксирует.
    // Уровень «Киномана» (этап 38) — та же деградация: сбой чтения
    // трат не отменяет бронь, ценa уйдёт без перка (tier 0)
    const quoteSession = await this.sessions.findOneByOrFail({
      id: dto.sessionId,
    });
    const quoteMovie = await this.movies.findOneByOrFail({
      id: quoteSession.movieId,
    });
    const loyaltyTier = await this.loyalty
      .tierIndexOfUser(user.id)
      .catch((err: unknown) => {
        this.logger.warn(
          `уровень ${user.id} не прочитан — квот без перка: ${String(err)}`,
        );
        return 0;
      });
    const quote = await this.quoteSession(quoteSession, quoteMovie, {
      loyaltyTier,
    });

    let booking: Booking;
    let movie: Movie;
    let session: Session;
    try {
      const result = await this.dataSource.transaction(async (em) => {
        const foundSession = await em.findOneByOrFail(Session, {
          id: dto.sessionId,
        });
        const found = await em.findOneByOrFail(Movie, {
          id: foundSession.movieId,
        });
        const toSave = em.create(Booking, {
          // id нужен до сохранения — на него ссылаются места; чекаут
          // генерирует заранее (вердикт антифрода идемпотентен по нему)
          id: opts?.id ?? randomUUID(),
          movieId: found.id,
          movie: found,
          sessionId: foundSession.id,
          session: foundSession,
          customerName,
          userId: user.id,
          seats,
          totalRub: computeTotal(quote.priceRub, seats),
          fraudHold: opts?.fraudHold ?? false,
          message: opts?.message ?? null,
          status: 'PENDING_PAYMENT',
          expiresAt: new Date(Date.now() + paymentTimeoutMs()),
        });

        try {
          await em.insert(
            SeatOccupancy,
            seats.map((seat) => ({
              sessionId: foundSession.id,
              seat,
              bookingId: toSave.id,
            })),
          );
        } catch (err) {
          if (isUniqueViolation(err)) throw new SeatsTakenError();
          throw err;
        }

        const saved = await em.save(Booking, toSave);

        // таймер резерва — в outbox той же транзакцией: краш между COMMIT
        // и publish больше не теряет TTL-очередь (доставит Курьер)
        await enqueueOutbox(em, 'booking.payment.wait', {
          bookingId: saved.id,
          sessionId: saved.sessionId,
          seatsCount: saved.seats.length,
          totalRub: saved.totalRub,
          expiresAt: saved.expiresAt!.toISOString(),
        });

        return { booking: saved, movie: found, session: foundSession };
      });
      booking = result.booking;
      movie = result.movie;
      session = result.session;
    } catch (err) {
      if (err instanceof SeatsTakenError) {
        // транзакция откатилась — спрашиваем у БД, какие именно места заняты
        const rows = await this.occupancy.find({
          where: { sessionId: dto.sessionId, seat: In(seats) },
        });
        const seatsTaken = rows.map((r) => r.seat).sort(compareSeats);
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: `Места уже заняты: ${seatsTaken.join(', ')}`,
          seatsTaken,
        });
      }
      throw err;
    }

    // коммит с outbox-записью прошёл — будим Курьера, не дожидаясь тика
    this.outboxRelay.poke();

    const waitEvent: BookingPaymentWaitEvent = {
      bookingId: booking.id,
      sessionId: booking.sessionId,
      seatsCount: booking.seats.length,
      totalRub: booking.totalRub,
      expiresAt: booking.expiresAt!.toISOString(),
    };
    // транзакция закоммитилась — места заняты: сигнал живой карте
    // (внутри замыкания транзакции нельзя: гейтвей раздал бы докоммитное)
    this.seatStream.emit({ sessionId: booking.sessionId });
    this.logger.log(
      `Бронь ${booking.id} (${movie.title}, ${session.hall} ${session.startsAt.toISOString()}, места ${booking.seats.join(', ')}, ${quote.priceRub} ₽/место ${quote.dynamic ? '(тарификатор)' : '(базовая — тарификатор недоступен)'}) ждёт оплаты до ${waitEvent.expiresAt}`,
    );
    await this.push(booking, movie, session);

    // забронировал — запись в листе ожидания этого сеанса больше не нужна
    // (безусловный LEFT: идемпотентно при повторной брони того же юзера)
    await this.waitlistEntries.update(
      { sessionId: dto.sessionId, userId: user.id },
      { status: 'LEFT' },
    );

    return toBookingDto(booking, movie, session);
  }

  /**
   * Оплата брони: PENDING_PAYMENT → PENDING условным UPDATE — гонку с
   * таймаутом резерва и двойным кликом разрешает БД, проигравший получает
   * 409 с текущим статусом. С промокодом переключение и списание активации
   * — одна транзакция: инкремент used_count атомарен
   * (WHERE used_count < max_activations AND expires_at > now), поэтому
   * гонку за последний код решает БД; проигравшему транзакция откатывает и
   * переключение брони — она остаётся в PENDING_PAYMENT. Бонусы — тем же
   * способом сразу после промокода: не больше половины чека (со скидкой) и
   * не больше баланса; контрольный пересчёт SUM после вставки не даёт
   * параллельным оплатам увести счёт в минус. Гифт-сертификат — последним,
   * деньгами: карта владельца закрывает хвост после промокода и бонусов
   * (частично или целиком), списание — условный UPDATE по остатку карты.
   * Воркеру уходит событие с уже финальной суммой: вердикт, возврат и
   * аналитика видят одно число.
   */
  async pay(
    id: string,
    user: AuthUser,
    promoCode?: string,
    useBonuses?: number,
    giftCode?: string,
  ): Promise<BookingDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    if (booking.fraudHold && booking.status === 'PENDING_PAYMENT') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь на ручной проверке антифрода — дождитесь решения',
        code: 'fraudReview',
      });
    }
    const { movie, session } = await this.contextOf(booking);
    return this.payLoaded(booking, movie, session, promoCode, useBonuses, giftCode);
  }

  /**
   * Общее ядро оплаты после проверок доступа: транзакция переключения
   * статуса со всеми средствами платежа и пост-обработка. Вызывают
   * pay() (клиентский путь — с промокодом/бонусами/сертификатом) и
   * payReviewed() (системный — одобрение антифрода платит как есть).
   */
  private async payLoaded(
    booking: Booking,
    movie: Movie,
    session: Session,
    promoCode?: string,
    useBonuses?: number,
    giftCode?: string,
  ): Promise<BookingDto> {
    // разделённая бронь платится долями: обычный путь (в т.ч. системный
    // approve антифрода) закрыт — чек собирают плательщики по ссылкам
    if (booking.isSplit) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь разделена на доли — каждую платят по своей ссылке',
        code: 'splitBooking',
      });
    }
    const id = booking.id;
    const code = promoCode ? normalizePromoCode(promoCode) : null;
    const gift = giftCode ? normalizeGiftCode(giftCode) : null;

    let applied: { code: string; discountRub: number } | null = null;
    let spent = 0;
    let giftApplied: { code: string; amount: number } | null = null;
    try {
      const result = await this.dataSource.transaction(async (em) => {
        const switched = await em.update(
          Booking,
          { id, status: 'PENDING_PAYMENT' },
          { status: 'PENDING' },
        );
        if (!switched.affected) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            message: `Оплатить можно только бронь, ждущую оплаты (сейчас: ${booking.status})`,
            status: booking.status,
          });
        }

        let applied: { code: string; discountRub: number } | null = null;
        if (code) {
          // атомарная активация: инкремент только при запасе и живом сроке.
          // postgres-драйвер TypeORM для UPDATE возвращает кортеж
          // [строки RETURNING, число затронутых] — см. PostgresQueryRunner
          const [activated, activations] = await em.query<
            [{ code: string; kind: PromoKind; value: number }[], number]
          >(
            `UPDATE promos SET used_count = used_count + 1
               WHERE code = $1 AND used_count < max_activations
                 AND expires_at > now()
             RETURNING code, kind, value`,
            [code],
          );
          if (!activations) throw new PromoRefusedError(code);

          const discountRub = promoDiscount(
            booking.totalRub,
            activated[0].kind,
            activated[0].value,
          );
          await em.update(
            Booking,
            { id },
            {
              totalRub: booking.totalRub - discountRub,
              promoCode: activated[0].code,
              discountRub,
            },
          );
          applied = { code: activated[0].code, discountRub };
        }

        // бонусы — после промокода: лимит «половина чека» считается от
        // суммы уже со скидкой; списание живёт в той же транзакции, что
        // переключение статуса и промо-активация
        const base = booking.totalRub - (applied?.discountRub ?? 0);
        let spent = 0;
        if (useBonuses) {
          if (!booking.userId) throw new BonusRefusedError('bonusUnavailable');
          if (useBonuses > Math.floor(base * BONUS_SPEND_LIMIT)) {
            throw new BonusRefusedError('bonusOverLimit');
          }
          if (useBonuses > (await this.bonusBalance(em, booking.userId))) {
            throw new BonusRefusedError('bonusInsufficient');
          }
          await this.insertBonus(em, {
            userId: booking.userId,
            bookingId: id,
            kind: 'spend',
            reason: 'payment',
            amount: useBonuses,
          });
          // ledger как деньги: контрольный пересчёт после вставки не
          // должен уйти в минус — гонку двух параллельных оплат одним
          // балансом решает эта проверка (проигравший откатывается целиком)
          if ((await this.bonusBalance(em, booking.userId)) < 0) {
            throw new BonusRefusedError('bonusInsufficient');
          }
          await em.update(
            Booking,
            { id },
            { totalRub: base - useBonuses, bonusSpent: useBonuses },
          );
          spent = useBonuses;
        }

        // гифт-сертификат — последним, деньгами: закрывает хвост чека
        // после промокода и бонусов (частично или целиком). Списание —
        // условный UPDATE по остатку карты: гонку за последний рубль
        // решает БД, отказ откатывает транзакцию целиком — включая
        // промо-активацию и списание бонусов
        let giftApplied: { code: string; amount: number } | null = null;
        if (gift) {
          if (!booking.userId) throw giftUnavailableError();
          const rest = booking.totalRub - (applied?.discountRub ?? 0) - spent;
          if (rest <= 0) throw giftNothingError(gift);
          giftApplied = await this.gifts.spendInTx(em, {
            code: gift,
            userId: booking.userId,
            bookingId: id,
            restRub: rest,
          });
          await em.update(
            Booking,
            { id },
            {
              totalRub: rest - giftApplied.amount,
              giftCode: giftApplied.code,
              giftSpent: giftApplied.amount,
            },
          );
        }
        // воркеру — событие с уже финальной суммой; в outbox той же
        // транзакцией: оплата и событие о ней либо оба прошли, либо
        // оба нет (доставит Курьер)
        const paid: Booking = {
          ...booking,
          status: 'PENDING',
          totalRub:
            booking.totalRub -
            (applied?.discountRub ?? 0) -
            spent -
            (giftApplied?.amount ?? 0),
          promoCode: applied?.code ?? booking.promoCode,
          discountRub: applied?.discountRub ?? booking.discountRub,
          bonusSpent: spent > 0 ? spent : booking.bonusSpent,
          giftCode: giftApplied?.code ?? booking.giftCode,
          giftSpent:
            giftApplied && giftApplied.amount > 0
              ? giftApplied.amount
              : booking.giftSpent,
        };
        await enqueueOutbox(
          em,
          'booking.created',
          this.createdEventOf(paid, movie, session),
        );
        return { applied, spent, giftApplied };
      });
      applied = result.applied;
      spent = result.spent;
      giftApplied = result.giftApplied;
    } catch (err) {
      if (err instanceof PromoRefusedError) {
        // транзакция откатилась — спрашиваем у БД причину отказа
        const promo = await this.promos.findOneBy({ code: err.code });
        throw promoRefusalError(promo);
      }
      if (err instanceof BonusRefusedError) {
        throw await this.bonusRefusalError(err.reason, booking);
      }
      if (err instanceof GiftRefusedError) {
        // карта не списалась — причина по свежепрочитанной строке:
        // чужая / не активирована / просрочена / гонка за остаток
        const cert = await this.gifts.findByCode(err.code);
        throw giftSpendRefusalError(cert, err.userId);
      }
      throw err;
    }

    booking.status = 'PENDING';
    if (applied) {
      booking.promoCode = applied.code;
      booking.discountRub = applied.discountRub;
    }
    if (spent > 0) booking.bonusSpent = spent;
    if (giftApplied) {
      booking.giftCode = giftApplied.code;
      booking.giftSpent = giftApplied.amount;
    }
    booking.totalRub -=
      (applied?.discountRub ?? 0) + spent + (giftApplied?.amount ?? 0);
    // событие оплаты закоммичено в outbox — будим Курьера
    this.outboxRelay.poke();
    this.logger.log(
      `Оплата брони ${booking.id} (${booking.totalRub} ₽${applied ? `, промокод ${applied.code} −${applied.discountRub} ₽` : ''}${spent ? `, бонусы −${spent}` : ''}${giftApplied ? `, сертификат ${giftApplied.code} −${giftApplied.amount} ₽` : ''}) → в очередь`,
    );
    await this.push(booking, movie, session);
    return toBookingDto(booking, movie, session);
  }

  /**
   * Системная оплата брони с холдом антифрода — решение человека
   * «approve» из админ-витрины. Проверку холда не проходит намеренно:
   * её снимает именно это действие. Прочие гонки решаются как у всякой
   * оплаты: истёкшая бронь ответит 409 со статусом (холд окно резерва
   * не продлевает), вердикт воркера придёт обычным путём.
   */
  async payReviewed(id: string): Promise<BookingDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    const { movie, session } = await this.contextOf(booking);
    return this.payLoaded(booking, movie, session);
  }

  /**
   * Системная отмена брони с холдом — решение человека «reject».
   * Неоплаченная гасится сразу, места свободны; null — бронь уже ушла
   * из PENDING_PAYMENT (истекла по таймауту или оплачена после approve):
   * решение в витрине остаётся честным, конфликт разрешает админка.
   */
  async cancelReviewed(id: string): Promise<BookingDto | null> {
    const booking = await this.bookings.findOneByOrFail({ id });
    const { movie, session } = await this.contextOf(booking);
    return this.cancelUnpaid(booking, movie, session);
  }

  /**
   * Мгновенный чекаут — новый поток оплаты за флагом checkout.new_flow:
   * бронь и оплата одним вызовом, клиент нового потока не живёт в
   * состоянии «забронировал, но не заплатил». Композиция тех же
   * create/pay — семантика каждого шага не меняется: гонки за места и
   * статус решает БД, как раньше. Отказ оплаты (промокод/бонусы/статус)
   * летит клиенту как есть — бронь к тому моменту создана и честно ждёт
   * оплаты в PENDING_PAYMENT, старый флоу вытащит её оплатой отдельно.
   *
   * Этап 36: перед созданием брони чекаут спрашивает вердикт у
   * «Детектива» (антифрод-скоринг по фактам брони и срезу истории
   * покупателя). block — бронь не создаётся вовсе (409 fraudBlocked
   * со скором и причинами); review — бронь создаётся с холдом
   * (fraud_hold), оплата не запускается: решение принимает человек в
   * админ-витрине, окно резерва не продлевается (не решили вовремя —
   * обычный таймаут вернёт места). Сбой детектива — fail-open: покупка
   * проходит без скоринга, как будто сервиса нет (паритет с гвардом
   * Привратника).
   */
  async checkout(dto: CheckoutDto, user: AuthUser): Promise<BookingDto> {
    // факты для скоринга: id брони генерируем заранее — вердикт живёт
    // в витрине детектива под этим ключом, create() создаст бронь с ним
    // (и ревью-резолв, и витрина говорят об одной и той же брони)
    const bookingId = randomUUID();
    const seats = normalizeSeats(dto.seats);
    const session = await this.sessions.findOneByOrFail({
      id: dto.sessionId,
    });
    const movie = await this.movies.findOneByOrFail({
      id: session.movieId,
    });
    const snapshot = await fraudSnapshotOf(this.dataSource, user.id);
    const verdict = await this.fraudVerdict({
      bookingId,
      userId: user.id,
      sessionId: dto.sessionId,
      seatsCount: seats.length,
      // оценка чека на момент решения: порядок величины для правил
      // bigCheck/manySeats, точная цена — дело Тарификатора в create()
      totalRub: seats.length * movie.priceRub,
      ...snapshot,
    });

    if (verdict.verdict === 'block') {
      this.logger.warn(
        `Антифрод отказал в покупке (user ${user.id}, скор ${verdict.score ?? '?'}: ${(verdict.reasons ?? []).join(', ')})`,
      );
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Антифрод отказал в покупке — обратитесь в поддержку',
        code: 'fraudBlocked',
        score: verdict.score ?? 0,
        reasons: verdict.reasons ?? [],
      });
    }

    if (verdict.verdict === 'review') {
      // бронь с холдом: места честно резервируются (гонка за них
      // остаётся честной), но оплата ждёт решения человека
      const held = await this.create(dto, user, {
        id: bookingId,
        fraudHold: true,
        message: 'Бронь на ручной проверке антифрода — оплата после решения',
      });
      this.logger.log(
        `Чекаут брони ${held.id} задержан антифродом (скор ${verdict.score ?? '?'}: ${(verdict.reasons ?? []).join(', ')}) — ждёт решения в очереди ревью`,
      );
      return held;
    }

    const booking = await this.create(dto, user, { id: bookingId });
    const paid = await this.pay(
      booking.id,
      user,
      dto.promoCode,
      dto.useBonuses,
      dto.giftCode,
    );
    // конверсия эксперимента: покупка за флагом состоялась — вариант
    // пересчитает «Суфлёр» по тому же бакетингу, что пропустил гвард.
    // Ревью-холд конверсией не считается: покупка ещё не состоялась
    this.flagsEvaluator.reportConversion('checkout.new_flow', user.id);
    return paid;
  }

  /**
   * Вердикт антифрода с fail-open: недоступность «Детектива» не должна
   * валить покупку — отвечаем allow без скоринга (как будто сервиса
   * нет), срез фактов уже собран fail-soft тем же принципом.
   */
  private async fraudVerdict(
    input: ScoreInput,
  ): Promise<ScoreGrpcResponse> {
    try {
      return await this.detective.score(input);
    } catch (err) {
      this.logger.warn(
        `Детектив недоступен — чекаут без скоринга (fail-open): ${String(err)}`,
      );
      return { verdict: 'allow', score: 0, reasons: [] };
    }
  }

  /** баланс бонусного счёта: SUM(accrual) − SUM(spend) от источника-ledger */
  private async bonusBalance(
    em: EntityManager,
    userId: string,
  ): Promise<number> {
    const rows = await em.query<{ balance: string | null }[]>(
      BONUS_BALANCE_SQL,
      [userId],
    );
    // SUM(int) в Postgres → bigint, pg-драйвер отдаёт строкой
    return Number(rows[0]?.balance ?? 0);
  }

  /** запись в ledger; uq(booking_id, reason) + orIgnore гасят дубль ределивери */
  private insertBonus(
    em: EntityManager,
    row: {
      userId: string;
      bookingId: string;
      kind: BonusKind;
      reason: BonusReason;
      amount: number;
    },
  ) {
    return em
      .createQueryBuilder()
      .insert()
      .into(BonusTransaction)
      .values(row)
      .orIgnore()
      .execute();
  }

  /**
   * Ledger-запись с накоплением — только для реверсов сдачи мест (этап 42):
   * сдач по одной брони может быть несколько, а уника
   * (booking_id, reason, user_id) держит по строке на операцию одного
   * типа — повторная сдача ДОБАВЛЯЕТ сумму к существующей строке
   * (ON CONFLICT DO UPDATE). Идемпотентность при этом не страдает:
   * ределивери вердикта гасится статусом строки сдачи до вставки.
   * Кэшбэк-accrual'ы вердиктов оплаты так не пишутся — их дубль гасит
   * orIgnore-вставка insertBonus.
   */
  private async insertBonusAccumulating(
    em: EntityManager,
    row: {
      userId: string;
      bookingId: string;
      kind: BonusKind;
      reason: BonusReason;
      amount: number;
    },
  ): Promise<void> {
    await em.query(
      `INSERT INTO bonus_transactions (id, user_id, booking_id, kind, reason, amount, created_at)
         VALUES ($6, $1, $2, $3, $4, $5, now())
       ON CONFLICT (booking_id, reason, user_id)
       DO UPDATE SET amount = bonus_transactions.amount + EXCLUDED.amount`,
      [
        row.userId,
        row.bookingId,
        row.kind,
        row.reason,
        row.amount,
        randomUUID(),
      ],
    );
  }

  /** причина отказа бонусов → 409 с кодом; баланс перечитан для сообщения */
  private async bonusRefusalError(
    reason: BonusRefusedReason,
    booking: Booking,
  ): Promise<ConflictException> {
    if (reason === 'bonusUnavailable') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Гостевые брони нельзя оплатить бонусами',
        code: 'bonusUnavailable',
      });
    }
    if (reason === 'bonusOverLimit') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бонусами можно закрыть не больше половины чека',
        code: 'bonusOverLimit',
      });
    }
    const balance = booking.userId
      ? await this.bonusBalance(this.dataSource.manager, booking.userId)
      : 0;
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message: `Не хватает бонусов: на счету ${balance}`,
      code: 'bonusInsufficient',
    });
  }

  async list(limit = 30): Promise<BookingDto[]> {
    const rows = await this.bookings.find({
      order: { createdAt: 'DESC' },
      take: limit,
      relations: { movie: true, session: true },
    });
    return rows.map((row) => toBookingDto(row));
  }

  /** личный кабинет: брони владельца из JWT, свежие сверху */
  async my(user: AuthUser, limit = 100): Promise<BookingDto[]> {
    const rows = await this.bookings.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
      take: limit,
      relations: { movie: true, session: true },
    });
    return rows.map((row) => toBookingDto(row));
  }

  /**
   * Билеты CONFIRMED-брони: по одному на место, с HMAC-подписью для QR.
   * Билет — производная брони: подпись детерминирована (бронь + место +
   * сеанс), ничего не хранится. Отмена гасит билеты сама (статус уходит
   * из CONFIRMED → 409 bookingNotConfirmed), неудавшийся возврат
   * (REFUND_FAILED → снова CONFIRMED) оживляет их без нашего участия.
   */
  async tickets(id: string, user: AuthUser): Promise<TicketDto[]> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Билеты выдаются только по подтверждённой брони (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      });
    }
    const { movie, session } = await this.contextOf(booking);
    return booking.seats.map((seat) =>
      toTicketDto(booking, movie, session, seat),
    );
  }

  /**
   * Сканер на входе в зал: проверяет QR-строку билета против БД.
   * Подпись отсеивает подделку (badSignature), статус брони — отменённые
   * и незавершённые (bookingNotConfirmed), состав мест — чужое место
   * (seatMismatch), время сеанса — просроченные (sessionPassed).
   * Отказ — не ошибка, а вердикт с причиной: контролёру нужен экран, а не 4xx.
   */
  async verifyTicket(payload: string): Promise<TicketVerifyResultDto> {
    const parsed = parseTicketQr(payload);
    if (!parsed) {
      return { valid: false, reason: 'malformedPayload', bookingId: null, seat: null, movieTitle: null, sessionAt: null, hall: null, customerName: null };
    }
    const scanned = { bookingId: parsed.bookingId, seat: parsed.seat };
    if (!ticketSignatureMatches(parsed.canonical, parsed.signature)) {
      return { valid: false, reason: 'badSignature', ...scanned, movieTitle: null, sessionAt: null, hall: null, customerName: null };
    }
    const booking = await this.bookings.findOneBy({ id: parsed.bookingId });
    if (!booking) {
      return { valid: false, reason: 'bookingNotFound', ...scanned, movieTitle: null, sessionAt: null, hall: null, customerName: null };
    }
    if (booking.status !== 'CONFIRMED') {
      return { valid: false, reason: 'bookingNotConfirmed', ...scanned, movieTitle: null, sessionAt: null, hall: null, customerName: null };
    }
    if (!booking.seats.includes(parsed.seat)) {
      // место могло уйти частичным возвратом (этап 42) или пересадкой
      // (этап 45) — контролёру важнее знать это, чем «чужое место»:
      // QR погашен по месту
      const refundedRows = await this.refunds.find({
        where: { bookingId: booking.id, status: 'REFUNDED' },
      });
      if (refundedRows.some((row) => row.seats.includes(parsed.seat))) {
        return {
          valid: false,
          reason: 'seatRefunded',
          ...scanned,
          movieTitle: null,
          sessionAt: null,
          hall: null,
          customerName: null,
        };
      }
      const reseatRows = await this.reseats.find({
        where: { bookingId: booking.id, status: 'SETTLED' },
      });
      if (
        reseatRows.some((row) => row.fromSeats.includes(parsed.seat))
      ) {
        return {
          valid: false,
          reason: 'seatReseated',
          ...scanned,
          movieTitle: null,
          sessionAt: null,
          hall: null,
          customerName: null,
        };
      }
      return { valid: false, reason: 'seatMismatch', ...scanned, movieTitle: null, sessionAt: null, hall: null, customerName: null };
    }
    const { movie, session } = await this.contextOf(booking);
    const context = {
      ...scanned,
      movieTitle: movie.title,
      sessionAt: session.startsAt.toISOString(),
      hall: session.hall,
    };
    if (session.startsAt.getTime() < Date.now()) {
      return { valid: false, reason: 'sessionPassed', ...context, customerName: null };
    }
    return { valid: true, reason: null, ...context, customerName: booking.customerName };
  }

  /**
   * Неоплаченная бронь: возвращать нечего — закрываем сразу и без воркера,
   * места освобождаются тут же. Условный UPDATE из PENDING_PAYMENT решает
   * гонку с оплатой и таймаутом резерва (проигравший получает 409/пропуск).
   * Отмена, гашение занятости и событие листу ожидания — одной
   * транзакцией: краш в этом окне не оставляет места «освобождёнными
   * молча» и не теряет уведомление.
   */
  private async cancelUnpaid(
    booking: Booking,
    movie: Movie,
    session: Session,
  ): Promise<BookingDto | null> {
    const message = 'Бронь отменена до оплаты — места снова в продаже';
    const cancelled = await this.dataSource.transaction(async (em) => {
      const switched = await em.update(
        Booking,
        { id: booking.id, status: 'PENDING_PAYMENT' },
        { status: 'CANCELLED', message },
      );
      if (!switched.affected) return false;
      await em.delete(SeatOccupancy, { bookingId: booking.id });
      // успевшие оплатиться доли «Скинулись» разворачиваются: деньги
      // вернулись плательщикам до того, как бронь ушла воркеру
      if (booking.isSplit) {
        await em.update(
          BookingShare,
          { bookingId: booking.id, status: 'PAID' },
          { status: 'RELEASED' },
        );
      }
      await this.enqueueSeatsReleased(em, booking, 'CANCELLED_UNPAID');
      return true;
    });
    if (!cancelled) return null;

    // отмена закоммичена — будим Курьера, затем гейтвей живой карты
    this.outboxRelay.poke();
    this.seatStream.emit({ sessionId: booking.sessionId });
    this.logger.log(`Отмена неоплаченной брони ${booking.id} (${movie.title})`);
    booking.status = 'CANCELLED';
    booking.message = message;
    await this.push(booking, movie, session);
    return toBookingDto(booking, movie, session);
  }

  /**
   * Отмена брони. Неоплаченная (PENDING_PAYMENT) закрывается сразу —
   * локально, без воркера. Подтверждённая (CONFIRMED) запускает
   * компенсирующую сагу: просим Go-воркера вернуть платёж, бронь уходит
   * в CANCELLING условным UPDATE — двойной клик по «Отменить» разрешается
   * на стороне БД, проигравший получает 409. Места держатся занятыми
   * до вердикта воркера (booking.refunded).
   */
  async cancel(id: string, user: AuthUser): Promise<BookingDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    // чужую бронь отменять нельзя (null — досимвольные брони без владельца)
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    // грузим явно: findOneByOrFail не подтягивает relations, а событию
    // нужны title/hall (в юнит-тестах это маскировали Map-фейки)
    const { movie, session } = await this.contextOf(booking);

    const unpaid = await this.cancelUnpaid(booking, movie, session);
    if (unpaid) return unpaid;

    // запуск саги и событие возврата — одной транзакцией: бронь не уйдёт
    // в CANCELLING без запроса воркеру (доставит Курьер), воркер не получит
    // refund по брони, которая не переключилась
    const sagaStarted = await this.dataSource.transaction(async (em) => {
      // сдача мест в полёте — отмена ждёт её вердикта: иначе «банк» вернёт
      // деньги дважды за одни и те же места (частично и потом целиком)
      const pendingRefund = await em.findOne(BookingRefund, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingRefund) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Сдача мест ещё ждёт вердикта воркера — отмена после него',
          code: 'refundInProgress',
        });
      }
      const switched = await em.update(
        Booking,
        { id, status: 'CONFIRMED' },
        { status: 'CANCELLING' },
      );
      if (!switched.affected) return false;
      const event: BookingCancelledEvent = {
        bookingId: booking.id,
        movieId: booking.movieId,
        movieTitle: movie.title,
        sessionId: session.id,
        sessionAt: session.startsAt.toISOString(),
        hall: session.hall,
        customerName: booking.customerName,
        seats: booking.seats,
        totalRub: booking.totalRub,
        cancelledAt: new Date().toISOString(),
      };
      await enqueueOutbox(em, 'booking.cancelled', event);
      return true;
    });
    if (!sagaStarted) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Отменить можно только неоплаченную или подтверждённую бронь (сейчас: ${booking.status})`,
        status: booking.status,
      });
    }

    // сага закоммичена — будим Курьера
    this.outboxRelay.poke();
    this.logger.log(
      `Отмена брони ${booking.id} (${movie.title}, возврат ${booking.totalRub} ₽) → в очередь`,
    );

    booking.status = 'CANCELLING';
    await this.push(booking, movie, session);
    return toBookingDto(booking, movie, session);
  }

  /**
   * Сдача части мест подтверждённой брони (этап 42): деньги, бонусы,
   * гифт и кэшбэк возвращаются пропорционально сдаваемым местам.
   * Ход как у полной саги отмены: строка booking_refunds (PENDING) и
   * событие booking.partial_refund коммитятся одной транзакцией (доставит
   * Курьер), вердикт booking.partial_refunded применяет изменения к брони.
   * Сдать все места нельзя — это полная отмена (refundAllSeats); сплит-
   * бронь сдаётся долями, места по отдельности не сдать (splitBooking).
   */
  async refundSeats(
    id: string,
    user: AuthUser,
    rawSeats: string[],
  ): Promise<BookingRefundDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Сдавать места можно только у подтверждённой брони (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      });
    }
    if (booking.isSplit) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'Бронь разделена на доли «Скинулись» — доли сдаются целиком, места по отдельности не сдать',
        code: 'splitBooking',
      });
    }
    const seats = normalizeSeats(rawSeats);
    // план сдачи — чистая функция: принадлежность мест и пропорции денег
    let plan: SeatRefundPlan;
    try {
      plan = planSeatRefund(
        {
          seats: booking.seats,
          totalRub: booking.totalRub,
          bonusSpent: booking.bonusSpent ?? 0,
          giftSpent: booking.giftSpent ?? 0,
          cashbackRub: await this.cashbackAccruedRub(booking.id, booking.userId),
        },
        seats,
      );
    } catch (err) {
      if (err instanceof RefundPlanError) {
        throw this.refundPlanRefusalError(err);
      }
      throw err;
    }

    // строка сдачи и событие воркеру — одной транзакцией: запрос без
    // события не существует, как оплата без booking.created
    const created = await this.dataSource.transaction(async (em) => {
      // одна сдача в полёте: гонку двух запросов решает проверка внутри
      // транзакции; чужая сдача тех же мест по другой строке применяется
      // только к своей строке (идемпотентность — по статусу)
      const pending = await em.findOne(BookingRefund, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pending) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Предыдущая сдача мест ещё ждёт вердикта воркера',
          code: 'refundInProgress',
        });
      }
      // дополнение в полёте (этап 47): его вердикт добавит места и чек —
      // пропорции сдачи посчитались бы по другому составу, ждём вердикта
      const pendingExtend = await em.findOne(BookingExtend, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingExtend) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Дополнение брони ещё ждёт вердикта воркера — сдадите после него',
          code: 'extendInProgress',
        });
      }
      // строка сдачи: relation booking не заполняем — insert'у нужна
      // только колонка booking_id (как у строк долей «Скинулись»)
      const row = {
        id: randomUUID(),
        bookingId: id,
        seats: plan.seats,
        amountRub: plan.moneyRub,
        bonusBack: plan.bonusRub,
        giftBack: plan.giftRub,
        cashbackBack: plan.cashbackRub,
        status: 'PENDING' as const,
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date(),
      };
      await em.insert(BookingRefund, row);
      // контекст события — из транзакции: чтения согласованы с записью
      const movie = await em.findOneByOrFail(Movie, { id: booking.movieId });
      const session = await em.findOneByOrFail(Session, {
        id: booking.sessionId,
      });
      const event: BookingPartialRefundEvent = {
        bookingId: id,
        refundId: row.id,
        movieId: booking.movieId,
        movieTitle: movie.title,
        sessionId: session.id,
        sessionAt: session.startsAt.toISOString(),
        hall: session.hall,
        customerName: booking.customerName,
        seats: plan.seats,
        amountRub: plan.moneyRub,
        requestedAt: new Date().toISOString(),
      };
      await enqueueOutbox(em, 'booking.partial_refund', event);
      return row;
    });

    // событие сдачи закоммичено — будим Курьера
    this.outboxRelay.poke();
    this.logger.log(
      `Сдача мест ${plan.seats.join(', ')} брони ${id} ` +
        `(${plan.moneyRub} ₽, бонусы ${plan.bonusRub}, гифт ${plan.giftRub}) → в очередь`,
    );
    // вставленной строке не хватает relation booking — DTO читает только
    // колонки (тот же приём, что SplitService.hydrate у долей)
    return toRefundDto(created as BookingRefund);
  }

  /** история сдач брони: только владелец (панель «Мои билеты») */
  async refundHistory(id: string, user: AuthUser): Promise<BookingRefundDto[]> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    const rows = await this.refunds.find({
      where: { bookingId: id },
      order: { createdAt: 'DESC' },
    });
    return rows.map(toRefundDto);
  }

  /**
   * Перенос подтверждённой брони на другой сеанс того же фильма (этап 43):
   * места сохраняются, цена целевого сеанса спрашивается у Тарификатора
   * (с уровнем «Киномана» владельца), дельта чека раскладывается планом
   * planSeatTransfer — доплата «картой» либо возвраты пропорционально
   * источникам. Ход как у сдачи мест: строка booking_transfers (PENDING)
   * и событие booking.transfer_requested коммитятся одной транзакцией,
   * вердикт booking.transfer_settled применяет переезд. Окно правил —
   * TRANSFER_MIN_HOURS_BEFORE часов до исходного сеанса; сплит-бронь и
   * активные сдачи/переносы не пускаются.
   */
  async transferSession(
    id: string,
    user: AuthUser,
    targetSessionId: string,
  ): Promise<BookingTransferDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Переносить можно только подтверждённую бронь (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      });
    }
    if (booking.isSplit) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'Бронь разделена на доли «Скинулись» — перенос долей не поддерживается',
        code: 'splitBooking',
      });
    }
    const [session, toSession] = await Promise.all([
      this.sessions.findOneByOrFail({ id: booking.sessionId }),
      this.sessions.findOneByOrFail({ id: targetSessionId }),
    ]);
    const movie = await this.movies.findOneByOrFail({ id: session.movieId });

    // цена целевого сеанса — у Тарификатора, с уровнем владельца:
    // перенос не должен дарить/отнимать перки уровня (как при создании)
    const loyaltyTier = await this.loyalty
      .tierIndexOfUser(user.id)
      .catch((err: unknown) => {
        this.logger.warn(
          `уровень ${user.id} не прочитан — цена переноса без перка: ${String(err)}`,
        );
        return 0;
      });
    const quote = await this.quoteSession(toSession, movie, { loyaltyTier });

    // план переноса — чистая функция: окно правил и раскладка дельты
    let plan: SeatTransferPlan;
    try {
      plan = planSeatTransfer(
        {
          sessionId: session.id,
          movieId: session.movieId,
          sessionAt: session.startsAt,
          seats: booking.seats,
          totalRub: booking.totalRub,
          bonusSpent: booking.bonusSpent ?? 0,
          giftSpent: booking.giftSpent ?? 0,
        },
        {
          sessionId: toSession.id,
          movieId: toSession.movieId,
          sessionAt: toSession.startsAt,
          pricePerSeatRub: quote.priceRub,
        },
        new Date(),
        transferMinHoursBefore(),
      );
    } catch (err) {
      if (err instanceof TransferPlanError) {
        throw this.transferPlanRefusalError(err);
      }
      throw err;
    }

    // места должны быть свободны на целевом сеансе (предварительная
    // проверка по живой карте; финальный гвард — перепроверка в вердикте)
    const taken = await this.occupancy.find({
      where: { sessionId: toSession.id, seat: In(plan.seats) },
    });
    if (taken.length > 0) {
      throw this.transferPlanRefusalError(
        new TransferPlanError(
          'seatsTaken',
          taken.map((o) => o.seat).sort(compareSeats),
        ),
      );
    }

    // строка переноса и событие воркеру — одной транзакцией: запрос без
    // события не существует, как оплата без booking.created
    const created = await this.dataSource.transaction(async (em) => {
      // активная сдача — перенос ждёт её вердикта: деньги одной саги
      // не должны лететь поверх другой
      const pendingRefund = await em.findOne(BookingRefund, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingRefund) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Сдача мест ещё ждёт вердикта воркера — перенос после него',
          code: 'refundInProgress',
        });
      }
      // один перенос в полёте: гонку двух запросов решает проверка
      // внутри транзакции (тот же гвард, что у сдач)
      const pendingTransfer = await em.findOne(BookingTransfer, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingTransfer) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Предыдущий перенос ещё ждёт вердикта воркера',
          code: 'transferInProgress',
        });
      }
      // дополнение в полёте (этап 47): деньги одной саги не летят
      // поверх другой — перенос дождётся вердикта дополнения
      const pendingExtend = await em.findOne(BookingExtend, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingExtend) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Дополнение брони ещё ждёт вердикта воркера — перенос после него',
          code: 'extendInProgress',
        });
      }
      const row = {
        id: randomUUID(),
        bookingId: id,
        fromSessionId: session.id,
        toSessionId: toSession.id,
        seats: plan.seats,
        newTotalRub: plan.newTotalRub,
        deltaRub: plan.deltaRub,
        payRub: plan.payRub,
        moneyBackRub: plan.moneyBackRub,
        bonusBackRub: plan.bonusBackRub,
        giftBackRub: plan.giftBackRub,
        status: 'PENDING' as const,
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date(),
      };
      await em.insert(BookingTransfer, row);
      // контекст события — из транзакции: чтения согласованы с записью
      const fresh = await em.findOneByOrFail(Session, {
        id: toSession.id,
      });
      const event: BookingTransferRequestedEvent = {
        bookingId: id,
        transferId: row.id,
        movieId: movie.id,
        movieTitle: movie.title,
        fromSessionId: session.id,
        fromSessionAt: session.startsAt.toISOString(),
        toSessionId: fresh.id,
        toSessionAt: fresh.startsAt.toISOString(),
        toHall: fresh.hall,
        customerName: booking.customerName,
        seats: plan.seats,
        payRub: plan.payRub,
        moneyBackRub: plan.moneyBackRub,
        bonusBackRub: plan.bonusBackRub,
        giftBackRub: plan.giftBackRub,
        requestedAt: new Date().toISOString(),
      };
      await enqueueOutbox(em, 'booking.transfer_requested', event);
      return row;
    });

    // событие переноса закоммичено — будим Курьера
    this.outboxRelay.poke();
    this.logger.log(
      `Перенос брони ${id} ${session.startsAt.toISOString()} → ` +
        `${toSession.startsAt.toISOString()} (дельта ${plan.deltaRub} ₽) → в очередь`,
    );
    return toTransferDto(created as BookingTransfer);
  }

  /** история переносов брони: только владелец (панель «Мои билеты») */
  async transferHistory(
    id: string,
    user: AuthUser,
  ): Promise<BookingTransferDto[]> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    const rows = await this.transfers.find({
      where: { bookingId: id },
      order: { createdAt: 'DESC' },
    });
    return rows.map(toTransferDto);
  }

  /** план переноса не собрался — честный 400/409 с кодом и списком мест */
  private transferPlanRefusalError(
    err: TransferPlanError,
  ): ConflictException | BadRequestException {
    if (err.reason === 'sameSession' || err.reason === 'differentMovie') {
      return new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message:
          err.reason === 'sameSession'
            ? 'Бронь уже на этом сеансе'
            : 'Переносить можно только на сеанс того же фильма',
        code: err.reason,
      });
    }
    if (err.reason === 'seatsTaken') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Места заняты на целевом сеансе: ${err.seats.join(', ')}`,
        code: 'seatsTaken',
        seats: err.seats,
      });
    }
    if (err.reason === 'badPrice') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Тарификатор не дал цену целевого сеанса — попробуйте позже',
        code: 'badPrice',
      });
    }
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message:
        err.reason === 'windowClosed'
          ? 'Окно переноса закрыто — до сеанса меньше минимума'
          : 'Целевой сеанс уже начался',
      code: err.reason,
    });
  }

  /**
   * Пересадка в рамках того же сеанса (этап 45): бронь меняет места,
   * чек не трогается — цена места в сеансе едина, пересадка безденежна.
   * Ход как у сдачи и переноса: строка booking_reseats (PENDING) и
   * событие booking.reseat_requested коммитятся одной транзакцией,
   * вердикт booking.reseat_settled переключает занятость. Окно правил —
   * RESEAT_MIN_HOURS_BEFORE часов до сеанса; сплит-бронь и активные
   * сдачи/переносы/пересадки не пускаются. Свои места в новом составе
   * разрешены (частичное пересечение) — проверка занятости смотрит
   * только на чужие строки.
   */
  async reseatSeats(
    id: string,
    user: AuthUser,
    seats: string[],
  ): Promise<BookingReseatDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Пересаживаться можно только с подтверждённой бронью (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      });
    }
    if (booking.isSplit) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'Бронь разделена на доли «Скинулись» — пересадка долей не поддерживается',
        code: 'splitBooking',
      });
    }
    const session = await this.sessions.findOneByOrFail({
      id: booking.sessionId,
    });
    const movie = await this.movies.findOneByOrFail({ id: booking.movieId });

    // план пересадки — чистая функция: состав и окно правил
    let plan: SeatReseatPlan;
    try {
      plan = planSeatReseat(
        {
          sessionId: session.id,
          sessionAt: session.startsAt,
          seats: booking.seats,
        },
        { seats },
        new Date(),
        reseatMinHoursBefore(),
      );
    } catch (err) {
      if (err instanceof ReseatPlanError) {
        throw this.reseatPlanRefusalError(err);
      }
      throw err;
    }

    // новые места должны быть свободны (предварительная проверка по
    // живой карте, свои строки исключены — место можно оставить;
    // финальный гвард — перепроверка в вердикте)
    const taken = await this.occupancy.find({
      where: { sessionId: session.id, seat: In(plan.toSeats), bookingId: Not(booking.id) },
    });
    if (taken.length > 0) {
      throw this.reseatPlanRefusalError(
        new ReseatPlanError(
          'seatsTaken',
          taken.map((o) => o.seat).sort(compareSeats),
        ),
      );
    }

    // строка пересадки и событие воркеру — одной транзакцией: запрос без
    // события не существует, как оплата без booking.created
    const created = await this.dataSource.transaction(async (em) => {
      // деньги одной саги не летят поверх другой: пересадка ждёт
      // вердиктов сдачи и переноса
      const pendingRefund = await em.findOne(BookingRefund, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingRefund) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Сдача мест ещё ждёт вердикта воркера — пересадка после него',
          code: 'refundInProgress',
        });
      }
      const pendingTransfer = await em.findOne(BookingTransfer, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingTransfer) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Перенос ещё ждёт вердикта воркера — пересадка после него',
          code: 'transferInProgress',
        });
      }
      // одна пересадка в полёте: гонку двух запросов решает проверка
      // внутри транзакции (тот же гвард, что у сдач и переносов)
      const pendingReseat = await em.findOne(BookingReseat, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingReseat) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Предыдущая пересадка ещё ждёт вердикта воркера',
          code: 'reseatInProgress',
        });
      }
      // дополнение в полёте (этап 47): вердикт пересадки переписал бы
      // состав без добавляемых мест — пересадка ждёт вердикта дополнения
      const pendingExtend = await em.findOne(BookingExtend, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingExtend) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Дополнение брони ещё ждёт вердикта воркера — пересадка после него',
          code: 'extendInProgress',
        });
      }
      const row = {
        id: randomUUID(),
        bookingId: id,
        sessionId: session.id,
        fromSeats: plan.fromSeats,
        toSeats: plan.toSeats,
        status: 'PENDING' as const,
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date(),
      };
      await em.insert(BookingReseat, row);
      // контекст события — из транзакции: чтения согласованы с записью
      const fresh = await em.findOneByOrFail(Session, { id: session.id });
      const event: BookingReseatRequestedEvent = {
        bookingId: id,
        reseatId: row.id,
        movieId: movie.id,
        movieTitle: movie.title,
        sessionId: fresh.id,
        sessionAt: fresh.startsAt.toISOString(),
        hall: fresh.hall,
        customerName: booking.customerName,
        fromSeats: plan.fromSeats,
        toSeats: plan.toSeats,
        requestedAt: new Date().toISOString(),
      };
      await enqueueOutbox(em, 'booking.reseat_requested', event);
      return row;
    });

    // событие пересадки закоммичено — будим Курьера
    this.outboxRelay.poke();
    this.logger.log(
      `Пересадка брони ${id} на сеансе ${session.id}: ${plan.fromSeats.join(', ')} → ${plan.toSeats.join(', ')} → в очередь`,
    );
    return toReseatDto(created as BookingReseat);
  }

  /** история пересадок брони: только владелец (панель «Мои билеты») */
  async reseatHistory(id: string, user: AuthUser): Promise<BookingReseatDto[]> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    const rows = await this.reseats.find({
      where: { bookingId: id },
      order: { createdAt: 'DESC' },
    });
    return rows.map(toReseatDto);
  }

  /** план пересадки не собрался — честный 400/409 с кодом и списком мест */
  private reseatPlanRefusalError(
    err: ReseatPlanError,
  ): ConflictException | BadRequestException {
    if (err.reason === 'seatsTaken') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Места заняты на сеансе: ${err.seats.join(', ')}`,
        code: 'seatsTaken',
        seats: err.seats,
      });
    }
    if (err.reason === 'windowClosed') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Окно пересадки закрыто — до сеанса меньше минимума',
        code: 'windowClosed',
      });
    }
    return new BadRequestException({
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
    });
  }

  /**
   * Дополнение брони местами того же сеанса (этап 47): приехал друг —
   * места рядом. Чек растёт на доплату (цена места сеанса × добавляемые
   * места, Тарификатор с уровнем владельца), её проводит «банк» — тот же
   * Go-воркер, что плату за бронь. Ход как у сдачи/переноса/пересадки:
   * строка booking_extends (PENDING) и событие booking.extend_requested
   * коммитятся одной транзакцией, вердикт booking.extend_settled добавит
   * места. Окно правил — EXTEND_MIN_HOURS_BEFORE часов до сеанса;
   * сплит-бронь и активные сдачи/переносы/пересадки/дополнения не
   * пускаются: вердикты этих саг переписывают состав поверх друг друга.
   */
  async extendSeats(
    id: string,
    user: AuthUser,
    seats: string[],
  ): Promise<BookingExtendDto> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    if (booking.status !== 'CONFIRMED') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Дополнять можно только подтверждённую бронь (сейчас: ${booking.status})`,
        code: 'bookingNotConfirmed',
        status: booking.status,
      });
    }
    if (booking.isSplit) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'Бронь разделена на доли «Скинулись» — дополнение долей не поддерживается',
        code: 'splitBooking',
      });
    }
    const session = await this.sessions.findOneByOrFail({
      id: booking.sessionId,
    });
    const movie = await this.movies.findOneByOrFail({ id: booking.movieId });

    // цена места СВОЕГО сеанса — у Тарификатора, с уровнем владельца:
    // доплата не должна дарить/отнимать перки уровня (как при переносе)
    const loyaltyTier = await this.loyalty
      .tierIndexOfUser(user.id)
      .catch((err: unknown) => {
        this.logger.warn(
          `уровень ${user.id} не прочитан — цена дополнения без перка: ${String(err)}`,
        );
        return 0;
      });
    const quote = await this.quoteSession(session, movie, { loyaltyTier });

    // план дополнения — чистая функция: состав, цена и окно правил
    let plan: SeatExtendPlan;
    try {
      plan = planSeatExtend(
        {
          sessionId: session.id,
          sessionAt: session.startsAt,
          seats: booking.seats,
        },
        {
          seats,
          pricePerSeatRub: quote.priceRub,
        },
        new Date(),
        extendMinHoursBefore(),
      );
    } catch (err) {
      if (err instanceof ExtendPlanError) {
        throw this.extendPlanRefusalError(err);
      }
      throw err;
    }

    // добавляемые места должны быть свободны (предварительная проверка
    // по живой карте; финальный гвард — перепроверка в вердикте).
    // Исключения своих строк нет: addSeats по построению не в составе
    // брони — любая строка занятости на них честный конфликт
    const taken = await this.occupancy.find({
      where: { sessionId: session.id, seat: In(plan.addSeats) },
    });
    if (taken.length > 0) {
      throw this.extendPlanRefusalError(
        new ExtendPlanError(
          'seatsTaken',
          taken.map((o) => o.seat).sort(compareSeats),
        ),
      );
    }

    // строка дополнения и событие воркеру — одной транзакцией: запрос без
    // события не существует, как оплата без booking.created
    const created = await this.dataSource.transaction(async (em) => {
      // деньги одной саги не летят поверх другой: дополнение ждёт
      // вердиктов сдачи и переноса
      const pendingRefund = await em.findOne(BookingRefund, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingRefund) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Сдача мест ещё ждёт вердикта воркера — дополните после него',
          code: 'refundInProgress',
        });
      }
      const pendingTransfer = await em.findOne(BookingTransfer, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingTransfer) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Перенос ещё ждёт вердикта воркера — дополните после него',
          code: 'transferInProgress',
        });
      }
      // пересадка в полёте переписала бы состав без добавляемых мест —
      // вердикты не летят поверх друг друга
      const pendingReseat = await em.findOne(BookingReseat, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingReseat) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Пересадка ещё ждёт вердикта воркера — дополните после неё',
          code: 'reseatInProgress',
        });
      }
      // одно дополнение в полёте: гонку двух запросов решает проверка
      // внутри транзакции (тот же гвард, что у сдач, переносов и пересадок)
      const pendingExtend = await em.findOne(BookingExtend, {
        where: { bookingId: id, status: 'PENDING' },
      });
      if (pendingExtend) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Предыдущее дополнение ещё ждёт вердикта воркера',
          code: 'extendInProgress',
        });
      }
      const row = {
        id: randomUUID(),
        bookingId: id,
        sessionId: session.id,
        fromSeats: plan.fromSeats,
        addSeats: plan.addSeats,
        payRub: plan.payRub,
        status: 'PENDING' as const,
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date(),
      };
      await em.insert(BookingExtend, row);
      // контекст события — из транзакции: чтения согласованы с записью
      const fresh = await em.findOneByOrFail(Session, { id: session.id });
      const event: BookingExtendRequestedEvent = {
        bookingId: id,
        extendId: row.id,
        movieId: movie.id,
        movieTitle: movie.title,
        sessionId: fresh.id,
        sessionAt: fresh.startsAt.toISOString(),
        hall: fresh.hall,
        customerName: booking.customerName,
        fromSeats: plan.fromSeats,
        addSeats: plan.addSeats,
        payRub: plan.payRub,
        requestedAt: new Date().toISOString(),
      };
      await enqueueOutbox(em, 'booking.extend_requested', event);
      return row;
    });

    // событие дополнения закоммичено — будим Курьера
    this.outboxRelay.poke();
    this.logger.log(
      `Дополнение брони ${id} на сеансе ${session.id}: +${plan.addSeats.join(', ')} ` +
        `(доплата ${plan.payRub} ₽) → в очередь`,
    );
    return toExtendDto(created as BookingExtend);
  }

  /** история дополнений брони: только владелец (панель «Мои билеты») */
  async extendHistory(id: string, user: AuthUser): Promise<BookingExtendDto[]> {
    const booking = await this.bookings.findOneByOrFail({ id });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    const rows = await this.extendsRepo.find({
      where: { bookingId: id },
      order: { createdAt: 'DESC' },
    });
    return rows.map(toExtendDto);
  }

  /** план дополнения не собрался — честный 400/409 с кодом и списком мест */
  private extendPlanRefusalError(
    err: ExtendPlanError,
  ): ConflictException | BadRequestException {
    if (err.reason === 'seatsTaken') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Места заняты на сеансе: ${err.seats.join(', ')}`,
        code: 'seatsTaken',
        seats: err.seats,
      });
    }
    if (err.reason === 'windowClosed') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Окно дополнения закрыто — до сеанса меньше минимума',
        code: 'windowClosed',
      });
    }
    if (err.reason === 'badPrice') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Тарификатор не дал цену сеанса — попробуйте позже',
        code: 'badPrice',
      });
    }
    return new BadRequestException({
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
    });
  }

  /**
   * Начисленный по брони кэшбэк — база пропорции гашения при сдаче мест
   * (факт капитит баланс в вердикте, как у полной отмены). Гостевые брони
   * кэшбэк не зарабатывают — ноль без чтения ledger'а.
   */
  private async cashbackAccruedRub(
    bookingId: string,
    userId: string | null,
  ): Promise<number> {
    if (!userId) return 0;
    const rows = await this.dataSource.query<{ sum: string | null }[]>(
      `SELECT COALESCE(SUM(amount), 0) AS sum
         FROM bonus_transactions
        WHERE booking_id = $1 AND user_id = $2
          AND kind = 'accrual' AND reason = 'cashback'`,
      [bookingId, userId],
    );
    return Number(rows[0]?.sum ?? 0);
  }

  /** план сдачи не собрался — честный 409/400 с кодом и списком мест */
  private refundPlanRefusalError(
    err: RefundPlanError,
  ): ConflictException | BadRequestException {
    if (err.reason === 'unknownSeats') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Эти места брони не принадлежат: ${err.seats.join(', ')}`,
        code: 'unknownSeats',
        seats: err.seats,
      });
    }
    return new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Сдать можно часть мест — чтобы вернуть все, отмените бронь целиком',
      code: 'refundAllSeats',
    });
  }

  async stats(): Promise<Record<BookingStatus, number>> {
    const rows = await this.bookings
      .createQueryBuilder('b')
      .select('b.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('b.status')
      .getRawMany<{ status: BookingStatus; count: string }>();

    const stats: Record<BookingStatus, number> = {
      PENDING_PAYMENT: 0,
      PENDING: 0,
      CONFIRMED: 0,
      FAILED: 0,
      EXPIRED: 0,
      CANCELLING: 0,
      CANCELLED: 0,
    };
    for (const row of rows) {
      if (row.status in stats) stats[row.status] = Number(row.count);
    }
    return stats;
  }

  /** Карта занятости зала сеанса — источник данных для сетки мест на фронте */
  async seatMap(sessionId: string): Promise<SeatMapDto> {
    await this.sessions.findOneByOrFail({ id: sessionId });
    const rows = await this.occupancy.find({
      where: { sessionId },
      select: { seat: true },
    });
    const occupied = rows.map((r) => r.seat).sort(compareSeats);
    return {
      sessionId,
      layout: { rows: HALL_ROWS, seatsPerRow: HALL_SEATS_PER_ROW },
      occupied,
      free: HALL_CAPACITY - occupied.length,
    };
  }

  /**
   * Траты пользователя для уровня «Киноман» — внутри вердиктной
   * транзакции: бронь уже сохранена CONFIRMED, сумма включает её.
   */
  private async loyaltySpentRub(
    em: EntityManager,
    userId: string,
  ): Promise<number> {
    const rows = await em.query<{ spent: string | null }[]>(LOYALTY_SPENT_SQL, [
      userId,
    ]);
    return Number(rows[0]?.spent ?? 0);
  }

  /** Callback события booking.processed от Go-воркера */
  async handleProcessed(event: BookingProcessedEvent): Promise<void> {
    // вердикт и бонусный хвост — одной транзакцией: кэшбэк не может
    // начислиться без переключения статуса (и наоборот)
    const applied = await this.dataSource.transaction(async (em) => {
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      if (booking.status !== 'PENDING') {
        // ределивери или «хвост» старой топологии: бронь уже закрыта иначе
        // (EXPIRED/CANCELLED) — вердикт по ней не должен оживлять места
        this.logger.warn(
          `booking.processed по бронь ${event.bookingId} в статусе ${booking.status} — пропуск`,
        );
        return null;
      }
      applyProcessed(booking, event);
      await em.save(Booking, booking);

      if (event.status === 'FAILED') {
        // оплата не прошла — места возвращаются в продажу; гашение
        // занятости и событие листу ожидания — той же транзакцией,
        // что и вердикт
        await em.delete(SeatOccupancy, { bookingId: booking.id });
        await this.enqueueSeatsReleased(em, booking, 'FAILED');
        // воркер отказал в проведении — предоплаченные доли «Скинулись»
        // возвращаются плательщикам (гости в том числе: доля не требует
        // владельца брони, потому до ветки !booking.userId)
        if (booking.isSplit) {
          await em.update(
            BookingShare,
            { bookingId: booking.id, status: 'PAID' },
            { status: 'REFUNDED' },
          );
        }
      }

      // гостевые брони без владельца бонусов не зарабатывают;
      // orIgnore — uq(booking_id, reason) гасит дубль при ределивери
      if (!booking.userId) return booking;
      if (event.status === 'CONFIRMED') {
        // кэшбэк: процент от финальной суммы — после промокода и бонусов.
        // Ставка = базовый env-процент + прибавка уровня «Киноман»
        // (этап 38): уровень считается от трат, ВКЛЮЧАЯ эту оплату —
        // покупка, перешагнувшая порог, сразу зарабатывает новую ставку
        // (бронь уже CONFIRMED в этой транзакции — сумма честная)
        const spent = await this.loyaltySpentRub(em, booking.userId);
        const tierBefore = tierIndexForSpent(spent - booking.totalRub);
        const tierAfter = tierIndexForSpent(spent);
        const amount = cashbackFor(
          booking.totalRub,
          cashbackPercent() + cashbackBonusPercent(tierAfter),
        );
        if (amount > 0) {
          await this.insertBonus(em, {
            userId: booking.userId,
            bookingId: booking.id,
            kind: 'accrual',
            reason: 'cashback',
            amount,
          });
        }
        // повышение уровня — письмо в той же транзакции, что и вердикт:
        // «уровень поднялся, а письма нет» не бывает (доставит Курьер).
        // Ределивери вердикта сюда не доходит (статус уже не PENDING)
        if (tierAfter > tierBefore) {
          const tiers = loyaltyTiers();
          const [user] = await em.query<{ email: string }[]>(
            'SELECT email FROM users WHERE id = $1',
            [booking.userId],
          );
          await enqueueOutbox(em, 'loyalty.level.up', {
            email: user?.email ?? '',
            message:
              `Новый уровень «${tiers[tierAfter].name}»: кэшбэк ` +
              `${cashbackPercent() + tiers[tierAfter].cashbackBonusPercent}%, ` +
              `скидка кинобара ${tiers[tierAfter].barDiscountPercent}%` +
              (tiers[tierAfter].demandMarkupWaived
                ? ', надбавки спроса больше не действуют'
                : ''),
          });
          this.logger.log(
            `уровень ${booking.userId}: «${tiers[tierBefore].name}» → «${tiers[tierAfter].name}» (траты ${spent} ₽)`,
          );
        }
      }

      if (event.status === 'CONFIRMED') {
        // реферальный бонус: первая оплаченная бронь приглашённого.
        // Захват «первенца» атомарный — UPDATE метки на строке друга:
        // при гонке двух одновременных оплат RETURNING вернёт строку
        // ровно одной транзакции, повторные вердикты увидят метку.
        // Гостевые брони отсечены веткой !booking.userId выше.
        // PostgresQueryRunner для UPDATE возвращает кортеж [rows, affected]
        // (даже при нуле строк длина 2) — распаковываем строки из [0],
        // иначе «первенец» находится в каждой оплате (run a1f2c83b:
        // INSERT с user_id DEFAULT → 23502, вердикты откатывались вечно)
        const [invitedRows] = await em.query<[{ referred_by: string }[], number]>(
          `UPDATE users SET referral_rewarded_at = now()
            WHERE id = $1 AND referred_by IS NOT NULL
              AND referral_rewarded_at IS NULL
            RETURNING referred_by`,
          [booking.userId],
        );
        if (invitedRows.length > 0) {
          await this.insertBonus(em, {
            userId: invitedRows[0].referred_by,
            bookingId: booking.id,
            kind: 'accrual',
            reason: 'referral',
            amount: referralBonusInviter(),
          });
          await this.insertBonus(em, {
            userId: booking.userId,
            bookingId: booking.id,
            kind: 'accrual',
            reason: 'referral_welcome',
            amount: referralBonusFriend(),
          });
        }
      } else if (event.status === 'FAILED' && booking.bonusSpent) {
        // оплата не прошла — списанные при оплате бонусы возвращаются
        await this.insertBonus(em, {
          userId: booking.userId,
          bookingId: booking.id,
          kind: 'accrual',
          reason: 'payment_failed',
          amount: booking.bonusSpent,
        });
      }

      if (event.status === 'FAILED' && booking.giftSpent) {
        // оплата не прошла — деньги сертификата возвращаются на карту.
        // Идемпотентно: повторный вердикт видит помеченные reversed_at
        // траты и ничего не возвращает
        await this.gifts.reverseForBooking(em, booking.id);
      }

      if (event.status === 'CONFIRMED') {
        // КиноСоветник: «сходил на фильм» — базовый сигнал профиля
        // зрителя; контракт и dedup-ключ (bookingId) — в
        // recommendation-events. Фильм грузим здесь же: событию нужны
        // title/genre в момент записи outbox
        const movie = await em.findOneByOrFail(Movie, {
          id: booking.movieId,
        });
        const signal: RecommendationBookingEvent = {
          userId: booking.userId,
          movieId: booking.movieId,
          movieTitle: movie.title,
          genre: movie.genre,
          bookingId: booking.id,
          occurredAt: new Date().toISOString(),
        };
        await enqueueOutbox(em, 'recommendation.booking.confirmed', signal);
      }
      return booking;
    });
    if (!applied) return;

    // вердикт и его события закоммичены — будим Курьера
    this.outboxRelay.poke();
    if (event.status === 'FAILED') {
      // коммит прошёл — гейтвей живой карты перечитает пост-состояние
      this.seatStream.emit({ sessionId: applied.sessionId });
    }
    this.logger.log(
      `Бронь ${event.bookingId} → ${event.status} (${event.processedBy})`,
    );
    const { movie, session } = await this.contextOf(applied);

    if (event.status === 'CONFIRMED' && applied.userId) {
      // напоминание «скоро сеанс» — fire-and-forget: недоступность
      // reminder-сервиса не должна портить вердиктный цикл
      void this.scheduleReminder(applied.userId, applied, movie, session);
    }

    await this.push(applied, movie, session);
  }

  /**
   * Callback события booking.expired от Go-воркера: TTL wait-очереди истёк.
   * Условный UPDATE из PENDING_PAYMENT — если клиент успел заплатить или
   * отменил бронь, affected = 0 и событие молча пропускается
   * (идемпотентность гонки pay/cancel-vs-timeout).
   */
  async handleExpired(event: BookingExpiredEvent): Promise<void> {
    // статус, возврат мест и событие листу ожидания — одной транзакцией:
    // двумя отдельными записями внешний наблюдатель ловил EXPIRED с ещё
    // занятым местом (флейк live-int), а падение в этом окне оставляло бы
    // места занятыми навсегда (или «освобождёнными молча»)
    const applied = await this.dataSource.transaction(async (em) => {
      const updated = await em.update(
        Booking,
        { id: event.bookingId, status: 'PENDING_PAYMENT' },
        {
          status: 'EXPIRED',
          message: event.message,
          processedBy: event.processedBy,
          processedAt: new Date(event.expiredAt),
        },
      );
      if (!updated.affected) return null;
      // резерв истёк — места снова в продаже; бронь читаем из той же
      // транзакции: состав мест и сеанс неизменны с момента резерва
      await em.delete(SeatOccupancy, { bookingId: event.bookingId });
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      // оплаченные к моменту истечения доли «Скинулись» разворачиваются:
      // деньги вернулись плательщикам, неоплаченные умирают в WAITING
      if (booking.isSplit) {
        await em.update(
          BookingShare,
          { bookingId: booking.id, status: 'PAID' },
          { status: 'RELEASED' },
        );
      }
      await this.enqueueSeatsReleased(em, booking, 'EXPIRED');
      return booking;
    });
    if (!applied) {
      this.logger.warn(
        `booking.expired по бронь ${event.bookingId} уже не в PENDING_PAYMENT — пропуск`,
      );
      return;
    }
    // истечение и событие закоммичены — будим Курьера, затем гейтвей
    this.outboxRelay.poke();
    this.seatStream.emit({ sessionId: applied.sessionId });
    this.logger.log(`Бронь ${event.bookingId} → EXPIRED (${event.processedBy})`);
    const { movie, session } = await this.contextOf(applied);
    await this.push(applied, movie, session);
  }

  /** Callback события booking.refunded от Go-воркера */
  async handleRefunded(event: BookingRefundedEvent): Promise<void> {
    // вердикт возврата и разворот бонусов — одной транзакцией
    const updated = await this.dataSource.transaction(async (em) => {
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      if (booking.status !== 'CANCELLING') {
        // ределивери или событие по уже закрытой саге — ничего не делаем
        this.logger.warn(
          `booking.refunded по бронь ${event.bookingId} в статусе ${booking.status} — пропуск`,
        );
        return null;
      }
      const updated = applyRefunded(booking, event);
      await em.save(Booking, updated);

      // возврат прошёл — бонусы разворачиваются: списанное возвращается,
      // кэшбэк гасится (но не в минус); гифт-деньги возвращаются на карту
      // (идемпотентно — помеченные траты второй раз не забираются)
      if (updated.status === 'CANCELLED' && updated.userId) {
        await this.reverseBookingBonuses(em, updated.userId, updated.id);
        await this.gifts.reverseForBooking(em, updated.id);
      }
      if (updated.status === 'CANCELLED') {
        // возврат прошёл — места снова в продаже: гашение занятости и
        // событие листу ожидания — той же транзакцией, что и вердикт
        await em.delete(SeatOccupancy, { bookingId: updated.id });
        // предоплаченные доли «Скинулись» возвращаются плательщикам
        // той же транзакцией, что и вердикт возврата
        if (updated.isSplit) {
          await em.update(
            BookingShare,
            { bookingId: updated.id, status: 'PAID' },
            { status: 'REFUNDED' },
          );
        }
        await this.enqueueSeatsReleased(em, updated, 'REFUNDED');
      }
      return updated;
    });
    if (!updated) return;

    // вердикт возврата и его события закоммичены — будим Курьера
    this.outboxRelay.poke();
    if (updated.status === 'CANCELLED') {
      // коммит прошёл — гейтвей живой карты перечитает пост-состояние;
      // билеты вернулись — напоминание гасим. REFUND_FAILED-откат сюда
      // не попадает (бронь остаётся CONFIRMED) — письмо продолжает ждать
      this.seatStream.emit({ sessionId: updated.sessionId });
      void this.cancelReminder(updated.id);
    }
    this.logger.log(
      `Возврат ${event.bookingId} → ${event.status} (${event.processedBy})`,
    );
    const { movie, session } = await this.contextOf(updated);
    await this.push(updated, movie, session);
  }

  /**
   * Callback события booking.partial_refunded от Go-воркера: вердикт
   * сдачи части мест (этап 42). Ключ идемпотентности — строка
   * booking_refunds: повторный вердикт по не-PENDING пропускается.
   * Успех худит бронь той же транзакцией: места уходят (QR гаснет),
   * суммы уменьшаются, бонусы/гифт/кэшбэк разворачиваются пропорционально,
   * места возвращаются в продажу с сигналом листу ожидания.
   */
  async handlePartialRefunded(
    event: BookingPartialRefundedEvent,
  ): Promise<void> {
    const applied = await this.dataSource.transaction(async (em) => {
      const refund = await em.findOneByOrFail(BookingRefund, {
        id: event.refundId,
      });
      if (refund.status !== 'PENDING') {
        // ределивери: строка уже отработала другим вердиктом
        this.logger.warn(
          `booking.partial_refunded по сдаче ${event.refundId} в статусе ${refund.status} — пропуск`,
        );
        return null;
      }
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      refund.processedBy = event.processedBy;
      refund.processedAt = new Date(event.processedAt);

      if (event.status !== 'REFUNDED') {
        // «банк» отказал: строка FAILED, бронь цела — сдача повторяется
        refund.status = 'FAILED';
        refund.message = event.message;
        await em.save(BookingRefund, refund);
        return { refund, booking };
      }
      if (booking.status !== 'CONFIRMED') {
        // бронь закрылась, пока сдача летела (успела полная отмена) —
        // вердикту нечего применять: строка честно FAILED
        refund.status = 'FAILED';
        refund.message = 'Бронь уже закрыта — возврат не применён';
        await em.save(BookingRefund, refund);
        this.logger.warn(
          `бронь ${event.bookingId} не в CONFIRMED (${booking.status}) — сдача ${event.refundId} закрыта отказом`,
        );
        return null;
      }

      refund.status = 'REFUNDED';
      refund.message = event.message;
      booking.seats = booking.seats.filter(
        (seat) => !refund.seats.includes(seat),
      );
      booking.totalRub -= refund.amountRub;
      if (refund.bonusBack > 0 && booking.userId) {
        booking.bonusSpent = (booking.bonusSpent ?? 0) - refund.bonusBack;
        await this.insertBonusAccumulating(em, {
          userId: booking.userId,
          bookingId: booking.id,
          kind: 'accrual',
          reason: 'refund',
          amount: refund.bonusBack,
        });
      }
      if (refund.giftBack > 0) {
        booking.giftSpent = (booking.giftSpent ?? 0) - refund.giftBack;
        await this.gifts.reversePartialForBooking(
          em,
          booking.id,
          refund.giftBack,
        );
      }
      if (refund.cashbackBack > 0 && booking.userId) {
        // кэшбэк гасится пропорционально сдаваемым местам, но не в минус:
        // успел потратить — забираем сколько есть (капитализация плана,
        // как у полной отмены)
        const balance = await this.bonusBalance(em, booking.userId);
        const amount = Math.min(refund.cashbackBack, Math.max(balance, 0));
        if (amount > 0) {
          await this.insertBonusAccumulating(em, {
            userId: booking.userId,
            bookingId: booking.id,
            kind: 'spend',
            reason: 'clawback',
            amount,
          });
        }
      }
      await em.save(Booking, booking);
      await em.save(BookingRefund, refund);

      // сданные места снова в продаже: гашение занятости и событие листу
      // ожидания — той же транзакцией, что и вердикт
      await em.delete(SeatOccupancy, {
        bookingId: booking.id,
        seat: In(refund.seats),
      });
      await this.enqueueSeatsReleased(em, booking, 'PARTIAL_REFUND', refund.seats);
      return { refund, booking };
    });
    if (!applied) return;

    // вердикт сдачи и его события закоммичены — будим Курьера
    this.outboxRelay.poke();
    if (applied.refund.status === 'REFUNDED') {
      // коммит прошёл — гейтвей живой карты перечитает пост-состояние
      this.seatStream.emit({ sessionId: applied.booking.sessionId });
    }
    this.logger.log(
      `Сдача ${event.refundId} брони ${event.bookingId} → ${event.status} (${event.processedBy})`,
    );
    const { movie, session } = await this.contextOf(applied.booking);
    await this.push(applied.booking, movie, session);
  }

  /**
   * Callback события booking.transfer_settled от Go-воркера: вердикт
   * переноса на другой сеанс (этап 43). Ключ идемпотентности — строка
   * booking_transfers: повторный вердикт по не-PENDING пропускается.
   * Успех переезжает бронь той же транзакцией: финальная перепроверка
   * занятости (место могли успеть купить), смена сеанса, чек ± дельта
   * по источникам, занятость переключается, места исходного сеанса
   * уходят листу ожидания. QR перечитает бронь при сканировании —
   * отдельного события не нужно.
   */
  async handleTransferSettled(
    event: BookingTransferSettledEvent,
  ): Promise<void> {
    const applied = await this.dataSource.transaction(async (em) => {
      const transfer = await em.findOneByOrFail(BookingTransfer, {
        id: event.transferId,
      });
      if (transfer.status !== 'PENDING') {
        // ределивери: строка уже отработала другим вердиктом
        this.logger.warn(
          `booking.transfer_settled по переносу ${event.transferId} в статусе ${transfer.status} — пропуск`,
        );
        return null;
      }
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      transfer.processedBy = event.processedBy;
      transfer.processedAt = new Date(event.processedAt);

      if (event.status !== 'SETTLED') {
        // «банк» отказал: строка FAILED, бронь на исходном сеансе —
        // перенос повторяется
        transfer.status = 'FAILED';
        transfer.message = event.message;
        await em.save(BookingTransfer, transfer);
        return { transfer, booking };
      }
      if (booking.status !== 'CONFIRMED') {
        // бронь закрылась, пока вердикт летел (успела полная отмена) —
        // вердикту нечего применять: строка честно FAILED
        transfer.status = 'FAILED';
        transfer.message = 'Бронь уже закрыта — перенос не применён';
        await em.save(BookingTransfer, transfer);
        this.logger.warn(
          `бронь ${event.bookingId} не в CONFIRMED (${booking.status}) — перенос ${event.transferId} закрыт отказом`,
        );
        return null;
      }
      // финальный гвард гонки «место заняли между запросом и вердиктом»:
      // предварительная проверка была по живой карте до строки PENDING
      const taken = await em.find(SeatOccupancy, {
        where: { sessionId: transfer.toSessionId, seat: In(transfer.seats) },
      });
      if (taken.length > 0) {
        transfer.status = 'FAILED';
        transfer.message = `Места ${taken
          .map((o) => o.seat)
          .sort(compareSeats)
          .join(', ')} успели занять на целевом сеансе — перенос не применён`;
        await em.save(BookingTransfer, transfer);
        this.logger.warn(
          `места ${transfer.seats.join(', ')} заняты на сеансе ${transfer.toSessionId} — перенос ${event.transferId} закрыт отказом`,
        );
        return { transfer, booking };
      }

      transfer.status = 'SETTLED';
      transfer.message = event.message;

      // места исходного сеанса возвращаются в продажу: событие листу
      // ожидания берёт sessionId из брони — публикуем ДО смены сеанса
      await this.enqueueSeatsReleased(em, booking, 'TRANSFER', transfer.seats);

      // чек пересчитан по прайсу целевого сеанса: доплата садится на
      // «карту», возврат снимается с источников пропорционально плану
      booking.sessionId = transfer.toSessionId;
      booking.seats = transfer.seats;
      booking.totalRub += transfer.payRub - transfer.moneyBackRub;
      if (transfer.bonusBackRub > 0 && booking.userId) {
        booking.bonusSpent = (booking.bonusSpent ?? 0) - transfer.bonusBackRub;
        await this.insertBonusAccumulating(em, {
          userId: booking.userId,
          bookingId: booking.id,
          kind: 'accrual',
          reason: 'transfer',
          amount: transfer.bonusBackRub,
        });
      }
      if (transfer.giftBackRub > 0) {
        booking.giftSpent = (booking.giftSpent ?? 0) - transfer.giftBackRub;
        await this.gifts.reversePartialForBooking(
          em,
          booking.id,
          transfer.giftBackRub,
        );
      }
      await em.save(Booking, booking);
      // строка вердикта — той же транзакцией, что и переезд брони
      // (ран 496: без save бронь уезжала на новый сеанс, а
      // booking_transfers оставалась PENDING — витрина вечно видела
      // «в полёте», гвард transferInProgress навсегда резал новые
      // переносы этой брони). Зеркально handlePartialRefunded
      await em.save(BookingTransfer, transfer);

      // занятость переезжает: старые строки гасим, места занимаем на
      // целевом сеансе — той же транзакцией, что и вердикт
      await em.delete(SeatOccupancy, { bookingId: booking.id });
      await em.insert(
        SeatOccupancy,
        transfer.seats.map((seat) => ({
          sessionId: transfer.toSessionId,
          seat,
          bookingId: booking.id,
        })),
      );
      return { transfer, booking };
    });
    if (!applied) return;

    // вердикт переноса и его события закоммичены — будим Курьера
    this.outboxRelay.poke();
    if (applied.transfer.status === 'SETTLED') {
      // обе живые карты перечитают пост-состояние: исходный сеанс лишился
      // мест, целевой — получил. Письмо о сеансе пересоздаём под новое
      // время: старое гасим, новое планируем (fire-and-forget, как у
      // вердикта оплаты — недоступность reminder не валит перенос)
      this.seatStream.emit({ sessionId: applied.transfer.fromSessionId });
      this.seatStream.emit({ sessionId: applied.booking.sessionId });
      void this.cancelReminder(applied.booking.id);
      if (applied.booking.userId) {
        const { movie, session } = await this.contextOf(applied.booking);
        void this.scheduleReminder(
          applied.booking.userId,
          applied.booking,
          movie,
          session,
        );
      }
    }
    this.logger.log(
      `Перенос ${event.transferId} брони ${event.bookingId} → ${event.status} (${event.processedBy})`,
    );
    const { movie, session } = await this.contextOf(applied.booking);
    await this.push(applied.booking, movie, session);
  }

  /**
   * Callback события booking.reseat_settled от Go-воркера: вердикт
   * пересадки в рамках сеанса (этап 45). Ключ идемпотентности — строка
   * booking_reseats: повторный вердикт по не-PENDING пропускается.
   * Успех переключает места той же транзакцией: финальная перепроверка
   * занятости (место могли успеть купить), состав брони меняется,
   * освобождающиеся места (from без to) уходят листу ожидания,
   * занятость переключается. QR перечитает бронь при сканировании:
   * старые места гаснут с причиной seatReseated (как seatRefunded у
   * сдачи). Письмо «скоро сеанс» пересоздаётся — места в нём новыми
   * должны быть честными.
   */
  async handleReseatSettled(event: BookingReseatSettledEvent): Promise<void> {
    const applied = await this.dataSource.transaction(async (em) => {
      const reseat = await em.findOneByOrFail(BookingReseat, {
        id: event.reseatId,
      });
      if (reseat.status !== 'PENDING') {
        // ределивери: строка уже отработала другим вердиктом
        this.logger.warn(
          `booking.reseat_settled по пересадке ${event.reseatId} в статусе ${reseat.status} — пропуск`,
        );
        return null;
      }
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      reseat.processedBy = event.processedBy;
      reseat.processedAt = new Date(event.processedAt);

      if (event.status !== 'SETTLED') {
        // воркер отказал (контракт симметричен сдаче/переносу): строка
        // FAILED, бронь на прежних местах — пересадка повторяется
        reseat.status = 'FAILED';
        reseat.message = event.message;
        await em.save(BookingReseat, reseat);
        return { reseat, booking };
      }
      if (booking.status !== 'CONFIRMED') {
        // бронь закрылась, пока вердикт летел (успела полная отмена) —
        // вердикту нечего применять: строка честно FAILED
        reseat.status = 'FAILED';
        reseat.message = 'Бронь уже закрыта — пересадка не применена';
        await em.save(BookingReseat, reseat);
        this.logger.warn(
          `бронь ${event.bookingId} не в CONFIRMED (${booking.status}) — пересадка ${event.reseatId} закрыта отказом`,
        );
        return null;
      }
      // финальный гвард гонки «место заняли между запросом и вердиктом»:
      // предварительная проверка была по живой карте до строки PENDING;
      // свои строки исключены — остающиеся места nobody не занимал
      const taken = await em.find(SeatOccupancy, {
        where: {
          sessionId: reseat.sessionId,
          seat: In(reseat.toSeats),
          bookingId: Not(booking.id),
        },
      });
      if (taken.length > 0) {
        reseat.status = 'FAILED';
        reseat.message = `Места ${taken
          .map((o) => o.seat)
          .sort(compareSeats)
          .join(', ')} успели занять — пересадка не применена`;
        await em.save(BookingReseat, reseat);
        this.logger.warn(
          `места ${reseat.toSeats.join(', ')} заняты на сеансе ${reseat.sessionId} — пересадка ${event.reseatId} закрыта отказом`,
        );
        return { reseat, booking };
      }

      reseat.status = 'SETTLED';
      reseat.message = event.message;

      // освобождающиеся места возвращаются в продажу ДО переключения:
      // не все старые, а только from без to — пересекающиеся остаются
      // за бронью и в продажу не уходят
      const released = reseat.fromSeats.filter(
        (seat) => !reseat.toSeats.includes(seat),
      );
      if (released.length > 0) {
        await this.enqueueSeatsReleased(em, booking, 'RESEAT', released);
      }

      booking.seats = reseat.toSeats;
      await em.save(Booking, booking);
      // строка вердикта — той же транзакцией, что и пересадка брони
      // (зеркально handleTransferSettled: без save места менялись бы,
      // а строка вечно жила бы PENDING и резала новые пересадки)
      await em.save(BookingReseat, reseat);

      // занятость переключается: строки брони гасим, новые места
      // занимаем — той же транзакцией, что и вердикт
      await em.delete(SeatOccupancy, { bookingId: booking.id });
      await em.insert(
        SeatOccupancy,
        reseat.toSeats.map((seat) => ({
          sessionId: reseat.sessionId,
          seat,
          bookingId: booking.id,
        })),
      );
      return { reseat, booking };
    });
    if (!applied) return;

    // вердикт пересадки и его события закоммичены — будим Курьера
    this.outboxRelay.poke();
    if (applied.reseat.status === 'SETTLED') {
      // живая карта сеанса перечитает пост-состояние; письмо о сеансе
      // пересоздаём с новыми местами: старое гасим, новое планируем
      // (fire-and-forget — недоступность reminder не валит пересадку)
      this.seatStream.emit({ sessionId: applied.booking.sessionId });
      void this.cancelReminder(applied.booking.id);
      if (applied.booking.userId) {
        const { movie, session } = await this.contextOf(applied.booking);
        void this.scheduleReminder(
          applied.booking.userId,
          applied.booking,
          movie,
          session,
        );
      }
    }
    this.logger.log(
      `Пересадка ${event.reseatId} брони ${event.bookingId} → ${event.status} (${event.processedBy})`,
    );
    const { movie, session } = await this.contextOf(applied.booking);
    await this.push(applied.booking, movie, session);
  }

  /**
   * Callback события booking.extend_settled от Go-воркера: вердикт
   * дополнения брони (этап 47). Ключ идемпотентности — строка
   * booking_extends: повторный вердикт по не-PENDING пропускается.
   *
   * Успех добавляет места той же транзакцией: финальная перепроверка
   * занятости ловит гонку «место купили между запросом и вердиктом» —
   * ЛЮБАЯ строка конфликтна, включая свою (бронь могла пересесть на
   * добавляемое место, пока вердикт летел: uq_session_seat не простил бы
   * дубль). Состав растёт ситом над ЖИВЫМ составом, а не снимком
   * запроса: гварды полёта держат соседние саги, но живой состав дешевле
   * защиты от resurrect'а. Чек += доплата, занятость только добавляется —
   * прежние строки живы, как и прежние QR. Новые места появляются в
   * билетах при перечитывании брони — отдельного события не нужно.
   * Письмо «скоро сеанс» пересоздаётся — места в нём должны быть честными.
   */
  async handleExtendSettled(event: BookingExtendSettledEvent): Promise<void> {
    const applied = await this.dataSource.transaction(async (em) => {
      const extend = await em.findOneByOrFail(BookingExtend, {
        id: event.extendId,
      });
      if (extend.status !== 'PENDING') {
        // ределивери: строка уже отработала другим вердиктом
        this.logger.warn(
          `booking.extend_settled по дополнению ${event.extendId} в статусе ${extend.status} — пропуск`,
        );
        return null;
      }
      const booking = await em.findOneByOrFail(Booking, {
        id: event.bookingId,
      });
      extend.processedBy = event.processedBy;
      extend.processedAt = new Date(event.processedAt);

      if (event.status !== 'SETTLED') {
        // «банк» отказал проводить доплату: строка FAILED, бронь на
        // прежнем составе — дополнение повторяется
        extend.status = 'FAILED';
        extend.message = event.message;
        await em.save(BookingExtend, extend);
        return { extend, booking };
      }
      if (booking.status !== 'CONFIRMED') {
        // бронь закрылась, пока вердикт летел (успела полная отмена) —
        // вердикту нечего применять: строка честно FAILED
        extend.status = 'FAILED';
        extend.message = 'Бронь уже закрыта — дополнение не применено';
        await em.save(BookingExtend, extend);
        this.logger.warn(
          `бронь ${event.bookingId} не в CONFIRMED (${booking.status}) — дополнение ${event.extendId} закрыто отказом`,
        );
        return null;
      }
      // финальный гвард гонки «место заняли между запросом и вердиктом»:
      // предварительная проверка была по живой карте до строки PENDING;
      // исключения своих строк НЕТ — своя строка на addSeats тоже конфликт
      // (пересадка в полёте невозможна по гварду, но паранойя дешевле 500-го)
      const taken = await em.find(SeatOccupancy, {
        where: { sessionId: extend.sessionId, seat: In(extend.addSeats) },
      });
      if (taken.length > 0) {
        extend.status = 'FAILED';
        extend.message = `Места ${taken
          .map((o) => o.seat)
          .sort(compareSeats)
          .join(', ')} успели занять — дополнение не применено`;
        await em.save(BookingExtend, extend);
        this.logger.warn(
          `места ${extend.addSeats.join(', ')} заняты на сеансе ${extend.sessionId} — дополнение ${event.extendId} закрыто отказом`,
        );
        return { extend, booking };
      }

      extend.status = 'SETTLED';
      extend.message = event.message;

      // состав растёт: живой состав + добавляемые места, дубли схлопываются
      booking.seats = [
        ...new Set([...booking.seats, ...extend.addSeats]),
      ].sort(compareSeats);
      booking.totalRub += extend.payRub;
      await em.save(Booking, booking);
      // строка вердикта — той же транзакцией, что и дополнение брони
      // (урок рана 496: без save бронь менялась бы, а строка вечно
      // жила бы PENDING и резала новые дополнения)
      await em.save(BookingExtend, extend);

      // занятость только добавляется: прежние строки живы — их никто
      // не освобождал, дополнение мест не отнимает
      await em.insert(
        SeatOccupancy,
        extend.addSeats.map((seat) => ({
          sessionId: extend.sessionId,
          seat,
          bookingId: booking.id,
        })),
      );
      return { extend, booking };
    });
    if (!applied) return;

    // вердикт дополнения и его события закоммичены — будим Курьера
    this.outboxRelay.poke();
    if (applied.extend.status === 'SETTLED') {
      // живая карта сеанса перечитает пост-состояние; письмо о сеансе
      // пересоздаём с выросшим составом: старое гасим, новое планируем
      // (fire-and-forget — недоступность reminder не валит дополнение)
      this.seatStream.emit({ sessionId: applied.booking.sessionId });
      void this.cancelReminder(applied.booking.id);
      if (applied.booking.userId) {
        const { movie, session } = await this.contextOf(applied.booking);
        void this.scheduleReminder(
          applied.booking.userId,
          applied.booking,
          movie,
          session,
        );
      }
    }
    this.logger.log(
      `Дополнение ${event.extendId} брони ${event.bookingId} → ${event.status} (${event.processedBy})`,
    );
    const { movie, session } = await this.contextOf(applied.booking);
    await this.push(applied.booking, movie, session);
  }

  /**
   * Запланировать «письмо о сеансе» подтверждённой брони: gRPC в
   * reminder-сервис. Fire-and-forget с полным catch — напоминание
   * приятная деталь, а не часть транзакции: недоступность сервиса
   * или краткий сбой не должны валить вердиктный цикл. Прошедший
   * сеанс не планируется вовсе (страховка от гонки «сеанс начался
   * между вердиктом и вызовом»; дубль погасит uq booking_id).
   */
  private async scheduleReminder(
    userId: string,
    booking: Booking,
    movie: Movie,
    session: Session,
  ): Promise<void> {
    try {
      if (session.startsAt.getTime() <= Date.now()) {
        this.logger.log(
          `Сеанс брони ${booking.id} уже начался — напоминание не планируем`,
        );
        return;
      }
      const user = await this.users.findOneByOrFail({ id: userId });
      const res = await this.reminders.schedule({
        bookingId: booking.id,
        userId,
        email: user.email,
        movieId: movie.id,
        movieTitle: movie.title,
        hall: session.hall,
        sessionAt: session.startsAt.toISOString(),
        seats: booking.seats,
      });
      this.logger.log(
        `Напоминание брони ${booking.id} запланировано на ${res.dueAt ?? '—'}`,
      );
    } catch (err) {
      this.logger.warn(
        `Напоминание брони ${booking.id} не запланировано: ${String(err)}`,
      );
    }
  }

  /** Погасить напоминание возвращённой брони; сбой — только warn */
  private async cancelReminder(bookingId: string): Promise<void> {
    try {
      await this.reminders.cancel(bookingId);
    } catch (err) {
      this.logger.warn(
        `Напоминание брони ${bookingId} не погашено: ${String(err)}`,
      );
    }
  }

  /**
   * Разворот бонусов отменённой брони: списанное при оплате возвращается
   * (accrual refund), начисленный кэшбэк гасится (spend clawback) — но
   * не в минус: потраченный кэшбэк гасим сколько есть, остаток прощаем.
   * Реферальные — та же судьба: welcome возвращается вместе с кэшбэком
   * (одной clawback-строкой — уника тройки не даёт два spend одной
   * причины), награду пригласившему гасим его же строкой. Метка
   * referral_rewarded_at остаётся: отменённая первая бронь сжигает
   * реферальную награду, повторного начисления не будет.
   */
  private async reverseBookingBonuses(
    em: EntityManager,
    userId: string,
    bookingId: string,
  ): Promise<void> {
    const rows = await em.query<
      { user_id: string; reason: BonusReason; amount: number }[]
    >(BONUS_BOOKING_ROWS_SQL, [bookingId]);
    const spent = rows.find((r) => r.reason === 'payment')?.amount;
    if (spent) {
      await this.insertBonus(em, {
        userId,
        bookingId,
        kind: 'accrual',
        reason: 'refund',
        amount: spent,
      });
    }
    const cashback = rows.find((r) => r.reason === 'cashback')?.amount ?? 0;
    const welcome =
      rows.find(
        (r) => r.reason === 'referral_welcome' && r.user_id === userId,
      )?.amount ?? 0;
    if (cashback + welcome > 0) {
      // баланс — уже с учётом возврата списанного: если зритель успел
      // потратить кэшбэк, гасим сколько есть
      const balance = await this.bonusBalance(em, userId);
      const amount = Math.min(cashback + welcome, Math.max(balance, 0));
      if (amount > 0) {
        await this.insertBonus(em, {
          userId,
          bookingId,
          kind: 'spend',
          reason: 'clawback',
          amount,
        });
      }
    }
    const referral = rows.find((r) => r.reason === 'referral');
    if (referral) {
      const balance = await this.bonusBalance(em, referral.user_id);
      const amount = Math.min(referral.amount, Math.max(balance, 0));
      if (amount > 0) {
        await this.insertBonus(em, {
          userId: referral.user_id,
          bookingId,
          kind: 'spend',
          reason: 'clawback',
          amount,
        });
      }
    }
  }
}
