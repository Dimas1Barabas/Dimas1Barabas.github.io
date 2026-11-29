import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthUser } from '../auth/auth-user';
import { Movie } from '../movies/movie.entity';
import { Session } from '../movies/session.entity';
import { OutboxMessage } from '../outbox/outbox-message.entity';
import { OutboxRelayClient } from '../outbox/outbox-relay.client';
import { BookingStream } from './booking-stream';
import { Booking } from './booking.entity';
import { BookingShare } from './booking-share.entity';
import { BookingsService } from './bookings.service';
import { SplitService } from './split.service';

/** бронь, которую делят: три места, ждёт оплаты, владелец user-1 */
function bookingFixture(): Booking {
  return {
    id: 'booking-1',
    movieId: 'movie-1',
    sessionId: 'session-1',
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
    status: 'PENDING_PAYMENT',
    expiresAt: new Date(Date.now() + 60_000),
    message: null,
    processedBy: null,
    processedAt: null,
    createdAt: new Date('2026-11-29T10:00:00Z'),
    updatedAt: new Date('2026-11-29T10:00:00Z'),
  } as Booking;
}

function shareFixture(over: Partial<BookingShare> = {}): BookingShare {
  return {
    id: 'share-1',
    bookingId: 'booking-1',
    seats: ['5-7'],
    amountRub: 400,
    status: 'WAITING',
    payerName: 'Аня',
    code: 'ABC234',
    paidAt: null,
    createdAt: new Date('2026-11-29T10:01:00Z'),
    ...over,
  } as BookingShare;
}

const authUser: AuthUser = {
  id: 'user-1',
  email: 'dmitry@example.com',
  name: 'Дмитрий',
  role: 'user',
};

interface SplitHarness {
  service: SplitService;
  bookingsRepo: { findOneByOrFail: jest.Mock };
  sharesRepo: { findOneBy: jest.Mock; find: jest.Mock };
  moviesRepo: { findOneByOrFail: jest.Mock };
  sessionsRepo: { findOneByOrFail: jest.Mock };
  stream: { emit: jest.Mock };
  relay: { poke: jest.Mock };
  stats: jest.Mock;
  emUpdate: jest.Mock;
  emInsert: jest.Mock;
  emQuery: jest.Mock;
  outboxInsert: jest.Mock;
}

