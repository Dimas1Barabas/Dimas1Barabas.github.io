/**
 * Пересадка в рамках сеанса (этап 45): юнит-спеки запроса — состав мест,
 * окно правил, гварды полёта. Вердиктная сторона — в этом же файле,
 * шагом применения саги (следующий коммит серии).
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
import { BookingReseat } from './booking-reseat.entity';

describe('BookingsService — пересадка в рамках сеанса (запрос)', () => {
  let h: BookingsHarness;

  /** сеанс брони через 3 часа — окно пересадки (2 ч) открыто */
  const session: Session = {
    ...sessionFixture,
    id: 'session-1',
    startsAt: new Date(Date.now() + 3 * 3600_000),
  };

  /** CONFIRMED-бронь на два места: чек не важен — пересадка безденежна */
  const confirmedBooking = () => ({
    ...bookingFixture(),
    sessionId: session.id,
    status: 'CONFIRMED' as const,
    seats: ['5-8', '5-7'],
    processedBy: 'go-worker-1',
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
    h.sessionsRepo.findOneByOrFail.mockResolvedValue(session);
  });

  it('строка PENDING с планом и событием booking.reseat_requested', async () => {
    const dto = await h.service.reseatSeats('booking-1', authUser, [
      '6-2', '6-1',
    ]);

    expect(dto.status).toBe('PENDING');
    expect(dto.bookingId).toBe('booking-1');
    expect(dto.sessionId).toBe(session.id);
    expect(dto.fromSeats).toEqual(['5-7', '5-8']); // нормализованы по залу
    expect(dto.toSeats).toEqual(['6-1', '6-2']);
    expect(dto.message).toBeNull();

    // строка пересадки записана с тем же планом (вставка — из транзакции)
    const insertCall = h.emInsert.mock.calls.find(
      ([entity]) => entity === BookingReseat,
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toMatchObject({
      bookingId: 'booking-1',
      sessionId: session.id,
      fromSeats: ['5-7', '5-8'],
      toSeats: ['6-1', '6-2'],
      status: 'PENDING',
    });

    // событие воркеру — из outbox той же транзакции; денег в нём нет
    expect(h.outboxInsert).toHaveBeenCalledTimes(1);
    const { routingKey, payload } = h.outboxInsert.mock.calls[0][0];
    expect(routingKey).toBe('booking.reseat_requested');
    expect(payload.reseatId).toBe(dto.id);
    expect(payload.bookingId).toBe('booking-1');
    expect(payload.fromSeats).toEqual(['5-7', '5-8']);
    expect(payload.toSeats).toEqual(['6-1', '6-2']);
    expect(payload.movieTitle).toBe(movieFixture.title);
    expect(payload.hall).toBe(session.hall);
    expect(payload.sessionAt).toBe(session.startsAt.toISOString());
    // событие закоммичено — Курьер разбужен
    expect(h.outboxPoke).toHaveBeenCalled();
  });

  it('частичное пересечение: свои места остаются в новом составе', async () => {
    // 5-7 остаётся, 5-8 меняется на 6-1
    const dto = await h.service.reseatSeats('booking-1', authUser, [
      '5-7', '6-1',
    ]);
    expect(dto.fromSeats).toEqual(['5-7', '5-8']);
    expect(dto.toSeats).toEqual(['5-7', '6-1']);
    // предварительная проверка занятости исключает свою броню — место 5-7
    // не считается занятым (occupancy-мок по умолчанию пуст)
    expect(h.occupancyRepo.find).toHaveBeenCalled();
  });

  it('чужая бронь — 403', async () => {
    await expect(
      h.service.reseatSeats('booking-1', { ...authUser, id: 'user-2' }, ['6-1', '6-2']),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      status: 'PENDING_PAYMENT',
    });
    await expect(
      h.service.reseatSeats('booking-1', authUser, ['6-1', '6-2']),
    ).rejects.toMatchObject({ response: { code: 'bookingNotConfirmed' } });
  });

  it('разделённая бронь — 409 splitBooking', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      isSplit: true,
    });
    await expect(
      h.service.reseatSeats('booking-1', authUser, ['6-1', '6-2']),
    ).rejects.toMatchObject({ response: { code: 'splitBooking' } });
  });

  it('тот же набор мест — 400 sameSeats', async () => {
    const err = await h.service
      .reseatSeats('booking-1', authUser, ['5-8', '5-7'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.response.code).toBe('sameSeats');
  });

  it('другое число мест — 400 badSeatCount', async () => {
    for (const seats of [['6-1'], ['6-1', '6-2', '6-3']]) {
      const err = await h.service
        .reseatSeats('booking-1', authUser, seats)
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.response.code).toBe('badSeatCount');
    }
  });

  it('несуществующие места — 400 invalidSeats со списком', async () => {
    const err = await h.service
      .reseatSeats('booking-1', authUser, ['6-1', '9-1'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.response.code).toBe('invalidSeats');
    expect(err.response.seats).toEqual(['9-1']);
  });

  it('окно закрыто: до сеанса меньше 2 часов — 409 windowClosed', async () => {
    h.sessionsRepo.findOneByOrFail.mockResolvedValue({
      ...session,
      startsAt: new Date(Date.now() + 90 * 60_000), // 1,5 часа
    });
    await expect(
      h.service.reseatSeats('booking-1', authUser, ['6-1', '6-2']),
    ).rejects.toMatchObject({ response: { code: 'windowClosed' } });
  });

  it('места заняты чужой бронью — 409 seatsTaken со списком, сага не стартовала', async () => {
    h.occupancyRepo.find.mockResolvedValue([
      { sessionId: session.id, seat: '6-2', bookingId: 'booking-9' },
    ]);
    const err = await h.service
      .reseatSeats('booking-1', authUser, ['6-1', '6-2'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('seatsTaken');
    expect(err.response.seats).toEqual(['6-2']);
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === BookingReseat),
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
      h.service.reseatSeats('booking-1', authUser, ['6-1', '6-2']),
    ).rejects.toMatchObject({ response: { code: 'refundInProgress' } });
  });

  it('перенос в полёте — 409 transferInProgress', async () => {
    h.transferRows.push({
      id: 'transfer-pending',
      bookingId: 'booking-1',
      fromSessionId: session.id,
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
      h.service.reseatSeats('booking-1', authUser, ['6-1', '6-2']),
    ).rejects.toMatchObject({ response: { code: 'transferInProgress' } });
  });

  it('пересадка в полёте — 409 reseatInProgress', async () => {
    h.reseatRows.push({
      id: 'reseat-pending',
      bookingId: 'booking-1',
      sessionId: session.id,
      fromSeats: ['5-7', '5-8'],
      toSeats: ['6-1', '6-2'],
      status: 'PENDING',
      message: null,
      processedBy: null,
      processedAt: null,
      createdAt: new Date(),
    });
    await expect(
      h.service.reseatSeats('booking-1', authUser, ['7-1', '7-2']),
    ).rejects.toMatchObject({ response: { code: 'reseatInProgress' } });
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === BookingReseat),
    ).toBe(false);
  });

  it('история пересадок: только владелец, свежие сверху', async () => {
    h.reseatRows.push(
      {
        id: 'reseat-1',
        bookingId: 'booking-1',
        sessionId: session.id,
        fromSeats: ['5-7', '5-8'],
        toSeats: ['6-1', '6-2'],
        status: 'SETTLED',
        message: 'Места пересажены.',
        processedBy: 'go-worker-1',
        processedAt: new Date('2026-12-13T13:00:00Z'),
        createdAt: new Date('2026-12-13T12:50:00Z'),
      },
      {
        id: 'reseat-2',
        bookingId: 'booking-2',
        sessionId: session.id,
        fromSeats: ['1-1'],
        toSeats: ['2-2'],
        status: 'FAILED',
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date('2026-12-13T12:40:00Z'),
      },
    );
    const rows = await h.service.reseatHistory('booking-1', authUser);
    expect(rows.map((r) => r.id)).toEqual(['reseat-1']);

    await expect(
      h.service.reseatHistory('booking-1', { ...authUser, id: 'user-2' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
