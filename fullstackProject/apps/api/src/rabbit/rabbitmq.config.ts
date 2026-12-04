import { RabbitMQModule } from '@golevelup/nestjs-rabbitmq';
import type { RabbitMQQueueConfig } from '@golevelup/nestjs-rabbitmq';
import { paymentTimeoutMs } from '../bookings/payment-timeout';
import { RETRY_TTL_MS } from './retry';

/**
 * Динамический модуль RabbitMQ создаётся один раз и переиспользуется:
 * AppModule регистрирует подключение, BookingsModule — инжектит AmqpConnection.
 * (Nest дедуплицирует модули по классу, соединение будет одно.)
 */
export const rabbitMqModule = RabbitMQModule.forRoot({
  uri: process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672/',
  exchanges: [
    {
      name: 'cinema',
      type: 'topic',
      createExchangeIfNotExists: true,
      options: { durable: true },
    },
  ],
  // retry/parking-очереди для событий, которые консьюмит сам API.
  // Рабочие очереди (api.booking.*) объявляют @RabbitSubscribe-декораторы.
  queues: [
    ...withRetryTopology('api.booking.processed', 'booking.processed'),
    ...withRetryTopology('api.booking.refunded', 'booking.refunded'),
    // сдача части мест (этап 42): вердикт по строке booking_refunds
    ...withRetryTopology('api.booking.partial_refunded', 'booking.partial_refunded'),
    // перенос на другой сеанс (этап 43): вердикт по строке booking_transfers
    ...withRetryTopology('api.booking.transfer_settled', 'booking.transfer_settled'),
    ...withRetryTopology('api.booking.expired', 'booking.expired'),
    // места вернулись в продажу → уведомить голову листа ожидания
    ...withRetryTopology('api.waitlist.released', 'waitlist.seat.released'),
    // сигналы КиноСоветнику → консьюмер API гасит кэш «Вам понравится»;
    // очередь слушает оба rk — retry/parking декларируются один раз
    ...withRetryTopology('api.recommendations.signals', [
      'recommendation.booking.confirmed',
      'recommendation.review.created',
    ]),
    // «письмо ушло» от reminder-сервиса → SSE-событие зрителю
    // (параллельно то же событие читает notification-service)
    ...withRetryTopology('api.reminder.sent', 'user.session.reminder'),
    // статусы приготовления кинобара от Бармена: rk по одному на
    // переход, очередь слушает все три (retry/parking — по первому rk,
    // как у api.recommendations.signals). Параллельно ready читает
    // notification-service — «письмо» о готовности
    ...withRetryTopology('api.bar.status', [
      'bar.order.preparing',
      'bar.order.ready',
      'bar.order.picked_up',
    ]),
    // wait-очередь резерва: без потребителей, держит событие create ровно
    // окно оплаты и по TTL (dead-letter) отдаёт его в «booking.payment.timeout».
    // Декларирует только API — единственный публикатор: расхождение аргументов
    // двух сторон невозможно, PAYMENT_TIMEOUT_MS — env одного сервиса.
    {
      name: 'booking.payment.wait',
      exchange: 'cinema',
      routingKey: 'booking.payment.wait',
      createQueueIfNotExists: true,
      options: {
        durable: true,
        arguments: {
          'x-message-ttl': paymentTimeoutMs(),
          'x-dead-letter-exchange': 'cinema',
          'x-dead-letter-routing-key': 'booking.payment.timeout',
        },
      },
    },
  ],
  connectionInitOptions: { wait: true, reject: true, timeout: 60_000 },
});

/**
 * Топология надёжности для рабочей очереди `queue` (бинд `cinema` ← routingKey;
 * массив — когда одна очередь слушает несколько потоков, см. api.recommendations.signals):
 *
 *   `<queue>.retry`   — без потребителей, держит упавшее сообщение RETRY_TTL_MS
 *                       и по TTL (dead-letter) возвращает его в рабочую очередь;
 *   `<queue>.parking` — «парковка» отработавших попытки: poison или всё, что
 *                       не пережило MAX_ATTEMPTS, разбирают вручную.
 *
 * Retry-очередь на поток одна, dead-letter возвращает по первому rk —
 * рабочая очередь слушает их все, сообщение в любом случае попадает домой.
 * (Раньше на каждый rk генерировалась своя декларация той же очереди с
 * другим x-dead-letter-routing-key — брокер на вторую отвечал 406
 * PRECONDITION_FAILED; поймано live-int против живого RabbitMQ.)
 */
export function withRetryTopology(
  queue: string,
  routingKey: string | string[],
): RabbitMQQueueConfig[] {
  const rks = Array.isArray(routingKey) ? routingKey : [routingKey];
  // одиночной очереди оставляем плоский rk, слушающей несколько — массив биндов
  const bind = (suffix: string) =>
    rks.length === 1 ? `${rks[0]}${suffix}` : rks.map((rk) => `${rk}${suffix}`);
  return [
    {
      name: `${queue}.retry`,
      exchange: 'cinema',
      routingKey: bind('.retry'),
      createQueueIfNotExists: true,
      options: {
        durable: true,
        arguments: {
          'x-message-ttl': RETRY_TTL_MS,
          'x-dead-letter-exchange': 'cinema',
          // по истечении TTL брокер сам вернёт сообщение в рабочую очередь
          'x-dead-letter-routing-key': rks[0],
        },
      },
    },
    {
      name: `${queue}.parking`,
      exchange: 'cinema',
      routingKey: bind('.parking'),
      createQueueIfNotExists: true,
      options: { durable: true },
    },
  ];
}
