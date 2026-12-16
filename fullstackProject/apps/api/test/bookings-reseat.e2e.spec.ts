/**
 * E2E пересадка мест в рамках сеанса (этап 46) — против живого стенда
 * (docker compose up). Уникальный уровень этого файла: живой конвейер
 * безденежной саги — запрос booking.reseat_requested уходит воркеру
 * через outbox, шестой поток отвечает мгновенным SETTLED без «банка»,
 * вердикт booking.reseat_settled применяет пересадку той же
 * транзакцией: состав брони и занятость переключаются, QR перечитывают
 * бронь — прежние места гаснут с причиной seatReseated. Отказ у саги
 * ровно один — гонка «место заняли между запросом и вердиктом»: её
 * ловит финальный гвард API на применении вердикта, здесь она ловится
 * живьём (неоплаченная бронь держит occupancy не хуже подтверждённой).
 * Гварды состава и окна детерминированно покрыты int-уровнем
 * (12 спеков) — на живом стенде они оживают на посаженном фильме.
 * Каркас — в ./e2e-context.
 */
import {
  BASE,
  E2EMovie,
  adminToken,
  api,
  available,
  bootstrap,
  token,
  waitForStatus,
} from './e2e-context';

jest.setTimeout(60_000);

beforeAll(bootstrap);

/** строка booking_reseats витрины — форма BookingReseatDto */
interface E2EReseat {
  id: string;
  bookingId: string;
  sessionId: string;
  fromSeats: string[];
  toSeats: string[];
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
  /** +2 суток: окно правил RESEAT_MIN_HOURS_BEFORE=2 открыто с запасом */
  main: { id: string; startsAt: string };
  /** +60 минут — внутри окна правил: гвард windowClosed */
  soon: { id: string };
}

