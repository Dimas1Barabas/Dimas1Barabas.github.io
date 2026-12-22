import { describe, expect, it } from 'vitest';
import {
  HALL_CAPACITY,
  HALL_ROWS,
  HALL_SEATS_PER_ROW,
  allSeatCodes,
  compareSeats,
  isValidSeat,
  seatCode,
} from './hall';

describe('hall (shared/lib)', () => {
  describe('геометрия', () => {
    it('ёмкость зала = ряды × места (8 × 10 = 80)', () => {
      expect(HALL_ROWS).toBe(8);
      expect(HALL_SEATS_PER_ROW).toBe(10);
      expect(HALL_CAPACITY).toBe(HALL_ROWS * HALL_SEATS_PER_ROW);
    });
  });

  describe('seatCode', () => {
    it('ряд-место через дефис', () => {
      expect(seatCode(5, 7)).toBe('5-7');
      expect(seatCode(1, 1)).toBe('1-1');
    });
  });

  describe('isValidSeat', () => {
    it('пускает границы зала', () => {
      expect(isValidSeat('1-1')).toBe(true);
      expect(isValidSeat('8-10')).toBe(true);
      expect(isValidSeat('5-7')).toBe(true);
    });

    it('режет выход за ряды и места', () => {
      expect(isValidSeat('0-1')).toBe(false); // ряда 0 нет
      expect(isValidSeat('9-1')).toBe(false); // ряда 9 нет
      expect(isValidSeat('1-0')).toBe(false); // места 0 нет
      expect(isValidSeat('1-11')).toBe(false); // места 11 нет
    });

    it('режет не-коды: мусор, пустоту и лишние дефисы', () => {
      expect(isValidSeat('')).toBe(false);
      expect(isValidSeat('5')).toBe(false);
      expect(isValidSeat('5-7x')).toBe(false);
      expect(isValidSeat('5-7-8')).toBe(false);
      expect(isValidSeat('а-б')).toBe(false);
      expect(isValidSeat('-5-7')).toBe(false);
    });
  });

  describe('compareSeats', () => {
    it('числовой порядок: «2-9» < «2-10» < «3-1» — не лексикография', () => {
      // лексикографически «2-10» < «2-9» (символ «1» < «9»):
      // сортировка мест обязана сравнивать числа, как API compareSeats
      expect(compareSeats('2-9', '2-10')).toBeLessThan(0);
      expect(compareSeats('2-10', '3-1')).toBeLessThan(0);
      expect(['2-10', '2-9', '3-1'].sort(compareSeats)).toEqual([
        '2-9',
        '2-10',
        '3-1',
      ]);
    });

    it('равные коды — ноль, обратный порядок — плюс', () => {
      expect(compareSeats('5-7', '5-7')).toBe(0);
      expect(compareSeats('3-1', '2-10')).toBeGreaterThan(0);
    });
  });

  describe('allSeatCodes', () => {
    const codes = allSeatCodes();

    it('все HALL_CAPACITY кодов, без повторов', () => {
      expect(codes).toHaveLength(HALL_CAPACITY);
      expect(new Set(codes).size).toBe(HALL_CAPACITY);
    });

    it('первый «1-1», последний «8-10», порядок по строкам', () => {
      expect(codes[0]).toBe('1-1');
      expect(codes[HALL_CAPACITY - 1]).toBe('8-10');
      expect(codes).toEqual([...codes].sort(compareSeats));
    });

    it('каждый код зала валиден', () => {
      for (const code of codes) expect(isValidSeat(code)).toBe(true);
    });
  });
});
