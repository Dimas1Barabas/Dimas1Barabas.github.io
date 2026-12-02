/**
 * Сдача мест (этап 42): HTTP-контракт частичного возврата.
 * POST /bookings/:id/refund рождает строку PENDING и событие
 * booking.partial_refund в outbox; вердикт booking.partial_refunded
 * худит бронь (места уходят, суммы уменьшаются) или закрывает строку
 * отказом; QR сданного места отвечает seatRefunded; отмена брони
 * блокируется, пока сдача в полёте.
 * Бутстрап и фейки — в ./int-harness; роль воркера играет спека.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { BookingsService } from '../src/bookings/bookings.service';
import { signTicket, ticketCanonical } from '../src/bookings/ticket.logic';
import { buildHttpIntApp, requestCatalog, type MovieDtoJson } from './int-harness';

describe('CineBooking API: сдача мест (фейковые зависимости)', () => {
  let app: INestApplication;
  let bookingsService: BookingsService;
  let outboxRows: { routingKey: string; payload: object }[];
  let bearer: string;
  let bearerB: string;
  let bearerAdmin: string;

  let catalog: () => Promise<MovieDtoJson[]>;

  beforeAll(async () => {
    const h = await buildHttpIntApp();
    app = h.app;
    bookingsService = h.bookingsService;
    outboxRows = h.outboxRows;
    bearer = h.bearer;
    bearerB = h.bearerB;
    bearerAdmin = h.bearerAdmin;
    catalog = () => requestCatalog(app);
  });

  afterAll(async () => {
    await app.close();
  });

  /** создаёт и оплачивает бронь (create → pay → вердикт) — готова к сдаче */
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

  describe('запрос сдачи', () => {
    it('сдаёт одно место: строка PENDING с пропорциями, outbox-событие', async () => {
      const movies = await catalog();
      const session = movies[0].sessions[0];
      const booking = await confirmedBooking(session.id, ['1-1', '1-2'], 'Сдача');

      outboxRows.length = 0;
      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['1-1'] });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        bookingId: booking.id,
        seats: ['1-1'],
        status: 'PENDING',
        // каталог сеанс-зависим; пропорция ровно половина чека
        amountRub: Math.floor(booking.totalRub / 2),
        bonusBack: 0,
        giftBack: 0,
        cashbackBack: 0,
      });

      const events = outboxRows.filter(
        (r) => r.routingKey === 'booking.partial_refund',
      );
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        bookingId: booking.id,
        refundId: res.body.id,
        seats: ['1-1'],
        amountRub: Math.floor(booking.totalRub / 2),
      });

      // история сдач — владельцу
      const history = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/refunds`)
        .set('Authorization', bearer);
      expect(history.status).toBe(200);
      expect(history.body).toHaveLength(1);
      expect(history.body[0].status).toBe('PENDING');
    });

    it('гость не в системе — 401; чужак — 403; нет брони — 404', async () => {
      const movies = await catalog();
      const session = movies[1].sessions[0];
      const booking = await confirmedBooking(session.id, ['2-1', '2-2'], 'Гость');

      const anon = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .send({ seats: ['2-1'] });
      expect(anon.status).toBe(401);

      const stranger = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearerB)
        .send({ seats: ['2-1'] });
      expect(stranger.status).toBe(403);

      const history403 = await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/refunds`)
        .set('Authorization', bearerB);
      expect(history403.status).toBe(403);

      const missing = await request(app.getHttpServer())
        .post('/api/bookings/00000000-0000-4000-8000-000000000009/refund')
        .set('Authorization', bearer)
        .send({ seats: ['1-1'] });
      expect(missing.status).toBe(404);
    });

    it('не подтверждённая бронь — 409 bookingNotConfirmed', async () => {
      const movies = await catalog();
      const session = movies[1].sessions[0];
      const created = (
        await request(app.getHttpServer()).post('/api/bookings').set('Authorization', bearer).send({
          sessionId: session.id,
          customerName: 'Ждёт',
          seats: ['2-3', '2-4'],
        })
      ).body;

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${created.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['2-3'] });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('подтверждённой');
    });

    it('сдать все места — 400 refundAllSeats; чужие места — 409 unknownSeats', async () => {
      const movies = await catalog();
      const session = movies[1].sessions[0];
      const booking = await confirmedBooking(session.id, ['2-5', '2-6'], 'Границы');

      const all = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['2-5', '2-6'] });
      expect(all.status).toBe(400);
      expect(all.body.message).toContain('отмените бронь целиком');

      const unknown = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['8-8'] });
      expect(unknown.status).toBe(409);
      expect(unknown.body.message).toContain('8-8');
    });

    it('вторая сдача до вердикта — 409 refundInProgress', async () => {
      const movies = await catalog();
      const session = movies[2].sessions[0];
      const booking = await confirmedBooking(session.id, ['3-1', '3-2'], 'Гонка');

      const first = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['3-1'] });
      expect(first.status).toBe(200);

      const second = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['3-2'] });
      expect(second.status).toBe(409);
      expect(second.body.message).toContain('вердикта');
    });

    it('отмена брони блокируется, пока сдача в полёте — 409 refundInProgress', async () => {
      const movies = await catalog();
      const session = movies[2].sessions[0];
      const booking = await confirmedBooking(session.id, ['3-3', '3-4'], 'Блокировка');

      await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['3-3'] });

      const res = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/cancel`)
        .set('Authorization', bearer);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('вердикта');

      // откат транзакции отмены: бронь осталась CONFIRMED
      const list = (await request(app.getHttpServer()).get('/api/bookings')).body;
      const still = list.find((b: { id: string }) => b.id === booking.id);
      expect(still.status).toBe('CONFIRMED');
    });
  });

  describe('вердикт сдачи', () => {
    it('REFUNDED: бронь худеет, места свободны, история REFUNDED', async () => {
      const movies = await catalog();
      const session = movies[3].sessions[0];
      const booking = await confirmedBooking(session.id, ['4-1', '4-2'], 'Успех');

      await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['4-1'] });

      // то, что в реальном стеке делает Go ticket-worker
      await bookingsService.handlePartialRefunded({
        bookingId: booking.id,
        refundId: (await request(app.getHttpServer())
          .get(`/api/bookings/${booking.id}/refunds`)
          .set('Authorization', bearer)).body[0].id,
        status: 'REFUNDED',
        message: 'Возврат зачислен.',
        processedBy: 'go-worker-1',
        processedAt: new Date().toISOString(),
      });

      const list = (await request(app.getHttpServer()).get('/api/bookings')).body;
      const thin = list.find((b: { id: string }) => b.id === booking.id);
      expect(thin.status).toBe('CONFIRMED');
      expect(thin.seats).toEqual(['4-2']);
      expect(thin.totalRub).toBe(booking.totalRub - Math.floor(booking.totalRub / 2));

      const map = await request(app.getHttpServer())
        .get(`/api/sessions/${session.id}/seats`);
      expect(map.body.occupied).not.toContain('4-1');
      expect(map.body.occupied).toContain('4-2');

      // сигнал листу ожидания — сдаваемые места, причина PARTIAL_REFUND
      const released = outboxRows.filter(
        (r) => r.routingKey === 'waitlist.seat.released',
      );
      const partial = released.find(
        (r) => (r.payload as { reason?: string }).reason === 'PARTIAL_REFUND',
      );
      expect(partial).toBeDefined();
      expect(partial?.payload).toMatchObject({ seats: ['4-1'] });

      // строка в истории — REFUNDED
      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/refunds`)
        .set('Authorization', bearer)).body;
      expect(history[0].status).toBe('REFUNDED');
    });

    it('REFUND_FAILED: строка FAILED, бронь цела, сдача повторяется', async () => {
      const movies = await catalog();
      const session = movies[3].sessions[0];
      const booking = await confirmedBooking(session.id, ['4-3', '4-4'], 'Отказ');

      await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['4-3'] });

      await bookingsService.handlePartialRefunded({
        bookingId: booking.id,
        refundId: (await request(app.getHttpServer())
          .get(`/api/bookings/${booking.id}/refunds`)
          .set('Authorization', bearer)).body[0].id,
        status: 'REFUND_FAILED',
        message: 'Банк отклонил возврат (код 42).',
        processedBy: 'go-worker-1',
        processedAt: new Date().toISOString(),
      });

      const list = (await request(app.getHttpServer()).get('/api/bookings')).body;
      const still = list.find((b: { id: string }) => b.id === booking.id);
      expect(still.status).toBe('CONFIRMED');
      expect(still.seats).toEqual(['4-3', '4-4']);
      expect(still.totalRub).toBe(booking.totalRub);

      const history = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/refunds`)
        .set('Authorization', bearer)).body;
      expect(history[0].status).toBe('FAILED');

      // после отказа можно сдать заново — гвард смотрит только PENDING
      const retry = await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['4-3'] });
      expect(retry.status).toBe(200);
    });

    it('ределивери вердикта по REFUNDED-строке — пропуск без двойного худения', async () => {
      const movies = await catalog();
      const session = movies[4].sessions[0];
      const booking = await confirmedBooking(session.id, ['5-1', '5-2'], 'Идемпотент');

      await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['5-1'] });
      const refundId = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/refunds`)
        .set('Authorization', bearer)).body[0].id;

      await bookingsService.handlePartialRefunded({
        bookingId: booking.id,
        refundId,
        status: 'REFUNDED',
        message: 'Возврат зачислен.',
        processedBy: 'go-worker-1',
        processedAt: new Date().toISOString(),
      });
      const afterFirst = (await request(app.getHttpServer()).get('/api/bookings')).body
        .find((b: { id: string }) => b.id === booking.id);

      await bookingsService.handlePartialRefunded({
        bookingId: booking.id,
        refundId,
        status: 'REFUNDED',
        message: 'Возврат зачислен.',
        processedBy: 'go-worker-1',
        processedAt: new Date().toISOString(),
      });
      const afterSecond = (await request(app.getHttpServer()).get('/api/bookings')).body
        .find((b: { id: string }) => b.id === booking.id);

      expect(afterSecond.seats).toEqual(afterFirst.seats);
      expect(afterSecond.totalRub).toBe(afterFirst.totalRub);
    });

    it('QR сданного места — seatRefunded, оставшегося — валиден', async () => {
      const movies = await catalog();
      const session = movies[4].sessions[0];
      const booking = await confirmedBooking(session.id, ['5-3', '5-4'], 'Сканер');

      await request(app.getHttpServer())
        .post(`/api/bookings/${booking.id}/refund`)
        .set('Authorization', bearer)
        .send({ seats: ['5-3'] });
      const refundId = (await request(app.getHttpServer())
        .get(`/api/bookings/${booking.id}/refunds`)
        .set('Authorization', bearer)).body[0].id;
      await bookingsService.handlePartialRefunded({
        bookingId: booking.id,
        refundId,
        status: 'REFUNDED',
        message: 'Возврат зачислен.',
        processedBy: 'go-worker-1',
        processedAt: new Date().toISOString(),
      });

      const verify = async (seat: string) => {
        const fresh = (await request(app.getHttpServer()).get('/api/bookings')).body.find(
          (b: { id: string }) => b.id === booking.id,
        );
        // sessionAt из каталога — тот же, что в подписи билетов
        const canonical = ticketCanonical(booking.id, seat, new Date(fresh.sessionAt));
        const payload = `${canonical}|${signTicket(canonical)}`;
        return request(app.getHttpServer())
          .post('/api/bookings/tickets/verify')
          .set('Authorization', bearerAdmin)
          .send({ payload });
      };

      const refunded = await verify('5-3');
      expect(refunded.body).toMatchObject({ valid: false, reason: 'seatRefunded', seat: '5-3' });

      const kept = await verify('5-4');
      expect(kept.body).toMatchObject({ valid: true, seat: '5-4' });
    });
  });
});
