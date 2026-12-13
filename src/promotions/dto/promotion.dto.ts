import { ApiProperty } from '@nestjs/swagger';

export class PromotionDto {
  @ApiProperty({
    format: 'uuid',
    example: '6f1c2a4e-8b3d-4f6a-9c2e-1d7b5a3e9f10',
  })
  id!: string;

  @ApiProperty({ example: 'Promo navidad 2026' })
  name!: string;

  @ApiProperty({ example: 100 })
  total_slots!: number;

  @ApiProperty({ format: 'date-time', example: '2026-12-20T00:00:00.000Z' })
  starts_at!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-26T00:00:00.000Z' })
  ends_at!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-13T08:00:00.000Z' })
  created_at!: string;
}

class FieldErrorDto {
  @ApiProperty({ example: 'ends_at' })
  field!: string;

  @ApiProperty({
    type: [String],
    example: ['ends_at debe ser posterior a starts_at'],
  })
  messages!: string[];
}

/** Cuerpo de un 400 por datos inválidos. */
export class ValidationErrorDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ example: 'Bad Request' })
  error!: string;

  @ApiProperty({ example: 'Datos de entrada inválidos' })
  message!: string;

  @ApiProperty({ type: [FieldErrorDto] })
  errors!: FieldErrorDto[];
}
