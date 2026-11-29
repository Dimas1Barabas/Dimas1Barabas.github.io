import {
  SplitPlanError,
  generateShareCode,
  normalizePayerName,
  planShares,
  reversalStatusOf,
  splitProgress,
  SHARE_CODE_ALPHABET,
} from './split.logic';

describe('normalizePayerName', () => {
  it('схлопывает пробелы и подрезает по краям', () => {
    expect(normalizePayerName('  Аня    Иванова ')).toBe('Аня Иванова');
  });

  it.each([
    ['короче 2', 'А'],
    ['длиннее 60', 'а'.repeat(61)],
    ['пустая строка', '   '],
    ['не строка', 42],
    ['null', null],
  ])('невалидное имя: %s → null', (_case, raw) => {
    expect(normalizePayerName(raw)).toBeNull();
  });
});

describe('generateShareCode', () => {
  it('шесть символов алфавита без похожих', () => {
    const code = generateShareCode();
    expect(code).toHaveLength(6);
    for (const ch of code) expect(SHARE_CODE_ALPHABET).toContain(ch);
  });

  it('инжектород решает исход (детерминизм для тестов)', () => {
    expect(generateShareCode(() => 0)).toBe('222222');
  });
});

describe('planShares', () => {
  const seats = ['5-1', '5-2', '5-3', '5-4'];

  it('делит чек по цене места: суммы пропорциональны количеству мест', () => {
    const plan = planShares(
      1000,
      seats,
      [
        { seats: ['5-1', '5-2'], payerName: 'Аня' },
        { seats: ['5-3'], payerName: 'Борис' },
        { seats: ['5-4'], payerName: 'Вера' },
      ],
    );

    expect(plan.map((s) => s.amountRub)).toEqual([500, 250, 250]);
    expect(plan.map((s) => s.payerName)).toEqual(['Аня', 'Борис', 'Вера']);
  });

  it('сумма долей всегда равна чеку: остаток достаётся последней доле', () => {
    // 1000 ₽ на 3 места: 333 + 333 + 334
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
    expect(plan.reduce((sum, s) => sum + s.amountRub, 0)).toBe(1000);
  });

  it('нормализует имена плательщиков', () => {
    const plan = planShares(600, ['5-1', '5-2'], [
      { seats: ['5-1'], payerName: '  Аня ' },
      { seats: ['5-2'], payerName: 'Борис' },
    ]);

    expect(plan[0]!.payerName).toBe('Аня');
  });

  it.each([
    ['одна доля', [{ seats: ['5-1', '5-2'], payerName: 'Аня' }]],
    [
      'девять долей',
      Array.from({ length: 9 }, (_, i) => ({ seats: [`5-${i + 1}`], payerName: `П${i}` })),
    ],
  ])('отказ количества: %s', (_case, drafts) => {
    expect(() => planShares(1000, seats, drafts)).toThrow(SplitPlanError);
  });

  it('отказ имени: невалидное имя плательщика', () => {
    expect(() =>
      planShares(600, ['5-1', '5-2'], [
        { seats: ['5-1'], payerName: 'А' },
        { seats: ['5-2'], payerName: 'Борис' },
      ]),
    ).toThrow(new SplitPlanError('payerName'));
  });

  it('отказ пустой доли: доля без мест', () => {
    expect(() =>
      planShares(600, ['5-1', '5-2'], [
        { seats: [], payerName: 'Аня' },
        { seats: ['5-1', '5-2'], payerName: 'Борис' },
      ]),
    ).toThrow(new SplitPlanError('emptySeats'));
  });

  it('покрытие: пропущенное место брони ловится', () => {
    try {
      planShares(1000, seats, [
        { seats: ['5-1', '5-2'], payerName: 'Аня' },
        { seats: ['5-3'], payerName: 'Борис' },
      ]);
      throw new Error('не должен был собраться');
    } catch (err) {
      expect(err).toBeInstanceOf(SplitPlanError);
      const planErr = err as SplitPlanError;
      expect(planErr.reason).toBe('coverage');
      expect(planErr.missing).toEqual(['5-4']);
      expect(planErr.extra).toEqual([]);
    }
  });

  it('покрытие: чужое и задвоенное место ловится', () => {
    try {
      planShares(1000, seats, [
        { seats: ['5-1', '5-2'], payerName: 'Аня' },
        { seats: ['5-2', '9-9'], payerName: 'Борис' },
      ]);
      throw new Error('не должен был собраться');
    } catch (err) {
      expect(err).toBeInstanceOf(SplitPlanError);
      const planErr = err as SplitPlanError;
      expect(planErr.reason).toBe('coverage');
      expect(planErr.missing).toEqual(['5-3', '5-4']);
      expect(planErr.extra).toEqual(['5-2', '9-9']);
    }
  });
});

describe('splitProgress', () => {
  it('считает закрытые доли и момент готовности', () => {
    expect(splitProgress([{ status: 'PAID' }, { status: 'WAITING' }])).toEqual({
      paid: 1,
      total: 2,
      allPaid: false,
    });
    expect(splitProgress([{ status: 'PAID' }, { status: 'PAID' }])).toEqual({
      paid: 2,
      total: 2,
      allPaid: true,
    });
  });

  it('пустой набор долей не «готов»', () => {
    expect(splitProgress([]).allPaid).toBe(false);
  });
});

describe('reversalStatusOf', () => {
  it('истёкшее окно — RELEASED, провал и возврат — REFUNDED', () => {
    expect(reversalStatusOf('expired')).toBe('RELEASED');
    expect(reversalStatusOf('failed')).toBe('REFUNDED');
    expect(reversalStatusOf('refunded')).toBe('REFUNDED');
  });
});
