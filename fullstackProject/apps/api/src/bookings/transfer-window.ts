/**
 * Окно правил переноса брони (этап 43): перенос на другой сеанс разрешён,
 * пока до ИСХОДНОГО сеанса осталось не меньше этого количества часов.
 * Целевой сеанс при этом обязан быть в будущем (домен transfer.logic).
 *
 * Читается из process.env напрямую, без ConfigService — тот же стиль,
 * что у окна оплаты (payment-timeout.ts). Дробные значения допустимы.
 */
export const DEFAULT_TRANSFER_MIN_HOURS_BEFORE = 2;

export function transferMinHoursBefore(): number {
  const raw = Number.parseFloat(
    process.env.TRANSFER_MIN_HOURS_BEFORE ?? '',
  );
  return Number.isFinite(raw) && raw > 0
    ? raw
    : DEFAULT_TRANSFER_MIN_HOURS_BEFORE;
}
