/**
 * Пересадка в рамках сеанса (этап 45): HTTP-контракт безденежной саги.
 * POST /bookings/:id/reseat рождает строку booking_reseats (PENDING)
 * и событие booking.reseat_requested в outbox; вердикт
 * booking.reseat_settled переключает места и занятость (чек цел,
 * освободившиеся места уходят листу ожидания с причиной RESEAT,
 * QR прежнего места гаснет с seatReseated) или закрывает строку
 * отказом — бронь остаётся на прежних местах. Состав и окно —
 * чистые функции reseat.logic (юнит-спеки); здесь — сквозной путь
 * по HTTP с фейковыми зависимостями. Бутстрап — в ./int-harness;
 * роль Go-воркера играет спека.
 *
 * Пересадке нужен один сеанс, но гварды полёта требуют второго —
 * фильм выбирается предикатом: ≥2 сеансов и все дальше трёх часов
 * (запас сверх минимума окна в 2 ч). «Скоро начнётся» сеанс для
 * отказа окна спека кладёт в фейковый репозиторий руками.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { Session } from '../src/movies/session.entity';
import { BookingsService } from '../src/bookings/bookings.service';
import { signTicket, ticketCanonical } from '../src/bookings/ticket.logic';
import {
  buildHttpIntApp,
  requestCatalog,
  type FakeBookingRepo,
  type FakeSessionRepo,
  type IntAppContext,
  type MovieDtoJson,
} from './int-harness';

describe('CineBooking API: пересадка в рамках сеанса (фейковые зависимости)', () => {
  let app: INestApplication;
  let bookingsService: BookingsService;
  let bookingsRepo: FakeBookingRepo;
  let sessionsRepo: FakeSessionRepo;
  let outboxRows: { routingKey: string; payload: object }[];
  let bearer: string;
  let bearerB: string;
  let bearerAdmin: string;

  beforeAll(async () => {
    const h: IntAppContext = await buildHttpIntApp();
    app = h.app;
    bookingsService = h.bookingsService;
    bookingsRepo = h.bookingsRepo;
    sessionsRepo = h.sessionsRepo;
    outboxRows = h.outboxRows;
    bearer = h.bearer;
    bearerB = h.bearerB;
    bearerAdmin = h.bearerAdmin;
  });

  afterAll(async () => {
    await app.close();
  });

  /** создаёт и оплачивает бронь (create → pay → вердикт) — готова к пересадке */
  async function confirmedBooking(
    sessionId: string,
    seats: string[],
    name: string,
  ) {
    const created = (
      await request(app.getHttpServer()).post('/api/bookings').set('Authorization', bearer).send({
        sessionId,
        customerName: name,
        seats,
      })
    ).body;
    await request(app.getHttpServer())
      .post(`/api/bookings/${created.id}/pay`)
      .set('Authorization', bearer);
    await bookingsService.handleProcessed({
      bookingId: created.id,
      status: 'CONFIRMED',
      message: 'Оплата прошла',
      processedBy: 'go-worker-1',
      processedAt: new Date().toISOString(),
    });
    return created as {
      id: string;
      seats: string[];
      totalRub: number;
      sessionId: string;
    };
  }

  /** фильм для пересадок: ≥2 сеансов, все дальше трёх часов — окно
   *  пересадки (минимум 2 ч до сеанса) открыто в любое время прогона */
  async function reseatMovie(): Promise<MovieDtoJson> {
    const movies = await requestCatalog(app);
    const safe = (s: { startsAt: string }) =>
      new Date(s.startsAt).getTime() > Date.now() + 3 * 3600_000;
    return movies.find((m) => m.sessions.length >= 2 && m.sessions.every(safe))!;
  }

  /** ручной сеанс в фейковом репозитории: времена, которых нет в сидах */
  function craftSession(movieId: string, startsAt: Date, hall = 'Красный'): Session {
    const row = {
      id: randomUUID(),
      movieId,
      hall,
      startsAt,
      createdAt: new Date(),
    } as Session;
    sessionsRepo.rows.push(row);
    return row;
  }

  /** POST /bookings/:id/reseat — шорткат запроса пересадки */
  function reseat(bookingId: string, seats: string[]) {
    return request(app.getHttpServer())
      .post(`/api/bookings/${bookingId}/reseat`)
      .set('Authorization', bearer)
      .send({ seats });
  }

  /** вердикт воркера по свежей PENDING-строке — роль Go-воркера играет спека */
  async function settle(
    bookingId: string,
    status: 'SETTLED' | 'FAILED',
    message: string,
  ): Promise<string> {
    const history = (await request(app.getHttpServer())
      .get(`/api/bookings/${bookingId}/reseats`)
      .set('Authorization', bearer)).body;
    await bookingsService.handleReseatSettled({
      bookingId,
      reseatId: history[0].id,
      status,
      message,
      processedBy: 'go-worker-1',
      processedAt: new Date().toISOString(),
    });
    return history[0].id as string;
  }

  /** свежая строка брони из демо-табло */
  async function freshBooking(id: string) {
    const list = (await request(app.getHttpServer()).get('/api/bookings')).body;
    return list.find((b: { id: string }) => b.id === id);
  }

  describe('запрос пересадки', () => {
    it('ровная пересадка: строка PENDING, outbox-событие, история владельцу', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-1', '6-2'], 'Ровный');

      outboxRows.length = 0;
      const res = await reseat(booking.id, ['6-2', '7-3']);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        bookingId: booking.id,
        sessionId: s0.id,
        fromSeats: ['6-1', '6-2'],
        toSeats: ['6-2', '7-3'],
        status: 'PENDING',
      });

      const events = outboxRows.filter(
        (r) => r.routingKey === 'booking.reseat_requested',
      );
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        bookingId: booking.id,
        reseatId: res.body.id,
        movieId: movie.id,
        movieTitle: movie.title,
        sessionId: s0.id,
        hall: s0.hall,
        customerName: 'Ровный',
        fromSeats: ['6-1', '6-2'],
        toSeats: ['6-2', '7-3'],
      });

      // история пересадок — владельцу
      const history = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/reseats`)
        .set('Authorization', bearer);
      expect(history.status).toBe(200);
      expect(history.body).toHaveLength(1);
      expect(history.body[0].status).toBe('PENDING');
    });

    it('гость не в системе — 401; чужак — 403; нет брони — 404', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-3', '6-4'], 'Гость');

      const anon = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/reseat`)
        .send({ seats: ['7-5', '7-6'] });
      expect(anon.status).toBe(401);

      const stranger = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/reseat`)
        .set('Authorization', bearerB)
        .send({ seats: ['7-5', '7-6'] });
      expect(stranger.status).toBe(403);

      const history403 = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/reseats`)
        .set('Authorization', bearerB);
      expect(history403.status).toBe(403);

      const missing = await request(app.getHttpServer())
        .post('/api/bookings/00000000-0000-4000-8000-000000000009/reseat')
        .set('Authorization', bearer)
        .send({ seats: ['7-5', '7-6'] });
      expect(missing.status).toBe(404);
    });

    it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const created = (
        await request(app.getHttpServer()).post('/api/bookings').set('Authorization', bearer).send({
          sessionId: s0.id,
          customerName: 'Ждёт',
          seats: ['6-7', '6-8'],
        })
      ).body;

      const res = await reseat(created.id, ['7-7', '7-8']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('подтверждённой');
    });

    it('тот же набор — 400 sameSeats; другой размер — 400 badSeatCount; мусор — 400 invalidSeats', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-1', '8-2'], 'Состав');

      const same = await reseat(booking.id, ['8-2', '8-1']);
      expect(same.status).toBe(400);
      expect(same.body.code).toBe('sameSeats');

      const fewer = await reseat(booking.id, ['8-1']);
      expect(fewer.status).toBe(400);
      expect(fewer.body.code).toBe('badSeatCount');
      expect(fewer.body.message).toContain('сначала сдайте');

      const junk = await reseat(booking.id, ['8-1', '9-1']);
      expect(junk.status).toBe(400);
      expect(junk.body.code).toBe('invalidSeats');
      expect(junk.body.seats).toEqual(['9-1']);
    });

    it('окно закрыто — 409 windowClosed', async () => {
      const movie = await reseatMovie();
      // сеанс через полчаса — меньше минимума окна (2 ч)
      const soon = craftSession(movie.id, new Date(Date.now() + 30 * 60_000));
      const booking = await confirmedBooking(soon.id, ['8-3', '8-4'], 'Спешка');

      const res = await reseat(booking.id, ['8-5', '8-6']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('Окно пересадки закрыто');
    });

    it('место занято соседней бронью — 409 seatsTaken со списком', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-7', '8-8'], 'Занято');
      // соседняя бронь уже держит место на том же сеансе
      await confirmedBooking(s0.id, ['7-1'], 'Захватчик');

      const res = await reseat(booking.id, ['8-7', '7-1']);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('seatsTaken');
      expect(res.body.seats).toEqual(['7-1']);
    });

    it('вторая пересадка до вердикта — 409 reseatInProgress', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['2-1', '2-2'], 'Дубль');

      const first = await reseat(booking.id, ['2-3', '2-4']);
      expect(first.status).toBe(200);

      const second = await reseat(booking.id, ['2-5', '2-6']);
      expect(second.status).toBe(409);
      expect(second.body.message).toContain('Предыдущая пересадка');
    });

    it('перенос в полёте — 409 transferInProgress', async () => {
      const movie = await reseatMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['2-7', '2-8'], 'Гол');

      const transfer = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/transfer`)
        .set('Authorization', bearer)
        .send({ sessionId: s1.id });
      expect(transfer.status).toBe(200);

      const res = await reseat(booking.id, ['3-1', '3-2']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('Перенос ещё ждёт вердикта');
    });

    it('сплит-бронь «Скинулись» — 409 splitBooking', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['3-3', '3-4'], 'Доли');
      bookingsRepo.rows.find((r) => r.id === booking.id)!.isSplit = true;

      const res = await reseat(booking.id, ['3-5', '3-6']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('доли «Скинулись»');
    });
  });

  describe('вердикт пересадки', () => {
    it('SETTLED: места переключены, чек цел, лист ожидания оповещён, QR нового места жив, старого погашен', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['4-1', '4-2'], 'Пересадка');

      outboxRows.length = 0;
      const res = await reseat(booking.id, ['4-1', '4-3']);
      expect(res.status).toBe(200);
      await settle(booking.id, 'SETTLED', 'Места пересажены: 4-2 → 4-3');

      const moved = await freshBooking(booking.id);
      expect(moved.sessionId).toBe(s0.id);
      expect(moved.seats).toEqual(['4-1', '4-3']);
      expect(moved.totalRub).toBe(booking.totalRub);

      // занятость переключена: освободившееся место свободно, новое занято
      const map = (
        await request(app.getHttpServer()).get(`/api/sessions/${s0.id}/seats`)
      ).body;
      expect(map.occupied).not.toContain('4-2');
      expect(map.occupied).toContain('4-3');

      // лист ожидания: освободившиеся места (не остающиеся!) с причиной RESEAT
      const released = outboxRows.filter(
        (r) => r.routingKey === 'waitlist.seat.released',
      );
      const reseatRelease = released.find(
        (r) => (r.payload as { reason?: string }).reason === 'RESEAT',
      );
      expect(reseatRelease).toBeDefined();
      expect(reseatRelease?.payload).toMatchObject({
        sessionId: s0.id,
        bookingId: booking.id,
        seats: ['4-2'],
      });

      // строка в истории — SETTLED с ведомым воркера
      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/reseats`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({
        status: 'SETTLED',
        processedBy: 'go-worker-1',
        message: 'Места пересажены: 4-2 → 4-3',
      });

      // QR нового места валиден: сеанс тот же, подпись детерминирована
      const freshCanonical = ticketCanonical(
        booking.id,
        '4-3',
        new Date(s0.startsAt),
      );
      const freshQr = await request(app.getHttpServer())
        .post('/api/bookings/tickets/verify')
        .set('Authorization', bearerAdmin)
        .send({ payload: `${freshCanonical}|${signTicket(freshCanonical)}` });
      expect(freshQr.body).toMatchObject({ valid: true, seat: '4-3' });

      // QR прежнего места погашен с честной причиной: зритель пересел
      const oldCanonical = ticketCanonical(
        booking.id,
        '4-2',
        new Date(s0.startsAt),
      );
      const oldQr = await request(app.getHttpServer())
        .post('/api/bookings/tickets/verify')
        .set('Authorization', bearerAdmin)
        .send({ payload: `${oldCanonical}|${signTicket(oldCanonical)}` });
      expect(oldQr.body).toMatchObject({ valid: false, reason: 'seatReseated' });
    });

    it('FAILED гонки мест: строка закрыта отказом, бронь на прежних, пересадка повторяется', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['4-5', '4-6'], 'Гонка');

      await reseat(booking.id, ['4-7', '4-8']);
      // между запросом и вердиктом место успели купить (спека — «воркер»)
      await confirmedBooking(s0.id, ['4-7'], 'Опоздавший');
      await settle(booking.id, 'SETTLED', 'Вердикт пришёл поздно');

      const still = await freshBooking(booking.id);
      expect(still.seats).toEqual(['4-5', '4-6']);
      expect(still.totalRub).toBe(booking.totalRub);
      const map = (
        await request(app.getHttpServer()).get(`/api/sessions/${s0.id}/seats`)
      ).body;
      expect(map.occupied).toContain('4-5');

      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/reseats`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({ status: 'FAILED' });
      expect(history[0].message).toContain('успели занять');

      // после отказа пересадка повторяется — гвард смотрит только PENDING
      const retry = await reseat(booking.id, ['4-9', '5-1']);
      expect(retry.status).toBe(200);
    });

    it('ределивери вердикта по SETTLED-строке — пропуск без двойного применения', async () => {
      const movie = await reseatMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['5-2', '5-3'], 'Повтор');

      await reseat(booking.id, ['5-4', '5-5']);
      await settle(booking.id, 'SETTLED', 'Места пересажены');
      const afterFirst = await freshBooking(booking.id);

      // тот же вердикт пришёл ещё раз (retry воркера) — идемпотентно
      await settle(booking.id, 'SETTLED', 'Места пересажены');
      const afterSecond = await freshBooking(booking.id);

      expect(afterSecond.seats).toEqual(afterFirst.seats);
      expect(afterSecond.totalRub).toBe(afterFirst.totalRub);
    });
  });
});
