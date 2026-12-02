/**
 * Сдача мест (этап 42): юнит-спеки запроса частичного возврата.
 * Вердиктная сторона — в этом же файле ниже (handlePartialRefunded).
 */
import { ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import {
  authUser,
  bookingFixture,
  buildBookingsHarness,
  flushAsync,
  movieFixture,
  sessionFixture,
  type BookingsHarness,
} from './bookings.service.harness';
import type { Booking } from './booking.entity';

describe('BookingsService — сдача мест (запрос)', () => {
  let h: BookingsHarness;

  /** CONFIRMED-бронь на два места с бонусным списанием */
  const confirmedBooking = (): Booking => ({
    ...bookingFixture(),
    status: 'CONFIRMED',
    seats: ['5-7', '5-8'],
    totalRub: 500,
    bonusSpent: 100,
    processedBy: 'go-worker-1',
    processedAt: new Date('2026-09-03T12:05:00Z'),
    message: 'Оплата 400 ₽ прошла. Места 5-7, 5-8. Приятного просмотра!',
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
  });

  it('сдаёт одно место из двух: строка PENDING с пропорциями и событием', async () => {
    const dto = await h.service.refundSeats('booking-1', authUser, ['5-7']);

    expect(dto.status).toBe('PENDING');
    expect(dto.bookingId).toBe('booking-1');
    expect(dto.seats).toEqual(['5-7']);
    expect(dto.amountRub).toBe(250); // floor(500/2)
    expect(dto.bonusBack).toBe(50); // floor(100/2)
    expect(dto.giftBack).toBe(0);
    expect(dto.cashbackBack).toBe(0);

    // событие воркеру — из outbox той же транзакции
    expect(h.outboxInsert).toHaveBeenCalledTimes(1);
    const { routingKey, payload } = h.outboxInsert.mock.calls[0][0];
    expect(routingKey).toBe('booking.partial_refund');
    expect(payload.bookingId).toBe('booking-1');
    expect(payload.refundId).toBe(dto.id);
    expect(payload.seats).toEqual(['5-7']);
    expect(payload.amountRub).toBe(250);
    expect(payload.movieTitle).toBe(movieFixture.title);
    expect(payload.hall).toBe(sessionFixture.hall);
    // событие закоммичено — Курьер разбужен
    expect(h.outboxPoke).toHaveBeenCalled();
  });

  it('пропорция кэшбэка берётся из ledger', async () => {
    h.bonusRows.push({
      userId: 'user-1',
      bookingId: 'booking-1',
      kind: 'accrual',
      reason: 'cashback',
      amount: 20,
    });
    const dto = await h.service.refundSeats('booking-1', authUser, ['5-8']);
    expect(dto.cashbackBack).toBe(10); // floor(20/2)
  });

  it('чужая бронь — 403', async () => {
    await expect(
      h.service.refundSeats('booking-1', { ...authUser, id: 'user-2' }, ['5-7']),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      status: 'PENDING_PAYMENT',
    });
    await expect(
      h.service.refundSeats('booking-1', authUser, ['5-7']),
    ).rejects.toMatchObject({ response: { code: 'bookingNotConfirmed' } });
  });

  it('разделённая бронь — 409 splitBooking', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      isSplit: true,
    });
    await expect(
      h.service.refundSeats('booking-1', authUser, ['5-7']),
    ).rejects.toMatchObject({ response: { code: 'splitBooking' } });
  });

  it('сдать все места нельзя — 400 refundAllSeats', async () => {
    await expect(
      h.service.refundSeats('booking-1', authUser, ['5-7', '5-8']),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('чужие места — 409 unknownSeats со списком', async () => {
    const err = await h.service
      .refundSeats('booking-1', authUser, ['2-2'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('unknownSeats');
    expect(err.response.seats).toEqual(['2-2']);
  });

  it('пока предыдущая сдача в полёте — 409 refundInProgress', async () => {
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
      h.service.refundSeats('booking-1', authUser, ['5-8']),
    ).rejects.toMatchObject({ response: { code: 'refundInProgress' } });
  });

  it('гостевая бронь без бонусов сдает место — нули в раскладе', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      userId: null,
      bonusSpent: null,
      totalRub: 500,
    });
    const dto = await h.service.refundSeats('booking-1', authUser, ['5-7']);
    expect(dto.bonusBack).toBe(0);
    expect(dto.cashbackBack).toBe(0);
    expect(dto.amountRub).toBe(250);
  });

  it('история сдач: только владелец, свежие сверху', async () => {
    h.refundRows.push(
      {
        id: 'refund-1',
        bookingId: 'booking-1',
        seats: ['5-7'],
        amountRub: 250,
        bonusBack: 50,
        giftBack: 0,
        cashbackBack: 0,
        status: 'REFUNDED',
        message: 'Возврат 250 ₽ зачислен.',
        processedBy: 'go-worker-1',
        processedAt: new Date('2026-09-03T13:00:00Z'),
        createdAt: new Date('2026-09-03T12:50:00Z'),
      },
      {
        id: 'refund-2',
        bookingId: 'booking-2',
        seats: ['1-1'],
        amountRub: 100,
        bonusBack: 0,
        giftBack: 0,
        cashbackBack: 0,
        status: 'FAILED',
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date('2026-09-03T12:40:00Z'),
      },
    );
    const rows = await h.service.refundHistory('booking-1', authUser);
    expect(rows.map((r) => r.id)).toEqual(['refund-1']);

    await expect(
      h.service.refundHistory('booking-1', { ...authUser, id: 'user-2' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('планирование напоминания не трогается запросом сдачи', async () => {
    await h.service.refundSeats('booking-1', authUser, ['5-7']);
    await flushAsync();
    expect(h.reminders.schedule).not.toHaveBeenCalled();
  });
});
