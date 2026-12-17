/**
 * Окно правил дополнения (этап 47): добавлять места можно, пока до
 * сеанса осталось не меньше этого количества часов — дальше контролёр
 * у входа уже сверяет карту зала, состав брони не должен дёргаться.
 *
 * Отдельная ручка от TRANSFER_MIN_HOURS_BEFORE и RESEAT_MIN_HOURS_BEFORE
 * сознательно: перенос, пересадка и дополнение — разные операции,
 * эксплуатация может отпускать их независимо (например, разрешить
 * добор мест до последней минуты, оставив перенос строгим). Читается
 * из process.env напрямую, без ConfigService — тот же стиль, что у
 * окна оплаты (payment-timeout.ts), переноса (transfer-window.ts)
 * и пересадки (reseat-window.ts). Дробные значения допустимы.
 */
export const DEFAULT_EXTEND_MIN_HOURS_BEFORE = 2;

export function extendMinHoursBefore(): number {
  const raw = Number.parseFloat(process.env.EXTEND_MIN_HOURS_BEFORE ?? '');
  return Number.isFinite(raw) && raw > 0
    ? raw
    : DEFAULT_EXTEND_MIN_HOURS_BEFORE;
}
