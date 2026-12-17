import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BonusTransaction } from '../bonus/bonus-transaction.entity';
import { GiftsModule } from '../gifts/gifts.module';
import { Movie } from '../movies/movie.entity';
import { OutboxModule } from '../outbox/outbox.module';
import { FraudModule } from '../fraud/fraud.module';
import { Promo } from '../promos/promo.entity';
import { Session } from '../movies/session.entity';
import { PricingClient } from '../pricing/pricing.client';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { rabbitMqModule } from '../rabbit/rabbitmq.config';
import { RatelimiterModule } from '../ratelimiter/ratelimiter.module';
import { RemindersClient } from '../reminders/reminders.client';
import { User } from '../users/user.entity';
import { WaitlistEntry } from '../waitlist/waitlist.entity';
import { Booking } from './booking.entity';
import { BookingShare } from './booking-share.entity';
import { BookingRefund } from './booking-refund.entity';
import { BookingTransfer } from './booking-transfer.entity';
import { BookingReseat } from './booking-reseat.entity';
import { BookingExtend } from './booking-extend.entity';
import { BookingStream } from './booking-stream';
import { BookingsConsumer } from './bookings.consumer';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';
import { SplitController } from './split.controller';
import { SplitService } from './split.service';
import { FlagsModule } from '../flags/flags.module';
import { SeatMapGateway } from './seat-map.gateway';
import { SeatOccupancy } from './seat-occupancy.entity';
import { SeatsController } from './seats.controller';
import { SessionPriceController } from './session-price.controller';
import { SeatStream } from './seat-stream';

@Module({
  // rabbitMqModule — чтобы инжектить AmqpConnection (публикация событий);
  // Promo — причина отказа активации после отката транзакции оплаты;
  // WaitlistEntry — бронь гасит запись в листе ожидания (create → LEFT);
  // BonusTransaction — списание в pay и реверсы вердиктов ledger'ом;
  // User — email адресата «письма»-напоминания (напрямую репозиторием,
  // как waitlist — без импорта UsersModule, цикла нет)
  imports: [
    TypeOrmModule.forFeature([
      Booking,
      BookingShare,
      BookingRefund,
      BookingTransfer,
      BookingReseat,
      BookingExtend,
      Movie,
      Session,
      SeatOccupancy,
      Promo,
      WaitlistEntry,
      BonusTransaction,
      User,
    ]),
    // RatelimiterModule — гвард лимитов на create() (клиент gRPC общий)
    RatelimiterModule,
    // GiftsModule — списание сертификата в pay и возвраты в вердиктах
    // (транзакционные методы GiftsService над общим EntityManager)
    GiftsModule,
    // FlagsModule — FeatureFlagGuard на POST /bookings/checkout
    // (new_flow): модуль-синглтон, кэш состояний делится с админкой
    FlagsModule,
    // FraudModule — скоринг чекаута у «Детектива» (gRPC-клиент общий)
    FraudModule,
    // LoyaltyModule — уровень «Киномана» в квот при создании брони (этап 38)
    LoyaltyModule,
    // OutboxModule — будильник Курьера после коммита outbox-записей
    OutboxModule,
    rabbitMqModule,
  ],
  controllers: [
    BookingsController,
    SeatsController,
    SessionPriceController,
    SplitController,
  ],
  // SeatStream + SeatMapGateway — живая карта мест по WS: та же нора,
  // что и данные занятости (BookingsService), экспортировать наружу не нужно
  providers: [
    BookingsService,
    BookingsConsumer,
    BookingStream,
    SeatStream,
    SeatMapGateway,
    RemindersClient,
    PricingClient,
    // «Скинулись»: доли брони, статистика SSE — у BookingsService
    SplitService,
  ],
  // BookingStream нужен и waitlist-консьюмеру: тот же SSE-эндпоинт,
  // второй канал событий — см. waitlist.module; RemindersClient —
  // вердиктным хукам (schedule/cancel), а RemindersModule импортирует
  // нас однонаправленно: цикл модулей не возникает; BookingsService —
  // системные пути антифрода (payReviewed/cancelReviewed) для админки;
  // SeatStream — группам «Идём вместе»: занятость сеанса в комнатных
  // кадрах из того же источника, что и живая карта мест
  exports: [BookingStream, RemindersClient, BookingsService, SeatStream],
})
export class BookingsModule {}
