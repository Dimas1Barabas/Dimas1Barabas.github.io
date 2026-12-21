import { describe, expect, it } from 'vitest';
import {
  GIFT_CODE_PREFIX,
  GIFT_NOMINAL_MAX,
  GIFT_NOMINAL_MIN,
  generateGiftCode,
  giftExpired,
  giftSpendAmount,
  normalizeGiftCode,
  nominalError,
} from './gift';

describe('gift (shared/lib)', () => {
  describe('nominalError', () => {
    it('пускает границы и круглые суммы', () => {
      expect(nominalError(GIFT_NOMINAL_MIN)).toBeNull();
      expect(nominalError(GIFT_NOMINAL_MAX)).toBeNull();
      expect(nominalError(1200)).toBeNull();
    });

    it('режет нецелое, вне границ и некруглое — тексты как у API', () => {
      expect(nominalError(500.5)).toBe('Номинал — целое число рублей');
      expect(nominalError(GIFT_NOMINAL_MIN - 100)).toBe(
        `Номинал — от ${GIFT_NOMINAL_MIN} до ${GIFT_NOMINAL_MAX} ₽`,
      );
      expect(nominalError(GIFT_NOMINAL_MAX + 100)).toBe(
        `Номинал — от ${GIFT_NOMINAL_MIN} до ${GIFT_NOMINAL_MAX} ₽`,
      );
      expect(nominalError(550)).toBe('Номинал — круглая сумма, кратная 100 ₽');
    });
  });

  describe('normalizeGiftCode', () => {
    it('обрезает пробелы и поднимает регистр', () => {
      expect(normalizeGiftCode('  gift-ab12cd34 ')).toBe('GIFT-AB12CD34');
      expect(normalizeGiftCode('gift-ab12cd34')).toBe('GIFT-AB12CD34');
    });
  });

  describe('generateGiftCode', () => {
    it('GIFT- + 8 символов алфавита без I, L, O, U', () => {
      const re = new RegExp(`^${GIFT_CODE_PREFIX}[0-9A-HJKMNP-TV-Z]{8}$`);
      for (let i = 0; i < 50; i++) {
        expect(generateGiftCode()).toMatch(re);
      }
    });

    it('коды не слипаются в одну строку', () => {
      const codes = new Set(Array.from({ length: 50 }, generateGiftCode));
      expect(codes.size).toBe(50);
    });
  });

  describe('giftSpendAmount', () => {
    it('не больше остатка чека и остатка карты', () => {
      expect(giftSpendAmount(1000, 300)).toBe(300); // карта меньше чека
      expect(giftSpendAmount(300, 1000)).toBe(300); // чек меньше карты
      expect(giftSpendAmount(1000, 1000)).toBe(1000); // ровно
    });

    it('нулевые остатки не дают списания', () => {
      expect(giftSpendAmount(0, 500)).toBe(0);
      expect(giftSpendAmount(500, 0)).toBe(0);
      expect(giftSpendAmount(0, 0)).toBe(0);
    });
  });

  describe('giftExpired', () => {
    it('момент срока и прошлое — истекла, будущее — жива', () => {
      const at = '2026-12-21T10:00:00Z';
      const now = Date.parse(at);
      expect(giftExpired(at, now)).toBe(true); // <= now
      expect(giftExpired('2026-12-20T10:00:00Z', now)).toBe(true);
      expect(giftExpired('2026-12-22T10:00:00Z', now)).toBe(false);
    });
  });
});
