import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString } from 'class-validator';

/** запрос дополнения: добавляемые места того же сеанса */
export class ExtendBookingDto {
  @ApiProperty({
    example: ['5-9'],
    description:
      'добавляемые места, коды «ряд-место»: свободные на сеансе брони ' +
      'и не входящие в её текущий состав — каждое добавляется в бронь ' +
      'и в чек по цене места сеанса',
  })
  @IsArray()
  @ArrayMinSize(1, { message: 'Укажите хотя бы одно место' })
  @ArrayMaxSize(79, { message: 'Мест в зале не больше 80' })
  @IsString({ each: true })
  seats!: string[];
}
