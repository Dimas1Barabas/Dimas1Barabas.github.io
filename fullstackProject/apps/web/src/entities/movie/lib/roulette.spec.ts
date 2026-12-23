import { describe, expect, it } from 'vitest';
import { luckyCandidates, pickLuckyMovie } from '@/entities/movie/lib/roulette';
import type { Movie } from '@/shared/api/types';

/** ISO-строки из локальных дат — независимость от таймзоны машины */
const iso = (y: number, m: number, d: number, hh = 19, mm = 0) =>
  new Date(y, m, d, hh, mm).toISOString();

/** компактная фикстура фильма: рулетке интересны только сеансы */
function movie(id: string, startsAt: string[]): Movie {
  return {
    id,
    title: `Фильм ${id}`,
    description: '',
    genre: 'драма',
    genreIcon: '🎭',
    durationMin: 100,
    priceRub: 300,
    hue: 200,
    ratingAvg: 0,
    ratingCount: 0,
    sessions: startsAt.map((startsAt, i) => ({
      id: `${id}-s${i}`,
      hall: 'IMAX',
      startsAt,
    })),
  };
}

describe('luckyCandidates', () => {
  const now = new Date(2026, 11, 23, 14, 0);

  it('будущий сеанс — кандидат, все прошедшие — мимо', () => {
    const soon = movie('soon', [iso(2026, 11, 23, 19)]);
    const gone = movie('gone', [iso(2026, 11, 23, 13)]);
    const later = movie('later', [iso(2026, 11, 25, 21)]);

    expect(luckyCandidates([soon, gone, later], now).map((m) => m.id)).toEqual([
      'soon',
      'later',
    ]);
  });

  it('один будущий сеанс среди прошедших тоже спасает фильм', () => {
    const mixed = movie('mixed', [iso(2026, 11, 22, 19), iso(2026, 11, 24, 19)]);
    expect(luckyCandidates([mixed], now).map((m) => m.id)).toEqual(['mixed']);
  });

  it('граничный случай: сеанс «прямо сейчас» ещё кандидат', () => {
    const rightNow = movie('right-now', [iso(2026, 11, 23, 14)]);
    expect(luckyCandidates([rightNow], now)).toHaveLength(1);
  });

  it('пустая афиша — пустые кандидаты', () => {
    expect(luckyCandidates([], now)).toEqual([]);
  });
});

describe('pickLuckyMovie', () => {
  const now = new Date(2026, 11, 23, 14, 0);
  const soon = movie('soon', [iso(2026, 11, 23, 19)]);
  const later = movie('later', [iso(2026, 11, 25, 21)]);

  it('rand 0 — первый кандидат, почти 1 — последний', () => {
    const pool = [soon, later];
    expect(pickLuckyMovie(pool, () => 0, now)?.id).toBe('soon');
    expect(pickLuckyMovie(pool, () => 0.999, now)?.id).toBe('later');
  });

  it('рандом за границей [0,1) не вылетает за пределы списка', () => {
    expect(pickLuckyMovie([soon, later], () => 1, now)?.id).toBe('later');
  });

  it('любой бросок попадает только в кандидата, просроченные не выпадают', () => {
    const gone = movie('gone', [iso(2026, 11, 23, 13)]);
    const pool = [gone, soon];
    for (let i = 0; i < 20; i++) {
      const lucky = pickLuckyMovie(pool, () => i / 20, now);
      expect(lucky?.id).toBe('soon');
    }
  });

  it('один кандидат — любой бросок выбирает его', () => {
    expect(pickLuckyMovie([soon], () => 0.42, now)?.id).toBe('soon');
  });

  it('некому выпасть — null', () => {
    const gone = movie('gone', [iso(2026, 11, 23, 13)]);
    expect(pickLuckyMovie([gone], () => 0.5, now)).toBeNull();
    expect(pickLuckyMovie([], () => 0.5, now)).toBeNull();
  });
});
