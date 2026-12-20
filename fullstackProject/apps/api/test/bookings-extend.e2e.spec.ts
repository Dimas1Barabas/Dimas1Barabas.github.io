/**
 * E2E дополнение брони местами того же сеанса (этап 48) — против живого
 * стенда (docker compose up). Уникальный уровень этого файла: живой
 * конвейер денежной саги добора — запрос booking.extend_requested уходит
 * воркеру через outbox, «банк» проводит доплату таймингами оплаты
 * (1,2–2,8 с, ~90% успеха), вердикт booking.extend_settled добавляет
 * места той же транзакцией: состав и чек растут, занятость только
 * прибавляется, прежние QR живы — дополнение не отнимает мест. Отказы
 * саги ровно два: «банк» и гонка «место купили между запросом и
 * вердиктом» — первая ловится ретраем новой строки, вторая финальным
 * гвардом API на применении вердикта, здесь она ловится живьём
 * (неоплаченная бронь держит occupancy не хуже подтверждённой). Гварды
 * состава, окна и полёта детерминированно покрыты int-уровнем
 * (13 спеков) — на живом стенде оживают на посаженном фильме.
 * Каркас — в ./e2e-context.
 */
import {
  BASE,
  E2EMovie,
  adminToken,
  api,
  available,
  bootstrap,
  freeSeats,
  token,
  waitForStatus,
} from './e2e-context';

jest.setTimeout(60_000);

beforeAll(bootstrap);

/** строка booking_extends витрины — форма BookingExtendDto */
interface E2EExtend {
  id: string;
  bookingId: string;
  sessionId: string;
  fromSeats: string[];
  addSeats: string[];
  payRub: number;
  status: string;
  message: string | null;
  processedBy: string | null;
  processedAt: string | null;
  createdAt: string;
}

/** карточка билета: QR-строку фронт собирает из этих полей */
interface E2ETicket {
  bookingId: string;
  seat: string;
  sessionAt: string;
  signature: string;
}

/** посаженный фильм: сеансы с выверенным временем (см. plantMovie) */
interface PlantedMovie {
  /** +2 суток: окно правил EXTEND_MIN_HOURS_BEFORE=2 открыто с запасом
   *  при любой длительности рана */
  main: { id: string; startsAt: string };
  /** +60 минут — внутри окна правил: гвард windowClosed */
  soon: { id: string };
}

/**
 * Админ сажает свой фильм: дополнению не нужны денежные пары (цена
 * места в сеансе едина, доплата = цена × добавляемые места), только
 * время. Будущий сеанс +2 суток держит окно открытым, +60 минут
 * попадает внутрь окна EXTEND_MIN_HOURS_BEFORE=2 — сеанс-рамка у
 * дополнения один и тот же, окно отсчитывается от него же.
 */
