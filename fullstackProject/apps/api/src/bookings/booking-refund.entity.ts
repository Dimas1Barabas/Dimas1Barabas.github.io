import { ApiProperty } from '@nestjs/swagger';
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Booking } from './booking.entity';
import {
  BOOKING_REFUND_STATUSES,
  BookingRefundStatus,
} from './refund.logic';

/**
 * Запрос сдачи мест (этап 42): частичный возврат подтверждённой брони.
 *
 * Владелец сдаёт часть мест CONFIRMED-брони — деньги, бонусы, гифт и
 * кэшбэк возвращаются пропорционально (planSeatRefund). Строка рождается
 * в PENDING вместе с событием booking.partial_refund (outbox), вердикт
 * воркера booking.partial_refunded переводит её в REFUNDED (бронь худеет:
 * места уходят, суммы уменьшаются) или FAILED («банк» отказал — бронь
 * цела, можно сдать заново). Идемпотентность ределивери — по статусу
 * строки: повторный вердикт по не-PENDING пропускается.
 */
@Entity('booking_refunds')
@Index('ix_booking_refunds_booking', ['bookingId'])
export class BookingRefund {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** бронь, у которой сдали часть мест */
  @Column({ name: 'booking_id' })
  bookingId: string;

  @ManyToOne(() => Booking, { nullable: false })
  @JoinColumn({ name: 'booking_id' })
  booking: Booking;

  /** сдаваемые места (коды «ряд-место») — подмножество мест брони */
  @Column({ type: 'jsonb' })
  seats: string[];

  /** сколько «картных» денег вернёт шлюз, ₽ */
  @Column({ name: 'amount_rub', type: 'int' })
  amountRub: number;

  /** сколько бонусов вернётся в ledger (0 — бронь без бонусов) */
  @Column({ name: 'bonus_back', type: 'int', default: 0 })
  bonusBack: number;

  /** сколько рублей вернётся на гифт-карту (0 — бронь без сертификата) */
  @Column({ name: 'gift_back', type: 'int', default: 0 })
  giftBack: number;

  /** плановое гашение кэшбэка (факт капитит баланс в вердикте), бонусов */
  @Column({ name: 'cashback_back', type: 'int', default: 0 })
  cashbackBack: number;

  /** PENDING → REFUNDED | FAILED */
  @Column({ length: 24, default: 'PENDING' })
  status: BookingRefundStatus;

  /** сообщение от Go-воркера (детали возврата или отказа) */
  @Column({ type: 'text', nullable: true })
  message: string | null;

  @Column({ name: 'processed_by', type: 'varchar', length: 64, nullable: true })
  processedBy: string | null;

  @Column({ name: 'processed_at', type: 'timestamptz', nullable: true })
  processedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

/** класс (не interface) — чтобы попадать в OpenAPI-схему ответов */
export class BookingRefundDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  bookingId!: string;

  @ApiProperty({
    example: ['5-7'],
    description: 'сданные места, коды «ряд-место»',
  })
  seats!: string[];

  @ApiProperty({ example: 333, description: 'возвращено «картных» денег, ₽' })
  amountRub!: number;

  @ApiProperty({ example: 30, description: 'возвращено бонусов в ledger' })
  bonusBack!: number;

  @ApiProperty({ example: 20, description: 'возвращено на гифт-карту, ₽' })
  giftBack!: number;

  @ApiProperty({
    example: 16,
    description: 'погашено кэшбэка (план; факт капитит баланс)',
  })
  cashbackBack!: number;

  @ApiProperty({
    enum: BOOKING_REFUND_STATUSES,
    description: 'ждёт вердикта → деньги вернулись / банк отказал',
  })
  status!: BookingRefundStatus;

  @ApiProperty({ nullable: true, type: String, description: 'вердикт воркера' })
  message!: string | null;

  @ApiProperty({ nullable: true, type: String, example: 'ticket-worker-1' })
  processedBy!: string | null;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  processedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export function toRefundDto(refund: BookingRefund): BookingRefundDto {
  return {
    id: refund.id,
    bookingId: refund.bookingId,
    seats: [...refund.seats],
    amountRub: refund.amountRub,
    bonusBack: refund.bonusBack,
    giftBack: refund.giftBack,
    cashbackBack: refund.cashbackBack,
    status: refund.status,
    message: refund.message,
    processedBy: refund.processedBy,
    processedAt: refund.processedAt?.toISOString() ?? null,
    createdAt: refund.createdAt.toISOString(),
  };
}
