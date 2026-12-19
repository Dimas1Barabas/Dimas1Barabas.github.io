import { expect, test, type Page } from '@playwright/test';

/**
 * Дополнение брони в демо (этап 47): бронь двух мест на «Тайну старого
 * репозитория» → оплата → табло «Бронирования» → панель дополнения
 * (карта своего сеанса: свои места не кликабельны — добавить своё
 * нельзя, чужие заблокированы) → выбрать свободные места → превью
 * «Доплата N ₽ — добавятся …» → «банк» проводит доплату (вердикт
 * детерминирован тестовой сборкой, DEMO_TEST_BUILD) → строка брони
 * растёт: новые места добавились, прежние живы, чек вырос → история
 * показывает «добавили» с «+ места · доплата». Панель живёт на
 * демо-табло — в демо кабинет недоступен. Сеанс фильма через 2–3 дня —
 * окно правил (2 ч до сеанса) открыто в любое время прогона.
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

test.describe('дополнение брони местами того же сеанса (демо)', () => {
  test('панель: карта своего сеанса, вердикт «банка» добавляет места и чек, история «добавили»', async ({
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
    await page.getByPlaceholder('Например, Дмитрий').fill('Плейрайт Дополнил');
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
    const row = page.locator('.booking-row', { hasText: 'Плейрайт Дополнил' });
    await expect(row.locator('.status-badge')).toHaveText('✅ подтверждена');

    // панель дополнения: карта зала своего сеанса
    await row.getByRole('button', { name: 'Дополнить' }).click();
    const panel = row.locator('.extend-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.extend-panel__counter')).toContainText(
      'Выбрано 0',
    );

    // свои места не кликабельны — добавить своё нельзя (ownSeats)
    const [ownRow, ownNum] = seats[0]!.split('-');
    const ownButton = panel.locator(
      `.extend-panel__seat[aria-label="Ряд ${ownRow}, место ${ownNum}"]`,
    );
    await expect(ownButton).toBeDisabled();
    await ownButton.click({ force: true }).catch(() => undefined);
    await expect(panel.locator('.extend-panel__counter')).toContainText(
      'Выбрано 0',
    );

    // добавляемые места: свободные, которых нет в брони
    const fresh = (await freeSeats(page, session.id, 5)).filter(
      (s) => !seats.includes(s),
    );
    expect(fresh.length).toBeGreaterThanOrEqual(2);
    for (const seat of fresh.slice(0, 2)) {
      const [r, n] = seat.split('-');
      await panel
        .locator(`.extend-panel__seat[aria-label="Ряд ${r}, место ${n}"]`)
        .click();
    }
    await expect(panel.locator('.extend-panel__counter')).toContainText(
      'Выбрано 2',
    );
    // превью: честная доплата за оба места
    await expect(panel.locator('.extend-panel__preview')).toContainText(
      'Доплата',
    );
    await expect(panel.locator('.extend-panel__preview')).toContainText(
      fresh[1]!,
    );

    // чек до дополнения — цена живёт в строке меты брони («… · N ₽»)
    const totalOf = async (): Promise<number> => {
      const text = (await row.locator('.booking-row__meta').textContent()) ?? '';
      return Number(text.replace(/\D/g, ''));
    };
    const totalBefore = await totalOf();

    await panel.getByRole('button', { name: 'Дополнить' }).click();

    // вердикт «банка»: места добавились, прежние живы (не гасятся)
    await expect(row.locator('.booking-row__meta')).toContainText(fresh[0]!, {
      timeout: 10_000,
    });
    await expect(row.locator('.booking-row__meta')).toContainText(fresh[1]!);
    await expect(row.locator('.booking-row__meta')).toContainText(seats[0]!);
    await expect(row.locator('.booking-row__meta')).toContainText(seats[1]!);

    // чек вырос на доплату
    expect(await totalOf()).toBeGreaterThan(totalBefore);

    // история дополнений: «+ места · доплата» со статусом «добавили»
    await row.getByRole('button', { name: 'Дополнить' }).click();
    const history = row.locator('.extend-panel__history');
    await expect(history).toContainText('добавили');
    await expect(history).toContainText(`+ ${fresh[0]!}`);
    await expect(history).toContainText('₽');
  });
});
