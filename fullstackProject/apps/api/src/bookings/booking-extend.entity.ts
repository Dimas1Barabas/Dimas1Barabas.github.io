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
  BOOKING_EXTEND_STATUSES,
  BookingExtendStatus,
} from './extend.logic';

/**
 * Запрос дополнения брони местами того же сеанса (этап 47):
 * подтверждённая бронь добавляет места, чек растёт на доплату.
 *
 * Строка рождается в PENDING вместе с событием booking.extend_requested
 * (outbox) с нормализованным составом от/что добавляется (planSeatExtend);
 * вердикт воркера booking.extend_settled переводит её в SETTLED (бронь
 * дополнена: состав, занятость и чек выросли, QR на новые места —
 * перечитает бронь) или FAILED («банк» отказал проводить доплату или
 * места успели занять между запросом и вердиктом — бронь остаётся на
 * прежнем составе, дополнение повторяется). Идемпотентность ределивери —
 * по статусу строки: повторный вердикт по не-PENDING пропускается.
 */
@Entity('booking_extends')
@Index('ix_booking_extends_booking', ['bookingId'])
export class BookingExtend {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** дополняемая бронь */
  @Column({ name: 'booking_id' })
  bookingId: string;

  @ManyToOne(() => Booking, { nullable: false })
  @JoinColumn({ name: 'booking_id' })
  booking: Booking;

  /** сеанс, в рамках которого добавляются места (сеанс брони) */
  @Column({ name: 'session_id' })
  sessionId: string;

  @ManyToOne(() => Session, { nullable: false })
  @JoinColumn({ name: 'session_id' })
  session: Session;

  /** прежние места (коды «ряд-место») — все места брони на момент запроса */
  @Column({ name: 'from_seats', type: 'jsonb' })
  fromSeats: string[];

  /** добавляемые места — без пересечения с from_seats */
  @Column({ name: 'add_seats', type: 'jsonb' })
  addSeats: string[];

  /** доплата «картой» через шлюз: цена места × добавляемые места, ₽ */
  @Column({ name: 'pay_rub', type: 'integer' })
  payRub: number;

  /** PENDING → SETTLED | FAILED */
  @Column({ length: 24, default: 'PENDING' })
  status: BookingExtendStatus;

  /** сообщение от Go-воркера или причина отказа */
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
export class BookingExtendDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  bookingId!: string;

  @ApiProperty({ format: 'uuid', description: 'сеанс — рамка дополнения' })
  sessionId!: string;

  @ApiProperty({
    example: ['5-7', '5-8'],
    description: 'прежние места брони на момент запроса',
  })
  fromSeats!: string[];

  @ApiProperty({
    example: ['5-9'],
    description: 'добавляемые места того же сеанса',
  })
  addSeats!: string[];

  @ApiProperty({
    example: 420,
    description: 'доплата «картой» за добавляемые места, ₽',
  })
  payRub!: number;

  @ApiProperty({
    enum: BOOKING_EXTEND_STATUSES,
    description: 'ждёт вердикта → бронь дополнена / воркер отказал',
  })
  status!: BookingExtendStatus;

  @ApiProperty({ nullable: true, type: String, description: 'вердикт воркера' })
  message!: string | null;

  @ApiProperty({ nullable: true, type: String, example: 'ticket-worker-1' })
  processedBy!: string | null;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  processedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export function toExtendDto(extend: BookingExtend): BookingExtendDto {
  return {
    id: extend.id,
    bookingId: extend.bookingId,
    sessionId: extend.sessionId,
    fromSeats: [...extend.fromSeats],
    addSeats: [...extend.addSeats],
    payRub: extend.payRub,
    status: extend.status,
    message: extend.message,
    processedBy: extend.processedBy,
    processedAt: extend.processedAt?.toISOString() ?? null,
    createdAt: extend.createdAt.toISOString(),
  };
}
