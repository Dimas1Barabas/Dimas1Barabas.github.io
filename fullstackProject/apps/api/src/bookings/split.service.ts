import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AuthUser } from '../auth/auth-user';
import { Movie } from '../movies/movie.entity';
import { Session } from '../movies/session.entity';
import { enqueueOutbox } from '../outbox/outbox';
import { OutboxRelayClient } from '../outbox/outbox-relay.client';
import { BookingStream } from './booking-stream';
import { toBookingCreatedEvent } from './booking-events';
import { BookingsService } from './bookings.service';
import { Booking, toBookingDto } from './booking.entity';
import {
  BookingShare,
  BookingShareDto,
  toShareDto,
} from './booking-share.entity';
import {
  CreateSharesDto,
  ShareBookingContextDto,
  SharePreviewDto,
  SplitCreatedDto,
} from './dto/split.dto';
import { TicketDto, toTicketDto } from './ticket.logic';
import {
  ShareDraft,
  SplitPlanError,
  generateShareCode,
  planShares,
  splitProgress,
} from './split.logic';

/** доля не найдена — код-приглашения нет или он умер вместе с бронью */
export class ShareNotFoundError extends Error {
  constructor() {
    super('Доля не найдена');
  }
}

/** новая строка доли до вставки */
interface NewShareRow {
  bookingId: string;
  seats: string[];
  amountRub: number;
  payerName: string;
  code: string;
  status: 'WAITING';
  paidAt: null;
}

/**
 * «Скинулись» (этап 41): раздельная оплата одной брони по местам.
 *
 * Владелец делит PENDING_PAYMENT-бронь на доли (места + имя плательщика,
 * минимум две): каждой доле — код-приглашение, плательщик платит по
 * ссылке без регистрации (код и есть полномочие). Суммы делят чек по
 * цене места, промокоды/бонусы/гифты с долями не смешиваются.
 *
 * Ключевой переход делает LAST-плательщик: «все доли оплачены?» решает
 * один условный UPDATE по броню с подзапросом NOT EXISTS — гонку двух
 * завершающих оплат (и гонку с истечением окна) разрешает БД, выигравший
 * кладёт booking.created в outbox той же транзакцией, воркер про доли
 * не знает вовсе. Реверсы — на стороне вердиктных хуков брони:
 * истёкшее окно разворачивает оплаченные доли (RELEASED, «деньги
 * вернулись»), провал проведения и сага возврата — REFUNDED.
 */
@Injectable()
export class SplitService {
  private readonly logger = new Logger(SplitService.name);

