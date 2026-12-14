import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString } from 'class-validator';

/** запрос пересадки: новый состав мест того же размера */
export class ReseatBookingDto {
  @ApiProperty({
    example: ['6-1', '6-2'],
    description:
      'новые места, коды «ряд-место»: свободные на сеансе (свои можно ' +
      'оставлять), ровно столько, сколько держит бронь — пересадка ' +
      'меняет места, но не их число',
  })
  @IsArray()
  @ArrayMinSize(1, { message: 'Укажите хотя бы одно место' })
  @ArrayMaxSize(79, { message: 'Мест в зале не больше 80' })
  @IsString({ each: true })
  seats!: string[];
}
