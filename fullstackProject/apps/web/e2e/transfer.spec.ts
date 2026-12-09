import { expect, test, type Page } from '@playwright/test';

/**
 * Перенос брони в демо (этап 43): бронь двух мест на «Тайну старого
 * репозитория» → оплата → табло «Бронирования» → панель переноса
 * (чипы сеансов, превью дельты) → вердикт «воркера» переезжает бронь
 * (зал и время в строке меняются, места сохраняются) → история
 * переносов показывает «перенесено». Панель живёт на демо-табло —
 * в демо кабинет недоступен; вердикт детерминирован тестовой сборкой
 * (DEMO_TEST_BUILD). Сеансы фильма через 2–3 дня — окно правил
 * (2 ч до исходного) открыто в любое время прогона.
 */

/** будущие сеансы фильма по возрастанию времени */
async function upcomingSessions(page: Page, title: string) {
  return page.evaluate((movieTitle) => {
    const e = (
      window as unknown as {
        __cineDemo: {
          movies: () => {
            data: {
              title: string;
              sessions: { id: string; startsAt: string }[];
            }[];
          };
        };
      }
    ).__cineDemo;
    const movie = e.movies().data.find((m) => m.title === movieTitle);
    const upcoming = (movie?.sessions ?? [])
      .filter((s) => Date.parse(s.startsAt) > Date.now())
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    if (upcoming.length < 2) {
      throw new Error(`нужно два будущих сеанса у «${movieTitle}»`);
    }
    return upcoming;
  }, title);
}

/** первые `count` мест, свободных на ОБОИХ сеансах: перенос сохраняет места */
async function freeSeatsOnBoth(
  page: Page,
  fromId: string,
  toId: string,
  count: number,
): Promise<string[]> {
  return page.evaluate(
    ({ from, to, n }) => {
      const e = (
        window as unknown as {
          __cineDemo: { seatMap: (id: string) => { occupied: string[] } };
        }
      ).__cineDemo;
      const fromOcc = new Set(e.seatMap(from).occupied);
      const toOcc = new Set(e.seatMap(to).occupied);
      const free: string[] = [];
      for (let row = 1; row <= 8 && free.length < n; row += 1) {
        for (let seat = 1; seat <= 10 && free.length < n; seat += 1) {
          const code = `${row}-${seat}`;
          if (!fromOcc.has(code) && !toOcc.has(code)) free.push(code);
        }
      }
      if (free.length < n) throw new Error('не хватило свободных мест на обоих сеансах');
      return free;
    },
    { from: fromId, to: toId, n: count },
  );
}

test.describe('перенос брони (демо)', () => {
  test('панель: превью дельты, вердикт переезжает бронь, история «перенесено»', async ({
    page,
  }) => {
    await page.goto('/');

    const [from, to] = await upcomingSessions(page, 'Тайна старого репозитория');
    const seats = await freeSeatsOnBoth(page, from.id, to.id, 2);

    // бронь через UI: карточка → модалка → имя → места → «Забронировать»
    await page
      .locator('.movie-card', { hasText: 'Тайна старого репозитория' })
      .getByRole('button', { name: 'Забронировать' })
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await page.getByPlaceholder('Например, Дмитрий').fill('Плейрайт Оттестовал');
    for (const seat of seats) {
      const [row, num] = seat.split('-');
      await page
        .locator(`.hall__seat[aria-label="Ряд ${row}, место ${num}"]`)
        .click();
    }
    await dialog.getByRole('button', { name: 'Забронировать' }).click();
    await expect(page).toHaveURL(/#\/pay\//);

    await page.getByRole('button', { name: /^Оплатить/ }).click();
    await expect(page.getByText('Оплата прошла — билеты ваши!')).toBeVisible({
      timeout: 10_000,
    });

    // табло «Бронирования»: своя строка узнаётся по имени гостя
    await page.getByRole('link', { name: 'Бронирования' }).click();
    const row = page.locator('.booking-row', { hasText: 'Плейрайт Оттестовал' });
    await expect(row.locator('.status-badge')).toHaveText('✅ подтверждена');
    // исходный сеанс s1 — «Красный», целев s2 — «IMAX»: переезд виден по залу
    await expect(row.locator('.booking-row__meta')).toContainText('Красный');

    // панель переноса: чипы сеансов-кандидатов, превью дельты
    await row.getByRole('button', { name: 'Перенести' }).click();
    const panel = row.locator('.transfer-panel');
    await expect(panel).toBeVisible();
    const chip = panel.locator('.transfer-panel__session').first();
    await expect(chip).toContainText('IMAX');
    await chip.click();
    await expect(panel.locator('.transfer-panel__preview')).toBeVisible();

    await panel.getByRole('button', { name: 'Перенести' }).click();

    // вердикт демо детерминирован: бронь переехала — зал сменился,
    // места сохранились
    await expect(row.locator('.booking-row__meta')).toContainText('IMAX', {
      timeout: 10_000,
    });
    await expect(row.locator('.booking-row__meta')).not.toContainText('Красный');
    for (const seat of seats) {
      await expect(row.locator('.booking-row__meta')).toContainText(seat);
    }

    // история переносов: строка со статусом «перенесено»
    await row.getByRole('button', { name: 'Перенести' }).click();
    const history = row.locator('.transfer-panel__history');
    await expect(history).toContainText('перенесено');
    await expect(history).toContainText(`места ${seats.join(', ')}`);
  });
});
