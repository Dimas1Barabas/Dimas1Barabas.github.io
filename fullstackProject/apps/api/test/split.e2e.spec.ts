/**
 * E2E «Скинулись» — против живого стенда (docker compose up --build).
 * Полный цикл долей настоящим конвейером: деление брони → публичные
 * превью и оплаты гостей по кодам-приглашениям (без токена — код и есть
 * полномочие) → последняя доля кладёт booking.created в outbox → Go-воркер
 * → вердикт открывает билеты мест доли. Плюс реверс: отмена неоплаченной
 * разделённой брони разворачивает оплаченные доли (RELEASED) и закрывает
 * окно для опоздавших. Каркас — ./e2e-context; стенд не поднят — тесты
 * файла тихо пропускаются.
 */
import {
  api,
  available,
  BASE,
  bootstrap,
  E2EMovie,
  token,
  waitForStatus,
} from './e2e-context';

jest.setTimeout(90_000);

beforeAll(bootstrap);

interface ShareRow {
  code: string;
  seats: string[];
  amountRub: number;
  payerName: string;
  status: string;
}

interface SharePreview {
  code: string;
  status: string;
  seats: string[];
  amountRub: number;
  payerName: string;
  booking: { id: string; status: string; totalRub: number };
  progress: { paid: number; total: number };
}

