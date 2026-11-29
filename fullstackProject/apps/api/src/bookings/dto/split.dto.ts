import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BookingDto } from '../booking.entity';
import { BookingShareDto } from '../booking-share.entity';
import {
  BOOKING_SHARE_STATUSES,
  BookingShareStatus,
  MAX_SHARES,
  MIN_SHARES,
} from '../split.logic';

/** одна доля в запросе деления: места + имя плательщика */
export class ShareDraftDto {
  @ApiProperty({
    example: ['5-7'],
    minItems: 1,
    description: 'места доли, коды «ряд-место»; вместе доли покрывают бронь',
  })
  @IsArray()
  @ArrayMinSize(1, { message: 'У доли должен быть хотя бы один плательщик места' })
  @IsString({ each: true })
  @Matches(/^\d+-\d+$/, {
    each: true,
    message: 'Код места — «ряд-место», например 5-7',
  })
  seats!: string[];

  @ApiProperty({ example: 'Аня', minLength: 2, maxLength: 60 })
  @IsString()
  @MinLength(2, { message: 'Имя слишком короткое' })
  @MaxLength(60, { message: 'Имя слишком длинное' })
  payerName!: string;
}

export class CreateSharesDto {
  @ApiProperty({
    type: [ShareDraftDto],
    minItems: MIN_SHARES,
    maxItems: MAX_SHARES,
    description:
      'Доли брони: от двух до восьми, вместе покрывают все места ровно один раз',
  })
  @IsArray()
  @ArrayMinSize(MIN_SHARES, { message: '«Скинуться» — как минимум вдвоём' })
  @ArrayMaxSize(MAX_SHARES, { message: 'Долей не больше восьми' })
  @ValidateNested({ each: true })
  @Type(() => ShareDraftDto)
  shares!: ShareDraftDto[];
}

/** ответ «поделить бронь»: бронь с is_split + доли с кодами-приглашениями */
export class SplitCreatedDto {
  @ApiProperty({ type: BookingDto })
  booking!: BookingDto;

  @ApiProperty({ type: [BookingShareDto] })
  shares!: BookingShareDto[];
}

/** прогресс оплаты долей для витрины */
export class ShareProgressDto {
  @ApiProperty({ example: 1 })
  paid!: number;

  @ApiProperty({ example: 3 })
  total!: number;
}

/** контекст брони в превью доли: что покупает плательщик */
export class ShareBookingContextDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: ['PENDING_PAYMENT', 'PENDING', 'CONFIRMED', 'FAILED', 'EXPIRED', 'CANCELLING', 'CANCELLED'] })
  status!: string;

  @ApiProperty({ example: 'Дюна: Часть три' })
  movieTitle!: string;

  @ApiProperty({ example: 24 })
  movieHue!: number;

  @ApiProperty({ example: '🏜️' })
  movieGenreIcon!: string;

  @ApiProperty({ format: 'uuid' })
  sessionId!: string;

  @ApiProperty({ format: 'date-time' })
  sessionAt!: string;

  @ApiProperty({ example: 'IMAX' })
  hall!: string;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  expiresAt!: string | null;

  @ApiProperty({ example: 1200 })
  totalRub!: number;
}

/** превью доли по коду-приглашению: страница /#/split/<код> */
export class SharePreviewDto {
  @ApiProperty({ example: '7K2M9Q' })
  code!: string;

  @ApiProperty({ enum: BOOKING_SHARE_STATUSES })
  status!: BookingShareStatus;

  @ApiProperty({ example: ['5-7'] })
  seats!: string[];

  @ApiProperty({ example: 400 })
  amountRub!: number;

  @ApiProperty({ example: 'Аня' })
  payerName!: string;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  paidAt!: string | null;

  @ApiProperty({ type: ShareBookingContextDto })
  booking!: ShareBookingContextDto;

  @ApiProperty({ type: ShareProgressDto })
  progress!: ShareProgressDto;
}
