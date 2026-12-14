/**
 * Окно правил пересадки (этап 45): пересаживаться можно, пока до сеанса
 * осталось не меньше этого количества часов — дальше контролёр у входа
 * уже сверяет места с картой, карта не должна дёргаться.
 *
 * Отдельная ручка от TRANSFER_MIN_HOURS_BEFORE сознательно: перенос
 * и пересадка — разные операции, эксплутация может отпускать их
 * независимо (например, разрешить пересадку до последней минуты,
 * оставив перенос строгим). Читается из process.env напрямую, без
 * ConfigService — тот же стиль, что у окна оплаты (payment-timeout.ts)
 * и окна переноса (transfer-window.ts). Дробные значения допустимы.
 */
export const DEFAULT_RESEAT_MIN_HOURS_BEFORE = 2;

export function reseatMinHoursBefore(): number {
  const raw = Number.parseFloat(process.env.RESEAT_MIN_HOURS_BEFORE ?? '');
  return Number.isFinite(raw) && raw > 0
    ? raw
    : DEFAULT_RESEAT_MIN_HOURS_BEFORE;
}
