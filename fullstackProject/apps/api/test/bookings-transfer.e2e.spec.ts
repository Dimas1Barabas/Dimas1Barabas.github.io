/**
 * E2E перенос брони (этап 44) — против живого стенда (docker compose up).
 * Уникальный уровень этого файла: живой конвейер саги переноса — запрос
 * booking.transfer_requested уходит воркеру через outbox, «банк» проводит
 * дельту, вердикт booking.transfer_settled применяет переезд: бронь
 * переключает сеанс, занятость переезжает, история копит строки. Окно
 * правил и гварды саги детерминированно покрыты int-уровнем (14 спеков)
 * — здесь свои гварды оживают на посаженном фильме с выверенным
 * временем сеансов. Каркас — в ./e2e-context.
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

/** стенные часы кинотеатра — Europe/Moscow (TZ стенда), без DST:
 *  спека строит время от МСК независимо от TZ процесса — CI живёт в UTC */
const MSK = 3 * 60 * 60 * 1000;

/** момент через days суток в hour часов по стене кинотеатра */
function mskIn(days: number, hour: number): Date {
  const now = new Date(Date.now() + MSK);
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + days,
      hour - 3,
      0,
      0,
    ),
  );
}

/** посаженный фильм: сеансы с выверенным временем (см. plantMovie) */
interface PlantedMovie {
  /** утро +2 суток (−20%): источник денежного переноса с доплатой */
  morning: { id: string; startsAt: string };
  /** вечер +2 суток (+20%): цель дороже, дельта идёт «картой» */
  evening: { id: string; startsAt: string };
  /** день +1…+3 в 14:00: среди трёх подряд два одного класса
   *  будни/выходные — пара равной цены для безденежного переноса */
  days: { id: string; startsAt: string }[];
  /** +60 минут — внутри окна правил (TRANSFER_MIN_HOURS_BEFORE=2) */
  soon: { id: string };
  /** −3 часа: цель в прошлом для гварда targetInPast */
  past: { id: string };
}

/**
 * Админ сажает свой фильм: сеансы с точным временем по стене кинотеатра.
 * Утро/вечер одного дня дают гарантированную разную цену (−20%/+20%),
 * три дневных сеанса подряд — гарантированную равную пару (выходные
 * длятся максимум двое суток). Источник `soon` (+60 минут) попадает
 * внутрь окна правил TRANSFER_MIN_HOURS_BEFORE=2, прошедший сеанс —
 * цель в прошлом. Спектр времени держит demand_low (<20% занятости):
 * фактор действует на все сеансы одинаково и в дельте сокращается.
 */
