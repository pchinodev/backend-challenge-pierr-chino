import { ApiProperty } from '@nestjs/swagger';

/** Reporte de una promoción (CU-08): reclamos por estado y cupos en cuarentena. */
export class PromotionReportDto {
  @ApiProperty({
    format: 'uuid',
    example: '6f1c2a4e-8b3d-4f6a-9c2e-1d7b5a3e9f10',
  })
  promotion_id!: string;

  @ApiProperty({ description: 'Cupos de la promoción.', example: 100 })
  total_slots!: number;

  @ApiProperty({
    description: 'Reclamos confirmados por el proveedor.',
    example: 61,
  })
  confirmed!: number;

  @ApiProperty({
    description:
      'Reclamos con un cupo retenido, esperando la confirmación del proveedor. ' +
      'Incluye a quienes recibieron un cupo reasignado al terminar una cuarentena.',
    example: 35,
  })
  pending!: number;

  @ApiProperty({ description: 'Reclamos en lista de espera.', example: 12 })
  waitlisted!: number;

  @ApiProperty({
    description:
      'Reclamos fallidos (definitivo): rechazados por el proveedor o en espera al vencer la promoción.',
    example: 7,
  })
  failed!: number;

  @ApiProperty({
    description: 'Cupos en cuarentena tras un rechazo del proveedor.',
    example: 4,
  })
  quarantined_slots!: number;

  @ApiProperty({
    description:
      'Cupos a la espera de aprobación manual porque el proveedor no respondió ' +
      '(NEEDS_APPROVAL). Sus reclamos cuentan en pending.',
    example: 1,
  })
  awaiting_approval_slots!: number;
}
