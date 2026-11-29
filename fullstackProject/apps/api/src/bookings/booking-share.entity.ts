import { ApiProperty } from '@nestjs/swagger';
import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Booking } from './booking.entity';
import { BOOKING_SHARE_STATUSES, BookingShareStatus } from './split.logic';

/**
 * Доля брони «Скинулись» (этап 41): часть мест одной брони со своей
 * суммой и плательщиком. Плательщик платит по коду-приглашению —
 * регистрация не нужна, код и есть полномочие (как приглашение в группу
 * «Идём вместе»). Когда оплачены все доли, бронь уходит в проведение
 * обычным путём: воркер, вердикты и билеты про доли не знают.
 */
@Entity('booking_shares')
export class BookingShare {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** бронь, к которой относится доля */
  @Column({ name: 'booking_id' })
  bookingId: string;

  @ManyToOne(() => Booking, { nullable: false })
  @JoinColumn({ name: 'booking_id' })
  booking: Booking;

  /** места доли (коды «ряд-место»): вместе доли покрывают бронь целиком */
  @Column({ type: 'jsonb' })
  seats: string[];

  /** сумма доли, ₽: цена места × количество, остаток чека — последней доле */
  @Column({ name: 'amount_rub', type: 'int' })
  amountRub: number;

  /** WAITING → PAID; реверсы: RELEASED (окно истекло) / REFUNDED (возврат) */
  @Column({ length: 24, default: 'WAITING' })
  status: BookingShareStatus;

  /** имя плательщика — из группы или из формы деления */
  @Column({ name: 'payer_name', length: 60 })
  payerName: string;

  /** код-приглашение: ссылка /#/split/<код> платит долю без регистрации */
  @Column({ length: 6 })
  code: string;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}

/** класс (не interface) — чтобы попадать в OpenAPI-схему ответов */
export class BookingShareDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  bookingId!: string;

  @ApiProperty({ example: ['5-7'], description: 'места доли, коды «ряд-место»' })
  seats!: string[];

  @ApiProperty({ example: 500, description: 'сумма доли, ₽' })
  amountRub!: number;

  @ApiProperty({
    enum: BOOKING_SHARE_STATUSES,
    description: 'ждёт оплаты → оплачена; реверсы — окно истекло / возврат',
  })
  status!: BookingShareStatus;

  @ApiProperty({ example: 'Аня' })
  payerName!: string;

  @ApiProperty({ example: '7K2M9Q', description: 'код-приглашение доли' })
  code!: string;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  paidAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export function toShareDto(share: BookingShare): BookingShareDto {
  return {
    id: share.id,
    bookingId: share.bookingId,
    seats: [...share.seats],
    amountRub: share.amountRub,
    status: share.status,
    payerName: share.payerName,
    code: share.code,
    paidAt: share.paidAt?.toISOString() ?? null,
    createdAt: share.createdAt.toISOString(),
  };
}
