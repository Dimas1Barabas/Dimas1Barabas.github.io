/**
 * «Скинулись» (этап 41): HTTP-контракт долей — деление брони, панель
 * владельца, публичное превью и оплата по коду-приглашению (гостем),
 * стоп обычной оплаты, билеты мест доли, реверс при истечении окна.
 * Бутстрап и фейки — в ./int-harness.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { BookingsService } from '../src/bookings/bookings.service';
import {
  buildHttpIntApp,
  requestCatalog,
  validUuid,
  FakeBookingRepo,
  FakeShareRepo,
  type MovieDtoJson,
} from './int-harness';

describe('CineBooking API: «Скинулись» — доли брони (фейковые зависимости)', () => {
  let app: INestApplication;
  let bookingsService: BookingsService;
  let bookingsRepo: FakeBookingRepo;
  let sharesRepo: FakeShareRepo;
  let outboxRows: { routingKey: string; payload: object }[];
  let bearer: string;
  let bearerB: string;

  /** каждая бронь — свой ряд: фейки живут на весь файл, места не освобождаем */
  let bookingSeq = 0;

  /** бронь на три места сеанса из каталога (ряд ротируется) */
  async function createSplitReadyBooking(): Promise<{
    id: string;
    sessionId: string;
    priceRub: number;
    seats: string[];
  }> {
    const movies = await requestCatalog(app);
    const movie = movies[bookingSeq % movies.length]!;
    const session = movie.sessions[0]!;
    const row = 1 + Math.floor(bookingSeq / movies.length);
    bookingSeq += 1;
    const seats = [`${row}-1`, `${row}-2`, `${row}-3`];
    const res = await request(app.getHttpServer())
      .post('/api/bookings')
      .set('Authorization', bearer)
      .send({ sessionId: session.id, seats });
    expect(res.status).toBe(201);
    return {
      id: res.body.id,
      sessionId: session.id,
      priceRub: movie.priceRub,
      seats,
    };
  }

  /** поделить готовую бронь на «Аню» (одно место) и «Дмитрия» (два) */
  async function splitBooking(booking: {
    id: string;
    seats: string[];
  }): Promise<{ id: string; code: string; amountRub: number; status: string }[]> {
    const res = await request(app.getHttpServer())
      .post(`/api/bookings/${booking.id}/shares`)
      .set('Authorization', bearer)
      .send({
        shares: [
          { seats: [booking.seats[0]!], payerName: 'Аня' },
          { seats: booking.seats.slice(1), payerName: 'Дмитрий' },
        ],
      });
    expect(res.status).toBe(201);
    return res.body.shares;
  }

  beforeAll(async () => {
    const h = await buildHttpIntApp();
    app = h.app;
    bookingsService = h.bookingsService;
    bookingsRepo = h.bookingsRepo;
    sharesRepo = h.sharesRepo;
    outboxRows = h.outboxRows;
    bearer = h.bearer;
    bearerB = h.bearerB;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST /api/bookings/:id/shares', () => {
    it('делит бронь: две доли, суммы по местам, коды-приглашения', async () => {
      const booking = await createSplitReadyBooking();

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearer)
        .send({
          shares: [
            { seats: [booking.seats[0]!], payerName: 'Аня' },
            { seats: booking.seats.slice(1), payerName: 'Дмитрий' },
          ],
        });

      expect(res.status).toBe(201);
      expect(res.body.booking).toMatchObject({ id: booking.id, isSplit: true });
      expect(res.body.shares).toHaveLength(2);
      expect(res.body.shares[0]).toMatchObject({
        payerName: 'Аня',
        seats: [booking.seats[0]!],
        amountRub: booking.priceRub,
        status: 'WAITING',
      });
      expect(res.body.shares[1]).toMatchObject({
        payerName: 'Дмитрий',
        seats: booking.seats.slice(1),
        amountRub: booking.priceRub * 2,
      });
      for (const share of res.body.shares) {
        expect(share.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
      }
    });

    it('401 без токена, 403 чужому, 404 незнакомой брони', async () => {
      const booking = await createSplitReadyBooking();
      const body = {
        shares: [
          { seats: [booking.seats[0]!], payerName: 'Аня' },
          { seats: [booking.seats[1]!], payerName: 'Борис' },
        ],
      };

      const noAuth = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .send(body);
      expect(noAuth.status).toBe(401);

      const alien = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearerB)
        .send(body);
      expect(alien.status).toBe(403);

      const unknown = await request(app.getHttpServer())
        .post(`/api/bookings/${validUuid()}/shares`)
        .set('Authorization', bearer)
        .send(body);
      expect(unknown.status).toBe(404);
    });

    it('409 bookingNotPayable: бронь уже ушла в проведение', async () => {
      const booking = await createSplitReadyBooking();
      const paid = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/pay`)
        .set('Authorization', bearer)
        .send({});
      expect(paid.status).toBe(200);

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearer)
        .send({
          shares: [
            { seats: [booking.seats[0]!], payerName: 'Аня' },
            { seats: booking.seats.slice(1), payerName: 'Дмитрий' },
          ],
        });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'bookingNotPayable', status: 'PENDING' });
    });

    it('409 splitExists: повторное деление закрыто', async () => {
      const booking = await createSplitReadyBooking();
      await splitBooking(booking);

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearer)
        .send({
          shares: [
            { seats: [booking.seats[0]!], payerName: 'Аня' },
            { seats: booking.seats.slice(1), payerName: 'Дмитрий' },
          ],
        });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('splitExists');
    });

    it('409 splitSeatsMismatch: доли не покрыли места брони', async () => {
      const booking = await createSplitReadyBooking();

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearer)
        .send({
          shares: [
            { seats: [booking.seats[0]!], payerName: 'Аня' },
            { seats: [booking.seats[1]!], payerName: 'Борис' },
          ],
        });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'splitSeatsMismatch',
        missing: [booking.seats[2]!],
      });
    });

    it('400: одна доля — это не «скинуться»', async () => {
      const booking = await createSplitReadyBooking();

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearer)
        .send({
          shares: [{ seats: booking.seats, payerName: 'Дмитрий' }],
        });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/bookings/:id/shares и GET /api/shares/:code', () => {
    it('панель владельцу, превью — публично по коду', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);

      const panel = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearer);
      expect(panel.status).toBe(200);
      expect(panel.body).toHaveLength(2);
      expect(panel.body.map((s: { code: string }) => s.code).sort()).toEqual(
        shares.map((s) => s.code).sort(),
      );

      const alien = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/shares`)
        .set('Authorization', bearerB);
      expect(alien.status).toBe(403);

      // превью открыто без токена: страница плательщика живёт гостем
      const preview = await request(app.getHttpServer())
        .get(`/api/shares/${shares[0]!.code}`);
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({
        code: shares[0]!.code,
        payerName: 'Аня',
        amountRub: shares[0]!.amountRub,
        status: 'WAITING',
        progress: { paid: 0, total: 2 },
      });
      expect(preview.body.booking).toMatchObject({
        id: booking.id,
        status: 'PENDING_PAYMENT',
      });
      expect(preview.body.booking.movieTitle).toBeTruthy();
      expect(preview.body.booking.hall).toBeTruthy();

      const unknown = await request(app.getHttpServer()).get('/api/shares/NOPE99');
      expect(unknown.status).toBe(404);
    });
  });

  describe('POST /api/shares/:code/pay', () => {
    it('первая доля: гость платит по коду, бронь ждёт остальных', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);
      outboxRows.length = 0;

      const res = await request(app.getHttpServer())
        .post(`/api/shares/${shares[0]!.code}/pay`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ code: shares[0]!.code, status: 'PAID' });
      expect(res.body.progress).toEqual({ paid: 1, total: 2 });
      expect(res.body.booking.status).toBe('PENDING_PAYMENT');
      // воркера ещё не зовём: booking.created не появлялся
      expect(
        outboxRows.filter((r) => r.routingKey === 'booking.created'),
      ).toHaveLength(0);
    });

    it('последняя доля запускает проведение: booking.created в outbox', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);
      outboxRows.length = 0;

      await request(app.getHttpServer()).post(`/api/shares/${shares[0]!.code}/pay`);
      const res = await request(app.getHttpServer())
        .post(`/api/shares/${shares[1]!.code}/pay`);

      expect(res.status).toBe(200);
      expect(res.body.progress).toEqual({ paid: 2, total: 2 });
      expect(res.body.booking.status).toBe('PENDING');
      const created = outboxRows.find((r) => r.routingKey === 'booking.created');
      expect(created).toBeDefined();
      expect(created!.payload).toMatchObject({
        bookingId: booking.id,
        seats: booking.seats,
        totalRub: booking.priceRub * 3,
      });
    });

    it('двойной клик — 409 shareAlreadyPaid', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);

      await request(app.getHttpServer()).post(`/api/shares/${shares[0]!.code}/pay`);
      const again = await request(app.getHttpServer())
        .post(`/api/shares/${shares[0]!.code}/pay`);

      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'shareAlreadyPaid', status: 'PAID' });
    });

    it('404 незнакомого кода', async () => {
      const res = await request(app.getHttpServer()).post('/api/shares/NOPE99/pay');
      expect(res.status).toBe(404);
    });

    it('истёкшее окно — 409 bookingNotPayable', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);
      await bookingsService.handleExpired({
        bookingId: booking.id,
        message: 'Резерв истёк',
        processedBy: 'go-worker-1',
        expiredAt: new Date().toISOString(),
      });

      const res = await request(app.getHttpServer())
        .post(`/api/shares/${shares[0]!.code}/pay`);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'bookingNotPayable', status: 'EXPIRED' });
    });
  });

  describe('обычная оплата разделённой брони закрыта', () => {
    it('409 splitBooking на POST /bookings/:id/pay', async () => {
      const booking = await createSplitReadyBooking();
      await splitBooking(booking);

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/pay`)
        .set('Authorization', bearer)
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('splitBooking');
    });
  });

  describe('GET /api/shares/:code/tickets', () => {
    it('409 до подтверждения, билеты мест доли — после', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);
      const code = shares[0]!.code;

      const early = await request(app.getHttpServer()).get(`/api/shares/${code}/tickets`);
      expect(early.status).toBe(409);
      expect(early.body.code).toBe('bookingNotConfirmed');

      // вердикт пришёл — плательщик видит QR своих мест
      const row = bookingsRepo.rows.find((r) => r.id === booking.id)!;
      row.status = 'CONFIRMED';
      const res = await request(app.getHttpServer()).get(`/api/shares/${code}/tickets`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({
        bookingId: booking.id,
        seat: booking.seats[0]!,
        ticketNo: expect.stringMatching(/^TK-/),
        signature: expect.any(String),
      });
    });
  });

  describe('реверс оплаченных долей при истечении окна', () => {
    it('оплаченная доля — RELEASED («деньги вернулись»), неоплаченная ждёт', async () => {
      const booking = await createSplitReadyBooking();
      const shares = await splitBooking(booking);

      await request(app.getHttpServer()).post(`/api/shares/${shares[0]!.code}/pay`);
      await bookingsService.handleExpired({
        bookingId: booking.id,
        message: 'Резерв истёк',
        processedBy: 'go-worker-1',
        expiredAt: new Date().toISOString(),
      });

      const paid = await request(app.getHttpServer())
        .get(`/api/shares/${shares[0]!.code}`);
      expect(paid.body.status).toBe('RELEASED');

      const waiting = await request(app.getHttpServer())
        .get(`/api/shares/${shares[1]!.code}`);
      expect(waiting.body.status).toBe('WAITING');
      expect(waiting.body.booking.status).toBe('EXPIRED');
    });
  });
});
