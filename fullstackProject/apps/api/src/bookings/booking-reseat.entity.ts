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
  BOOKING_RESEAT_STATUSES,
  BookingReseatStatus,
} from './reseat.logic';

/**
 * Запрос пересадки в рамках сеанса (этап 45): подтверждённая бронь
 * меняет места того же сеанса, чек не трогается.
 *
 * Строка рождается в PENDING вместе с событием booking.reseat_requested
 * (outbox) с нормализованным составом от/к (planSeatReseat); вердикт
 * воркера booking.reseat_settled переводит её в SETTLED (бронь
 * пересажена: места и занятость переключены, освободившиеся ушли
 * листу ожидания) или FAILED (места успели занять между запросом и
 * вердиктом — бронь остаётся на прежних). Идемпотентность ределивери —
 * по статусу строки: повторный вердикт по не-PENDING пропускается.
 */
@Entity('booking_reseats')
@Index('ix_booking_reseats_booking', ['bookingId'])
export class BookingReseat {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** пересаживающаяся бронь */
  @Column({ name: 'booking_id' })
  bookingId: string;

  @ManyToOne(() => Booking, { nullable: false })
  @JoinColumn({ name: 'booking_id' })
  booking: Booking;

  /** сеанс, в рамках которого пересаживаются (сеанс брони) */
  @Column({ name: 'session_id' })
  sessionId: string;

  @ManyToOne(() => Session, { nullable: false })
  @JoinColumn({ name: 'session_id' })
  session: Session;

  /** прежние места (коды «ряд-место») — все места брони на момент запроса */
  @Column({ name: 'from_seats', type: 'jsonb' })
  fromSeats: string[];

  /** новые места — того же размера */
  @Column({ name: 'to_seats', type: 'jsonb' })
  toSeats: string[];

  /** PENDING → SETTLED | FAILED */
  @Column({ length: 24, default: 'PENDING' })
  status: BookingReseatStatus;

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
export class BookingReseatDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  bookingId!: string;

  @ApiProperty({ format: 'uuid', description: 'сеанс — рамка пересадки' })
  sessionId!: string;

  @ApiProperty({
    example: ['5-7', '5-8'],
    description: 'прежние места, коды «ряд-место»',
  })
  fromSeats!: string[];

  @ApiProperty({
    example: ['6-1', '6-2'],
    description: 'новые места — того же размера',
  })
  toSeats!: string[];

  @ApiProperty({
    enum: BOOKING_RESEAT_STATUSES,
    description: 'ждёт вердикта → бронь пересажена / воркер отказал',
  })
  status!: BookingReseatStatus;

  @ApiProperty({ nullable: true, type: String, description: 'вердикт воркера' })
  message!: string | null;

  @ApiProperty({ nullable: true, type: String, example: 'ticket-worker-1' })
  processedBy!: string | null;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  processedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export function toReseatDto(reseat: BookingReseat): BookingReseatDto {
  return {
    id: reseat.id,
    bookingId: reseat.bookingId,
    sessionId: reseat.sessionId,
    fromSeats: [...reseat.fromSeats],
    toSeats: [...reseat.toSeats],
    status: reseat.status,
    message: reseat.message,
    processedBy: reseat.processedBy,
    processedAt: reseat.processedAt?.toISOString() ?? null,
    createdAt: reseat.createdAt.toISOString(),
  };
}
