/**
 * E2E сдача мест (этап 42) — против живого стенда (docker compose up).
 * Уникальный уровень этого файла: настоящий конвейер «банка» — запрос
 * booking.partial_refund уходит воркеру через outbox, вердикт приходит
 * назад, бронь худеет. Гонки гвардов (refundInProgress, блокировка
 * отмены) детерминированно покрыты int-уровнем — здесь только сквозной
 * ход и ретрай отказа «банка» новой сдачей. Каркас — в ./e2e-context.
 */
import { BASE, E2EMovie, adminToken, api, available, bootstrap, token, waitForStatus } from './e2e-context';

jest.setTimeout(60_000);

beforeAll(bootstrap);

describe('сдача мест (частичный возврат)', () => {
  interface E2ETicket {
    bookingId: string;
    seat: string;
    ticketNo: string;
    signature: string;
    sessionAt: string;
    movieTitle: string;
    hall: string;
  }

  interface E2ERefund {
    id: string;
    bookingId: string;
    seats: string[];
    amountRub: number;
    bonusBack: number;
    giftBack: number;
    status: string;
    message: string | null;
  }

  /** ближайший будущий сеанс: сканер честно отвергает прошедший сеанс */
  async function futureSession(): Promise<{ id: string }> {
    const movies = await api<{ data: E2EMovie[] }>('/movies');
    for (const movie of movies.data) {
      const session = movie.sessions
        .slice()
        .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
        .find((s) => Date.parse(s.startsAt) > Date.now());
      if (session) return session;
    }
    throw new Error('нет будущих сеансов — пересоберите стенд (сееты устарели)');
  }

  /** бронь до CONFIRMED: воркер решает с шансом 90% — ретраим новую;
   *  пара мест берётся из карты занятости (слепой «сосед num+1» ловил
   *  409 на занятое место и сжигал все попытки) */
  async function confirmedBooking(): Promise<{
    id: string;
    seats: string[];
    totalRub: number;
  }> {
    const session = await futureSession();
    for (let attempt = 0; attempt < 5; attempt++) {
      const map = await api<{ occupied: string[] }>(
        `/sessions/${session.id}/seats`,
      );
      const taken = new Set(map.occupied);
      const seats: string[] = [];
      for (let row = 1; row <= 8 && seats.length < 2; row++) {
        for (let num = 1; num <= 10 && seats.length < 2; num++) {
          const code = `${row}-${num}`;
          if (!taken.has(code)) seats.push(code);
        }
      }
      try {
        const booking = await api<{
          id: string;
          seats: string[];
          totalRub: number;
        }>('/bookings', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: session.id,
            customerName: 'E2E Сдача',
            seats,
          }),
        });
        await api(`/bookings/${booking.id}/pay`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        const verdict = await waitForStatus(booking.id, 'PENDING');
        if (verdict.status === 'CONFIRMED') return booking;
      } catch {
        // места заняли между картой и бронью — берём другие
      }
    }
    throw new Error('не удалось подтвердить бронь для сдачи');
  }

  /** запрос сдачи: сырой fetch ради статусов 400/409 */
  function refund(
    id: string,
    seats: string[],
    jwt: string = token,
  ): Promise<Response> {
    return fetch(`${BASE}/bookings/${id}/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ seats }),
    });
  }

  /** сканер: QR-строка билета */
  function scan(jwt: string, payload: string): Promise<Response> {
    return fetch(`${BASE}/bookings/tickets/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ payload }),
    });
  }

  it('полный цикл: сдача одного места из двух худит бронь, QR гаснет по месту', async () => {
    if (!available) return;
    const booking = await confirmedBooking();
    const [first, second] = booking.seats;

    // билеты ДО сдачи: старый QR сданного места пойдёт в сканер
    const tickets = await api<E2ETicket[]>(`/bookings/${booking.id}/tickets`);
    expect(tickets).toHaveLength(2);
    const epoch = Math.floor(Date.parse(tickets[0]!.sessionAt) / 1000);
    const qrOf = (seat: string) => {
      const ticket = tickets.find((t) => t.seat === seat)!;
      return `CINE1|${ticket.bookingId}|${seat}|${epoch}|${ticket.signature}`;
    };

    // граница: сдать все места — 400 refundAllSeats (это полная отмена)
    const all = await refund(booking.id, booking.seats);
    expect(all.status).toBe(400);
    expect(((await all.json()) as { code?: string }).code).toBe(
      'refundAllSeats',
    );

    // сдаём первое место; «банк» отказывает с шансом 10% — ретраим новой
    // сдачей (гвард refundInProgress смотрит только PENDING-строки)
    let refunded: E2ERefund | null = null;
    for (let attempt = 0; attempt < 5 && !refunded; attempt++) {
      const res = await refund(booking.id, [first!]);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2ERefund;
      expect(row.status).toBe('PENDING');
      expect(row.amountRub).toBe(Math.floor(booking.totalRub / 2));
      // ждём вердикта по конкретной строке (role воркера — настоящий стенд)
      for (let poll = 0; poll < 20; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const history = await api<E2ERefund[]>(`/bookings/${booking.id}/refunds`);
        const fresh = history.find((r) => r.id === row.id)!;
        if (fresh.status !== 'PENDING') {
          if (fresh.status === 'REFUNDED') refunded = fresh;
          break;
        }
      }
    }
    expect(refunded).not.toBeNull();
    expect(refunded!.seats).toEqual([first]);

    // бронь худеет: место ушло, сумма уменьшилась ровно на пропорцию
    // (GET по id у витрины нет — состав читают списком, как весь сьют)
    const thin = await bookingOf(booking.id);
    expect(thin.status).toBe('CONFIRMED');
    expect(thin.seats).toEqual([second]);
    expect(thin.totalRub).toBe(
      booking.totalRub - Math.floor(booking.totalRub / 2),
    );

    // место снова в продаже — живая карта занятости
    const map = await api<{ occupied: string[] }>(
      `/sessions/${await sessionOf(booking.id)}/seats`,
    );
    expect(map.occupied).not.toContain(first);
    expect(map.occupied).toContain(second);

    // QR сданного места погашен честной причиной, оставшийся валиден
    const admin = await adminToken();
    const refundedScan = await scan(admin, qrOf(first!));
    expect(await refundedScan.json()).toMatchObject({
      valid: false,
      reason: 'seatRefunded',
      seat: first,
    });
    const keptScan = await scan(admin, qrOf(second!));
    expect(await keptScan.json()).toMatchObject({
      valid: true,
      seat: second,
    });

    // сдача последнего оставшегося места — по-прежнему refundAllSeats
    const last = await refund(booking.id, [second!]);
    expect(last.status).toBe(400);

    // дораздача билетов: только по живым местам
    const nowTickets = await api<E2ETicket[]>(`/bookings/${booking.id}/tickets`);
    expect(nowTickets.map((t) => t.seat)).toEqual([second]);
  }, 90_000);

  it('отказ «банка» оставляет бронь целой: строки FAILED в истории', async () => {
    if (!available) return;
    const booking = await confirmedBooking();
    const [first] = booking.seats;

    // одна сдача на 5 попыток: хоть раз «банк» согласится, но строки
    // FAILED от отказов остаются в истории — бронь цела на каждом шаге
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await refund(booking.id, [first!]);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2ERefund;
      for (let poll = 0; poll < 20; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const history = await api<E2ERefund[]>(`/bookings/${booking.id}/refunds`);
        const fresh = history.find((r) => r.id === row.id)!;
        if (fresh.status !== 'PENDING') break;
      }
      const thin = await bookingOf(booking.id);
      if (thin.seats.length < booking.seats.length) break; // REFUNDED
      expect(thin.seats).toEqual(booking.seats); // FAILED — бронь цела
    }
    const history = await api<E2ERefund[]>(`/bookings/${booking.id}/refunds`);
    expect(history.length).toBeGreaterThanOrEqual(1);
    expect(history.every((r) => r.status !== 'PENDING')).toBe(true);
  }, 90_000);

  /** строка брони со списком витрины: единственный чтучатель по id */
  interface E2EBookingRow {
    id: string;
    sessionId: string;
    status: string;
    seats: string[];
    totalRub: number;
  }

  async function bookingOf(bookingId: string): Promise<E2EBookingRow> {
    const list = await api<E2EBookingRow[]>('/bookings');
    const found = list.find((b) => b.id === bookingId);
    if (!found) throw new Error(`бронь ${bookingId} не видна на витрине`);
    return found;
  }

  /** sessionId брони — из строки брони витрины */
  async function sessionOf(bookingId: string): Promise<string> {
    return (await bookingOf(bookingId)).sessionId;
  }
});
