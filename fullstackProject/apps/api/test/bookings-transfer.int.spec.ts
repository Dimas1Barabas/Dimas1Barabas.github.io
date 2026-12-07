/**
 * Перенос на другой сеанс (этап 43): HTTP-контракт саги переноса.
 * POST /bookings/:id/transfer рождает строку booking_transfers (PENDING)
 * с раскладкой дельты и событие booking.transfer_requested в outbox;
 * вердикт booking.transfer_settled переезжает бронь на целевой сеанс
 * (чек ± дельта, занятость мест переключена, места исходного уходят
 * листу ожидания с причиной TRANSFER, QR перечитывает бронь) или
 * закрывает строку отказом — бронь остаётся на исходном.
 * Окно правил и пропорции дельты — чистые функции transfer.logic
 * (юнит-спеки); здесь — сквозной путь по HTTP с фейковыми зависимостями.
 * Бутстрап — в ./int-harness; роль Go-воркера играет спека.
 *
 * Каталог сортируется по ближайшему сеансу — индексы фильмов нестабильны,
 * поэтому фильм для переносов выбирается предикатом: ≥3 сеансов и все
 * дальше трёх часов (запас сверх минимума окна в 2 ч). «Скоро начнётся»
 * и «прошедший» сеансы для отказов окна спека кладёт в фейковый
 * репозиторий руками.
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

describe('CineBooking API: перенос на другой сеанс (фейковые зависимости)', () => {
  let app: INestApplication;
  let bookingsService: BookingsService;
  let bookingsRepo: FakeBookingRepo;
  let sessionsRepo: FakeSessionRepo;
  let outboxRows: { routingKey: string; payload: object }[];
  let bearer: string;
  let bearerB: string;
  let bearerAdmin: string;
  let pricing: IntAppContext['pricing'];

  let catalog: () => Promise<MovieDtoJson[]>;

  beforeAll(async () => {
    const h = await buildHttpIntApp();
    app = h.app;
    bookingsService = h.bookingsService;
    bookingsRepo = h.bookingsRepo;
    sessionsRepo = h.sessionsRepo;
    outboxRows = h.outboxRows;
    pricing = h.pricing;
    bearer = h.bearer;
    bearerB = h.bearerB;
    bearerAdmin = h.bearerAdmin;
    catalog = () => requestCatalog(app);
  });

  afterAll(async () => {
    await app.close();
  });

  /** создаёт и оплачивает бронь (create → pay → вердикт) — готова к переносу */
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

  /** фильм для переносов: ≥3 сеансов, все дальше трёх часов — окно
   *  переноса (минимум 2 ч до исходного) открыто в любое время прогона */
  async function transferMovie(): Promise<MovieDtoJson> {
    const movies = await catalog();
    const safe = (s: { startsAt: string }) =>
      new Date(s.startsAt).getTime() > Date.now() + 3 * 3600_000;
    return movies.find((m) => m.sessions.length >= 3 && m.sessions.every(safe))!;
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

  /** POST /bookings/:id/transfer — шорткат запроса переноса */
  function transfer(bookingId: string, sessionId: string) {
    return request(app.getHttpServer())
      .post(`/api/bookings/${bookingId}/transfer`)
      .set('Authorization', bearer)
      .send({ sessionId });
  }

  /** вердикт воркера по свежей PENDING-строке — роль Go-воркера играет спека */
  async function settle(
    bookingId: string,
    status: 'SETTLED' | 'FAILED',
    message: string,
  ): Promise<string> {
    const history = (await request(app.getHttpServer())
      .get(`/api/bookings/${bookingId}/transfers`)
      .set('Authorization', bearer)).body;
    await bookingsService.handleTransferSettled({
      bookingId,
      transferId: history[0].id,
      status,
      message,
      processedBy: 'go-worker-1',
      processedAt: new Date().toISOString(),
    });
    return history[0].id as string;
  }

  /** свежая строка брони из «Мои билеты» */
  async function freshBooking(id: string) {
    const list = (await request(app.getHttpServer()).get('/api/bookings')).body;
    return list.find((b: { id: string }) => b.id === id);
  }

  describe('запрос переноса', () => {
    it('ровный перенос: строка PENDING с нулевой дельтой, outbox-событие, история', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-1', '6-2'], 'Ровный');

      outboxRows.length = 0;
      const res = await transfer(booking.id, s1.id);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        bookingId: booking.id,
        fromSessionId: s0.id,
        toSessionId: s1.id,
        seats: ['6-1', '6-2'],
        // цена та же — перенос без денег
        newTotalRub: booking.totalRub,
        deltaRub: 0,
        payRub: 0,
        moneyBackRub: 0,
        bonusBackRub: 0,
        giftBackRub: 0,
        status: 'PENDING',
      });

      const events = outboxRows.filter(
        (r) => r.routingKey === 'booking.transfer_requested',
      );
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        bookingId: booking.id,
        transferId: res.body.id,
        movieId: movie.id,
        movieTitle: movie.title,
        fromSessionId: s0.id,
        toSessionId: s1.id,
        toHall: s1.hall,
        customerName: 'Ровный',
        seats: ['6-1', '6-2'],
        payRub: 0,
        moneyBackRub: 0,
        bonusBackRub: 0,
        giftBackRub: 0,
      });

      // история переносов — владельцу
      const history = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/transfers`)
        .set('Authorization', bearer);
      expect(history.status).toBe(200);
      expect(history.body).toHaveLength(1);
      expect(history.body[0].status).toBe('PENDING');
    });

    it('подорожание: доплата «картой» — payRub равен дельте', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-3', '6-4'], 'Доплата');

      // Тарификатор оценил целевой сеанс на 150 ₽ за место дороже афиши
      const baseQuote = pricing.quote.getMockImplementation();
      pricing.quote.mockImplementation(async (input) => ({
        priceRub:
          input.sessionId === s1.id
            ? input.basePriceRub + 150
            : input.basePriceRub,
        basePriceRub: input.basePriceRub,
        factors: [],
        occupied: 0,
        capacity: 80,
      }));
      try {
        const res = await transfer(booking.id, s1.id);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          newTotalRub: booking.totalRub + 300,
          deltaRub: 300,
          payRub: 300,
          moneyBackRub: 0,
          status: 'PENDING',
        });
      } finally {
        pricing.quote.mockImplementation(baseQuote!);
      }
    });

    it('гость не в системе — 401; чужак — 403; нет брони или сеанса — 404', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['6-5', '6-6'], 'Гость');

      const anon = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/transfer`)
        .send({ sessionId: s1.id });
      expect(anon.status).toBe(401);

      const stranger = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/transfer`)
        .set('Authorization', bearerB)
        .send({ sessionId: s1.id });
      expect(stranger.status).toBe(403);

      const history403 = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/transfers`)
        .set('Authorization', bearerB);
      expect(history403.status).toBe(403);

      const missing = await request(app.getHttpServer())
        .post('/api/bookings/00000000-0000-4000-8000-000000000009/transfer')
        .set('Authorization', bearer)
        .send({ sessionId: s1.id });
      expect(missing.status).toBe(404);

      // формат-валидный uuid, которого нет среди сеансов
      const noTarget = await transfer(
        booking.id,
        '00000000-0000-4000-8000-000000000001',
      );
      expect(noTarget.status).toBe(404);
      expect(noTarget.body.message).toContain('Сеанс не найден');
    });

    it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const created = (
        await request(app.getHttpServer()).post('/api/bookings').set('Authorization', bearer).send({
          sessionId: s0.id,
          customerName: 'Ждёт',
          seats: ['6-7', '6-8'],
        })
      ).body;

      const res = await transfer(created.id, s1.id);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('подтверждённую');
    });

    it('тот же сеанс — 400 sameSession; другой фильм — 400 differentMovie', async () => {
      const movie = await transferMovie();
      const [s0] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['7-1', '7-2'], 'Тот же');

      const same = await transfer(booking.id, s0.id);
      expect(same.status).toBe(400);
      expect(same.body.message).toContain('уже на этом сеансе');

      // чужой фильм: последний сеанс другого фильма — самый дальний
      const other = (await catalog()).find((m) => m.id !== movie.id)!;
      const otherTarget = other.sessions[other.sessions.length - 1];
      const diff = await transfer(booking.id, otherTarget.id);
      expect(diff.status).toBe(400);
      expect(diff.body.message).toContain('того же фильма');
    });

    it('окно закрыто — 409 windowClosed; целевой сеанс прошёл — 409 targetInPast', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;

      // исходный сеанс через полчаса — меньше минимума окна (2 ч)
      const soon = craftSession(
        movie.id,
        new Date(Date.now() + 30 * 60_000),
      );
      const soonBooking = await confirmedBooking(soon.id, ['7-3', '7-4'], 'Спешка');
      const closed = await transfer(soonBooking.id, s1.id);
      expect(closed.status).toBe(409);
      expect(closed.body.message).toContain('Окно переноса закрыто');

      // целевой сеанс начался два часа назад
      const past = craftSession(
        movie.id,
        new Date(Date.now() - 2 * 60 * 60_000),
      );
      const pastBooking = await confirmedBooking(s0.id, ['7-5', '7-6'], 'Опоздание');
      const pastRes = await transfer(pastBooking.id, past.id);
      expect(pastRes.status).toBe(409);
      expect(pastRes.body.message).toContain('Целевой сеанс уже начался');
    });

    it('место занято на цели — 409 seatsTaken со списком мест', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['7-7', '7-8'], 'Занято');
      // соседняя бронь уже держит место на целевом сеансе
      await confirmedBooking(s1.id, ['7-7'], 'Захватчик');

      const res = await transfer(booking.id, s1.id);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('seatsTaken');
      expect(res.body.message).toContain('7-7');
    });

    it('второй перенос до вердикта — 409 transferInProgress', async () => {
      const movie = await transferMovie();
      const [s0, s1, s2] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-1', '8-2'], 'Дубль');

      const first = await transfer(booking.id, s1.id);
      expect(first.status).toBe(200);

      const second = await transfer(booking.id, s2.id);
      expect(second.status).toBe(409);
      expect(second.body.message).toContain('Предыдущий перенос');
    });

    it('сдача в полёте — 409 refundInProgress: деньги одной саги не летят поверх другой', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-3', '8-4'], 'Гол');

      const refund = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['8-3'] });
      expect(refund.status).toBe(200);

      const res = await transfer(booking.id, s1.id);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('Сдача мест ещё ждёт вердикта');
    });

    it('сплит-бронь «Скинулись» — 409 splitBooking', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['8-5', '8-6'], 'Доли');
      bookingsRepo.rows.find((r) => r.id === booking.id)!.isSplit = true;

      const res = await transfer(booking.id, s1.id);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('доли «Скинулись»');
    });
  });

  describe('вердикт переноса', () => {
    it('SETTLED без денег: бронь переехала, занятость переключена, лист ожидания оповещён, QR жив', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['5-1', '5-2'], 'Переезд');

      outboxRows.length = 0;
      const res = await transfer(booking.id, s1.id);
      expect(res.status).toBe(200);
      await settle(booking.id, 'SETTLED', 'Перенос проведён без доплаты');

      const moved = await freshBooking(booking.id);
      expect(moved.sessionId).toBe(s1.id);
      expect(moved.seats).toEqual(['5-1', '5-2']);
      expect(moved.totalRub).toBe(booking.totalRub);

      // занятость переехала: исходный сеанс освободил, целевой занял
      const before = (
        await request(app.getHttpServer()).get(`/api/sessions/${s0.id}/seats`)
      ).body;
      expect(before.occupied).not.toContain('5-1');
      const after = (
        await request(app.getHttpServer()).get(`/api/sessions/${s1.id}/seats`)
      ).body;
      expect(after.occupied).toContain('5-1');
      expect(after.occupied).toContain('5-2');

      // лист ожидания: места исходного сеанса (событие вышло ДО смены)
      const released = outboxRows.filter(
        (r) => r.routingKey === 'waitlist.seat.released',
      );
      const transferRelease = released.find(
        (r) => (r.payload as { reason?: string }).reason === 'TRANSFER',
      );
      expect(transferRelease).toBeDefined();
      expect(transferRelease?.payload).toMatchObject({
        sessionId: s0.id,
        bookingId: booking.id,
        seats: ['5-1', '5-2'],
      });

      // строка в истории — SETTLED с ведомым воркера
      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/transfers`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({
        status: 'SETTLED',
        processedBy: 'go-worker-1',
        message: 'Перенос проведён без доплаты',
      });

      // QR перечитывает бронь: место валидно и отвечает временем ЦЕЛЕВОГО
      // сеанса (подпись детерминирована бронью+местом+сеансом)
      const canonical = ticketCanonical(
        booking.id,
        '5-1',
        new Date(s1.startsAt),
      );
      const payload = `${canonical}|${signTicket(canonical)}`;
      const qr = await request(app.getHttpServer())
        .post('/api/bookings/tickets/verify')
        .set('Authorization', bearerAdmin)
        .send({ payload });
      expect(qr.body).toMatchObject({
        valid: true,
        seat: '5-1',
        sessionAt: s1.startsAt,
        hall: s1.hall,
      });
    });

    it('SETTLED с доплатой: чек вырос на payRub', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['5-3', '5-4'], 'Дороже');

      // Тарификатор оценил целевой сеанс на 150 ₽ за место дороже афиши
      const baseQuote = pricing.quote.getMockImplementation();
      pricing.quote.mockImplementation(async (input) => ({
        priceRub:
          input.sessionId === s1.id
            ? input.basePriceRub + 150
            : input.basePriceRub,
        basePriceRub: input.basePriceRub,
        factors: [],
        occupied: 0,
        capacity: 80,
      }));
      let transferId: string;
      try {
        const res = await transfer(booking.id, s1.id);
        expect(res.status).toBe(200);
        transferId = res.body.id;
      } finally {
        pricing.quote.mockImplementation(baseQuote!);
      }

      await bookingsService.handleTransferSettled({
        bookingId: booking.id,
        transferId,
        status: 'SETTLED',
        message: 'Доплата проведена',
        processedBy: 'go-worker-1',
        processedAt: new Date().toISOString(),
      });

      const moved = await freshBooking(booking.id);
      expect(moved.sessionId).toBe(s1.id);
      expect(moved.totalRub).toBe(booking.totalRub + 300);
    });

    it('FAILED «банка»: строка закрыта отказом, бронь на исходном, перенос повторяется', async () => {
      const movie = await transferMovie();
      const [s0, s1, s2] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['5-5', '5-6'], 'Отказ');

      await transfer(booking.id, s1.id);
      await settle(booking.id, 'FAILED', 'Шлюз отказал в проведении дельты (код 07)');

      const still = await freshBooking(booking.id);
      expect(still.sessionId).toBe(s0.id);
      expect(still.seats).toEqual(['5-5', '5-6']);
      expect(still.totalRub).toBe(booking.totalRub);

      // места никуда не делись с исходного сеанса
      const map = (
        await request(app.getHttpServer()).get(`/api/sessions/${s0.id}/seats`)
      ).body;
      expect(map.occupied).toContain('5-5');

      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/transfers`)
        .set('Authorization', bearer)).body;
      expect(history[0]).toMatchObject({
        status: 'FAILED',
        message: 'Шлюз отказал в проведении дельты (код 07)',
      });

      // после отказа перенос повторяется — гвард смотрит только PENDING
      const retry = await transfer(booking.id, s2.id);
      expect(retry.status).toBe(200);
    });

    it('ределивери вердикта по SETTLED-строке — пропуск без двойного переезда', async () => {
      const movie = await transferMovie();
      const [s0, s1] = movie.sessions;
      const booking = await confirmedBooking(s0.id, ['4-1', '4-2'], 'Повтор');

      await transfer(booking.id, s1.id);
      await settle(booking.id, 'SETTLED', 'Перенос проведён без доплаты');
      const afterFirst = await freshBooking(booking.id);

      // тот же вердикт пришёл ещё раз (retry воркера) — идемпотентно
      await settle(booking.id, 'SETTLED', 'Перенос проведён без доплаты');
      const afterSecond = await freshBooking(booking.id);

      expect(afterSecond.sessionId).toBe(afterFirst.sessionId);
      expect(afterSecond.seats).toEqual(afterFirst.seats);
      expect(afterSecond.totalRub).toBe(afterFirst.totalRub);
    });
  });
});
