import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/** запрос переноса брони: на какой сеанс переезжаем */
export class TransferBookingDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'целевой сеанс: другого времени, того же фильма, в будущем; ' +
      'до исходного сеанса должно оставаться окно правил переноса',
  })
  @IsUUID()
  sessionId!: string;
}
