/**
 * Дополнение брони местами того же сеанса (этап 47): юнит-спеки
 * запроса — состав, доплата по цене Тарификатора, окно правил,
 * гварды полёта. Вердиктная сторона — шагом применения саги
 * (следующий коммит серии).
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
import type { Session } from '../movies/session.entity';
import type { Booking } from './booking.entity';
import { BookingExtend } from './booking-extend.entity';
import { SeatOccupancy } from './seat-occupancy.entity';

describe('BookingsService — дополнение брони (запрос)', () => {
  let h: BookingsHarness;

  /** сеанс брони через 3 часа — окно дополнения (2 ч) открыто */
  const session: Session = {
    ...sessionFixture,
    id: 'session-1',
    startsAt: new Date(Date.now() + 3 * 3600_000),
  };

  /** CONFIRMED-бронь на два места: чек 800 ₽ (цена места 400) */
  const confirmedBooking = () => ({
    ...bookingFixture(),
    sessionId: session.id,
    status: 'CONFIRMED' as const,
    seats: ['5-8', '5-7'],
    totalRub: 800,
    processedBy: 'go-worker-1',
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
    h.sessionsRepo.findOneByOrFail.mockResolvedValue(session);
  });

  it('строка PENDING с планом и событием booking.extend_requested', async () => {
    const dto = await h.service.extendSeats('booking-1', authUser, [
      '5-10', '6-1',
    ]);

    expect(dto.status).toBe('PENDING');
    expect(dto.bookingId).toBe('booking-1');
    expect(dto.sessionId).toBe(session.id);
    expect(dto.fromSeats).toEqual(['5-7', '5-8']); // нормализованы по залу
    expect(dto.addSeats).toEqual(['5-10', '6-1']);
    // Тарификатор по умолчанию прозрачен: цена места = 400 ₽ афиши
    expect(dto.payRub).toBe(800);
    expect(dto.message).toBeNull();

    // строка дополнения записана с тем же планом (вставка — из транзакции)
    const insertCall = h.emInsert.mock.calls.find(
      ([entity]) => entity === BookingExtend,
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toMatchObject({
      bookingId: 'booking-1',
      sessionId: session.id,
      fromSeats: ['5-7', '5-8'],
      addSeats: ['5-10', '6-1'],
      payRub: 800,
      status: 'PENDING',
    });

    // событие воркеру — из outbox той же транзакции, с доплатой
    expect(h.outboxInsert).toHaveBeenCalledTimes(1);
    const { routingKey, payload } = h.outboxInsert.mock.calls[0][0];
    expect(routingKey).toBe('booking.extend_requested');
    expect(payload.extendId).toBe(dto.id);
    expect(payload.bookingId).toBe('booking-1');
    expect(payload.fromSeats).toEqual(['5-7', '5-8']);
    expect(payload.addSeats).toEqual(['5-10', '6-1']);
    expect(payload.payRub).toBe(800);
    expect(payload.movieTitle).toBe(movieFixture.title);
    expect(payload.hall).toBe(session.hall);
    expect(payload.sessionAt).toBe(session.startsAt.toISOString());
    // событие закоммичено — Курьер разбужен
    expect(h.outboxPoke).toHaveBeenCalled();
  });

  it('добавляемые места нормализуются: дубли схлопываются, доплата честная', async () => {
    const dto = await h.service.extendSeats('booking-1', authUser, [
      '6-1', '6-1', '6-2',
    ]);
    expect(dto.addSeats).toEqual(['6-1', '6-2']);
    expect(dto.payRub).toBe(800);
  });

  it('цена сеанса с уровнем «Киномана» владельца — перк не теряется', async () => {
    h.pricing.quote.mockResolvedValue({
      priceRub: 340,
      basePriceRub: 400,
      factors: [],
      occupied: 2,
      capacity: 80,
    });
    const dto = await h.service.extendSeats('booking-1', authUser, ['5-10']);
    expect(dto.payRub).toBe(340);
    // квот ушёл с loyaltyTier владельца (дефолт харнесса — 0)
    expect(h.loyalty.tierIndexOfUser).toHaveBeenCalledWith('user-1');
  });

  it('чужая бронь — 403', async () => {
    await expect(
      h.service.extendSeats('booking-1', { ...authUser, id: 'user-2' }, ['6-1']),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      status: 'PENDING_PAYMENT',
    });
    await expect(
      h.service.extendSeats('booking-1', authUser, ['6-1']),
    ).rejects.toMatchObject({ response: { code: 'bookingNotConfirmed' } });
  });

  it('разделённая бронь — 409 splitBooking', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      isSplit: true,
    });
    await expect(
      h.service.extendSeats('booking-1', authUser, ['6-1']),
    ).rejects.toMatchObject({ response: { code: 'splitBooking' } });
  });

  it('несуществующие места — 400 invalidSeats со списком', async () => {
    const err = await h.service
      .extendSeats('booking-1', authUser, ['6-1', '9-1'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.response.code).toBe('invalidSeats');
    expect(err.response.seats).toEqual(['9-1']);
  });

  it('свои места — 400 ownSeats со списком', async () => {
    const err = await h.service
      .extendSeats('booking-1', authUser, ['6-1', '5-8'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.response.code).toBe('ownSeats');
    expect(err.response.seats).toEqual(['5-8']);
  });

  it('окно закрыто — 409 windowClosed', async () => {
    h.sessionsRepo.findOneByOrFail.mockResolvedValue({
      ...session,
      startsAt: new Date(Date.now() + 90 * 60_000), // 1,5 ч < 2 ч
    });
    const err = await h.service
      .extendSeats('booking-1', authUser, ['6-1'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('windowClosed');
  });

  it('занятые места — 409 seatsTaken со списком', async () => {
    h.occupancyRepo.find.mockResolvedValue([
      { sessionId: session.id, seat: '6-1', bookingId: 'booking-42' },
    ]);
    const err = await h.service
      .extendSeats('booking-1', authUser, ['6-1', '6-2'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.response.code).toBe('seatsTaken');
    expect(err.response.seats).toEqual(['6-1']);
  });

  it('одна сага в полёте: свои сдача/перенос/пересадка/дополнение — 409', async () => {
    const cases: Array<{
      which: 'refund' | 'transfer' | 'reseat' | 'extend';
      code: string;
    }> = [
      { which: 'refund', code: 'refundInProgress' },
      { which: 'transfer', code: 'transferInProgress' },
      { which: 'reseat', code: 'reseatInProgress' },
      { which: 'extend', code: 'extendInProgress' },
    ];
    for (const { which, code } of cases) {
      const fresh = await buildBookingsHarness();
      fresh.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
      fresh.sessionsRepo.findOneByOrFail.mockResolvedValue(session);
      const row = {
        id: `pending-${which}`,
        bookingId: 'booking-1',
        status: 'PENDING',
        createdAt: new Date(),
      };
      if (which === 'refund') fresh.refundRows.push(row as never);
      if (which === 'transfer') fresh.transferRows.push(row as never);
      if (which === 'reseat') fresh.reseatRows.push(row as never);
      if (which === 'extend') fresh.extendRows.push(row as never);
      await expect(
        fresh.service.extendSeats('booking-1', authUser, ['6-1']),
      ).rejects.toMatchObject({ response: { code } });
    }
  });

  it('история дополнений: свежими сверху, только колонки строки', async () => {
    const old = new Date('2026-12-16T10:00:00Z');
    const fresh = new Date('2026-12-17T10:00:00Z');
    // порядок в фейковой таблице = порядок выдачи (мок find не сортирует)
    h.extendRows.push(
      {
        id: 'extend-fresh',
        bookingId: 'booking-1',
        sessionId: session.id,
        fromSeats: ['5-7', '5-8'],
        addSeats: ['5-9'],
        payRub: 400,
        status: 'PENDING',
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: fresh,
      },
      {
        id: 'extend-old',
        bookingId: 'booking-1',
        sessionId: session.id,
        fromSeats: ['5-7'],
        addSeats: ['5-8'],
        payRub: 400,
        status: 'SETTLED',
        message: 'Доплата 400 ₽ прошла',
        processedBy: 'go-worker-1',
        processedAt: old,
        createdAt: old,
      },
    );
    const rows = await h.service.extendHistory('booking-1', authUser);
    expect(rows.map((r) => r.id)).toEqual(['extend-fresh', 'extend-old']);
    expect(rows[0]).toMatchObject({
      addSeats: ['5-9'],
      payRub: 400,
      status: 'PENDING',
    });
    expect(rows[1]).toMatchObject({ status: 'SETTLED', payRub: 400 });
  });

  it('история чужой брони — 403', async () => {
    await expect(
      h.service.extendHistory('booking-1', { ...authUser, id: 'user-2' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('fire-and-forget напоминания не трогаются запросом — только вердиктом', async () => {
    await h.service.extendSeats('booking-1', authUser, ['6-1']);
    await flushAsync();
    expect(h.reminders.schedule).not.toHaveBeenCalled();
    expect(h.reminders.cancel).not.toHaveBeenCalled();
  });

  describe('активное дополнение блокирует соседние саги брони', () => {
    /** стенд: CONFIRMED-бронь + PENDING-дополнение в полёте */
    async function withPendingExtend(): Promise<BookingsHarness> {
      const fresh = await buildBookingsHarness();
      fresh.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
      fresh.sessionsRepo.findOneByOrFail.mockResolvedValue(session);
      fresh.extendRows.push({
        id: 'extend-pending',
        bookingId: 'booking-1',
        sessionId: session.id,
        fromSeats: ['5-7', '5-8'],
        addSeats: ['5-10'],
        payRub: 400,
        status: 'PENDING',
        message: null,
        processedBy: null,
        processedAt: null,
        createdAt: new Date(),
      });
      return fresh;
    }

    it('сдача мест — 409 extendInProgress', async () => {
      const fresh = await withPendingExtend();
      await expect(
        fresh.service.refundSeats('booking-1', authUser, ['5-7']),
      ).rejects.toMatchObject({ response: { code: 'extendInProgress' } });
    });

    it('перенос на другой сеанс — 409 extendInProgress', async () => {
      const fresh = await withPendingExtend();
      // целевой сеанс — другой, того же фильма (иначе 400 sameSession
      // сработает раньше гварда полёта)
      const target: Session = {
        ...session,
        id: 'session-2',
        startsAt: new Date(Date.now() + 5 * 3600_000),
      };
      fresh.sessionsRepo.findOneByOrFail.mockImplementation(
        async ({ id }: { id: string }) =>
          id === 'session-2' ? target : session,
      );
      await expect(
        fresh.service.transferSession('booking-1', authUser, 'session-2'),
      ).rejects.toMatchObject({ response: { code: 'extendInProgress' } });
    });

    it('пересадка в рамках сеанса — 409 extendInProgress', async () => {
      const fresh = await withPendingExtend();
      await expect(
        fresh.service.reseatSeats('booking-1', authUser, ['6-1', '6-2']),
      ).rejects.toMatchObject({ response: { code: 'extendInProgress' } });
    });

    it('закрытое дополнение (SETTLED/FAILED) соседние саги не блокирует', async () => {
      const fresh = await withPendingExtend();
      fresh.extendRows[0]!.status = 'FAILED';
      // до строки сдачи дело дойдёт и упадёт дальше по своим правилам
      // (здесь — пройдёт гварды полёта и вставит строку)
      const dto = await fresh.service.reseatSeats('booking-1', authUser, [
        '6-1', '6-2',
      ]);
      expect(dto.status).toBe('PENDING');
    });
  });
});

describe('BookingsService — дополнение (вердикт)', () => {
  let h: BookingsHarness;

  const session: Session = {
    ...sessionFixture,
    id: 'session-1',
    startsAt: new Date(Date.now() + 3 * 3600_000),
  };

  /** строка дополнения в полёте: к брони добавляется 5-10 за 400 ₽ */
  const pendingExtend = () => ({
    id: 'extend-1',
    bookingId: 'booking-1',
    sessionId: session.id,
    fromSeats: ['5-7', '5-8'],
    addSeats: ['5-10'],
    payRub: 400,
    status: 'PENDING' as const,
    message: null,
    processedBy: null,
    processedAt: null,
    createdAt: new Date(),
  });

  /** CONFIRMED-бронь на два места, чек 800 ₽ */
  const confirmedBooking = () => ({
    ...bookingFixture(),
    sessionId: session.id,
    status: 'CONFIRMED' as const,
    seats: ['5-8', '5-7'],
    totalRub: 800,
    processedBy: 'go-worker-1',
  });

  beforeEach(async () => {
    h = await buildBookingsHarness();
    h.bookingsRepo.findOneByOrFail.mockResolvedValue(confirmedBooking());
    h.sessionsRepo.findOneByOrFail.mockResolvedValue(session);
    h.extendRows.push(pendingExtend());
  });

  const verdict = (status: 'SETTLED' | 'FAILED', message?: string) =>
    h.service.handleExtendSettled({
      bookingId: 'booking-1',
      extendId: 'extend-1',
      status,
      message:
        message ??
        (status === 'SETTLED'
          ? 'Доплата 400 ₽ прошла. Место 5-10 добавлено.'
          : 'Банк отклонил доплату 400 ₽ (код 42).'),
      processedBy: 'go-worker-1',
      processedAt: '2026-12-17T13:00:00Z',
    });

  it('SETTLED: состав вырос, чек += доплата, занятость добавлена без гашения', async () => {
    await verdict('SETTLED');

    expect(h.extendRows[0].status).toBe('SETTLED');
    expect(h.extendRows[0].processedBy).toBe('go-worker-1');

    // бронь: места выросли живым составом, чек приплюсовал доплату
    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.sessionId).toBe(session.id);
    expect(saved.seats).toEqual(['5-7', '5-8', '5-10']);
    expect(saved.totalRub).toBe(1200);

    // занятость только добавилась: прежние строки никто не гасил
    expect(h.occupancyRepo.delete).not.toHaveBeenCalled();
    const insertCall = h.emInsert.mock.calls.find(
      ([entity]) => entity === SeatOccupancy,
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toEqual([
      { sessionId: session.id, seat: '5-10', bookingId: 'booking-1' },
    ]);

    // мест никто не освобождал — листу ожидания событий нет вовсе
    expect(
      h.outboxInsert.mock.calls.some(
        (c) => c[0].routingKey === 'waitlist.seat.released',
      ),
    ).toBe(false);

    // живая карта перечитает пост-состояние, Курьер разбужен, SSE ушёл
    expect(h.seatStream.emit).toHaveBeenCalledWith({ sessionId: session.id });
    expect(h.outboxPoke).toHaveBeenCalled();
    expect(h.stream.emit).toHaveBeenCalled();

    // письмо о сеансе пересоздаётся с выросшим составом
    expect(h.reminders.cancel).toHaveBeenCalledWith('booking-1');
    await flushAsync();
    expect(h.reminders.schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: 'booking-1',
        seats: ['5-7', '5-8', '5-10'],
      }),
    );
  });

  it('SETTLED поверх чужих правок состава: сито не воскрешает сданное', async () => {
    // гварды полёта не пускают соседние саги, но живой состав — закон
    // источника правды: пока вердикт летел, место 5-7 исчезло (например,
    // ручной правкой) — вердикт добавляет только своё
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      seats: ['5-8'],
      totalRub: 400,
    });
    await verdict('SETTLED');
    const saved = h.bookingsRepo.save.mock.calls.at(-1)[0] as Booking;
    expect(saved.seats).toEqual(['5-8', '5-10']);
    expect(saved.totalRub).toBe(800);
  });

  it('FAILED: «банк» отказал — строка закрыта отказом, бронь нетронута', async () => {
    await verdict('FAILED');

    expect(h.extendRows[0].status).toBe('FAILED');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === SeatOccupancy),
    ).toBe(false);
    expect(h.seatStream.emit).not.toHaveBeenCalled();
    expect(h.reminders.cancel).not.toHaveBeenCalled();
  });

  it('ределивери: вердикт по не-PENDING пропускается целиком', async () => {
    h.extendRows[0].status = 'SETTLED';
    h.extendRows[0].message = 'Раньше прошёл.';
    await verdict('FAILED');

    expect(h.extendRows[0].status).toBe('SETTLED');
    expect(h.extendRows[0].message).toBe('Раньше прошёл.');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
  });

  it('бронь закрылась, пока вердикт летел — дополнение честно FAILED', async () => {
    h.bookingsRepo.findOneByOrFail.mockResolvedValue({
      ...confirmedBooking(),
      status: 'CANCELLED',
    });
    await verdict('SETTLED');

    expect(h.extendRows[0].status).toBe('FAILED');
    expect(h.extendRows[0].message).toContain('Бронь уже закрыта');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
  });

  it('место успели занять чужой бронью — отказ со списком, бронь на прежнем', async () => {
    h.occupancyRepo.find.mockResolvedValue([
      { sessionId: session.id, seat: '5-10', bookingId: 'booking-9' },
    ]);
    await verdict('SETTLED');

    expect(h.extendRows[0].status).toBe('FAILED');
    expect(h.extendRows[0].message).toContain('5-10');
    expect(h.extendRows[0].message).toContain('успели занять');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
    expect(
      h.emInsert.mock.calls.some(([entity]) => entity === SeatOccupancy),
    ).toBe(false);
  });

  it('СВОЯ строка на добавляемом месте — тоже конфликт: uq не простит дубль', async () => {
    // бронь успела пересесть на добавляемое место, пока вердикт летел:
    // занятость 5-10 уже принадлежит самой брони — вставка упала бы об
    // uq_session_seat, гвард отказывает заранее со списком
    h.occupancyRepo.find.mockResolvedValue([
      { sessionId: session.id, seat: '5-10', bookingId: 'booking-1' },
    ]);
    await verdict('SETTLED');

    expect(h.extendRows[0].status).toBe('FAILED');
    expect(h.extendRows[0].message).toContain('5-10');
    expect(h.bookingsRepo.save).not.toHaveBeenCalled();
  });
});
