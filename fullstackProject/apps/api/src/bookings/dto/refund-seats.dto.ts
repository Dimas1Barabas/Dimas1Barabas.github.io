import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString } from 'class-validator';

/** запрос сдачи части мест брони: какие места возвращаем */
export class RefundSeatsDto {
  @ApiProperty({
    example: ['5-7'],
    description:
      'сдаваемые места, коды «ряд-место»; подмножество мест брони, ' +
      'хотя бы одно место остаётся (вернуть все — полная отмена)',
  })
  @IsArray()
  @ArrayMinSize(1, { message: 'Укажите хотя бы одно место' })
  @ArrayMaxSize(79, { message: 'Мест в зале не больше 80' })
  @IsString({ each: true })
  seats!: string[];
}
