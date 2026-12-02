import { expect, test, type Page } from '@playwright/test';

/**
 * Сдача мест в демо (этап 42): бронь двух мест → оплата → табло
 * «Бронирования» → панель сдачи (чипы мест, превью пропорции) →
 * вердикт «воркера» худит бронь (место уходит из строки, сумма
 * уменьшается) → история сдач показывает «возвращено». Панель живёт
 * на демо-табло — в демо кабинет недоступен; вердикт детерминирован
 * тестовой сборкой (DEMO_TEST_BUILD).
 */

/** ближайший будущий сеанс фильма — как его выбирает модалка по умолчанию */
async function firstSessionId(page: Page, title: string): Promise<string> {
  return page.evaluate((movieTitle) => {
    const engine = (
      window as unknown as {
        __cineDemo: {
          movies: () => {
            data: { title: string; sessions: { id: string; startsAt: string }[] }[];
          };
        };
      }
    ).__cineDemo;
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
      const engine = (
        window as unknown as {
          __cineDemo: { seatMap: (id: string) => { occupied: string[] } };
        }
      ).__cineDemo;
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

/** бронь через UI: карточка → модалка → имя → места → «Забронировать» */
async function bookViaUi(
  page: Page,
  title: string,
  seatCount: number,
): Promise<string[]> {
  const sessionId = await firstSessionId(page, title);
  const seats = await freeSeats(page, sessionId, seatCount);
  await page
    .locator('.movie-card', { hasText: title })
    .getByRole('button', { name: 'Забронировать' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(title);
  await page.getByPlaceholder('Например, Дмитрий').fill('Плейрайт Оттестовал');
  for (const seat of seats) {
    const [row, num] = seat.split('-');
    await page
      .locator(`.hall__seat[aria-label="Ряд ${row}, место ${num}"]`)
      .click();
  }
  await dialog.getByRole('button', { name: 'Забронировать' }).click();
  await expect(page).toHaveURL(/#\/pay\//);
  return seats;
}

test.describe('сдача мест (демо)', () => {
  test('панель: превью пропорции, вердикт худит бронь, история «возвращено»', async ({
    page,
  }) => {
    await page.goto('/');
    // три места: после сдачи одного панель снова открывается (у брони
    // с единственным местом сдачи нет — только полная отмена)
    const seats = await bookViaUi(page, 'Госпожа Кэш', 3);

    await page.getByRole('button', { name: /^Оплатить/ }).click();
    await expect(page.getByText('Оплата прошла — билеты ваши!')).toBeVisible({
      timeout: 10_000,
    });

    // табло «Бронирования»: своя строка узнаётся по имени гостя
    await page.getByRole('link', { name: 'Бронирования' }).click();
    const row = page.locator('.booking-row', { hasText: 'Плейрайт Оттестовал' });
    await expect(row.locator('.status-badge')).toHaveText('✅ подтверждена');

    // панель сдачи: чипы мест, превью честной доли (floor-пропорция)
    await row.getByRole('button', { name: 'Сдать места' }).click();
    const panel = row.locator('.refund-panel');
    await expect(panel).toBeVisible();
    await panel.locator('.refund-panel__seat', { hasText: seats[0]! }).click();
    await expect(panel.locator('.refund-panel__preview')).toContainText('Вернём');

    await panel.getByRole('button', { name: /Сдать \d+/ }).click();

    // вердикт демо детерминирован: место ушло из строки брони
    await expect(row.locator('.booking-row__meta')).not.toContainText(
      seats[0]!,
      { timeout: 10_000 },
    );
    await expect(row.locator('.booking-row__meta')).toContainText(seats[1]!);
    await expect(row.locator('.booking-row__meta')).toContainText(seats[2]!);

    // история сдач: строка со статусом «возвращено» и суммой
    await row.getByRole('button', { name: 'Сдать места' }).click();
    const history = row.locator('.refund-panel__history');
    await expect(history).toContainText('возвращено');
    await expect(history).toContainText(`места ${seats[0]}`);
  });
});