async function plantMovie(): Promise<PlantedMovie> {
  const admin = await adminToken();
  // моменты считаются один раз: повторный вызов на границе часа увёл бы
  // ключ поиска от сеанса, посаженного этим же выражением строкой выше
  const past = new Date(Date.now() - 3 * 3600_000);
  const soon = new Date(Date.now() + 3600_000);
  const morning = mskIn(2, 10);
  const evening = mskIn(2, 20);
  const days = [mskIn(1, 14), mskIn(2, 14), mskIn(3, 14)];
  const created = await api<E2EMovie & { sessions: { id: string; hall: string; startsAt: string }[] }>(
    '/movies',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin}` },
      body: JSON.stringify({
        title: `E2E Перенос ${Date.now()}`,
        description:
          'Фильм живёт одной жизнью с e2e-конвейером переноса: сеансы посажены так, чтобы окно правил и дельты были детерминированы.',
        genre: 'драма',
        genreIcon: '🎞️',
        durationMin: 100,
        priceRub: 400,
        hue: 210,
        sessions: [past, soon, morning, evening, ...days].map((t) => ({
          hall: 'E2E-Макет',
          startsAt: t.toISOString(),
        })),
      }),
    },
  );
  const at = new Map(created.sessions.map((s) => [Date.parse(s.startsAt), s.id]!));
  const byTime = (t: Date) => {
    const id = at.get(t.getTime());
    if (!id) throw new Error(`сеанс ${t.toISOString()} не пришёл в ответе создания`);
    return id;
  };
  return {
    morning: { id: byTime(morning), startsAt: morning.toISOString() },
    evening: { id: byTime(evening), startsAt: evening.toISOString() },
    days: days.map((t) => ({ id: byTime(t), startsAt: t.toISOString() })),
    soon: { id: byTime(soon) },
    past: { id: byTime(past) },
  };
}

describe('перенос брони (сага на живом стенде)', () => {
  /** фильм, посаженный админом: время сеансов выверено под гварды и дельты */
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

  /** два свободных места сеанса — из живой карты занятости; опционально
   *  место должно быть свободно ЕЩЁ и на перечисленных сеансах: перенос
   *  держит те же коды на цели, и чужая бронь там режет запрос 409
   *  seatsTaken (ран 525: субботняя пара равной цены days[1]→days[2]
   *  билась о бронь, посаженную туда гонкой переносов из «гвардов») */
  async function twoFreeSeats(
    sessionId: string,
    alsoFreeOn: string[] = [],
  ): Promise<string[]> {
    const taken = new Set<string>();
    for (const id of [sessionId, ...alsoFreeOn]) {
      const map = await api<{ occupied: string[] }>(`/sessions/${id}/seats`);
      for (const seat of map.occupied) taken.add(seat);
    }
    const seats: string[] = [];
    for (let row = 1; row <= 8 && seats.length < 2; row++) {
      for (let num = 1; num <= 10 && seats.length < 2; num++) {
        const code = `${row}-${num}`;
        if (!taken.has(code)) seats.push(code);
      }
    }
    if (seats.length < 2) throw new Error(`сеанс ${sessionId}: нет двух свободных мест`);
    return seats;
  }

  /** подтверждённая бронь на сеансе: «банк» решает с шансом 90% —
   *  ретраим новой брони, места каждый раз перечитываются картой;
   *  alsoFreeOn — сеансы, где места тоже должны быть свободны (цель
   *  будущего переноса: саге нужны коды, чистые на обоих концах) */
  async function confirmedBookingOn(
    sessionId: string,
    alsoFreeOn: string[] = [],
  ): Promise<{ id: string; seats: string[]; totalRub: number }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const seats = await twoFreeSeats(sessionId, alsoFreeOn);
      try {
        const booking = await api<{ id: string; seats: string[]; totalRub: number }>(
          '/bookings',
          {
            method: 'POST',
            body: JSON.stringify({
              sessionId,
              customerName: 'E2E Перенос',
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

  interface E2ETransfer {
    id: string;
    bookingId: string;
    fromSessionId: string;
    toSessionId: string;
    seats: string[];
    newTotalRub: number;
    deltaRub: number;
    payRub: number;
    moneyBackRub: number;
    bonusBackRub: number;
    giftBackRub: number;
    status: string;
    message: string | null;
    processedBy: string | null;
    processedAt: string | null;
    createdAt: string;
  }

  /** запрос переноса: сырой fetch ради статусов 400/409 */
  function transfer(
    id: string,
    sessionId: string,
    jwt: string = token,
  ): Promise<Response> {
    return fetch(`${BASE}/bookings/${id}/transfer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ sessionId }),
    });
  }

  /** история переносов брони — свежие сверху */
  function transfersOf(id: string): Promise<E2ETransfer[]> {
    return api<E2ETransfer[]>(`/bookings/${id}/transfers`);
  }

  /**
   * Ждёт вердикта воркера по строке переноса (статус ≠ PENDING).
   * Ран 494 перепроверил логи 491: диагноз «вердикт виден витрине за
   * ~19–25 с» был неверным — воркер публикует вердикт за ~2 с, но API
   * не применяет его ВООБЩЕ (0 строк «Перенос … → …» в логах за весь
   * ран, на обоих стендах). Это не лаг, а мёртвое звено конвейера;
   * бюджет 75×0,7 с ≈ 52 с оставляем — честному вердикту хватает с
   * запасом, а отказ несёт последнее виденное состояние строки.
   */
  async function awaitVerdict(row: E2ETransfer): Promise<E2ETransfer> {
    let last: E2ETransfer | undefined;
    for (let poll = 0; poll < 75; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const history = await transfersOf(row.bookingId);
      const fresh = history.find((t) => t.id === row.id);
      if (fresh) last = fresh;
      if (fresh && fresh.status !== 'PENDING') return fresh;
    }
    throw new Error(
      `перенос ${row.id} не получил вердикта воркера; последнее состояние: ` +
        `${last ? `${last.status} (processedBy=${last.processedBy ?? 'null'})` : 'строка исчезла из истории'}`,
    );
  }

  it('полный цикл с доплатой: вердикт SETTLED переключает сеанс, занятость переезжает', async () => {
    if (!available) return;
    const source = planted.morning;
    const target = planted.evening;

    // пара гарантированно денежная: утро −20% против вечера +20%
    const [fromQuote, toQuote] = await Promise.all([
      api<{ priceRub: number; sessionAt: string }>(`/sessions/${source.id}/price`),
      api<{ priceRub: number; sessionAt: string }>(`/sessions/${target.id}/price`),
    ]);
    expect(toQuote.priceRub).toBeGreaterThan(fromQuote.priceRub);

    const booking = await confirmedBookingOn(source.id);

    // «банк» отклоняет доплату с шансом 10% — ретраим новой строкой
    // (гвард transferInProgress смотрит только PENDING), отказы копятся
    let settled: E2ETransfer | null = null;
    for (let attempt = 0; attempt < 5 && !settled; attempt++) {
      const res = await transfer(booking.id, target.id);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2ETransfer;
      expect(row.status).toBe('PENDING');
      expect(row.fromSessionId).toBe(source.id);
      expect(row.toSessionId).toBe(target.id);
      expect(row.seats).toEqual(booking.seats);
      // план от Тарификатора: витринная котировка и цена саги совпадают
      // (уровень владельца 0 — факторы действуют одинаково)
      expect(row.newTotalRub).toBe(toQuote.priceRub * 2);
      expect(row.deltaRub).toBe(row.newTotalRub - booking.totalRub);
      expect(row.deltaRub).toBeGreaterThan(0);
      expect(row.payRub).toBe(row.deltaRub);
      expect(row.moneyBackRub).toBe(0);

      const verdict = await awaitVerdict(row);
      if (verdict.status === 'SETTLED') {
        settled = verdict;
      } else {
        // FAILED: бронь цела на исходном сеансе — перенос повторяется
        expect(verdict.status).toBe('FAILED');
        const intact = await bookingOf(booking.id);
        expect(intact.sessionId).toBe(source.id);
        expect(intact.seats).toEqual(booking.seats);
      }
    }
    expect(settled).not.toBeNull();
    expect(settled!.processedBy).toBe('go-worker-1');
    expect(settled!.message).toContain('Доплата');

    // бронь переехала: сеанс переключён, места те же, чек по плану
    const moved = await bookingOf(booking.id);
    expect(moved.status).toBe('CONFIRMED');
    expect(moved.sessionId).toBe(target.id);
    expect(moved.seats).toEqual(booking.seats);
    expect(moved.totalRub).toBe(settled!.newTotalRub);

    // занятость переехала: исходный сеанс места отдал, целевый держит
    const [fromMap, toMap] = await Promise.all([
      api<{ occupied: string[] }>(`/sessions/${source.id}/seats`),
      api<{ occupied: string[] }>(`/sessions/${target.id}/seats`),
    ]);
    for (const seat of booking.seats) {
      expect(fromMap.occupied).not.toContain(seat);
      expect(toMap.occupied).toContain(seat);
    }

    // билеты перечитывают бронь: карточки по местам на новом сеансе
    const tickets = await api<
      { seat: string; sessionAt: string }[]
    >(`/bookings/${booking.id}/tickets`);
    expect(tickets.map((t) => t.seat).sort()).toEqual([...booking.seats].sort());
    for (const t of tickets) {
      expect(Date.parse(t.sessionAt)).toBe(Date.parse(toQuote.sessionAt));
    }

    // история: строка переноса с вердиктом воркера свежая сверху
    const history = await transfersOf(booking.id);
    expect(history[0]).toMatchObject({ id: settled!.id, status: 'SETTLED' });
    // таймаут 240 с: попытка с холодным вердиктом (~25 с, ран 491) плюс
    // до четырёх отказов «банка» — 120 с рвало третью попытку
  }, 240_000);

  it('гварды: неоплаченная, свой сеанс, прошлое, гонка переносов и окно правил', async () => {
    if (!available) return;

    // неоплаченная бронь: сага не стартует (гвард до плана и топологии)
    const seats = await twoFreeSeats(planted.days[0]!.id);
    const unpaid = await api<{ id: string }>('/bookings', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: planted.days[0]!.id,
        customerName: 'E2E Перенос',
        seats,
      }),
    });
    const notConfirmed = await transfer(unpaid.id, planted.days[1]!.id);
    expect(notConfirmed.status).toBe(409);
    expect(((await notConfirmed.json()) as { code?: string }).code).toBe(
      'bookingNotConfirmed',
    );

    const booking = await confirmedBookingOn(planted.days[1]!.id);

    // свой же сеанс: план не собран (400)
    const same = await transfer(booking.id, planted.days[1]!.id);
    expect(same.status).toBe(400);
    expect(((await same.json()) as { code?: string }).code).toBe('sameSession');

    // прошедший сеанс: цель в прошлом (409)
    const toPast = await transfer(booking.id, planted.past.id);
    expect(toPast.status).toBe(409);
    expect(((await toPast.json()) as { code?: string }).code).toBe('targetInPast');

    // гонка переносов: первая строка летит воркеру (доплата 1,2–2,8 с),
    // второй запрос в это окно ловит transferInProgress — PENDING-строка
    // мест на цели не держит, до гварда гонки запрос доходит честно.
    // Цель — days[2], а не evening: вердикт первой спеки (та целила в
    // evening) на холодном стенде приезжает с лагом ~20 с и занимает
    // там места — рана 491 гонка ловила чужие места как 409 seatsTaken
    const first = await transfer(booking.id, planted.days[2]!.id);
    expect(first.status).toBe(200);
    const row = (await first.json()) as E2ETransfer;
    expect(row.status).toBe('PENDING');
    const second = await transfer(booking.id, planted.days[2]!.id);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code?: string }).code).toBe(
      'transferInProgress',
    );

    // вердикт первой строки: не оставляем PENDING висеть
    await awaitVerdict(row);

    // окно правил: источник через 60 минут (< TRANSFER_MIN_HOURS_BEFORE=2)
    const rush = await confirmedBookingOn(planted.soon.id);
    const closed = await transfer(rush.id, planted.days[2]!.id);
    expect(closed.status).toBe(409);
    expect(((await closed.json()) as { code?: string }).code).toBe('windowClosed');
  }, 120_000);

  it('безденежный перенос: равные цены — вердикт без «банка»', async () => {
    if (!available) return;

    // пара равной цены: три дневных сеанса в 14:00 на подряд идущих
    // днях — выходные длятся максимум двое суток, поэтому два сеанса
    // всегда одного класса будни/выходные (принцип Дирихле); мелкая
    // занятость наших броней не выводит сеансы из полосы demand_low
    const quotes = await Promise.all(
      planted.days.map((d) =>
        api<{ priceRub: number }>(`/sessions/${d.id}/price`),
      ),
    );
    let source = -1;
    let target = -1;
    for (let i = 0; i < quotes.length && target < 0; i++) {
      for (let j = 0; j < quotes.length; j++) {
        if (i !== j && quotes[i]!.priceRub === quotes[j]!.priceRub) {
          source = i;
          target = j;
          break;
        }
      }
    }
    expect(source).toBeGreaterThanOrEqual(0);

    // места — свободные на ОБОИХ сеансах пары: «гварды» раньше гонки
    // переносов паркуют на days[2] свою бронь с кодами 1-1, 1-2 (дельта
    // 0 → вердикт всегда SETTLED), и субботняя пара (days[1], days[2])
    // бронирует те же коды на источнике — перенос упирался в 409
    const booking = await confirmedBookingOn(planted.days[source]!.id, [
      planted.days[target]!.id,
    ]);
    const res = await transfer(booking.id, planted.days[target]!.id);
    expect(res.status).toBe(200);
    const row = (await res.json()) as E2ETransfer;
    expect(row.status).toBe('PENDING');
    expect(row.deltaRub).toBe(0);
    expect(row.payRub).toBe(0);
    expect(row.moneyBackRub).toBe(0);
    expect(row.newTotalRub).toBe(booking.totalRub);

    // равные цены: «банк» не участвует — вердикт без задержки
    const verdict = await awaitVerdict(row);
    expect(verdict.status).toBe('SETTLED');
    expect(verdict.message).toContain('Цены сеансов равны');

    // переезд состоялся, чек не изменился — денег не было
    const moved = await bookingOf(booking.id);
    expect(moved.sessionId).toBe(planted.days[target]!.id);
    expect(moved.seats).toEqual(booking.seats);
    expect(moved.totalRub).toBe(booking.totalRub);
  }, 120_000);

  it('отказ «банка» на возврате: FAILED оставляет бронь целой, повтор доигрывает', async () => {
    if (!available) return;

    // вечер дороже утра: возвратная дельта — ветвь возврата воркера;
    // места чисты на обоих концах: первая спека паркует на вечернем
    // сеансе свою SETTLED-бронь — пикер обязан это видеть
    const booking = await confirmedBookingOn(planted.evening.id, [
      planted.morning.id,
    ]);

    let settled: E2ETransfer | null = null;
    for (let attempt = 0; attempt < 6 && !settled; attempt++) {
      const res = await transfer(booking.id, planted.morning.id);
      expect(res.status).toBe(200);
      const row = (await res.json()) as E2ETransfer;
      expect(row.status).toBe('PENDING');
      expect(row.deltaRub).toBeLessThan(0);
      expect(row.payRub).toBe(0);
      // чек без бонусов и гифтов: возврат целиком «картой»
      expect(row.moneyBackRub).toBe(-row.deltaRub);

      const verdict = await awaitVerdict(row);
      if (verdict.status === 'SETTLED') {
        settled = verdict;
      } else {
        // отказ: строка FAILED с причиной, бронь цела на вечернем
        expect(verdict.status).toBe('FAILED');
        expect(verdict.message).toContain('отклонил возврат');
        const intact = await bookingOf(booking.id);
        expect(intact.sessionId).toBe(planted.evening.id);
        expect(intact.seats).toEqual(booking.seats);
      }
    }
    // шанс шести отказов подряд — 1e-6: SETTLED достигнут
    expect(settled).not.toBeNull();
    expect(settled!.message).toContain('Возврат');

    const moved = await bookingOf(booking.id);
    expect(moved.sessionId).toBe(planted.morning.id);
    expect(moved.seats).toEqual(booking.seats);
    expect(moved.totalRub).toBe(settled!.newTotalRub);

    // история копит строки: отказы не мешают финальному переезду
    const history = await transfersOf(booking.id);
    expect(history[0]).toMatchObject({ id: settled!.id, status: 'SETTLED' });
    expect(history.every((t) => t.status !== 'PENDING')).toBe(true);
    // таймаут 240 с: шесть попыток с холодным вердиктом (~25 с каждая,
    // ран 491) не влезали в 120 с
  }, 240_000);
});
