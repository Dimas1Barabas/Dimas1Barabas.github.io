/**
 * Перенос на другой сеанс (этап 43): юнит-спеки запроса переноса —
 * окно правил, дельта цены через Тарификатор, гварды полёта — и
 * вердиктной стороны (booking.transfer_settled, шаг 5).
 */
import { ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import {
  authUser,
  bookingFixture,
  buildBookingsHarness,
  movieFixture,
  sessionFixture,
  type BookingsHarness,
} from './bookings.service.harness';
import type { Session } from '../movies/session.entity';
import type { Booking } from './booking.entity';
import { BookingTransfer } from './booking-transfer.entity';
import { SeatOccupancy } from './seat-occupancy.entity';

describe('BookingsService — перенос на другой сеанс (запрос)', () => {
  let h: BookingsHarness;

  /** исходный сеанс через 3 часа, целевой — завтра (окно открыто) */
  const fromAt = new Date(Date.now() + 3 * 3600_000);
  const toAt = new Date(Date.now() + 27 * 3600_000);
  const fromSession: Session = {
    ...sessionFixture,
    id: 'session-from',
    startsAt: fromAt,
  };
  const toSession: Session = {
    ...sessionFixture,
    id: 'session-to',
    hall: 'Люкс',
    startsAt: toAt,
  };

  /** CONFIRMED-бронь на два места: чек 600 = 500 карта + 100 бонусов */
  const confirmedBooking = () => ({
    ...bookingFixture(),
    sessionId: fromSession.id,
    status: 'CONFIRMED' as const,
    seats: ['5-8', '5-7'],
    totalRub: 500,
    bonusSpent: 100,
    processedBy: 'go-worker-1',
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
    // репозиторий сеансов различает исходный и целевой по id
    h.sessionsRepo.findOneByOrFail.mockImplementation(
      async ({ id }: { id: string }) =>
        id === toSession.id ? toSession : fromSession,
    );
  });

  it('доплата: строка PENDING с планом и событием booking.transfer_requested', async () => {
    // Тарификатор по умолчанию — базовая цена 400: новый чек 800, дельта +200
    const dto = await h.service.transferSession(
      'booking-1',
      authUser,
      toSession.id,
    );

    expect(dto.status).toBe('PENDING');
    expect(dto.bookingId).toBe('booking-1');
    expect(dto.fromSessionId).toBe(fromSession.id);
    expect(dto.toSessionId).toBe(toSession.id);
    expect(dto.seats).toEqual(['5-7', '5-8']); // нормализованы по залу
    expect(dto.newTotalRub).toBe(800);
    expect(dto.deltaRub).toBe(200);
    expect(dto.payRub).toBe(200);
    expect(dto.moneyBackRub).toBe(0);

    // строка переноса записана с тем же планом (вставка — из транзакции)
    const insertCall = h.emInsert.mock.calls.find(
      ([entity]) => entity === BookingTransfer,
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toMatchObject({
      bookingId: 'booking-1',
      fromSessionId: fromSession.id,
      toSessionId: toSession.id,
      deltaRub: 200,
      payRub: 200,
    });

    // событие воркеру — из outbox той же транзакции
    expect(h.outboxInsert).toHaveBeenCalledTimes(1);
    const { routingKey, payload } = h.outboxInsert.mock.calls[0][0];
    expect(routingKey).toBe('booking.transfer_requested');
    expect(payload.transferId).toBe(dto.id);
    expect(payload.bookingId).toBe('booking-1');
    expect(payload.seats).toEqual(['5-7', '5-8']);
    expect(payload.payRub).toBe(200);
    expect(payload.movieTitle).toBe(movieFixture.title);
    expect(payload.toHall).toBe('Люкс');
    expect(payload.toSessionAt).toBe(toAt.toISOString());
    // событие закоммичено — Курьер разбужен
    expect(h.outboxPoke).toHaveBeenCalled();
  });

  it('подешевение: возврат раскладывается по источникам чека (floor)', async () => {
    // цена целевого 200: новый чек 400, дельта −200 →
    // карта floor(200×500/600)=166, бонусы floor(200×100/600)=33
    h.pricing.quote.mockResolvedValue({
      priceRub: 200,
      basePriceRub: 400,
      factors: [],
      occupied: 0,
      capacity: 80,
    });
    const dto = await h.service.transferSession(
      'booking-1',
      authUser,
      toSession.id,
    );
    expect(dto.deltaRub).toBe(-200);
    expect(dto.payRub).toBe(0);
    expect(dto.moneyBackRub).toBe(166);
    expect(dto.bonusBackRub).toBe(33);
    expect(dto.giftBackRub).toBe(0);
    const { payload } = h.outboxInsert.mock.calls[0][0];
    expect(payload.moneyBackRub).toBe(166);
    expect(payload.bonusBackRub).toBe(33);
  });

  it('цена спрашивается с уровнем «Киномана» владельца', async () => {
    h.loyalty.tierIndexOfUser.mockResolvedValue(2);
    await h.service.transferSession('booking-1', authUser, toSession.id);
    expect(h.pricing.quote).toHaveBeenCalledWith(
      expect.objectContaining({ loyaltyTier: 2, sessionId: toSession.id }),
    );
  });

  it('чужая бронь — 403', async () => {
    await expect(
      h.service.transferSession('booking-1', { ...authUser, id: 'user-2' }, toSession.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      status: 'PENDING_PAYMENT',
    });
    await expect(
      h.service.transferSession('booking-1', authUser, toSession.id),
    ).rejects.toMatchObject({ response: { code: 'bookingNotConfirmed' } });
  });

  it('разделённая бронь — 409 splitBooking', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      isSplit: true,
    });
    await expect(
      h.service.transferSession('booking-1', authUser, toSession.id),
    ).rejects.toMatchObject({ response: { code: 'splitBooking' } });
  });

  it('тот же сеанс — 400 sameSession', async () => {
    await expect(
      h.service.transferSession('booking-1', authUser, fromSession.id),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('другой фильм — 400 differentMovie', async () => {
    h.sessionsRepo.findOneByOrFail.mockImplementation(
      async ({ id }: { id: string }) =>
        id === toSession.id
          ? { ...toSession, movieId: 'movie-2' }
          : fromSession,
    );
    const err = await h.service
      .transferSession('booking-1', authUser, toSession.id)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.response.code).toBe('differentMovie');
  });

  it('окно закрыто: до исходного сеанса меньше 2 часов — 409 windowClosed', async () => {
    const soon: Session = {
      ...fromSession,
      startsAt: new Date(Date.now() + 90 * 60_000), // 1,5 часа
    };
    h.sessionsRepo.findOneByOrFail.mockImplementation(
      async ({ id }: { id: string }) =>
        id === toSession.id ? toSession : soon,
    );
    await expect(
      h.service.transferSession('booking-1', authUser, toSession.id),
    ).rejects.toMatchObject({ response: { code: 'windowClosed' } });
  });

  it('целевой сеанс уже начался — 409 targetInPast', async () => {
    h.sessionsRepo.findOneByOrFail.mockImplementation(
      async ({ id }: { id: string }) =>
        id === toSession.id
          ? { ...toSession, startsAt: new Date(Date.now() - 3600_000) }
          : fromSession,
    );
    await expect(
      h.service.transferSession('booking-1', authUser, toSession.id),
    ).rejects.toMatchObject({ response: { code: 'targetInPast' } });
  });

  it('места заняты на целевом сеансе — 409 seatsTaken со списком', async () => {
    h.occupancyRepo.find.mockResolvedValue([
      { sessionId: toSession.id, seat: '5-8', bookingId: 'booking-9' },
      { sessionId: toSession.id, seat: '5-7', bookingId: 'booking-9' },
    ]);
    const err = await h.service
      .transferSession('booking-1', authUser, toSession.id)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('seatsTaken');
    expect(err.response.seats).toEqual(['5-7', '5-8']);
    // сага не стартовала: ни строки, ни события
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === BookingTransfer),
    ).toBe(false);
    expect(h.outboxInsert).not.toHaveBeenCalled();
  });

  it('сдача в полёте — 409 refundInProgress', async () => {
    h.refundRows.push({
      id: 'refund-pending',
      bookingId: 'booking-1',
      seats: ['5-7'],
      amountRub: 250,
      bonusBack: 50,
      giftBack: 0,
      cashbackBack: 0,
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date(),
    });
    await expect(
      h.service.transferSession('booking-1', authUser, toSession.id),
    ).rejects.toMatchObject({ response: { code: 'refundInProgress' } });
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === BookingTransfer),
    ).toBe(false);
  });

  it('перенос в полёте — 409 transferInProgress', async () => {
    h.transferRows.push({
      id: 'transfer-pending',
      bookingId: 'booking-1',
      fromSessionId: fromSession.id,
      toSessionId: 'session-other',
      seats: ['5-7', '5-8'],
      newTotalRub: 800,
      deltaRub: 200,
      payRub: 200,
      moneyBackRub: 0,
      bonusBackRub: 0,
      giftBackRub: 0,
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date(),
    });
    await expect(
      h.service.transferSession('booking-1', authUser, toSession.id),
    ).rejects.toMatchObject({ response: { code: 'transferInProgress' } });
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === BookingTransfer),
    ).toBe(false);
  });

  it('история переносов: только владелец, свежие сверху', async () => {
    h.transferRows.push(
      {
        id: 'transfer-1',
        bookingId: 'booking-1',
        fromSessionId: 'session-a',
        toSessionId: fromSession.id,
        seats: ['5-7', '5-8'],
        newTotalRub: 600,
        deltaRub: 0,
        payRub: 0,
        moneyBackRub: 0,
        bonusBackRub: 0,
        giftBackRub: 0,
        status: 'SETTLED',
        message: 'Перенос выполнен.',
        processedBy: 'go-worker-1',
        processedAt: new Date('2026-12-02T13:00:00Z'),
        createdAt: new Date('2026-12-02T12:50:00Z'),
      },
      {
        id: 'transfer-2',
        bookingId: 'booking-2',
        fromSessionId: 'session-b',
        toSessionId: 'session-c',
        seats: ['1-1'],
        newTotalRub: 300,
        deltaRub: -100,
        payRub: 0,
        moneyBackRub: 100,
        bonusBackRub: 0,
        giftBackRub: 0,
        status: 'FAILED',
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date('2026-12-02T12:40:00Z'),
      },
    );
    const rows = await h.service.transferHistory('booking-1', authUser);
    expect(rows.map((r) => r.id)).toEqual(['transfer-1']);

    await expect(
      h.service.transferHistory('booking-1', { ...authUser, id: 'user-2' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('BookingsService — перенос на другой сеанс (вердикт)', () => {
  let h: BookingsHarness;

  const fromAt = new Date(Date.now() + 3 * 3600_000);
  const toAt = new Date(Date.now() + 27 * 3600_000);
  const fromSession: Session = {
    ...sessionFixture,
    id: 'session-from',
    startsAt: fromAt,
  };
  const toSession: Session = {
    ...sessionFixture,
    id: 'session-to',
    hall: 'Люкс',
    startsAt: toAt,
  };

  /** строка переноса в полёте: доплата 200 (новый чек 800, старый 600) */
  const pendingTransfer = () => ({
    id: 'transfer-1',
    bookingId: 'booking-1',
    fromSessionId: fromSession.id,
    toSessionId: toSession.id,
    seats: ['5-7', '5-8'],
    newTotalRub: 800,
    deltaRub: 200,
    payRub: 200,
    moneyBackRub: 0,
    bonusBackRub: 0,
    giftBackRub: 0,
    status: 'PENDING' as const,
    message: null,
    processedBy: null,
    processedAt: null,
    createdAt: new Date(),
  });

  /** CONFIRMED-бронь: чек 600 = 500 карта + 100 бонусов */
  const confirmedBooking = () => ({
    ...bookingFixture(),
    sessionId: fromSession.id,
    status: 'CONFIRMED' as const,
    seats: ['5-8', '5-7'],
    totalRub: 500,
    bonusSpent: 100,
    processedBy: 'go-worker-1',
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
    h.sessionsRepo.findOneByOrFail.mockImplementation(
      async ({ id }: { id: string }) =>
        id === toSession.id ? toSession : fromSession,
    );
    h.transferRows.push(pendingTransfer());
  });

  const verdict = (status: 'SETTLED' | 'FAILED', message?: string) =>
    h.service.handleTransferSettled({
      bookingId: 'booking-1',
      transferId: 'transfer-1',
      status,
      message:
        message ??
        (status === 'SETTLED'
          ? 'Доплата 200 ₽ прошла. Места переносятся.'
          : 'Банк отклонил доплату (код 42).'),
      processedBy: 'go-worker-1',
      processedAt: '2026-12-04T13:00:00Z',
    });

  it('SETTLED: бронь переезжает, доплата садится на карту, обе карты перечитаны', async () => {
    await verdict('SETTLED');

    const transfer = h.transferRows[0];
    expect(transfer.status).toBe('SETTLED');
    expect(transfer.message).toContain('200 ₽');
    expect(transfer.processedBy).toBe('go-worker-1');

    // бронь: сеанс сменился, чек вырос на доплату, бонусы при доплате целы
    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.sessionId).toBe(toSession.id);
    expect(saved.seats).toEqual(['5-7', '5-8']);
    expect(saved.totalRub).toBe(700); // 500 + 200
    expect(saved.bonusSpent).toBe(100);

    // занятость переехала: старые строки погашены, места заняты на новом
    expect(h.occupancyRepo.delete).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: 'booking-1' }),
    );
    const insertCall = h.emInsert.mock.calls.find(
      ([entity]) => entity === SeatOccupancy,
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toEqual([
      { sessionId: toSession.id, seat: '5-7', bookingId: 'booking-1' },
      { sessionId: toSession.id, seat: '5-8', bookingId: 'booking-1' },
    ]);

    // места исходного сеанса ушли листу ожидания — событие взяло sessionId
    // брони ДО смены сеанса
    const released = h.outboxInsert.mock.calls
      .map((c) => c[0])
      .find(
        (x: { routingKey: string }) => x.routingKey === 'waitlist.seat.released',
      );
    expect(released).toBeDefined();
    expect(released.payload.sessionId).toBe(fromSession.id);
    expect(released.payload.seats).toEqual(['5-7', '5-8']);
    expect(released.payload.reason).toBe('TRANSFER');

    // обе живые карты перечитают пост-состояние, Курьер разбужен
    expect(h.seatStream.emit).toHaveBeenCalledWith({
      sessionId: fromSession.id,
    });
    expect(h.seatStream.emit).toHaveBeenCalledWith({
      sessionId: toSession.id,
    });
    expect(h.outboxPoke).toHaveBeenCalled();
    expect(h.stream.emit).toHaveBeenCalled(); // SSE-кадр брони

    // письмо о сеансе пересоздаётся: старое погашено, новое под новое время
    expect(h.reminders.cancel).toHaveBeenCalledWith('booking-1');
    await new Promise((r) => setTimeout(r, 0)); // schedule — fire-and-forget
    expect(h.reminders.schedule).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: 'booking-1', hall: 'Люкс' }),
    );
  });

  it('SETTLED с подешевением: возвраты снимаются с источников, ledger пополняется', async () => {
    Object.assign(h.transferRows[0], {
      deltaRub: -200,
      payRub: 0,
      moneyBackRub: 166,
      bonusBackRub: 33,
    });
    await verdict('SETTLED');

    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.sessionId).toBe(toSession.id);
    expect(saved.totalRub).toBe(334); // 500 − 166
    expect(saved.bonusSpent).toBe(67); // 100 − 33

    // возврат бонусов — накопительная accrual-строка причины transfer
    const bonusRow = h.bonusRows.find(
      (r) => r.reason === 'transfer' && r.bookingId === 'booking-1',
    );
    expect(bonusRow).toMatchObject({ kind: 'accrual', amount: 33 });
  });

  it('SETTLED с гифтом: сертификат разворачивается частично', async () => {
    Object.assign(h.transferRows[0], {
      deltaRub: -200,
      payRub: 0,
      moneyBackRub: 166,
      giftBackRub: 34,
    });
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      bonusSpent: null,
      giftSpent: 80,
    });
    await verdict('SETTLED');

    expect(h.gifts.reversePartialForBooking).toHaveBeenCalledWith(
      expect.anything(),
      'booking-1',
      34,
    );
    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.giftSpent).toBe(46); // 80 − 34
  });

  it('FAILED: «банк» отказал — строка закрыта отказом, бронь нетронута', async () => {
    await verdict('FAILED');

    expect(h.transferRows[0].status).toBe('FAILED');
    expect(h.transferRows[0].message).toContain('код 42');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(h.occupancyRepo.delete).not.toHaveBeenCalled();
    expect(h.outboxInsert).not.toHaveBeenCalled();
    expect(h.seatStream.emit).not.toHaveBeenCalled();
    expect(h.reminders.cancel).not.toHaveBeenCalled();
  });

  it('ределивери: вердикт по не-PENDING пропускается целиком', async () => {
    h.transferRows[0].status = 'SETTLED';
    h.transferRows[0].message = 'Раньше прошёл.';
    await verdict('FAILED');

    expect(h.transferRows[0].status).toBe('SETTLED');
    expect(h.transferRows[0].message).toBe('Раньше прошёл.');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
  });

  it('бронь закрылась, пока вердикт летел — перенос честно FAILED', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      status: 'CANCELLED',
    });
    await verdict('SETTLED');

    expect(h.transferRows[0].status).toBe('FAILED');
    expect(h.transferRows[0].message).toContain('Бронь уже закрыта');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(h.outboxInsert).not.toHaveBeenCalled();
  });

  it('место успели занять на целевом сеансе — отказ со списком мест', async () => {
    h.occupancyRepo.find.mockResolvedValue([
      { sessionId: toSession.id, seat: '5-8', bookingId: 'booking-9' },
    ]);
    await verdict('SETTLED');

    expect(h.transferRows[0].status).toBe('FAILED');
    expect(h.transferRows[0].message).toContain('5-8');
    expect(h.transferRows[0].message).toContain('успели занять');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(h.outboxInsert).not.toHaveBeenCalled();
    expect(h.occupancyRepo.delete).not.toHaveBeenCalled();
  });
});