/**
 * Админ сажает свой фильм: пересадке не нужны денежные пары (цена
 * места в сеансе едина), только время. Будущий сеанс +2 суток держит
 * окно открытым при любой длительности рана, +60 минут попадает внутрь
 * окна RESEAT_MIN_HOURS_BEFORE=2 — как у переноса, окно отсчитывается
 * от сеанса-рамки, а он у пересадки не меняется.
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
      title: `E2E Пересадка ${Date.now()}`,
      description:
        'Фильм живёт одной жизнью с e2e-конвейером пересадки: сеанс-рамка будущего окна и сеанс внутри окна.',
      genre: 'драма',
      genreIcon: '🎟️',
      durationMin: 100,
      priceRub: 400,
      hue: 190,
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

describe('пересадка мест (сага на живом стенде)', () => {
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

  /** первые count свободных мест сеанса — из живой карты занятости:
   *  свои места бронь держит, поэтому в выдачу они не попадают */
  async function freeSeats(sessionId: string, count: number): Promise<string[]> {
    const map = await api<{ occupied: string[] }>(`/sessions/${sessionId}/seats`);
    const taken = new Set(map.occupied);
    const seats: string[] = [];
    for (let row = 1; row <= 8 && seats.length < count; row++) {
      for (let num = 1; num <= 10 && seats.length < count; num++) {
        const code = `${row}-${num}`;
        if (!taken.has(code)) seats.push(code);
      }
    }
    if (seats.length < count) {
      throw new Error(`сеанс ${sessionId}: нет ${count} свободных мест`);
    }
    return seats;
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
              customerName: 'E2E Пересадка',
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

  /** запрос пересадки: сырой fetch ради статусов 400/409 */
  function reseat(
    id: string,
    seats: string[],
    jwt: string = token,
  ): Promise<Response> {
    return fetch(`${BASE}/bookings/${id}/reseat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ seats }),
    });
  }

  /** история пересадок брони — свежие сверху */
  function reseatsOf(id: string): Promise<E2EReseat[]> {
    return api<E2EReseat[]>(`/bookings/${id}/reseats`);
  }

  /**
   * Ждёт вердикта воркера по строке пересадки (статус ≠ PENDING).
   * Безденежная сага отвечает мгновенно, но примененный вердикт едет
   * через конвейер (outbox → Курьер → брокер → воркер → брокер → API);
   * на холодном стенде лаг доходит до ~25 с (ран 491) — бюджет
   * 75×0,7 с ≈ 52 с оставляем, как у переноса: честному вердикту
   * хватает с запасом, а отказ несёт последнее виденное состояние.
   */
  async function awaitVerdict(row: E2EReseat): Promise<E2EReseat> {
    let last: E2EReseat | undefined;
    for (let poll = 0; poll < 75; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const history = await reseatsOf(row.bookingId);
      const fresh = history.find((r) => r.id === row.id);
      if (fresh) last = fresh;
      if (fresh && fresh.status !== 'PENDING') return fresh;
    }
    throw new Error(
      `пересадка ${row.id} не получила вердикта воркера; последнее состояние: ` +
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

  it('полный цикл: мгновенный вердикт SETTLED переключает места, QR перечитывают бронь', async () => {
    if (!available) return;
    const session = planted.main;

    const booking = await confirmedBookingOn(session.id);
    // карточка прежнего места: QR погасим по ней после пересадки
    const ticketsBefore = await api<E2ETicket[]>(
      `/bookings/${booking.id}/tickets`,
    );
    expect(ticketsBefore.map((t) => t.seat).sort()).toEqual(
      [...booking.seats].sort(),
    );

    const target = await freeSeats(session.id, 2);
    const res = await reseat(booking.id, target);
    expect(res.status).toBe(200);
    const row = (await res.json()) as E2EReseat;
    expect(row.status).toBe('PENDING');
    expect(row.sessionId).toBe(session.id);
    expect(row.fromSeats).toEqual([...booking.seats].sort());
    expect(row.toSeats).toEqual([...target].sort());

    // безденежная сага: «банка» нет — вердикт без задержки и ретраев
    const verdict = await awaitVerdict(row);
    expect(verdict.status).toBe('SETTLED');
    expect(verdict.processedBy).toBe('go-worker-1');
    expect(verdict.message).toContain('Пересадка без доплаты');
    expect(verdict.message).toContain(target.join(', '));

    // бронь пересела: места новые, сеанс и чек на месте
    const moved = await bookingOf(booking.id);
    expect(moved.status).toBe('CONFIRMED');
    expect(moved.sessionId).toBe(session.id);
    expect(moved.seats).toEqual([...target].sort());
    expect(moved.totalRub).toBe(booking.totalRub);

    // занятость переключена: прежние места отдал, целевые держит
    const map = await api<{ occupied: string[] }>(
      `/sessions/${session.id}/seats`,
    );
    for (const seat of booking.seats) {
      expect(map.occupied).not.toContain(seat);
    }
    for (const seat of target) {
      expect(map.occupied).toContain(seat);
    }

    // билеты перечитывают бронь: карточки по новым местам
    const ticketsAfter = await api<E2ETicket[]>(
      `/bookings/${booking.id}/tickets`,
    );
    expect(ticketsAfter.map((t) => t.seat).sort()).toEqual([...target].sort());

    // сканер: новый QR валиден, прежний гаснет с причиной seatReseated
    // (как seatRefunded у сдачи) — контролёр видит честную причину
    const admin = await adminToken();
    const oldTicket = ticketsBefore[0]!;
    const scannedOld = await scan(admin, qrOf(oldTicket));
    expect(scannedOld.status).toBe(200);
    expect(await scannedOld.json()).toMatchObject({
      valid: false,
      reason: 'seatReseated',
    });
    const newTicket = ticketsAfter.find((t) => t.seat === target[0])!;
    const scannedNew = await scan(admin, qrOf(newTicket));
    expect(scannedNew.status).toBe(200);
    expect(await scannedNew.json()).toMatchObject({ valid: true, reason: null });

    // история: строка пересадки с вердиктом воркера свежая сверху
    const history = await reseatsOf(booking.id);
    expect(history[0]).toMatchObject({ id: verdict.id, status: 'SETTLED' });
  }, 120_000);

  it('частичное пересечение: своё место остаётся, освобождается только сосед', async () => {
    if (!available) return;
    const session = planted.main;

    const booking = await confirmedBookingOn(session.id);
    const [keep, release] = [...booking.seats].sort();
    // цель: остаться на своём месте + одно свежее рядом — пересадка
    // меняет состав, а не выкорчёвывает бронь с насиженного места
    const [fresh] = await freeSeats(session.id, 1);
    const res = await reseat(booking.id, [keep, fresh]);
    expect(res.status).toBe(200);
    const row = (await res.json()) as E2EReseat;
    expect(row.fromSeats).toEqual([keep, release]);
    expect(row.toSeats).toEqual([keep, fresh].sort());

    const verdict = await awaitVerdict(row);
    expect(verdict.status).toBe('SETTLED');

    const moved = await bookingOf(booking.id);
    expect(moved.seats).toEqual([keep, fresh].sort());

    // занятость: своё место бронь не отпускала, прежний сосед свободен
    const map = await api<{ occupied: string[] }>(
      `/sessions/${session.id}/seats`,
    );
    expect(map.occupied).not.toContain(release);
    for (const seat of [keep, fresh]) {
      expect(map.occupied).toContain(seat);
    }
  }, 120_000);

  it('гварды: неоплаченная, состав, чужие места, гонка пересадок и окно правил', async () => {
    if (!available) return;
    const session = planted.main;

    // неоплаченная бронь: сага не стартует (гвард до плана и топологии)
    const seats = await freeSeats(session.id, 2);
    const unpaid = await api<{ id: string }>('/bookings', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: session.id,
        customerName: 'E2E Пересадка',
        seats,
      }),
    });
    const notConfirmed = await reseat(unpaid.id, await freeSeats(session.id, 2));
    expect(notConfirmed.status).toBe(409);
    expect(((await notConfirmed.json()) as { code?: string }).code).toBe(
      'bookingNotConfirmed',
    );

    const booking = await confirmedBookingOn(session.id);

    // тот же набор: план не собран (400), даже в другом порядке
    const same = await reseat(booking.id, [...booking.seats].reverse());
    expect(same.status).toBe(400);
    expect(((await same.json()) as { code?: string }).code).toBe('sameSeats');

    // другое число мест: пересадка меняет места, но не их число
    const count = await reseat(booking.id, await freeSeats(session.id, 3));
    expect(count.status).toBe(400);
    expect(((await count.json()) as { code?: string }).code).toBe('badSeatCount');

    // мусорные коды: честный 400 со списком (по залу — 98-й ряд раньше 99-го)
    const invalid = await reseat(booking.id, ['99-99', '98-98']);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: 'invalidSeats',
      seats: ['98-98', '99-99'],
    });

    // чужие места: соседняя бронь держит — 409 со списком
    const rival = await confirmedBookingOn(session.id);
    const taken = await reseat(booking.id, rival.seats);
    expect(taken.status).toBe(409);
    // состав, а не порядок: API сортирует compareSeats (числовой —
    // «1-9» раньше «1-10»), дефолтный .sort() дал бы лексикографику
    // и промахнулся на границе десятых мест (ран 49482155653)
    const takenBody = (await taken.json()) as { code: string; seats: string[] };
    expect(takenBody.code).toBe('seatsTaken');
    expect([...takenBody.seats].sort()).toEqual([...rival.seats].sort());

    // гонка пересадок: вердикт безденежной саги едет конвейером
    // (outbox → Курьер → брокер → воркер → вердикт) и может примениться
    // в любой точке между двумя запросами — у гвардов три исхода:
    //   • до чтения брони второго запроса — состав уже целевой:
    //     400 sameSeats;
    //   • после гварда в транзакции — строка ещё PENDING: 409
    //     reseatInProgress;
    //   • между чтением брони (вне транзакции) и гвардом — план собран
    //     по прежнему составу, PENDING уже нет: новая пересадка честно
    //     принята (200). Контракт тот же, на котором живёт «повтор
    //     доигрывает» ниже, — после терминального вердикта повтор
    //     легален; строка применяется идемпотентно, состав не меняет.
    //     Ран 49751918069 (k8s, 120/121): тёплый конвейер успел вердиктом
    //     ровно в это окно — исход не был смоделирован. Детерминизм
    //     ветвления держит int-уровень.
    const pair = await freeSeats(session.id, 2);
    const first = await reseat(booking.id, pair);
    expect(first.status).toBe(200);
    const row = (await first.json()) as E2EReseat;
    expect(row.status).toBe('PENDING');
    const second = await reseat(booking.id, pair);
    expect([200, 400, 409]).toContain(second.status);
    const secondBody = (await second.json()) as E2EReseat & { code?: string };
    if (second.status === 200) {
      // вторая строка — тоже сага: доводим до вердикта, не бросаем
      await awaitVerdict(secondBody);
    } else {
      expect(['sameSeats', 'reseatInProgress']).toContain(secondBody.code);
    }
    // вердикт первой строки: не оставляем PENDING висеть
    await awaitVerdict(row);

    // окно правил: сеанс-рамка через 60 минут (< RESEAT_MIN_HOURS_BEFORE=2)
    const rush = await confirmedBookingOn(planted.soon.id);
    const closed = await reseat(rush.id, await freeSeats(planted.soon.id, 2));
    expect(closed.status).toBe(409);
    expect(((await closed.json()) as { code?: string }).code).toBe(
      'windowClosed',
    );
  }, 180_000);

  it('гонка мест: место успели занять до вердикта — FAILED, бронь на прежних, повтор доигрывает', async () => {
    if (!available) return;
    const session = planted.main;

    const booking = await confirmedBookingOn(session.id);
    let held: string[] = [];

    let failed: E2EReseat | null = null;
    let failedSeat = '';
    let squatterBooked = false;
    for (let attempt = 0; attempt < 5 && !failed; attempt++) {
      held = (await bookingOf(booking.id)).seats;
      const pair = await freeSeats(session.id, 2);
      const res = await reseat(booking.id, pair);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2EReseat;

      // занимаем первое целевое место чужой бронью СРАЗУ: пересадка не
      // резервирует цель — на этом окне и живёт гонка. PENDING_PAYMENT
      // держит occupancy не хуже CONFIRMED; если вердикт уже применился,
      // бронирование ловит 409 — попытка проиграна, берём свежую пару
      squatterBooked = true;
      try {
        await api('/bookings', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: session.id,
            customerName: 'E2E Гонка мест',
            seats: [pair[0]!],
          }),
        });
      } catch {
        squatterBooked = false;
      }

      const verdict = await awaitVerdict(row);
      if (squatterBooked) {
        // место держит сосед — финальный гвард вердикта обязан отказать
        expect(verdict.status).toBe('FAILED');
        failed = verdict;
        failedSeat = pair[0]!;
      } else {
        expect(verdict.status).toBe('SETTLED');
      }
    }
    expect(failed).not.toBeNull();
    expect(squatterBooked).toBe(true);

    // отказ честный: сообщение называет занятое место
    expect(failed!.message).toContain('успели занять');
    expect(failed!.message).toContain(failedSeat);

    // бронь на прежних местах, сеанс и чек не тронуты
    const intact = await bookingOf(booking.id);
    expect(intact.status).toBe('CONFIRMED');
    expect(intact.sessionId).toBe(session.id);
    expect(intact.seats).toEqual(held);
    expect(intact.totalRub).toBe(booking.totalRub);

    // занятое место держит сосед, места брони при ней
    const map = await api<{ occupied: string[] }>(
      `/sessions/${session.id}/seats`,
    );
    expect(map.occupied).toContain(failedSeat);
    for (const seat of held) {
      expect(map.occupied).toContain(seat);
    }

    // повтор доигрывает: свежая пара, вердикт SETTLED, история без PENDING
    const retryPair = await freeSeats(session.id, 2);
    const retry = await reseat(booking.id, retryPair);
    expect(retry.status).toBe(200);
    const settled = await awaitVerdict((await retry.json()) as E2EReseat);
    expect(settled.status).toBe('SETTLED');
    const moved = await bookingOf(booking.id);
    expect(moved.seats).toEqual([...retryPair].sort());
    const history = await reseatsOf(booking.id);
    expect(history.every((r) => r.status !== 'PENDING')).toBe(true);
    expect(history[0]).toMatchObject({ id: settled.id, status: 'SETTLED' });
  }, 180_000);
});
