import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsDefined, IsNotEmpty, IsString, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateClaimDto {
  @ApiProperty({
    description: 'Identificador de la persona que reclama; uno por promoción.',
    example: 'user-123',
    maxLength: 200,
  })
  @Transform(trim)
  @IsDefined({ message: 'user_id es obligatorio' })
  @IsString({ message: 'user_id debe ser un texto' })
  @IsNotEmpty({ message: 'user_id no puede estar vacío' })
  @MaxLength(200, { message: 'user_id admite hasta 200 caracteres' })
  user_id!: string;
}
