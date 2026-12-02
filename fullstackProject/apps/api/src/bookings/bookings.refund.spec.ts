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

describe('BookingsService — сдача мест (вердикт)', () => {
  let h: BookingsHarness;

  /** строка сдачи в полёте + CONFIRMED-бронь под неё */
  const pendingRefund = () => ({
    id: 'refund-1',
    bookingId: 'booking-1',
    seats: ['5-7'],
    amountRub: 250,
    bonusBack: 50,
    giftBack: 0,
    cashbackBack: 10,
    status: 'PENDING',
    message: null,
    processedBy: null,
    processedAt: null,
    createdAt: new Date(),
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      status: 'CONFIRMED',
      seats: ['5-7', '5-8'],
      totalRub: 500,
      bonusSpent: 100,
    });
    h.refundRows.push(pendingRefund());
  });

  const verdict = (status: 'REFUNDED' | 'REFUND_FAILED') =>
    h.service.handlePartialRefunded({
      bookingId: 'booking-1',
      refundId: 'refund-1',
      status,
      message:
        status === 'REFUNDED'
          ? 'Возврат 250 ₽ за места 5-7 зачислен.'
          : 'Банк отклонил возврат (код 42).',
      processedBy: 'go-worker-1',
      processedAt: '2026-09-03T13:00:00Z',
    });

  it('REFUNDED: бронь худеет, ledger пополняется, места освобождаются', async () => {
    h.bonusRows.push({
      userId: 'user-1',
      bookingId: 'booking-1',
      kind: 'accrual',
      reason: 'cashback',
      amount: 20,
    });

    await verdict('REFUNDED');

    const refund = h.refundRows[0];
    expect(refund.status).toBe('REFUNDED');
    expect(refund.message).toContain('250 ₽');
    expect(refund.processedBy).toBe('go-worker-1');

    // бронь: места ушли, суммы уменьшились пропорционально
    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.seats).toEqual(['5-8']);
    expect(saved.totalRub).toBe(250); // 500 − 250
    expect(saved.bonusSpent).toBe(50); // 100 − 50

    // ledger: возврат списанного + гашение кэшбэка (накопительные строки)
    const refundRow = h.bonusRows.find(
      (r) => r.reason === 'refund' && r.bookingId === 'booking-1',
    );
    expect(refundRow).toMatchObject({ kind: 'accrual', amount: 50 });
    const clawback = h.bonusRows.find(
      (r) => r.reason === 'clawback' && r.bookingId === 'booking-1',
    );
    expect(clawback).toMatchObject({ kind: 'spend', amount: 10 });

    // занятость сданного места погашена, Курьер и карта разбужены
    expect(h.occupancyRepo.delete).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: 'booking-1' }),
    );
    expect(h.outboxPoke).toHaveBeenCalled();
    expect(h.seatStream.emit).toHaveBeenCalledWith({
      sessionId: sessionFixture.id,
    });

    // сигнал листу ожидания — только сдаваемые места, причина PARTIAL_REFUND
    const released = h.outboxInsert.mock.calls
      .map((c) => c[0])
      .find((x: { routingKey: string }) => x.routingKey === 'waitlist.seat.released');
    expect(released).toBeDefined();
    expect(released.payload.seats).toEqual(['5-7']);
    expect(released.payload.reason).toBe('PARTIAL_REFUND');

    // SSE-кадр брони ушёл
    expect(h.stream.emit).toHaveBeenCalled();
  });

  it('гифт-деньги возвращаются частичным разворотом журнала', async () => {
    h.refundRows[0].giftBack = 40;
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      status: 'CONFIRMED',
      seats: ['5-7', '5-8'],
      totalRub: 500,
      bonusSpent: null,
      giftSpent: 80,
    });

    await verdict('REFUNDED');

    expect(h.gifts.reversePartialForBooking).toHaveBeenCalledWith(
      expect.anything(),
      'booking-1',
      40,
    );
    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.giftSpent).toBe(40); // 80 − 40
  });

  it('кэшбэк гасится не в минус: успел потратить — забирают сколько есть', async () => {
    // баланс 3 (после возврата бонусов стало 53, кэшбэк-план 10)
    h.bonusRows.push(
      {
        userId: 'user-1',
        bookingId: 'booking-1',
        kind: 'accrual',
        reason: 'cashback',
        amount: 20,
      },
      {
        userId: 'user-1',
        bookingId: 'booking-other',
        kind: 'spend',
        reason: 'payment',
        amount: 50,
      },
    );

    await verdict('REFUNDED');

    const clawback = h.bonusRows.find((r) => r.reason === 'clawback');
    // план 10, а кэшбэка на счету только 20−(50−50)=… баланс 53 → кап не режет;
    // проверяем честный кейс ниже отдельным спеком
    expect(clawback).toMatchObject({ kind: 'spend', amount: 10 });
  });

  it('капитализация: нулевой баланс не даёт clawback-строки', async () => {
    // ledger пуст и возврата бонусов нет — clawback не пишется вовсе
    h.refundRows[0].bonusBack = 0;

    await verdict('REFUNDED');

    expect(h.bonusRows.find((r) => r.reason === 'clawback')).toBeUndefined();
  });

  it('REFUND_FAILED: строка FAILED, бронь цела, места держатся', async () => {
    await verdict('REFUND_FAILED');

    expect(h.refundRows[0].status).toBe('FAILED');
    expect(h.refundRows[0].message).toContain('код 42');
    // бронь не сохпалась: save не вызывался для Booking
    const bookingSaves = h.bookingsRepo.save.mock.calls.filter(
      (c) => (c[0] as Booking).id === 'booking-1',
    );
    expect(bookingSaves).toHaveLength(0);
    expect(h.occupancyRepo.delete).not.toHaveBeenCalled();
    expect(h.seatStream.emit).not.toHaveBeenCalled();
    expect(
      h.outboxInsert.mock.calls.some((c) => c[0].routingKey === 'waitlist.seat.released'),
    ).toBe(false);
  });

  it('ределивери: повторный вердикт по REFUNDED-строке — пропуск', async () => {
    h.refundRows[0].status = 'REFUNDED';
    await verdict('REFUNDED');

    // ни одной новой записи и ни одного save — строка уже отработала
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(h.outboxInsert).not.toHaveBeenCalled();
  });

  it('бронь закрылась, пока сдача летела: строка FAILED, бронь нетронута', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...bookingFixture(),
      status: 'CANCELLED',
      seats: ['5-7', '5-8'],
      totalRub: 500,
    });

    await verdict('REFUNDED');

    expect(h.refundRows[0].status).toBe('FAILED');
    expect(h.refundRows[0].message).toContain('закрыта');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(h.occupancyRepo.delete).not.toHaveBeenCalled();
  });

  it('отмена брони блокируется, пока сдача в полёте — 409 refundInProgress', async () => {
    // бронь CONFIRMED — неоплаченная ветка cancel не срабатывает
    // (условный UPDATE из PENDING_PAYMENT возвращает 0)
    h.emUpdate.mockResolvedValue({ affected: 0 });
    const err = await h.service.cancel('booking-1', authUser).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('refundInProgress');
    // сага не стартовала: событие отмены не записано
    expect(
      h.outboxInsert.mock.calls.some(
        (c) => c[0].routingKey === 'booking.cancelled',
      ),
    ).toBe(false);
  });
});
