import { expect, test, type Page } from '@playwright/test';

/**
 * Пересадка в демо (этап 45): бронь двух мест на «Тайну старого
 * репозитория» → оплата → табло «Бронирования» → панель пересадки
 * (карта своего сеанса: свои места подсвечены, чужие заблокированы)
 * → выбрать новый состав (одно место остаётся) → вердикт безденежной
 * саги мгновенный — строка брони меняет места → история показывает
 * «пересели» с маршрутом «откуда → куда». Панель живёт на демо-табло —
 * в демо кабинет недоступен; вердикт детерминирован тестовой сборкой
 * (DEMO_TEST_BUILD). Сеанс фильма через 2–3 дня — окно правил
 * (2 ч до сеанса) открыто в любое время прогона.
 */

/** первый будущий сеанс фильма */
async function upcomingSession(page: Page, title: string) {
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
    if (upcoming.length < 1) {
      throw new Error(`нужен будущий сеанс у «${movieTitle}»`);
    }
    return upcoming[0]!;
  }, title);
}

/** первые `count` свободных мест сеанса (по живой карте движка) */
async function freeSeats(page: Page, sessionId: string, count: number) {
  return page.evaluate(
    ({ id, n }) => {
      const e = (
        window as unknown as {
          __cineDemo: { seatMap: (id: string) => { occupied: string[] } };
        }
      ).__cineDemo;
      const occ = new Set(e.seatMap(id).occupied);
      const free: string[] = [];
      for (let row = 1; row <= 8 && free.length < n; row += 1) {
        for (let seat = 1; seat <= 10 && free.length < n; seat += 1) {
          const code = `${row}-${seat}`;
          if (!occ.has(code)) free.push(code);
        }
      }
      if (free.length < n) throw new Error('не хватило свободных мест на сеансе');
      return free;
    },
    { id: sessionId, n: count },
  );
}

test.describe('пересадка в рамках сеанса (демо)', () => {
  test('панель: карта своего сеанса, мгновенный вердикт меняет места, история «пересели»', async ({
    page,
  }) => {
    await page.goto('/');

    const session = await upcomingSession(page, 'Тайна старого репозитория');
    const seats = await freeSeats(page, session.id, 2);

    // бронь через UI: карточка → модалка → имя → места → «Забронировать»
    await page
      .locator('.movie-card', { hasText: 'Тайна старого репозитория' })
      .getByRole('button', { name: 'Забронировать' })
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await page.getByPlaceholder('Например, Дмитрий').fill('Плейрайт Пересел');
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
    const row = page.locator('.booking-row', { hasText: 'Плейрайт Пересел' });
    await expect(row.locator('.status-badge')).toHaveText('✅ подтверждена');

    // панель пересадки: карта зала своего сеанса
    await row.getByRole('button', { name: 'Пересесть' }).click();
    const panel = row.locator('.reseat-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.reseat-panel__counter')).toContainText(
      '0 из 2',
    );

    // новый состав: своё первое место остаётся, второе меняем на новое
    const [keepSeat] = seats;
    const swappedOut = seats[1]!;
    const [row_, num_] = keepSeat.split('-');
    await panel
      .locator(`.reseat-panel__seat[aria-label="Ряд ${row_}, место ${num_}"]`)
      .click();
    // новое место: первый свободный, которого нет в брони
    const fresh = (await freeSeats(page, session.id, 3)).find(
      (s) => !seats.includes(s),
    )!;
    const [freshRow, freshNum] = fresh.split('-');
    await panel
      .locator(
        `.reseat-panel__seat[aria-label="Ряд ${freshRow}, место ${freshNum}"]`,
      )
      .click();
    await expect(panel.locator('.reseat-panel__counter')).toContainText(
      '2 из 2',
    );
    // превью: без доплаты, в продажу уходит только сменённое место
    await expect(panel.locator('.reseat-panel__preview')).toContainText(
      'Без доплаты',
    );
    await expect(panel.locator('.reseat-panel__preview')).toContainText(
      swappedOut,
    );

    await panel.getByRole('button', { name: 'Пересесть' }).click();

    // вердикт безденежной саги мгновенный: места в строке брони сменились
    await expect(row.locator('.booking-row__meta')).toContainText(fresh, {
      timeout: 10_000,
    });
    await expect(row.locator('.booking-row__meta')).not.toContainText(
      swappedOut,
    );
    await expect(row.locator('.booking-row__meta')).toContainText(keepSeat);

    // история пересадок: строка «откуда → куда» со статусом «пересели»
    await row.getByRole('button', { name: 'Пересесть' }).click();
    const history = row.locator('.reseat-panel__history');
    await expect(history).toContainText('пересели');
    await expect(history).toContainText(
      `${seats.join(', ')} → `,
    );
    await expect(history).toContainText(fresh);
  });
});