async function buildHarness(): Promise<SplitHarness> {
  const bookingsRepo = { findOneByOrFail: jest.fn(async () => bookingFixture()) };
  const sharesRows: BookingShare[] = [];
  const sharesRepo = {
    findOneBy: jest.fn(async (where: { code?: string }) =>
      where?.code ? (sharesRows.find((s) => s.code === where.code) ?? null) : null,
    ),
    find: jest.fn(async (q?: { where?: { bookingId?: string } }) => {
      const bookingId = q?.where?.bookingId;
      return bookingId
        ? sharesRows.filter((s) => s.bookingId === bookingId)
        : [...sharesRows];
    }),
  };
  const moviesRepo = {
    findOneByOrFail: jest.fn(async (_where: { id: string }) => ({
      id: 'movie-1',
      title: 'Рекурсия',
      hue: 275,
      genreIcon: '🌀',
    })),
  };
  const sessionsRepo = {
    findOneByOrFail: jest.fn(async (_where: { id: string }) => ({
      id: 'session-1',
      hall: 'IMAX',
      startsAt: new Date('2026-12-05T19:00:00Z'),
    })),
  };
  const stream = { emit: jest.fn() };
  const relay = { poke: jest.fn() };
  const stats = jest.fn(async () => ({ PENDING_PAYMENT: 1 }));
  // условный UPDATE честен к фейковым строкам: доля с совпавшим статусом
  // мутируется, остальных — affected 0 (гонка); бронь по умолчанию проходит
  const emUpdate = jest.fn(
    async (entity: unknown, criteria: { code?: string; status?: string }, patch: object) => {
      if (entity === BookingShare && criteria?.code) {
        const row = sharesRows.find(
          (s) =>
            s.code === criteria.code &&
            (!criteria.status || s.status === criteria.status),
        );
        if (!row) return { affected: 0 };
        Object.assign(row, patch);
        return { affected: 1 };
      }
      return { affected: 1 };
    },
  );
  const emInsert = jest.fn(async () => undefined);
  // условный UPDATE переключения брони: [[rows], affected] по лекалу
  // postgres-драйвера (кортеж, не массив строк)
  let switchAffected = 0;
  const emQuery = jest.fn(async (sql: string) => {
    if (/UPDATE bookings SET status/.test(sql)) return [[], switchAffected];
    return [[], 0];
  });
  const outboxInsert = jest.fn(async () => undefined);

  const em = {
    update: emUpdate,
    insert: emInsert,
    query: emQuery,
    findOneByOrFail: (entity: unknown, where: { id: string }) =>
      entity === Session
        ? sessionsRepo.findOneByOrFail(where)
        : moviesRepo.findOneByOrFail(where),
    getRepository: (entity: unknown) => {
      if (entity !== OutboxMessage) {
        throw new Error(`Неожиданный getRepository в тесте: ${String(entity)}`);
      }
      return { insert: outboxInsert };
    },
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      SplitService,
      {
        provide: DataSource,
        useValue: {
          transaction: (cb: (e: typeof em) => unknown) => cb(em),
        },
      },
      { provide: getRepositoryToken(Booking), useValue: bookingsRepo },
      { provide: getRepositoryToken(BookingShare), useValue: sharesRepo },
      { provide: getRepositoryToken(Movie), useValue: moviesRepo },
      { provide: getRepositoryToken(Session), useValue: sessionsRepo },
      { provide: BookingStream, useValue: stream },
      { provide: OutboxRelayClient, useValue: relay },
      { provide: BookingsService, useValue: { stats } },
    ],
  }).compile();

  const harness: SplitHarness = {
    service: moduleRef.get(SplitService),
    bookingsRepo,
    sharesRepo,
    moviesRepo,
    sessionsRepo,
    stream,
    relay,
    stats,
    emUpdate,
    emInsert,
    emQuery,
    outboxInsert,
  };
  // переключение брони и «уже оплаченная доля» управляются извне
  (harness as SplitHarness & { setSwitch: (n: number) => void }).setSwitch = (
    n: number,
  ) => {
    switchAffected = n;
  };
  (harness as SplitHarness & { rows: BookingShare[] }).rows = sharesRows;
  return harness;
}

