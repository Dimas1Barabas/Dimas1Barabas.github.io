import { expect, test, type Page } from '@playwright/test';

/**
 * «Скинулись» в демо: деление чека из окна оплаты → панель долей с
 * ссылками-приглашениями → страница плательщика /#/split/<код> (гость
 * платит по коду) → последняя доля запускает проведение → вердикт
 * превращает страницу плательщика в QR-билеты его мест. Второй сценарий —
 * вход из группы «Идём вместе»: после фиксации «Скинуться за всех»
 * оформляет одну бронь на все места, и форма деления открывается уже
 * подписанной участниками. Шаги «друга» водим через window.__cineDemo
 * (в тестовой сборке таймеры молчат).
 */

/** форма доли из движка — только нужные поля, всё внутри браузера */
type EngineShare = { payerName: string; seats: string[]; code: string };

type Engine = {
  movies: () => {
    data: { title: string; sessions: { id: string; startsAt: string }[] }[];
  };
  seatMap: (id: string) => { occupied: string[] };
  listShares: (bookingId: string) => EngineShare[];
  splitFriendStep: (bookingId: string) => string | null;
  groupPreview: (code: string) => {
    sessionId: string;
    participants: { name: string; seats: string[] }[];
  };
  groupFriendStep: (
    code: string,
    avoid: string[],
  ) => 'join' | 'select' | 'ready' | 'none';
};

/** ближайший будущий сеанс фильма — как его выбирает модалка по умолчанию */
async function firstSessionId(page: Page, title: string): Promise<string> {
  return page.evaluate((movieTitle) => {
    const engine = (window as unknown as { __cineDemo: Engine }).__cineDemo;
    const movie = engine.movies().data.find((m) => m.title === movieTitle);
    const upcoming = movie?.sessions.find(
      (s) => Date.parse(s.startsAt) > Date.now(),
    );
    if (!upcoming) throw new Error(`нет будущих сеансов у «${movieTitle}»`);
    return upcoming.id;
  }, title);
}

/** первые `count` свободных мест сеанса по карте движка */
async function freeSeats(
  page: Page,
  sessionId: string,
  count: number,
): Promise<string[]> {
  return page.evaluate(
    ({ sid, n }) => {
      const engine = (window as unknown as { __cineDemo: Engine }).__cineDemo;
      const occupied = new Set(engine.seatMap(sid).occupied);
      const free: string[] = [];
      for (let row = 1; row <= 8 && free.length < n; row += 1) {
        for (let seat = 1; seat <= 10 && free.length < n; seat += 1) {
          const code = `${row}-${seat}`;
          if (!occupied.has(code)) free.push(code);
        }
      }
      return free;
    },
    { sid: sessionId, n: count },
  );
}

