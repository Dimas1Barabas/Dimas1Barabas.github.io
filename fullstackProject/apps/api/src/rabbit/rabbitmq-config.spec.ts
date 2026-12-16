import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RETRY_TTL_MS } from './retry';
import { apiConsumerRetryTopology, withRetryTopology } from './rabbitmq.config';

/**
 * Форма retry-топологии, которую объявляет withRetryTopology:
 * на каждую рабочую очередь — РОВНО ОДНА декларация .retry/.parking.
 *
 * Регрессия 406: очередь, слушающая несколько rk
 * (api.recommendations.signals: booking.confirmed + review.created),
 * раньше получала по декларации .retry НА КАЖДЫЙ rk — с разными
 * x-dead-letter-routing-key. Брокер на вторую декларацию той же
 * очереди отвечал 406 PRECONDITION_FAILED, канал пересоздавался
 * бесконечно; поймано live-int против живого RabbitMQ (03.10).
 */

describe('withRetryTopology', () => {
  it('один rk: retry и parking, бинды на <rk>.retry/.parking', () => {
    const [retry, parking] = withRetryTopology('api.booking.processed', 'booking.processed');

    expect(retry).toMatchObject({
      name: 'api.booking.processed.retry',
      exchange: 'cinema',
      routingKey: 'booking.processed.retry',
    });
    expect(retry.options?.arguments).toEqual({
      'x-message-ttl': RETRY_TTL_MS,
      'x-dead-letter-exchange': 'cinema',
      'x-dead-letter-routing-key': 'booking.processed',
    });
    expect(parking).toMatchObject({
      name: 'api.booking.processed.parking',
      routingKey: 'booking.processed.parking',
    });
  });

  it('массив rk: декларации уникальны по имени — по одной на очередь', () => {
    const queues = withRetryTopology('api.recommendations.signals', [
      'recommendation.booking.confirmed',
      'recommendation.review.created',
    ]);

    // ядро регрессии: до фикса здесь было 4 записи с дублями имён
    const names = queues.map((q) => q.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual([
      'api.recommendations.signals.parking',
      'api.recommendations.signals.retry',
    ]);
  });

  it('массив rk: retry биндится на <rk>.retry каждого потока', () => {
    const [retry] = withRetryTopology('q', ['rk.one', 'rk.two']);
    expect(retry.routingKey).toEqual(['rk.one.retry', 'rk.two.retry']);
  });

  it('массив rk: parking биндится на <rk>.parking каждого потока', () => {
    const [, parking] = withRetryTopology('q', ['rk.one', 'rk.two']);
    expect(parking.routingKey).toEqual(['rk.one.parking', 'rk.two.parking']);
  });

  it('массив rk: dead-letter возвращает по первому rk (очередь слушает все)', () => {
    const [retry] = withRetryTopology('q', ['rk.one', 'rk.two']);
    expect(retry.options?.arguments).toMatchObject({
      'x-dead-letter-routing-key': 'rk.one',
    });
  });
});

/** все очереди @RabbitSubscribe-ов API: скан исходников без компиляции */
function subscribedQueues(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts')
      ) {
        const src = readFileSync(path, 'utf8');
        if (!src.includes('@RabbitSubscribe')) continue;
        for (const match of src.matchAll(/queue:\s*'([^']+)'/g)) {
          found.push(match[1]!);
        }
      }
    }
  };
  walk(join(__dirname, '..'));
  return [...new Set(found)];
}

describe('apiConsumerRetryTopology', () => {
  /**
   * Регрессия рана 49482155653: этап 45 добавил консьюмер вердикта
   * пересадки (api.booking.reseat_settled) без withRetryTopology.
   * Ретрай публиковался rk-ом в необъявленную очередь — брокер молча
   * ронял сообщение, вердикт терялся, сага вечно жила PENDING.
   * Здесь ловится класс: любая новая @RabbitSubscribe-очередь без
   * топологии роняет спеку ещё на unit-уровне.
   */
  it('каждая @RabbitSubscribe-очередь API имеет .retry и .parking', () => {
    const declared = new Set(apiConsumerRetryTopology.map((q) => q.name));
    const queues = subscribedQueues();

    // скан живой: нашёл консьюмеров (иначе проверка выродилась бы в пустую)
    expect(queues.length).toBeGreaterThan(5);

    const missing = queues
      .filter((q) => !declared.has(`${q}.retry`) || !declared.has(`${q}.parking`))
      .map((q) => `нет ${q}.retry/.parking`);
    expect(missing).toEqual([]);
  });

  it('booking.payment.wait не считается пропуском: потребителей нет', () => {
    // wait-очередь резерва декларируется напрямую (TTL + DLX), её имя
    // не попадает в скан @RabbitSubscribe — но и не должно
    expect(subscribedQueues()).not.toContain('booking.payment.wait');
  });
});