describe('SplitService.createShares', () => {
  it('делит бронь: is_split условным UPDATE, доли с кодами, SSE-кадр', async () => {
    const h = await buildHarness();
    const codes = ['AAAAAA', 'BBBBBB'];
    h.service.randomCode = () => codes.shift()!;

    const result = await h.service.createShares('booking-1', authUser, {
      shares: [
        { seats: ['5-7'], payerName: 'Аня' },
        { seats: ['5-8', '5-9'], payerName: 'Дмитрий' },
      ],
    } as never);

    expect(result.booking.isSplit).toBe(true);
    expect(result.shares).toHaveLength(2);
    expect(result.shares.map((s) => s.code)).toEqual(['AAAAAA', 'BBBBBB']);
    expect(result.shares.map((s) => s.amountRub)).toEqual([400, 800]);
    // переключение — условный UPDATE: только пока ждёт оплаты и не делена
    expect(h.emUpdate).toHaveBeenCalledWith(
      Booking,
      { id: 'booking-1', status: 'PENDING_PAYMENT', isSplit: false },
      { isSplit: true },
    );
    expect(h.emInsert).toHaveBeenCalledWith(BookingShare, [
      expect.objectContaining({ code: 'AAAAAA', amountRub: 400, status: 'WAITING' }),
      expect.objectContaining({ code: 'BBBBBB', amountRub: 800, status: 'WAITING' }),
    ]);
    expect(h.stream.emit).toHaveBeenCalledTimes(1);
  });

  it('403 чужой брони', async () => {
    const h = await buildHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      userId: 'user-2',
    });
    await expect(
      h.service.createShares('booking-1', authUser, {
        shares: [
          { seats: ['5-7'], payerName: 'Аня' },
          { seats: ['5-8'], payerName: 'Борис' },
        ],
      } as never),
    ).rejects.toThrow(ForbiddenException);
  });

  it('409 bookingNotPayable: бронь не ждёт оплаты', async () => {
    const h = await buildHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      status: 'CONFIRMED',
    });
    await expect(
      h.service.createShares('booking-1', authUser, {
        shares: [
          { seats: ['5-7'], payerName: 'Аня' },
          { seats: ['5-8'], payerName: 'Борис' },
        ],
      } as never),
    ).rejects.toMatchObject({
      response: { code: 'bookingNotPayable', status: 'CONFIRMED' },
    });
  });

  it('409 splitExists: бронь уже разделена', async () => {
    const h = await buildHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      isSplit: true,
    });
    await expect(
      h.service.createShares('booking-1', authUser, {
        shares: [
          { seats: ['5-7'], payerName: 'Аня' },
          { seats: ['5-8'], payerName: 'Борис' },
        ],
      } as never),
    ).rejects.toMatchObject({ response: { code: 'splitExists' } });
  });

  it('409 fraudReview: бронь на ревью антифрода', async () => {
    const h = await buildHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      fraudHold: true,
    });
    await expect(
      h.service.createShares('booking-1', authUser, {
        shares: [
          { seats: ['5-7'], payerName: 'Аня' },
          { seats: ['5-8'], payerName: 'Борис' },
        ],
      } as never),
    ).rejects.toMatchObject({ response: { code: 'fraudReview' } });
  });

  it('409 splitSeatsMismatch: доли не покрыли место брони', async () => {
    const h = await buildHarness();
    await expect(
      h.service.createShares('booking-1', authUser, {
        shares: [
          { seats: ['5-7'], payerName: 'Аня' },
          { seats: ['5-8'], payerName: 'Борис' },
        ],
      } as never),
    ).rejects.toMatchObject({
      response: { code: 'splitSeatsMismatch', missing: ['5-9'] },
    });
  });

  it('409 гонки: бронь ушла из PENDING_PAYMENT между чтением и записью', async () => {
    const h = await buildHarness();
    h.emUpdate.mockResolvedValue({ affected: 0 });
    await expect(
      h.service.createShares('booking-1', authUser, {
        shares: [
          { seats: ['5-7'], payerName: 'Аня' },
          { seats: ['5-8', '5-9'], payerName: 'Дмитрий' },
        ],
      } as never),
    ).rejects.toMatchObject({ response: { code: 'splitExists' } });
  });
});

describe('SplitService.payShare', () => {
  function harnessWithShares(
    shares: BookingShare[],
    booking: Booking = bookingFixture(),
  ) {
    const build = buildHarness().then((h) => {
      (h as SplitHarness & { rows: BookingShare[] }).rows.push(...shares);
      h.bookingsRepo.findOneByOrFail.mockResolvedValue(booking);
      return h;
    });
    return build;
  }

  it('первая доля: WAITING → PAID, бронь ещё не переключается', async () => {
    const h = await harnessWithShares([
      shareFixture({ code: 'AAAAAA' }),
      shareFixture({ id: 'share-2', code: 'BBBBBB', seats: ['5-8', '5-9'], amountRub: 800, payerName: 'Дмитрий' }),
    ]);

    const preview = await h.service.payShare('AAAAAA');

    expect(preview.status).toBe('PAID');
    expect(preview.progress).toEqual({ paid: 1, total: 2 });
    expect(h.emUpdate).toHaveBeenCalledWith(
      BookingShare,
      { code: 'AAAAAA', status: 'WAITING' },
      expect.objectContaining({ status: 'PAID' }),
    );
    expect(h.outboxInsert).not.toHaveBeenCalled();
    expect(h.relay.poke).not.toHaveBeenCalled();
    expect(h.stream.emit).toHaveBeenCalledTimes(1);
  });

  it('последняя доля: бронь в PENDING + booking.created в outbox + будильник Курьеру', async () => {
    const h = await harnessWithShares([
      shareFixture({ code: 'AAAAAA', status: 'PAID', paidAt: new Date() }),
      shareFixture({ id: 'share-2', code: 'BBBBBB', seats: ['5-8', '5-9'], amountRub: 800, payerName: 'Дмитрий' }),
    ]);
    (h as SplitHarness & { setSwitch: (n: number) => void }).setSwitch(1);

    const preview = await h.service.payShare('BBBBBB');

    expect(preview.status).toBe('PAID');
    expect(preview.progress).toEqual({ paid: 2, total: 2 });
    expect(preview.booking.status).toBe('PENDING');
    expect(h.outboxInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        routingKey: 'booking.created',
      }),
    );
    expect(h.relay.poke).toHaveBeenCalledTimes(1);
  });

  it('404 незнакомого кода', async () => {
    const h = await buildHarness();
    await expect(h.service.payShare('NOPE99')).rejects.toMatchObject({
      message: 'Доля не найдена',
    });
  });

  it('409 shareAlreadyPaid: доля уже закрыта', async () => {
    const h = await harnessWithShares([
      shareFixture({ status: 'PAID', paidAt: new Date() }),
    ]);
    await expect(h.service.payShare('ABC234')).rejects.toMatchObject({
      response: { code: 'shareAlreadyPaid' },
    });
  });

  it('409 bookingNotPayable: окно брони истекло', async () => {
    const h = await harnessWithShares(
      [shareFixture()],
      { ...bookingFixture(), status: 'EXPIRED' },
    );
    await expect(h.service.payShare('ABC234')).rejects.toMatchObject({
      response: { code: 'bookingNotPayable', status: 'EXPIRED' },
    });
  });

  it('409 гонки: долю закрыл параллельный запрос в момент оплаты', async () => {
    const h = await harnessWithShares([shareFixture()]);
    // до транзакции доля ещё WAITING, условный UPDATE проигрывает,
    // перечитывание видит победителя гонки
    h.sharesRepo.findOneBy
      .mockResolvedValueOnce(shareFixture())
      .mockResolvedValueOnce(shareFixture({ status: 'PAID', paidAt: new Date() }));
    h.emUpdate.mockResolvedValue({ affected: 0 });
    await expect(h.service.payShare('ABC234')).rejects.toMatchObject({
      response: { code: 'shareAlreadyPaid' },
    });
  });
});

