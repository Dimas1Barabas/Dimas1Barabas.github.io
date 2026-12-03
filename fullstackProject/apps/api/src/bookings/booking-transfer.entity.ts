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
import { Session } from '../movies/session.entity';
import {
  BOOKING_TRANSFER_STATUSES,
  BookingTransferStatus,
} from './transfer.logic';

/**
 * Запрос переноса на другой сеанс (этап 43): подтверждённая бронь
 * переезжает на другой сеанс того же фильма, места сохраняются.
 *
 * Строка рождается в PENDING вместе с событием booking.transfer_requested
 * (outbox) с раскладкой дельты цены от Тарификатора (planSeatTransfer);
 * вердикт воркера booking.transfer_settled переводит её в SETTLED (бронь
 * переехала: session_id и занятость мест переключены, чек сверстан) или
 * FAILED («банк» отказал либо места на целевом сеансе успели занять —
 * бронь остаётся на исходном). Идемпотентность ределивери — по статусу
 * строки: повторный вердикт по не-PENDING пропускается.
 */
@Entity('booking_transfers')
@Index('ix_booking_transfers_booking', ['bookingId'])
export class BookingTransfer {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** переезжающая бронь */
  @Column({ name: 'booking_id' })
  bookingId: string;

  @ManyToOne(() => Booking, { nullable: false })
  @JoinColumn({ name: 'booking_id' })
  booking: Booking;

  /** исходный сеанс (от его времени отсчитывается окно правил) */
  @Column({ name: 'from_session_id' })
  fromSessionId: string;

  @ManyToOne(() => Session, { nullable: false })
  @JoinColumn({ name: 'from_session_id' })
  fromSession: Session;

  /** целевой сеанс того же фильма */
  @Column({ name: 'to_session_id' })
  toSessionId: string;

  @ManyToOne(() => Session, { nullable: false })
  @JoinColumn({ name: 'to_session_id' })
  toSession: Session;

  /** переносящиеся места (коды «ряд-место») — все места брони */
  @Column({ type: 'jsonb' })
  seats: string[];

  /** полный новый чек: цена места целевого сеанса × места, ₽ */
  @Column({ name: 'new_total_rub', type: 'int' })
  newTotalRub: number;

  /** дельта к старому чеку, со знаком (± ₽) */
  @Column({ name: 'delta_rub', type: 'int' })
  deltaRub: number;

  /** доплата «картой» через шлюз (0 — перенос с возвратом или без денег) */
  @Column({ name: 'pay_rub', type: 'int', default: 0 })
  payRub: number;

  /** возврат «картных» денег (0 — при доплате) */
  @Column({ name: 'money_back_rub', type: 'int', default: 0 })
  moneyBackRub: number;

  /** возврат бонусов в ledger (0 — без бонусов в чеке) */
  @Column({ name: 'bonus_back_rub', type: 'int', default: 0 })
  bonusBackRub: number;

  /** возврат на гифт-карту (0 — без сертификата) */
  @Column({ name: 'gift_back_rub', type: 'int', default: 0 })
  giftBackRub: number;

  /** PENDING → SETTLED | FAILED */
  @Column({ length: 24, default: 'PENDING' })
  status: BookingTransferStatus;

  /** сообщение от Go-воркера (детали доплаты/возврата или отказа) */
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
export class BookingTransferDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  bookingId!: string;

  @ApiProperty({ format: 'uuid', description: 'исходный сеанс' })
  fromSessionId!: string;

  @ApiProperty({ format: 'uuid', description: 'целевой сеанс' })
  toSessionId!: string;

  @ApiProperty({
    example: ['5-7', '5-8'],
    description: 'переносящиеся места, коды «ряд-место»',
  })
  seats!: string[];

  @ApiProperty({ example: 1200, description: 'новый чек целиком, ₽' })
  newTotalRub!: number;

  @ApiProperty({
    example: 200,
    description: 'дельта к старому чеку, со знаком: +доплата / −возврат',
  })
  deltaRub!: number;

  @ApiProperty({ example: 200, description: 'доплата «картой», ₽' })
  payRub!: number;

  @ApiProperty({ example: 0, description: 'возврат «картных» денег, ₽' })
  moneyBackRub!: number;

  @ApiProperty({ example: 0, description: 'возврат бонусов в ledger' })
  bonusBackRub!: number;

  @ApiProperty({ example: 0, description: 'возврат на гифт-карту, ₽' })
  giftBackRub!: number;

  @ApiProperty({
    enum: BOOKING_TRANSFER_STATUSES,
    description: 'ждёт вердикта → бронь переехала / воркер отказал',
  })
  status!: BookingTransferStatus;

  @ApiProperty({ nullable: true, type: String, description: 'вердикт воркера' })
  message!: string | null;

  @ApiProperty({ nullable: true, type: String, example: 'ticket-worker-1' })
  processedBy!: string | null;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  processedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export function toTransferDto(transfer: BookingTransfer): BookingTransferDto {
  return {
    id: transfer.id,
    bookingId: transfer.bookingId,
    fromSessionId: transfer.fromSessionId,
    toSessionId: transfer.toSessionId,
    seats: [...transfer.seats],
    newTotalRub: transfer.newTotalRub,
    deltaRub: transfer.deltaRub,
    payRub: transfer.payRub,
    moneyBackRub: transfer.moneyBackRub,
    bonusBackRub: transfer.bonusBackRub,
    giftBackRub: transfer.giftBackRub,
    status: transfer.status,
    message: transfer.message,
    processedBy: transfer.processedBy,
    processedAt: transfer.processedAt?.toISOString() ?? null,
    createdAt: transfer.createdAt.toISOString(),
  };
}
