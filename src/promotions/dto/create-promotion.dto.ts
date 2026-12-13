import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsDefined,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  registerDecorator,
  type ValidationArguments,
} from 'class-validator';

export const MAX_TOTAL_SLOTS = 100_000;

/** ISO 8601 con fecha, hora y zona horaria explícita (Z o ±hh:mm). */
const ISO_WITH_OFFSET = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/** La fecha debe ser estrictamente posterior a la de otro campo. */
function IsAfter(otherField: string) {
  return (target: object, propertyName: string) => {
    registerDecorator({
      name: 'isAfter',
      target: target.constructor,
      propertyName,
      constraints: [otherField],
      options: {
        message: `${propertyName} debe ser posterior a ${otherField}`,
      },
      validator: {
        validate(value: unknown, args: ValidationArguments): boolean {
          const other = (args.object as Record<string, unknown>)[otherField];
          if (typeof value !== 'string' || typeof other !== 'string') {
            // Si alguna fecha falta o no es válida, ya lo informa su propio validador.
            return true;
          }
          const end = Date.parse(value);
          const start = Date.parse(other);
          return Number.isNaN(end) || Number.isNaN(start) || end > start;
        },
      },
    });
  };
}

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreatePromotionDto {
  @ApiProperty({
    description: 'Nombre visible de la promoción.',
    example: 'Promo navidad 2026',
    maxLength: 200,
  })
  @Transform(trim)
  @IsDefined({ message: 'name es obligatorio' })
  @IsString({ message: 'name debe ser un texto' })
  @IsNotEmpty({ message: 'name no puede estar vacío' })
  @MaxLength(200, { message: 'name admite hasta 200 caracteres' })
  name!: string;

  @ApiProperty({
    description: 'Cantidad de cupos; se crea exactamente esta cantidad.',
    example: 100,
    minimum: 1,
    maximum: MAX_TOTAL_SLOTS,
  })
  @IsDefined({ message: 'total_slots es obligatorio' })
  @IsInt({ message: 'total_slots debe ser un entero' })
  @Min(1, { message: 'total_slots debe ser mayor o igual a 1' })
  @Max(MAX_TOTAL_SLOTS, {
    message: `total_slots debe ser menor o igual a ${MAX_TOTAL_SLOTS}`,
  })
  total_slots!: number;

  @ApiProperty({
    description: 'Inicio de la vigencia, ISO 8601 con zona horaria.',
    example: '2026-12-20T00:00:00Z',
    format: 'date-time',
  })
  @IsDefined({ message: 'starts_at es obligatorio' })
  @IsISO8601(
    { strict: true },
    { message: 'starts_at debe ser una fecha ISO 8601' },
  )
  @Matches(ISO_WITH_OFFSET, {
    message: 'starts_at debe incluir hora y zona horaria (Z o ±hh:mm)',
  })
  starts_at!: string;

  @ApiProperty({
    description:
      'Fin de la vigencia, ISO 8601 con zona horaria; posterior a starts_at.',
    example: '2026-12-26T00:00:00Z',
    format: 'date-time',
  })
  @IsDefined({ message: 'ends_at es obligatorio' })
  @IsISO8601(
    { strict: true },
    { message: 'ends_at debe ser una fecha ISO 8601' },
  )
  @Matches(ISO_WITH_OFFSET, {
    message: 'ends_at debe incluir hora y zona horaria (Z o ±hh:mm)',
  })
  @IsAfter('starts_at')
  ends_at!: string;
}
