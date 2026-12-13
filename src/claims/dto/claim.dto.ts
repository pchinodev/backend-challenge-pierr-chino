import { ApiProperty } from '@nestjs/swagger';

export const CLAIM_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'WAITLISTED',
  'FAILED',
] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/** Estado de un reclamo tal como lo ve quien reclama. */
export class ClaimResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '3b9d6c1e-2f4a-4e8b-9a7c-5d1e0f2a6b84',
  })
  claim_id!: string;

  @ApiProperty({ enum: CLAIM_STATUSES, example: 'PENDING' })
  status!: ClaimStatus;
}

/** Cuerpo de un error sin detalle por campo (404, 409). */
export class ApiErrorDto {
  @ApiProperty({ example: 404 })
  statusCode!: number;

  @ApiProperty({ example: 'Not Found' })
  error!: string;

  @ApiProperty({ example: 'Promoción no encontrada' })
  message!: string;
}