  /** код-генератор — поле для подмены в тестах */
  randomCode: () => string = generateShareCode;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Booking) private readonly bookings: Repository<Booking>,
    @InjectRepository(BookingShare)
    private readonly shares: Repository<BookingShare>,
    @InjectRepository(Movie) private readonly movies: Repository<Movie>,
    @InjectRepository(Session) private readonly sessions: Repository<Session>,
    private readonly stream: BookingStream,
    private readonly relay: OutboxRelayClient,
    /** статистика для SSE-кадра — источник один, сервис брони */
    private readonly bookingsService: BookingsService,
  ) {}

  /**
   * Поделить бронь на доли. Проверки до транзакции читают строку брони,
   * переключение is_split — условный UPDATE по статусу: гонку с оплатой
   * «в одно лицо» и истечением окна решает БД, проигравший получает 409.
   */
  async createShares(
    bookingId: string,
    user: AuthUser,
    dto: CreateSharesDto,
  ): Promise<SplitCreatedDto> {
    const booking = await this.bookings.findOneByOrFail({ id: bookingId });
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
    if (booking.status !== 'PENDING_PAYMENT') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Поделить можно только бронь, ждущую оплаты (сейчас: ${booking.status})`,
        code: 'bookingNotPayable',
        status: booking.status,
      });
    }
    if (booking.isSplit) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Бронь уже разделена на доли',
        code: 'splitExists',
      });
    }

    // план долей — чистая функция: покрытие мест и суммы чека
    let plan: ReturnType<typeof planShares>;
    try {
      plan = planShares(booking.totalRub, booking.seats, dto.shares as ShareDraft[]);
    } catch (err) {
      if (err instanceof SplitPlanError) throw this.planRefusalError(err);
      throw err;
    }

    const rows: NewShareRow[] = plan.map((share) => ({
      bookingId: booking.id,
      seats: share.seats,
      amountRub: share.amountRub,
      payerName: share.payerName,
      code: this.randomCode(),
      status: 'WAITING',
      paidAt: null,
    }));

    const saved = await this.dataSource.transaction(async (em) => {
      // условный UPDATE: бронь всё ещё ждёт оплаты и ещё не делена
      const switched = await em.update(
        Booking,
        { id: booking.id, status: 'PENDING_PAYMENT', isSplit: false },
        { isSplit: true },
      );
      if (!switched.affected) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'Бронь уже разделена или больше не ждёт оплаты',
          code: 'splitExists',
        });
      }
      await em.insert(BookingShare, rows);
      return rows.map((row) => this.hydrate(row));
    });

    booking.isSplit = true;
    this.logger.log(
      `Бронь ${booking.id} разделена на ${saved.length} доли (чек ${booking.totalRub} ₽)`,
    );
    const { movie, session } = await this.contextOf(booking);
    await this.push(booking, movie, session);
    return {
      booking: toBookingDto(booking, movie, session),
      shares: saved.map((s) => toShareDto(s)),
    };
  }

  /** панель долей экрана оплаты: только владелец брони */
  async listShares(bookingId: string, user: AuthUser): Promise<BookingShareDto[]> {
    const booking = await this.bookings.findOneByOrFail({ id: bookingId });
    if (booking.userId && booking.userId !== user.id) {
      throw new ForbiddenException('Это не ваша бронь');
    }
    const shares = await this.shares.find({
      where: { bookingId },
      order: { createdAt: 'ASC' },
    });
    return shares.map(toShareDto);
  }

  /** превью доли по коду-приглашению — страница плательщика /#/split/<код> */
  async previewByCode(code: string): Promise<SharePreviewDto> {
    const share = await this.shares.findOneBy({ code });
    if (!share) throw new ShareNotFoundError();
    return this.previewOf(share);
  }

  /**
   * Оплатить долю по коду-приглашению. Гость проходит: код и есть
   * полномочие. Переключение доли — условный UPDATE по WAITING (двойной
   * клик и ределивери получает 409), переключение брони — условный
   * UPDATE с NOT EXISTS по неоплаченным долям: LAST-плательщик той же
   * транзакцией кладёт booking.created в outbox. Обе гонки решает БД.
   */
  async payShare(code: string): Promise<SharePreviewDto> {
    const share = await this.shares.findOneBy({ code });
    if (!share) throw new ShareNotFoundError();
    const booking = await this.bookings.findOneByOrFail({
      id: share.bookingId,
    });
    if (booking.status !== 'PENDING_PAYMENT') {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Окно оплаты этой брони уже закрыто (сейчас: ${booking.status})`,
        code: 'bookingNotPayable',
        status: booking.status,
      });
    }
    if (share.status !== 'WAITING') {
      throw this.shareClosedError(share);
    }

    let switchedBooking = false;
    const outcome = await this.dataSource.transaction(async (em) => {
      const paid = await em.update(
        BookingShare,
        { code, status: 'WAITING' },
        { status: 'PAID', paidAt: new Date() },
      );
      if (!paid.affected) {
        // гонка: долю закрыл параллельный запрос — транзакция чиста,
        // причину скажет свежая строка (уже оплачена или окно закрылось)
        return null;
      }
      // все доли закрыты? — решает БД одним условным UPDATE: ровно один
      // из параллельных плательщиков выигрывает переключение брони.
      // postgres-драйвер для UPDATE возвращает кортеж [строки, affected]
      const [, switched] = await em.query<[unknown, number]>(
        `UPDATE bookings SET status = 'PENDING'
           WHERE id = $1 AND status = 'PENDING_PAYMENT'
             AND NOT EXISTS (
               SELECT 1 FROM booking_shares
                WHERE booking_id = $1 AND status = 'WAITING'
             )
         RETURNING id`,
        [booking.id],
      );
      switchedBooking = switched > 0;
      if (switchedBooking) {
        // воркеру — привычный конверт booking.created той же транзакцией:
        // оплата последней доли и событие о ней либо оба прошли, либо нет
        const { movie, session } = await this.contextOfTx(em, booking);
        await enqueueOutbox(
          em,
          'booking.created',
          toBookingCreatedEvent(booking, movie, session),
        );
      }
      return { ...share, status: 'PAID' as const, paidAt: new Date() };
    });

    if (!outcome) {
      // перечитываем: победитель гонки уже закрыл долю — честная причина
      const fresh = await this.shares.findOneBy({ code });
      throw this.shareClosedError(fresh ?? share);
    }
    const updated = outcome;

    if (switchedBooking) {
      // событие закоммичено в outbox — будим Курьера, не дожидаясь тика
      this.relay.poke();
      booking.status = 'PENDING';
      this.logger.log(
        `Все доли брони ${booking.id} оплачены — проведение запущено (${booking.totalRub} ₽)`,
      );
    } else {
      this.logger.log(`Доля ${code} брони ${booking.id} оплачена`);
    }
    const { movie, session } = await this.contextOf(booking);
    // SSE-кадр брони: панель долей и страница плательщика перечитают
    // состояние по нему — отдельный канал событиям долей не нужен
    await this.push(booking, movie, session);
    return this.previewOf(updated, booking, movie, session);
  }

  /**
   * Билеты мест доли: подпись та же, что у владельца (бронь + место +
   * сеанс) — плательщик видит свои QR после подтверждения брони.
   */
  async ticketsByCode(code: string): Promise<TicketDto[]> {
    const share = await this.shares.findOneBy({ code });
    if (!share) throw new ShareNotFoundError();
    const booking = await this.bookings.findOneByOrFail({
      id: share.bookingId,
    });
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
    return share.seats.map((seat) => toTicketDto(booking, movie, session, seat));
  }

  /** превью с прогрессом: свежая доля + контекст брони */
  private async previewOf(
    share: BookingShare,
    booking?: Booking,
    movie?: Movie,
    session?: Session,
  ): Promise<SharePreviewDto> {
    const b = booking ?? (await this.bookings.findOneByOrFail({ id: share.bookingId }));
    const ctx =
      movie && session ? { movie, session } : await this.contextOf(b);
    const siblings = await this.shares.find({ where: { bookingId: b.id } });
    const { paid, total } = splitProgress(siblings);
    return {
      code: share.code,
      status: share.status,
      seats: [...share.seats],
      amountRub: share.amountRub,
      payerName: share.payerName,
      paidAt: share.paidAt?.toISOString() ?? null,
      booking: this.bookingContext(b, ctx.movie, ctx.session),
      progress: { paid, total },
    };
  }

  private bookingContext(
    booking: Booking,
    movie: Movie,
    session: Session,
  ): ShareBookingContextDto {
    return {
      id: booking.id,
      status: booking.status,
      movieTitle: movie.title,
      movieHue: movie.hue,
      movieGenreIcon: movie.genreIcon,
      sessionId: booking.sessionId,
      sessionAt: session.startsAt.toISOString(),
      hall: session.hall,
      expiresAt: booking.expiresAt?.toISOString() ?? null,
      totalRub: booking.totalRub,
    };
  }

  /** план долей не собрался — честный 409 с расхождением покрытия */
  private planRefusalError(err: SplitPlanError): ConflictException {
    if (err.reason === 'coverage') {
      const parts: string[] = [];
      if (err.missing.length > 0) parts.push(`не распределены: ${err.missing.join(', ')}`);
      if (err.extra.length > 0) parts.push(`лишние или задвоенные: ${err.extra.join(', ')}`);
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: `Доли должны покрывать места брони ровно один раз (${parts.join('; ')})`,
        code: 'splitSeatsMismatch',
        missing: err.missing,
        extra: err.extra,
      });
    }
    if (err.reason === 'sharesCount') {
      return new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: '«Скинуться» — от двух до восьми долей',
        code: 'splitSharesCount',
      });
    }
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message: 'Имя плательщика — от 2 до 60 символов, доля — хотя бы одно место',
      code: 'splitDraftInvalid',
    });
  }

  private shareClosedError(share: BookingShare): ConflictException {
    const message =
      share.status === 'PAID'
        ? 'Эта доля уже оплачена'
        : 'Окно оплаты этой доли уже закрыто';
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message,
      code: share.status === 'PAID' ? 'shareAlreadyPaid' : 'shareClosed',
      status: share.status,
    });
  }

  /** фильм и сеанс брони — findOneByOrFail не грузит relations */
  private async contextOf(
    booking: Booking,
  ): Promise<{ movie: Movie; session: Session }> {
    const session = await this.sessions.findOneByOrFail({
      id: booking.sessionId,
    });
    const movie = await this.movies.findOneByOrFail({ id: booking.movieId });
    return { movie, session };
  }

  /** то же внутри транзакции последней доли: контекст для outbox-события */
  private async contextOfTx(
    em: EntityManager,
    booking: Booking,
  ): Promise<{ movie: Movie; session: Session }> {
    const session = await em.findOneByOrFail(Session, {
      id: booking.sessionId,
    });
    const movie = await em.findOneByOrFail(Movie, { id: booking.movieId });
    return { movie, session };
  }

  /** SSE-кадр брони: статистику считает сервис брони, источник один */
  private async push(
    booking: Booking,
    movie: Movie,
    session: Session,
  ): Promise<void> {
    this.stream.emit({
      booking: toBookingDto(booking, movie, session),
      stats: await this.bookingsService.stats(),
    });
  }

  /** вставленным строкам — метки времени, как вернула бы БД */
  private hydrate(row: NewShareRow): BookingShare {
    return {
      id: `share-${row.code}`,
      createdAt: new Date(),
      ...row,
    } as BookingShare;
  }
}