async function plantMovie(): Promise<PlantedMovie> {
  const admin = await adminToken();
  // моменты считаются один раз: повторный вызов на границе часа увёл бы
  // ключ поиска от сеанса, посаженного этим же выражением строкой выше
  const main = new Date(Date.now() + 2 * 86_400_000);
  const soon = new Date(Date.now() + 3600_000);
  const created = await api<
    E2EMovie & { sessions: { id: string; hall: string; startsAt: string }[] }
  >('/movies', {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin}` },
    body: JSON.stringify({
      title: `E2E Дополнение ${Date.now()}`,
      description:
        'Фильм живёт одной жизнью с e2e-конвейером дополнения: сеанс-рамка будущего окна и сеанс внутри окна.',
      genre: 'драма',
      genreIcon: '🎟️',
      durationMin: 100,
      priceRub: 400,
      hue: 170,
      sessions: [main, soon].map((t) => ({
        hall: 'E2E-Макет',
        startsAt: t.toISOString(),
      })),
    }),
  });
  const at = new Map(
    created.sessions.map((s) => [Date.parse(s.startsAt), s.id]!),
  );
  const byTime = (t: Date) => {
    const id = at.get(t.getTime());
    if (!id) throw new Error(`сеанс ${t.toISOString()} не пришёл в ответе создания`);
    return id;
  };
  return {
    main: { id: byTime(main), startsAt: main.toISOString() },
    soon: { id: byTime(soon) },
  };
}

describe('дополнение брони (сага на живом стенде)', () => {
  /** фильм, посаженный админом: время сеансов выверено под окно правил */
  let planted: PlantedMovie;

  beforeAll(async () => {
    if (!available) return;
    planted = await plantMovie();
  });

  interface E2EBookingRow {
    id: string;
    sessionId: string;
    status: string;
    seats: string[];
    totalRub: number;
  }

  /** строка брони со списком витрины: чтатель по id, как весь сьют */
  async function bookingOf(bookingId: string): Promise<E2EBookingRow> {
    const list = await api<E2EBookingRow[]>('/bookings');
    const found = list.find((b) => b.id === bookingId);
    if (!found) throw new Error(`бронь ${bookingId} не видна на витрине`);
    return found;
  }

  /** подтверждённая бронь на сеансе: «банк» решает с шансом 90% —
   *  ретраим новой брони, места каждый раз перечитываются картой */
  async function confirmedBookingOn(
    sessionId: string,
  ): Promise<{ id: string; seats: string[]; totalRub: number }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const seats = await freeSeats(sessionId, 2);
      try {
        const booking = await api<{ id: string; seats: string[]; totalRub: number }>(
          '/bookings',
          {
            method: 'POST',
            body: JSON.stringify({
              sessionId,
              customerName: 'E2E Дополнение',
              seats,
            }),
          },
        );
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
    throw new Error(`не удалось подтвердить бронь на сеансе ${sessionId}`);
  }

  /** запрос дополнения: сырой fetch ради статусов 400/409 */
  function extend(
    id: string,
    seats: string[],
    jwt: string = token,
  ): Promise<Response> {
    return fetch(`${BASE}/bookings/${id}/extend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ seats }),
    });
  }

  /** история дополнений брони — свежие сверху */
  function extendsOf(id: string): Promise<E2EExtend[]> {
    return api<E2EExtend[]>(`/bookings/${id}/extends`);
  }

  /**
   * Ждёт вердикта воркера по строке дополнения (статус ≠ PENDING).
   * Доплата едет через «банк» с таймингами оплаты, применённый вердикт
   * — через конвейер (outbox → Курьер → брокер → воркер → брокер →
   * API); на холодном стенде лаг доходит до ~25 с (ран 491) — бюджет
   * 75×0,7 с ≈ 52 с оставляем, как у переноса и пересадки: честному
   * вердикту хватает с запасом, а отказ несёт последнее состояние.
   */
  async function awaitVerdict(row: E2EExtend): Promise<E2EExtend> {
    let last: E2EExtend | undefined;
    for (let poll = 0; poll < 75; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const history = await extendsOf(row.bookingId);
      const fresh = history.find((e) => e.id === row.id);
      if (fresh) last = fresh;
      if (fresh && fresh.status !== 'PENDING') return fresh;
    }
    throw new Error(
      `дополнение ${row.id} не получило вердикта воркера; последнее состояние: ` +
        `${last ? `${last.status} (processedBy=${last.processedBy ?? 'null'})` : 'строка исчезла из истории'}`,
    );
  }

  /** POST сканера: QR-строка билета (админский контур контролёра) */
  function scan(jwt: string, payload: string) {
    return fetch(`${BASE}/bookings/tickets/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ payload }),
    });
  }

  /** QR-строка билета: фронт собирает CINE1|bookingId|seat|epoch|sig */
  function qrOf(ticket: E2ETicket): string {
    const epoch = Math.floor(Date.parse(ticket.sessionAt) / 1000);
    return `CINE1|${ticket.bookingId}|${ticket.seat}|${epoch}|${ticket.signature}`;
  }

  it('полный цикл с доплатой: вердикт SETTLED растит состав и чек, прежние QR живы', async () => {
    if (!available) return;
    const session = planted.main;

    // план от Тарификатора: витринная котировка и цена саги совпадают
    // (уровень владельца 0 — факторы действуют одинаково)
    const quote = await api<{ priceRub: number; sessionAt: string }>(
      `/sessions/${session.id}/price`,
    );

    const booking = await confirmedBookingOn(session.id);
    // карточки прежних мест: их QR обязан выжить после дополнения
    const ticketsBefore = await api<E2ETicket[]>(
      `/bookings/${booking.id}/tickets`,
    );
    expect(ticketsBefore.map((t) => t.seat).sort()).toEqual(
      [...booking.seats].sort(),
    );

    const add = await freeSeats(session.id, 1);

    // «банк» отклоняет доплату с шансом 10% — ретраим новой строкой
    // (гвард extendInProgress смотрит только PENDING), отказы копятся
    let settled: E2EExtend | null = null;
    for (let attempt = 0; attempt < 5 && !settled; attempt++) {
      const res = await extend(booking.id, add);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2EExtend;
      expect(row.status).toBe('PENDING');
      expect(row.sessionId).toBe(session.id);
      expect(row.fromSeats).toEqual([...booking.seats].sort());
      expect(row.addSeats).toEqual(add);
      // доплата — цена места сеанса × добавляемые места (здесь одно)
      expect(row.payRub).toBe(quote.priceRub);
      expect(row.payRub).toBeGreaterThan(0);

      const verdict = await awaitVerdict(row);
      if (verdict.status === 'SETTLED') {
        settled = verdict;
      } else {
        // FAILED: бронь на прежнем составе — дополнение повторяется
        expect(verdict.status).toBe('FAILED');
        const intact = await bookingOf(booking.id);
        expect(intact.seats).toEqual(booking.seats);
        expect(intact.totalRub).toBe(booking.totalRub);
      }
    }
    expect(settled).not.toBeNull();
    expect(settled!.processedBy).toBe('go-worker-1');
    expect(settled!.message).toContain('Доплата');
    expect(settled!.message).toContain(add.join(', '));

    // бронь выросла: сеанс тот же, состав += добавленные, чек += доплата
    const grown = await bookingOf(booking.id);
    expect(grown.status).toBe('CONFIRMED');
    expect(grown.sessionId).toBe(session.id);
    expect(grown.seats).toEqual([...booking.seats, ...add].sort());
    expect(grown.totalRub).toBe(booking.totalRub + settled!.payRub);

    // занятость только добавилась: прежние места живы, новые заняты
    const map = await api<{ occupied: string[] }>(
      `/sessions/${session.id}/seats`,
    );
    for (const seat of [...booking.seats, ...add]) {
      expect(map.occupied).toContain(seat);
    }

    // билеты перечитывают бронь: карточки по выросшему составу
    const ticketsAfter = await api<E2ETicket[]>(
      `/bookings/${booking.id}/tickets`,
    );
    expect(ticketsAfter.map((t) => t.seat).sort()).toEqual(
      [...booking.seats, ...add].sort(),
    );

    // сканер: новый QR валиден, прежний НЕ погашен — дополнение не
    // отнимает мест (отличие от пересадки с её seatReseated)
    const admin = await adminToken();
    const oldTicket = ticketsBefore[0]!;
    const scannedOld = await scan(admin, qrOf(oldTicket));
    expect(scannedOld.status).toBe(200);
    expect(await scannedOld.json()).toMatchObject({ valid: true, reason: null });
    const newTicket = ticketsAfter.find((t) => t.seat === add[0])!;
    const scannedNew = await scan(admin, qrOf(newTicket));
    expect(scannedNew.status).toBe(200);
    expect(await scannedNew.json()).toMatchObject({ valid: true, reason: null });

    // история: строка дополнения с вердиктом воркера свежая сверху
    const history = await extendsOf(booking.id);
    expect(history[0]).toMatchObject({ id: settled!.id, status: 'SETTLED' });
    // таймаут 240 с: до четырёх отказов «банка» с холодным вердиктом
    // (~25 с каждая, ран 491) — 120 с рвало вторую попытку
  }, 240_000);

  it('гварды: неоплаченная, состав, чужие места, гонка дополнений и окно правил', async () => {
    if (!available) return;
    const session = planted.main;

    // неоплаченная бронь: сага не стартует (гвард до плана и топологии)
    const seats = await freeSeats(session.id, 2);
    const unpaid = await api<{ id: string }>('/bookings', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.id,
        customerName: 'E2E Дополнение',
        seats,
      }),
    });
    const notConfirmed = await extend(unpaid.id, await freeSeats(session.id, 1));
    expect(notConfirmed.status).toBe(409);
    expect(((await notConfirmed.json()) as { code?: string }).code).toBe(
      'bookingNotConfirmed',
    );

    const booking = await confirmedBookingOn(session.id);

    // свои места: план не собран (400) — своё место уже в чеке
    const own = await extend(booking.id, [...booking.seats].reverse());
    expect(own.status).toBe(400);
    const ownBody = (await own.json()) as { code: string; seats: string[] };
    expect(ownBody.code).toBe('ownSeats');
    expect([...ownBody.seats].sort()).toEqual([...booking.seats].sort());

    // пустой набор: раньше домена ловит DTO-гвард @ArrayMinSize(1)
    const empty = await extend(booking.id, []);
    expect(empty.status).toBe(400);
    expect(JSON.stringify(await empty.json())).toContain('хотя бы одно место');

    // мусорные коды: честный 400 со списком (по залу — 98-й ряд раньше 99-го)
    const invalid = await extend(booking.id, ['99-99', '98-98']);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: 'invalidSeats',
      seats: ['98-98', '99-99'],
    });

    // чужие места: соседняя бронь держит — 409 со списком. Состав, а не
    // порядок: API сортирует compareSeats (числовой — «1-9» раньше
    // «1-10»), дефолтный .sort() дал бы лексикографику
    const rival = await confirmedBookingOn(session.id);
    const taken = await extend(booking.id, rival.seats);
    expect(taken.status).toBe(409);
    const takenBody = (await taken.json()) as { code: string; seats: string[] };
    expect(takenBody.code).toBe('seatsTaken');
    expect([...takenBody.seats].sort()).toEqual([...rival.seats].sort());

    // гонка дополнений: доплата летит «банку» (1,2–2,8 с), второй
    // запрос в это окно ловит extendInProgress — PENDING-строка мест
    // на цели не держит, добавляемое место свободно честно
    const pair = await freeSeats(session.id, 2);
    const first = await extend(booking.id, [pair[0]!]);
    expect(first.status).toBe(200);
    const row = (await first.json()) as E2EExtend;
    expect(row.status).toBe('PENDING');
    const second = await extend(booking.id, [pair[1]!]);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code?: string }).code).toBe(
      'extendInProgress',
    );

    // вердикт первой строки: не оставляем PENDING висеть
    await awaitVerdict(row);

    // окно правил: сеанс-рамка через 60 минут (< EXTEND_MIN_HOURS_BEFORE=2)
    const rush = await confirmedBookingOn(planted.soon.id);
    const closed = await extend(rush.id, await freeSeats(planted.soon.id, 1));
    expect(closed.status).toBe(409);
    expect(((await closed.json()) as { code?: string }).code).toBe(
      'windowClosed',
    );
  }, 180_000);

  it('гонка мест: место успели купить до вердикта — FAILED, бронь на прежних, повтор доигрывает', async () => {
    if (!available) return;
    const session = planted.main;

    const booking = await confirmedBookingOn(session.id);
    let held: string[] = [];
    let heldTotal = 0;

    let raced: E2EExtend | null = null;
    let racedSeat = '';
    for (let attempt = 0; attempt < 6 && !raced; attempt++) {
      // состав и чек перечитываются: неудачные попытки с SETTLED
      // (вердикт обогнал сквоттера) честно растят бронь — гонка
      // ищется относительно текущего состояния, не исходного
      const current = await bookingOf(booking.id);
      held = current.seats;
      heldTotal = current.totalRub;
      const add = await freeSeats(session.id, 1);
      const res = await extend(booking.id, add);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2EExtend;

      // занимаем целевое место чужой бронью СРАЗУ: дополнение не
      // резервирует цель — на этом окне и живёт гонка. PENDING_PAYMENT
      // держит occupancy не хуже CONFIRMED; если вердикт уже применился,
      // бронирование ловит 409 — попытка проиграна, берём свежее место.
      // Отказ «банка» (10%) гонкой не считается: место свободно, строка
      // FAILED без «успели занять» — попытка тоже переигрывается
      let squatterBooked = true;
      try {
        await api('/bookings', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: session.id,
            customerName: 'E2E Гонка мест',
            seats: [add[0]!],
          }),
        });
      } catch {
        squatterBooked = false;
      }

      const verdict = await awaitVerdict(row);
      if (squatterBooked && verdict.message?.includes('успели занять')) {
        // место держит сосед — финальный гвард вердикта обязан отказать
        raced = verdict;
        racedSeat = add[0]!;
      } else if (squatterBooked) {
        // «банк» отклонил раньше финального гварда: FAILED без гонки
        expect(verdict.status).toBe('FAILED');
      } else {
        expect(verdict.status).toBe('SETTLED');
      }
    }
    expect(raced).not.toBeNull();
    expect(raced!.status).toBe('FAILED');

    // отказ честный: сообщение называет занятое место
    expect(raced!.message).toContain('успели занять');
    expect(raced!.message).toContain(racedSeat);

    // бронь на прежнем составе, сеанс и чек не тронуты
    const intact = await bookingOf(booking.id);
    expect(intact.status).toBe('CONFIRMED');
    expect(intact.sessionId).toBe(session.id);
    expect(intact.seats).toEqual(held);
    expect(intact.totalRub).toBe(heldTotal);

    // занятое место держит сосед, места брони при ней
    const map = await api<{ occupied: string[] }>(
      `/sessions/${session.id}/seats`,
    );
    expect(map.occupied).toContain(racedSeat);
    for (const seat of held) {
      expect(map.occupied).toContain(seat);
    }

    // повтор доигрывает: свежее место, вердикт SETTLED, история без
    // PENDING (шанс шести отказов «банка» подряд — 1e-6)
    let settled: E2EExtend | null = null;
    for (let attempt = 0; attempt < 6 && !settled; attempt++) {
      const retry = await extend(booking.id, await freeSeats(session.id, 1));
      expect(retry.status).toBe(200);
      const verdict = await awaitVerdict((await retry.json()) as E2EExtend);
      if (verdict.status === 'SETTLED') {
        settled = verdict;
      } else {
        expect(verdict.message).toContain('Банк отклонил');
      }
    }
    expect(settled).not.toBeNull();
    const grown = await bookingOf(booking.id);
    expect(grown.seats).toEqual([...held, settled!.addSeats[0]!].sort());
    const history = await extendsOf(booking.id);
    expect(history.every((e) => e.status !== 'PENDING')).toBe(true);
    expect(history[0]).toMatchObject({ id: settled!.id, status: 'SETTLED' });
  }, 240_000);
});
