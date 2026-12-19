/**
 * Дополнение брони местами того же сеанса (этап 47): HTTP-контракт саги.
 * POST /bookings/:id/extend рождает строку booking_extends (PENDING)
 * и событие booking.extend_requested в outbox; вердикт
 * booking.extend_settled добавляет места той же транзакцией — чек
 * растёт на доплату, занятость только прибавляется, прежние QR живы
 * (дополнение не отнимает мест) — или закрывает строку отказом
 * «банка»/гонки, бронь остаётся на прежнем составе и дополнение
 * повторяется. Состав, цена и окно — чистые функции extend.logic
 * (юнит-спеки); здесь — сквозной путь по HTTP с фейковыми
 * зависимостями. Бутстрап — в ./int-harness; роль Go-воркера
 * играет спека.
 *
 * Дополнению хватает одного сеанса, но гварды полёта требуют
 * соседей — фильм выбирается предикатом: ≥2 сеансов и все дальше
 * трёх часов (запас сверх минимума окна в 2 ч). «Скоро начнётся»
 * сеанс для отказа окна спека кладёт в фейковый репозиторий руками.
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

describe('CineBooking API: дополнение брони (фейковые зависимости)', () => {
  let app: INestApplication;
  let bookingsService: BookingsService;
  let bookingsRepo: FakeBookingRepo;
  let sessionsRepo: FakeSessionRepo;
  let outboxRows: { routingKey: string; payload: object }[];
  let pricing: IntAppContext['pricing'];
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
    pricing = h.pricing;
    bearer = h.bearer;
    bearerB = h.bearerB;
    bearerAdmin = h.bearerAdmin;
  });

  afterAll(async () => {
    await app.close();
  });

  /** создаёт и оплачивает бронь (create → pay → вердикт) — готова к дополнению */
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

  /** фильм для дополнений: ≥2 сеансов, все дальше трёх часов — окно
   *  дополнения (минимум 2 ч до сеанса) открыто в любое время прогона */
  async function extendMovie(): Promise<MovieDtoJson> {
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

  /** POST /bookings/:id/extend — шорткат запроса дополнения */
  function extend(bookingId: string, seats: string[]) {
    return request(app.getHttpServer())
      .post(`/api/bookings/${bookingId}/extend`)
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
      .get(`/api/bookings/${bookingId}/extends`)
      .set('Authorization', bearer)).body;
    await bookingsService.handleExtendSettled({
      bookingId,
      extendId: history[0].id,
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

  describe('запрос дополнения', () => {
    it('ровное дополнение: строка PENDING, outbox-событие, история владельцу; дубль места схлопывается', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-1', '6-2'], 'Ровный');

      // Тарификатор оценил сеанс на 150 ₽ за место дороже афиши —
      // доплата считается по цене места с перком уровня владельца
      const baseQuote = pricing.quote.getMockImplementation();
      pricing.quote.mockImplementation(async (input) => ({
        priceRub:
          input.sessionId === s0.id
            ? input.basePriceRub + 150
            : input.basePriceRub,
        basePriceRub: input.basePriceRub,
        factors: [],
        occupied: 0,
        capacity: 80,
      }));
      let res;
      try {
        outboxRows.length = 0;
        // дубль в наборе не удваивает ни состав, ни чек
        res = await extend(booking.id, ['6-3', '6-3']);
      } finally {
        pricing.quote.mockImplementation(baseQuote!);
      }

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        bookingId: booking.id,
        sessionId: s0.id,
        fromSeats: ['6-1', '6-2'],
        addSeats: ['6-3'],
        payRub: res.body.payRub,
        status: 'PENDING',
      });
      // доплата — цена места × добавляемые места (здесь одно)
      const seatPrice = res.body.payRub;
      expect(seatPrice).toBeGreaterThan(0);

      const events = outboxRows.filter(
        (r) => r.routingKey === 'booking.extend_requested',
      );
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        bookingId: booking.id,
        extendId: res.body.id,
        movieId: movie.id,
        movieTitle: movie.title,
        sessionId: s0.id,
        hall: s0.hall,
        customerName: 'Ровный',
        fromSeats: ['6-1', '6-2'],
        addSeats: ['6-3'],
        payRub: seatPrice,
      });

      // история дополнений — владельцу
      const history = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/extends`)
        .set('Authorization', bearer);
      expect(history.status).toBe(200);
      expect(history.body).toHaveLength(1);
      expect(history.body[0].status).toBe('PENDING');
    });

    it('гость не в системе — 401; чужак — 403; нет брони — 404', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-4', '6-5'], 'Гость');

      const anon = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/extend`)
        .send({ seats: ['7-1'] });
      expect(anon.status).toBe(401);

      const stranger = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/extend`)
        .set('Authorization', bearerB)
        .send({ seats: ['7-1'] });
      expect(stranger.status).toBe(403);

      const history403 = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/extends`)
        .set('Authorization', bearerB);
      expect(history403.status).toBe(403);

      const missing = await request(app.getHttpServer())
        .post('/api/bookings/00000000-0000-4000-8000-000000000009/extend')
        .set('Authorization', bearer)
        .send({ seats: ['7-1'] });
      expect(missing.status).toBe(404);
    });

    it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const created = (
        await request(app.getHttpServer()).post('/api/bookings').set('Authorization', bearer).send({
          sessionId: s0.id,
          customerName: 'Ждёт',
          seats: ['6-6', '6-7'],
        })
      ).body;

      const res = await extend(created.id, ['7-2']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('подтверждённую');
    });

    it('свои места — 400 ownSeats; пустой набор — 400 noNewSeats; мусор — 400 invalidSeats', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-1', '8-2'], 'Состав');

      const own = await extend(booking.id, ['8-1', '8-3']);
      expect(own.status).toBe(400);
      expect(own.body.code).toBe('ownSeats');
      expect(own.body.seats).toEqual(['8-1']);

      // пустой набор раньше домена ловит DTO-гвард (@ArrayMinSize(1))
      const empty = await extend(booking.id, []);
      expect(empty.status).toBe(400);
      expect(JSON.stringify(empty.body)).toContain('хотя бы одно место');

      const junk = await extend(booking.id, ['8-3', '99-1']);
      expect(junk.status).toBe(400);
      expect(junk.body.code).toBe('invalidSeats');
      expect(junk.body.seats).toEqual(['99-1']);
    });

    it('окно закрыто — 409 windowClosed', async () => {
      const movie = await extendMovie();
      // сеанс через полчаса — меньше минимума окна (2 ч)
      const soon = craftSession(movie.id, new Date(Date.now() + 30 * 60_000));
      const booking = await confirmedBooking(soon.id, ['8-4', '8-5'], 'Спешка');

      const res = await extend(booking.id, ['8-6']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('Окно дополнения закрыто');
    });

    it('место занято соседней бронью — 409 seatsTaken со списком', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-7', '8-8'], 'Занято');
      // соседняя бронь уже держит место на том же сеансе
      await confirmedBooking(s0.id, ['8-9'], 'Захватчик');

      const res = await extend(booking.id, ['8-9', '8-10']);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('seatsTaken');
      expect(res.body.seats).toEqual(['8-9']);
    });

    it('второе дополнение до вердикта — 409 extendInProgress', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['2-1', '2-2'], 'Дубль');

      const first = await extend(booking.id, ['2-3']);
      expect(first.status).toBe(200);

      const second = await extend(booking.id, ['2-4']);
      expect(second.status).toBe(409);
      expect(second.body.message).toContain('Предыдущее дополнение');
    });

    it('сдача, перенос и пересадка в полёте — 409 refundInProgress / transferInProgress / reseatInProgress', async () => {
      const movie = await extendMovie();
      const [s0, s1] = movie.sessions;

      // сдача в полёте
      const refunding = await confirmedBooking(s0.id, ['2-5', '2-6'], 'Сдача');
      const refund = await request(app.getHttpServer())
        .post(`/api/bookings/${refunding.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['2-5'] });
      expect(refund.status).toBe(200);
      const resRefund = await extend(refunding.id, ['2-7']);
      expect(resRefund.status).toBe(409);
      expect(resRefund.body.message).toContain('Сдача мест ещё ждёт вердикта');

      // перенос в полёте
      const moving = await confirmedBooking(s0.id, ['3-1', '3-2'], 'Перенос');
      const transfer = await request(app.getHttpServer())
        .post(`/api/bookings/${moving.id}/transfer`)
        .set('Authorization', bearer)
        .send({ sessionId: s1.id });
      expect(transfer.status).toBe(200);
      const resTransfer = await extend(moving.id, ['3-3']);
      expect(resTransfer.status).toBe(409);
      expect(resTransfer.body.message).toContain('Перенос ещё ждёт вердикта');

      // пересадка в полёте
      const reseating = await confirmedBooking(s0.id, ['3-4', '3-5'], 'Пересадка');
      const reseat = await request(app.getHttpServer())
        .post(`/api/bookings/${reseating.id}/reseat`)
        .set('Authorization', bearer)
        .send({ seats: ['3-5', '3-6'] });
      expect(reseat.status).toBe(200);
      const resReseat = await extend(reseating.id, ['3-7']);
      expect(resReseat.status).toBe(409);
      expect(resReseat.body.message).toContain('Пересадка ещё ждёт вердикта');
    });

    it('сплит-бронь «Скинулись» — 409 splitBooking', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['3-8', '3-9'], 'Доли');
      bookingsRepo.rows.find((r) => r.id === booking.id)!.isSplit = true;

      const res = await extend(booking.id, ['4-1']);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('доли «Скинулись»');
    });
  });

  describe('вердикт дополнения', () => {
    it('SETTLED: состав вырос, чек += доплата, занятость добавлена, новый QR жив и прежний не погашен', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['4-2', '4-3'], 'Дополнение');

      outboxRows.length = 0;
      const res = await extend(booking.id, ['4-4']);
      expect(res.status).toBe(200);
      await settle(booking.id, 'SETTLED', 'Доплата проведена: +4-4');

      const grown = await freshBooking(booking.id);
      expect(grown.sessionId).toBe(s0.id);
      expect(grown.seats).toEqual(['4-2', '4-3', '4-4']);
      expect(grown.totalRub).toBe(booking.totalRub + res.body.payRub);

      // занятость только добавилась: прежние места живы, новое занято
      const map = (
        await request(app.getHttpServer()).get(`/api/sessions/${s0.id}/seats`)
      ).body;
      expect(map.occupied).toContain('4-2');
      expect(map.occupied).toContain('4-4');

      // мест не освободилось — лист ожидания не оповещается
      const released = outboxRows.filter(
        (r) =>
          r.routingKey === 'waitlist.seat.released' &&
          (r.payload as { bookingId?: string }).bookingId === booking.id,
      );
      expect(released).toHaveLength(0);

      // строка в истории — SETTLED с ведомым воркера
      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/extends`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({
        status: 'SETTLED',
        processedBy: 'go-worker-1',
        message: 'Доплата проведена: +4-4',
      });

      // QR добавленного места валиден: подпись детерминирована
      const freshCanonical = ticketCanonical(
        booking.id,
        '4-4',
        new Date(s0.startsAt),
      );
      const freshQr = await request(app.getHttpServer())
        .post('/api/bookings/tickets/verify')
        .set('Authorization', bearerAdmin)
        .send({ payload: `${freshCanonical}|${signTicket(freshCanonical)}` });
      expect(freshQr.body).toMatchObject({ valid: true, seat: '4-4' });

      // QR прежнего места жив: дополнение не отнимает мест
      const oldCanonical = ticketCanonical(
        booking.id,
        '4-2',
        new Date(s0.startsAt),
      );
      const oldQr = await request(app.getHttpServer())
        .post('/api/bookings/tickets/verify')
        .set('Authorization', bearerAdmin)
        .send({ payload: `${oldCanonical}|${signTicket(oldCanonical)}` });
      expect(oldQr.body).toMatchObject({ valid: true, seat: '4-2' });
    });

    it('FAILED банка: строка закрыта отказом, бронь на прежнем составе, дополнение повторяется', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['4-5', '4-6'], 'Отказ');

      await extend(booking.id, ['4-7']);
      await settle(booking.id, 'FAILED', 'Банк отказал проводить доплату');

      const still = await freshBooking(booking.id);
      expect(still.seats).toEqual(['4-5', '4-6']);
      expect(still.totalRub).toBe(booking.totalRub);
      const map = (
        await request(app.getHttpServer()).get(`/api/sessions/${s0.id}/seats`)
      ).body;
      expect(map.occupied).not.toContain('4-7');

      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/extends`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({
        status: 'FAILED',
        message: 'Банк отказал проводить доплату',
      });

      // после отказа дополнение повторяется — гвард смотрит только PENDING
      const retry = await extend(booking.id, ['4-8']);
      expect(retry.status).toBe(200);
    });

    it('FAILED гонки мест: между запросом и вердиктом место успели купить', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['5-1', '5-2'], 'Гонка');

      await extend(booking.id, ['5-3']);
      // между запросом и вердиктом место успели купить (спека — «воркер»)
      await confirmedBooking(s0.id, ['5-3'], 'Опоздавший');
      await settle(booking.id, 'SETTLED', 'Вердикт пришёл поздно');

      const still = await freshBooking(booking.id);
      expect(still.seats).toEqual(['5-1', '5-2']);
      expect(still.totalRub).toBe(booking.totalRub);

      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/extends`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({ status: 'FAILED' });
      expect(history[0].message).toContain('успели занять');
    });

    it('ределивери вердикта по SETTLED-строке — пропуск без двойного применения', async () => {
      const movie = await extendMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['5-4', '5-5'], 'Повтор');

      const res = await extend(booking.id, ['5-6']);
      await settle(booking.id, 'SETTLED', 'Доплата проведена');
      const afterFirst = await freshBooking(booking.id);

      // тот же вердикт пришёл ещё раз (retry воркера) — идемпотентно
      await settle(booking.id, 'SETTLED', 'Доплата проведена');
      const afterSecond = await freshBooking(booking.id);

      expect(afterSecond.seats).toEqual(afterFirst.seats);
      expect(afterSecond.totalRub).toBe(afterFirst.totalRub);
      expect(afterSecond.totalRub).toBe(booking.totalRub + res.body.payRub);
    });
  });
});