describe('SplitService.listShares / previewByCode / ticketsByCode', () => {
  it('список долей — только владельцу', async () => {
    const h = await buildHarness();
    (h as SplitHarness & { rows: BookingShare[] }).rows.push(
      shareFixture({ code: 'AAAAAA', status: 'PAID', paidAt: new Date() }),
      shareFixture({ id: 'share-2', code: 'BBBBBB', seats: ['5-8', '5-9'], amountRub: 800 }),
    );

    const list = await h.service.listShares('booking-1', authUser);
    expect(list).toHaveLength(2);
    expect(list.map((s) => s.status)).toEqual(['PAID', 'WAITING']);

    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      userId: 'user-2',
    });
    await expect(
      h.service.listShares('booking-1', authUser),
    ).rejects.toThrow(ForbiddenException);
  });

  it('превью по коду: контекст брони и прогресс', async () => {
    const h = await buildHarness();
    (h as SplitHarness & { rows: BookingShare[] }).rows.push(
      shareFixture(),
      shareFixture({ id: 'share-2', code: 'BBBBBB', seats: ['5-8', '5-9'], amountRub: 800, status: 'PAID', paidAt: new Date(), payerName: 'Дмитрий' }),
    );

    const preview = await h.service.previewByCode('ABC234');
    expect(preview.payerName).toBe('Аня');
    expect(preview.amountRub).toBe(400);
    expect(preview.booking.movieTitle).toBe('Рекурсия');
    expect(preview.booking.hall).toBe('IMAX');
    expect(preview.progress).toEqual({ paid: 1, total: 2 });
  });

  it('билеты мест доли — по CONFIRMED, по билету на место', async () => {
    const h = await buildHarness();
    (h as SplitHarness & { rows: BookingShare[] }).rows.push(
      shareFixture({ seats: ['5-8', '5-9'] }),
    );
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      status: 'CONFIRMED',
    });

    const tickets = await h.service.ticketsByCode('ABC234');
    expect(tickets).toHaveLength(2);
    expect(tickets.map((t) => t.seat)).toEqual(['5-8', '5-9']);
  });

  it('409 bookingNotConfirmed до вердикта, 404 незнакомого кода', async () => {
    const h = await buildHarness();
    (h as SplitHarness & { rows: BookingShare[] }).rows.push(shareFixture());
    await expect(h.service.ticketsByCode('ABC234')).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(h.service.ticketsByCode('NOPE99')).rejects.toMatchObject({
      message: 'Доля не найдена',
    });
  });
});
