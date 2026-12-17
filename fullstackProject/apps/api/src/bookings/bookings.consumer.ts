import { RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
import { Injectable } from '@nestjs/common';
import type { ConsumeMessage } from 'amqplib';
import { retryErrorHandler } from '../rabbit/retry';
import { withConsumeSpan } from '../tracing/rabbit-trace';
import {
  BookingExpiredEvent,
  BookingPartialRefundedEvent,
  BookingProcessedEvent,
  BookingRefundedEvent,
  BookingTransferSettledEvent,
  BookingReseatSettledEvent,
  BookingExtendSettledEvent,
} from './booking-events';
import { BookingsService } from './bookings.service';

/** Слушает результаты обработки от Go-воркера и обновляет брони в Postgres */
@Injectable()
export class BookingsConsumer {
  constructor(private readonly bookings: BookingsService) {}

  /** сбой обработки не роняет событие: retry → parking (см. rabbit/retry.ts) */
  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.processed',
    queue: 'api.booking.processed',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.processed'),
  })
  async onProcessed(
    event: BookingProcessedEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.processed',
      'booking.processed',
      raw,
      () => this.bookings.handleProcessed(event),
    );
  }

  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.refunded',
    queue: 'api.booking.refunded',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.refunded'),
  })
  async onRefunded(
    event: BookingRefundedEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.refunded',
      'booking.refunded',
      raw,
      () => this.bookings.handleRefunded(event),
    );
  }

  /** сдача части мест (этап 42): вердикт по строке booking_refunds */
  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.partial_refunded',
    queue: 'api.booking.partial_refunded',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.partial_refunded'),
  })
  async onPartialRefunded(
    event: BookingPartialRefundedEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.partial_refunded',
      'booking.partial_refunded',
      raw,
      () => this.bookings.handlePartialRefunded(event),
    );
  }

  /** перенос на другой сеанс (этап 43): вердикт по строке booking_transfers */
  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.transfer_settled',
    queue: 'api.booking.transfer_settled',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.transfer_settled'),
  })
  async onTransferSettled(
    event: BookingTransferSettledEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.transfer_settled',
      'booking.transfer_settled',
      raw,
      () => this.bookings.handleTransferSettled(event),
    );
  }

  /** пересадка в рамках сеанса (этап 45): вердикт по строке booking_reseats */
  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.reseat_settled',
    queue: 'api.booking.reseat_settled',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.reseat_settled'),
  })
  async onReseatSettled(
    event: BookingReseatSettledEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.reseat_settled',
      'booking.reseat_settled',
      raw,
      () => this.bookings.handleReseatSettled(event),
    );
  }

  /** дополнение брони местами того же сеанса (этап 47): вердикт по строке booking_extends */
  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.extend_settled',
    queue: 'api.booking.extend_settled',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.extend_settled'),
  })
  async onExtendSettled(
    event: BookingExtendSettledEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.extend_settled',
      'booking.extend_settled',
      raw,
      () => this.bookings.handleExtendSettled(event),
    );
  }

  /** TTL wait-очереди резерва истёк: неоплаченная бронь гасится в EXPIRED */
  @RabbitSubscribe({
    exchange: 'cinema',
    routingKey: 'booking.expired',
    queue: 'api.booking.expired',
    queueOptions: { durable: true },
    errorHandler: retryErrorHandler('booking.expired'),
  })
  async onExpired(
    event: BookingExpiredEvent,
    raw?: ConsumeMessage,
  ): Promise<void> {
    await withConsumeSpan(
      'api.booking.expired',
      'booking.expired',
      raw,
      () => this.bookings.handleExpired(event),
    );
  }
}