/** бронь двух мест через UI: карточка → модалка → имя → места → «Забронировать» */
async function bookTwoViaUi(page: Page, title: string): Promise<void> {
  const sessionId = await firstSessionId(page, title);
  const seats = await freeSeats(page, sessionId, 2);
  await page
    .locator('.movie-card', { hasText: title })
    .getByRole('button', { name: 'Забронировать' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(title);
  await page.getByPlaceholder('Например, Дмитрий').fill('Плейрайт Оттестовал');
  for (const seat of seats) {
    const [row, num] = seat.split('-');
    await page
      .locator(`.hall__seat[aria-label="Ряд ${row}, место ${num}"]`)
      .click();
  }
  await dialog.getByRole('button', { name: 'Забронировать' }).click();
  await page.waitForURL(/#\/pay\//);
}

/** id брони из адреса экрана оплаты */
function bookingIdOf(page: Page): string {
  const match = page.url().match(/#\/pay\/([^?]+)/);
  if (!match) throw new Error(`URL не похож на оплату: ${page.url()}`);
  return match[1]!;
}

/** код группы из адреса комнаты */
function roomCode(page: Page): string {
  const match = page.url().match(/#\/join\/([2-9A-HJKMNP-Z]{6})/);
  if (!match) throw new Error(`URL не похож на комнату группы: ${page.url()}`);
  return match[1]!;
}

/** доли брони из движка */
function listShares(page: Page, bookingId: string): Promise<EngineShare[]> {
  return page.evaluate((id) => {
    const engine = (window as unknown as { __cineDemo: Engine }).__cineDemo;
    return engine.listShares(id).map((s) => ({
      payerName: s.payerName,
      seats: [...s.seats],
      code: s.code,
    }));
  }, bookingId);
}

/** один шаг «Ани» группы через движок */
function friendStep(page: Page, code: string, avoid: string[] = []) {
  return page.evaluate(
    ({ code, avoid }) =>
      (window as unknown as { __cineDemo: Engine }).__cineDemo.groupFriendStep(code, avoid),
    { code, avoid },
  );
}

test.describe('«Скинулись» (демо)', () => {
  test('деление чека: панель долей, гость платит по ссылке, вердикт → QR плательщика', async ({
    page,
  }) => {
    await page.goto('/');
    await bookTwoViaUi(page, 'Госпожа Кэш');
    const bookingId = bookingIdOf(page);
    await expect(page.getByRole('heading', { name: 'Оплата брони' })).toBeVisible();

    // форма деления: два плательщика по умолчанию — владелец и «Друг»
    await page.getByRole('button', { name: /Скинуться/ }).click();
    await expect(page.locator('[data-testid="split-form"]')).toBeVisible();
    await page.getByRole('button', { name: 'Поделить и разослать ссылки' }).click();

    // панель долей вместо кассы: прогресс 0 из 2, карточка «Друга» ждёт
    await expect(page.locator('[data-testid="split-progress"]')).toHaveText('0 из 2');
    await expect(page.locator('[data-testid="share-list"]')).toContainText('Друг');

    // ссылка-приглашение своей доли: код из движка, hash-переход без reload
    const mine = (await listShares(page, bookingId)).find(
      (s) => s.payerName === 'Плейрайт Оттестовал',
    )!;
    expect(mine).toBeTruthy();
    await page.evaluate((code) => {
      location.hash = `/split/${code}`;
    }, mine.code);

    // страница плательщика: контекст брони, своя сумма и место
    await expect(page.getByRole('heading', { name: 'Доля брони' })).toBeVisible();
    await expect(page.locator('[data-testid="split-seats"]')).toContainText(
      mine.seats[0]!,
    );
    await page.locator('[data-testid="split-pay"]').click();

    // своя доля закрыта — ждём остальных
    await expect(page.locator('[data-testid="split-waiting"]')).toContainText('1 из 2');

    // «друг» платит свою долю — последняя запускает проведение
    const friendCode = await page.evaluate((id) => {
      const engine = (window as unknown as { __cineDemo: Engine }).__cineDemo;
      return engine.splitFriendStep(id);
    }, bookingId);
    expect(friendCode).toBeTruthy();

    // вердикт детерминирован в тестовой сборке: страница — QR-билеты мест доли
    await expect(page.getByText('Оплата прошла — вот ваши билеты:')).toBeVisible({
      timeout: 10_000,
    });
    const tickets = page.locator('[data-testid="split-tickets"] .share-ticket');
    await expect(tickets).toHaveCount(mine.seats.length);
    await expect(tickets.first()).toContainText(mine.seats[0]!);
  });

  test('вход из группы: «Скинуться за всех» — бронь всех мест, форма подписана участниками', async ({
    page,
  }) => {
    await page.goto('/');
    await page
      .locator('.movie-card', { hasText: 'Млечный Путь' })
      .getByRole('button', { name: 'Забронировать' })
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('input.field__input').first().fill('Дима');
    await dialog.getByRole('button', { name: /Идём вместе/ }).click();
    await dialog.getByRole('link', { name: 'Перейти в комнату' }).click();
    await page.waitForURL(/#\/join\//);

    const code = roomCode(page);
    const sessionId = await page.evaluate((c) => {
      const engine = (window as unknown as { __cineDemo: Engine }).__cineDemo;
      return engine.groupPreview(c).sessionId;
    }, code);
    // своё место — свободное по карте движка (скоп комнаты: в момент
    // перехода из модалки в DOM две карты)
    const mySeat = (await freeSeats(page, sessionId, 1))[0]!;
    const [row, num] = mySeat.split('-');
    await page
      .locator(
        `.group-room__map .hall__seat[aria-label="Ряд ${row}, место ${num}"]`,
      )
      .click();

    // Аня: вход → выбор → готовность; моя готовность фиксирует выборы всех
    await friendStep(page, code, [mySeat]);
    await friendStep(page, code, [mySeat]);
    await friendStep(page, code, [mySeat]);
    const anyaSeats = await page.evaluate((c) => {
      const engine = (window as unknown as { __cineDemo: Engine }).__cineDemo;
      return engine.groupPreview(c).participants.find((p) => p.name === 'Аня')!
        .seats;
    }, code);
    await page.getByRole('button', { name: 'Готов' }).click();
    await expect(page.getByText('Выбор зафиксирован')).toBeVisible();

    // «Скинуться за всех»: одна бронь на оба места группы → экран оплаты
    await page.locator('[data-testid="group-split-all"]').click();
    await page.waitForURL(/#\/pay\//);
    const bookingId = bookingIdOf(page);

    // форма деления открыта уже подписанной: Дима и Аня с их местами
    await page.getByRole('button', { name: /Скинуться/ }).click();
    await expect(page.locator('[data-testid="split-form"]')).toBeVisible();
    const names = page.locator('.split-payer__name');
    await expect(names.nth(0)).toHaveValue('Дима');
    await expect(names.nth(1)).toHaveValue('Аня');
    await page.getByRole('button', { name: 'Поделить и разослать ссылки' }).click();

    // доли легли по зафиксированным выборам участников
    await expect(page.locator('[data-testid="split-progress"]')).toHaveText('0 из 2');
    const shares = await listShares(page, bookingId);
    expect(shares.find((s) => s.payerName === 'Дима')?.seats).toEqual([mySeat]);
    expect(shares.find((s) => s.payerName === 'Аня')?.seats).toEqual(anyaSeats);
  });
});
