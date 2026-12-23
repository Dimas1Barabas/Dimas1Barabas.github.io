/**
 * Сеанс-рулетка «Мне повезёт»: случайный фильм афиши, на который ещё
 * можно попасть. Чистые функции без сторов — один источник правды для
 * кнопки афиши; кандидаты только с будущим сеансом, рандом инжектится
 * извне, чтобы спеки были детерминированными.
 */
import type { Movie } from '@/shared/api/types';
import { upcomingSessions } from './sessions';

/** фильмы, у которых есть сеанс, ещё не начавшийся, — из них крутится рулетка */
export function luckyCandidates(
  movies: Movie[],
  now: Date = new Date(),
): Movie[] {
  return movies.filter(
    (movie) => upcomingSessions(movie.sessions, now).length > 0,
  );
}

/** случайный кандидат; null — крутить не из чего (всё уже началось) */
export function pickLuckyMovie(
  movies: Movie[],
  rand: () => number = Math.random,
  now: Date = new Date(),
): Movie | null {
  const candidates = luckyCandidates(movies, now);
  if (!candidates.length) return null;
  // clamp: injected-рандом имеет право вернуть 1.0 — не выходим за границы
  const index = Math.min(
    Math.floor(rand() * candidates.length),
    candidates.length - 1,
  );
  return candidates[index]!;
}