describe('«Скинулись»: доли брони против живого стенда', () => {
  /** гость: код-приглашение — полномочие, запрос без токена */
  async function guest(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${BASE}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init?.headers },
    });
  }

  /** гость-запрос с распаковкой JSON (не-ok падает с телом ошибки) */
  async function guestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await guest(path, init);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  /** два различных свободных места — из одной карты занятости */
  async function twoFreeSeats(sessionId: string): Promise<[string, string]> {
    const map = await api<{ occupied: string[] }>(
      `/sessions/${sessionId}/seats`,
    );
    const taken = new Set(map.occupied);
    const free: string[] = [];
    for (let row = 1; row <= 8 && free.length < 2; row++) {
      for (let seat = 1; seat <= 10 && free.length < 2; seat++) {
        const code = `${row}-${seat}`;
        if (!taken.has(code)) free.push(code);
      }
    }
    if (free.length < 2) throw new Error('сеанс переполнен — e2e не хватит мест');
    return [free[0]!, free[1]!];
  }

  /** разделённая бронь на два места: доли «Ани» и «Бориса» */
  async function splitBooking(): Promise<{
    bookingId: string;
    totalRub: number;
    shares: ShareRow[];
  }> {
    const movies = await api<{ data: E2EMovie[] }>('/movies');
    const sessionId = movies.data[0].sessions[0].id;
    const [anya, boris] = await twoFreeSeats(sessionId);
    const created = await api<{ id: string; totalRub: number }>('/bookings', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        customerName: 'E2E Организатор',
        seats: [anya, boris],
      }),
    });
    const split = await api<{ shares: ShareRow[] }>(
      `/bookings/${created.id}/shares`,
      {
        method: 'POST',
        body: JSON.stringify({
          shares: [
            { seats: [anya], payerName: 'E2E Аня' },
            { seats: [boris], payerName: 'E2E Борис' },
          ],
        }),
      },
    );
    return {
      bookingId: created.id,
      totalRub: created.totalRub,
      shares: split.shares,
    };
  }

  /** гость платит обе доли по кодам; последняя запускает проведение */
  async function payAllShares(shares: ShareRow[]): Promise<void> {
    const first = await guestJson<SharePreview>(`/shares/${shares[0].code}/pay`, {
      method: 'POST',
    });
    expect(first.status).toBe('PAID');
    expect(first.progress).toEqual({ paid: 1, total: 2 });
    expect(first.booking.status).toBe('PENDING_PAYMENT');

    const last = await guestJson<SharePreview>(`/shares/${shares[1].code}/pay`, {
      method: 'POST',
    });
    expect(last.progress).toEqual({ paid: 2, total: 2 });
    expect(last.booking.status).toBe('PENDING');
  }

  /** цикл до CONFIRMED: воркер решает с шансом 90% — ретраим новую бронь
   *  (лекало tickets.e2e confirmedBooking) */
  async function confirmedSplit(): Promise<{
    bookingId: string;
    totalRub: number;
    shares: ShareRow[];
  }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const made = await splitBooking();
      await payAllShares(made.shares);
      const verdict = await waitForStatus(made.bookingId, 'PENDING');
      if (verdict.status === 'CONFIRMED') return made;
    }
    throw new Error('воркер 5 раз отклонил платёж — маловероятно');
  }

  it('полный цикл: деление → гостевые оплаты по кодам → воркер → билеты мест доли', async () => {
    if (!available) return;
    const { totalRub, shares } = await confirmedSplit();

    // коды-приглашения — из алфавита без похожих знаков; суммы делят чек
    expect(shares).toHaveLength(2);
    for (const share of shares) {
      expect(share.code).toMatch(/^[2-9A-HJKMNP-Z]{6}$/);
    }
    const perSeat = Math.floor(totalRub / 2);
    expect(shares.map((s) => s.amountRub)).toEqual([perSeat, totalRub - perSeat]);

    // билеты мест доли открывает вердикт CONFIRMED — гость без токена
    const tickets = await guestJson<{ seat: string; ticketNo: string }[]>(
      `/shares/${shares[0].code}/tickets`,
    );
    expect(tickets).toHaveLength(1);
    expect(tickets[0].seat).toBe(shares[0].seats[0]);
    expect(tickets[0].ticketNo).toMatch(/^TK-/);

    // превью подтверждённой доли: статус брони доехал и до плательщика
    const preview = await guestJson<SharePreview>(`/shares/${shares[1].code}`);
    expect(preview.booking.status).toBe('CONFIRMED');
    expect(preview.status).toBe('PAID');
  }, 120_000);

  it('границы до оплаты: панель владельцу, превью — гостю; касса и повтор закрыты', async () => {
    if (!available) return;
    const { bookingId, shares, totalRub } = await splitBooking();

    // панель долей — только владельцу (токен e2e-пользователя)
    const panel = await api<ShareRow[]>(`/bookings/${bookingId}/shares`);
    expect(panel.map((s) => s.code).sort()).toEqual(
      shares.map((s) => s.code).sort(),
    );
    expect(panel.every((s) => s.status === 'WAITING')).toBe(true);

    // превью по коду — публично: контекст брони и прогресс оплат
    const preview = await guestJson<SharePreview>(`/shares/${shares[0].code}`);
    expect(preview.payerName).toBe('E2E Аня');
    expect(preview.booking.totalRub).toBe(totalRub);
    expect(preview.progress).toEqual({ paid: 0, total: 2 });

    // незнакомый код — 404 и гостю
    const unknown = await guest('/shares/ZZZZZZ');
    expect(unknown.status).toBe(404);

    // билеты до вердикта не выдаются
    const early = await guest(`/shares/${shares[0].code}/tickets`);
    expect(early.status).toBe(409);
    expect(((await early.json()) as { code: string }).code).toBe(
      'bookingNotConfirmed',
    );

    // обычная касса разделённой брони закрыта — чек собирают доли
    const pay = await fetch(`${BASE}/bookings/${bookingId}/pay`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(pay.status).toBe(409);
    expect(((await pay.json()) as { code: string }).code).toBe('splitBooking');

    // оплатили одну долю — повтор того же кода честно отказывает
    await guestJson<SharePreview>(`/shares/${shares[0].code}/pay`, {
      method: 'POST',
    });
    const again = await guest(`/shares/${shares[0].code}/pay`, { method: 'POST' });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe('shareAlreadyPaid');
  }, 60_000);

  it('отмена неоплаченной разделённой брони: оплаченные доли — RELEASED, окно закрыто', async () => {
    if (!available) return;
    const { bookingId, shares } = await splitBooking();
    // одна доля успела оплатиться до отмены
    await guestJson<SharePreview>(`/shares/${shares[0].code}/pay`, {
      method: 'POST',
    });

    const cancelled = await api<{ status: string }>(
      `/bookings/${bookingId}/cancel`,
      { method: 'POST' },
    );
    expect(cancelled.status).toBe('CANCELLED');

    // деньги вернулись плательщику оплаченной доли; неоплаченная умерла в WAITING
    const panel = await api<ShareRow[]>(`/bookings/${bookingId}/shares`);
    const byCode = new Map(panel.map((s) => [s.code, s.status]));
    expect(byCode.get(shares[0].code)).toBe('RELEASED');
    expect(byCode.get(shares[1].code)).toBe('WAITING');

    // окно оплаты закрыто — опоздавший плательщик получает отказ
    const late = await guest(`/shares/${shares[1].code}/pay`, { method: 'POST' });
    expect(late.status).toBe(409);
    expect(((await late.json()) as { code: string }).code).toBe('bookingNotPayable');
  }, 60_000);
});
