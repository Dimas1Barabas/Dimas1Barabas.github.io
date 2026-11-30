import { beforeEach, describe, expect, it } from 'vitest';
import {
  SplitPlanError,
  clearSplitHint,
  loadSplitHint,
  normalizePayerName,
  planShares,
  saveSplitHint,
  splitProgress,
} from './split';

/** векторы зеркальны apps/api split.logic.spec — веб считает как бэк */

describe('normalizePayerName', () => {
  it('схлопывает пробелы и подрезает края', () => {
    expect(normalizePayerName('  Аня    Иванова ')).toBe('Аня Иванова');
  });

  it.each([
    ['короче 2', 'А'],
    ['длиннее 60', 'а'.repeat(61)],
    ['не строка', 7],
  ])('невалидное: %s → null', (_c, raw) => {
    expect(normalizePayerName(raw)).toBeNull();
  });
});

describe('planShares', () => {
  it('1000 ₽ на 4 места тремя долями: 500/250/250', () => {
    const plan = planShares(
      1000,
      ['5-1', '5-2', '5-3', '5-4'],
      [
        { seats: ['5-1', '5-2'], payerName: 'Аня' },
        { seats: ['5-3'], payerName: 'Борис' },
        { seats: ['5-4'], payerName: 'Вера' },
      ],
    );
    expect(plan.map((s) => s.amountRub)).toEqual([500, 250, 250]);
  });

  it('1000 ₽ на 3 места: остаток последней доле, сумма равна чеку', () => {
    const plan = planShares(
      1000,
      ['5-1', '5-2', '5-3'],
      [
        { seats: ['5-1'], payerName: 'Аня' },
        { seats: ['5-2'], payerName: 'Борис' },
        { seats: ['5-3'], payerName: 'Вера' },
      ],
    );
    expect(plan.map((s) => s.amountRub)).toEqual([333, 333, 334]);
    expect(plan.reduce((s, x) => s + x.amountRub, 0)).toBe(1000);
  });

  it('пропущенное и задвоенное место ловится', () => {
    try {
      planShares(
        1000,
        ['5-1', '5-2', '5-3', '5-4'],
        [
          { seats: ['5-1', '5-2'], payerName: 'Аня' },
          { seats: ['5-2', '9-9'], payerName: 'Борис' },
        ],
      );
      throw new Error('не должен был собраться');
    } catch (err) {
      expect(err).toBeInstanceOf(SplitPlanError);
      const planErr = err as SplitPlanError;
      expect(planErr.reason).toBe('coverage');
      expect(planErr.missing).toEqual(['5-3', '5-4']);
      expect(planErr.extra).toEqual(['5-2', '9-9']);
    }
  });

  it('меньше двух долей — отказ', () => {
    expect(() =>
      planShares(600, ['5-1', '5-2'], [
        { seats: ['5-1', '5-2'], payerName: 'Аня' },
      ]),
    ).toThrow(new SplitPlanError('sharesCount'));
  });
});

describe('splitProgress', () => {
  it('считает закрытые доли', () => {
    expect(splitProgress([{ status: 'PAID' }, { status: 'WAITING' }])).toEqual({
      paid: 1,
      total: 2,
      allPaid: false,
    });
    expect(splitProgress([]).allPaid).toBe(false);
  });
});

describe('подсказка долей из группы («Скинулись за всех»)', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('сохраняется и читается по брони; чужой id — null', () => {
    saveSplitHint('b-1', [
      { name: 'Алиса', seats: ['5-7'] },
      { name: 'Борис', seats: ['5-9', '5-10'] },
    ]);
    expect(loadSplitHint('b-1')).toEqual([
      { name: 'Алиса', seats: ['5-7'] },
      { name: 'Борис', seats: ['5-9', '5-10'] },
    ]);
    expect(loadSplitHint('b-другая')).toBeNull();
  });

  it('очищается после создания долей', () => {
    saveSplitHint('b-2', [{ name: 'Аня', seats: ['1-1'] }]);
    clearSplitHint('b-2');
    expect(loadSplitHint('b-2')).toBeNull();
  });

  it('битый JSON и мусорная структура — null, не исключение', () => {
    sessionStorage.setItem('cine.split.b-3', '{не json');
    expect(loadSplitHint('b-3')).toBeNull();
    sessionStorage.setItem('cine.split.b-4', JSON.stringify({ payers: 'не список' }));
    expect(loadSplitHint('b-4')).toBeNull();
    sessionStorage.setItem(
      'cine.split.b-5',
      JSON.stringify({ payers: [{ name: 'Аня', seats: ['1-1'] }, { name: 7, seats: 'x' }] }),
    );
    expect(loadSplitHint('b-5')).toEqual([{ name: 'Аня', seats: ['1-1'] }]);
  });

  it('пустой id — null без обращения к буферу', () => {
    expect(loadSplitHint('')).toBeNull();
  });
});
