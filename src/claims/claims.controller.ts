import {
  Body,
  Controller,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiExtraModels,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { ValidationErrorDto } from '../promotions/dto/promotion.dto.js';
import { ClaimsService } from './claims.service.js';
import { ApiErrorDto, ClaimResponseDto } from './dto/claim.dto.js';
import { CreateClaimDto } from './dto/create-claim.dto.js';

/** Respuesta HTTP mínima que usa el controlador para fijar 200 o 202. */
interface StatusResponse {
  status(code: number): unknown;
}

const EXAMPLE_CLAIM_ID = '3b9d6c1e-2f4a-4e8b-9a7c-5d1e0f2a6b84';

/** Un id que no es UUID no puede ser una promoción: se responde 404. */
function promotionIdPipe(): ParseUUIDPipe {
  return new ParseUUIDPipe({
    exceptionFactory: () =>
      new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'Promoción no encontrada',
      }),
  });
}

@ApiTags('reclamos')
@ApiExtraModels(ClaimResponseDto, ApiErrorDto, ValidationErrorDto)
@Controller('promotions')
export class ClaimsController {
  constructor(private readonly claims: ClaimsService) {}

  @Post(':id/claims')
  @ApiOperation({
    summary: 'Reclamar un cupo',
    description:
      'Reserva un cupo para la persona y responde de inmediato; la confirmación con el proveedor es asíncrona. ' +
      'Sin cupos libres, el reclamo queda en lista de espera (WAITLISTED). ' +
      'Cada persona tiene un solo reclamo por promoción: repetir la llamada devuelve el mismo reclamo.',
  })
  @ApiParam({
    name: 'id',
    description: 'Id de la promoción.',
    format: 'uuid',
    example: '6f1c2a4e-8b3d-4f6a-9c2e-1d7b5a3e9f10',
  })
  @ApiBody({
    type: CreateClaimDto,
    examples: {
      reclamo: {
        summary: 'Reclamo de una persona',
        value: { user_id: 'user-123' },
      },
    },
  })
  @ApiAcceptedResponse({
    description:
      'Reclamo creado: PENDING si tomó un cupo, WAITLISTED si no quedaban',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(ClaimResponseDto) },
        examples: {
          pendiente: {
            summary: 'Tomó un cupo; falta la confirmación del proveedor',
            value: { claim_id: EXAMPLE_CLAIM_ID, status: 'PENDING' },
          },
          en_espera: {
            summary: 'Sin cupos libres: lista de espera',
            value: { claim_id: EXAMPLE_CLAIM_ID, status: 'WAITLISTED' },
          },
        },
      },
    },
  })
  @ApiOkResponse({
    description: 'La persona ya tenía un reclamo: se devuelve tal cual',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(ClaimResponseDto) },
        examples: {
          existente: {
            summary: 'Reclamo existente',
            value: { claim_id: EXAMPLE_CLAIM_ID, status: 'CONFIRMED' },
          },
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Datos inválidos: falta user_id, está vacío o sobra un campo',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(ValidationErrorDto) },
        examples: {
          sin_user_id: {
            summary: 'Falta user_id',
            value: {
              statusCode: 400,
              error: 'Bad Request',
              message: 'Datos de entrada inválidos',
              errors: [
                { field: 'user_id', messages: ['user_id es obligatorio'] },
              ],
            },
          },
        },
      },
    },
  })
  @ApiNotFoundResponse({
    description: 'La promoción no existe',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(ApiErrorDto) },
        examples: {
          no_existe: {
            summary: 'Promoción no encontrada',
            value: {
              statusCode: 404,
              error: 'Not Found',
              message: 'Promoción no encontrada',
            },
          },
        },
      },
    },
  })
  @ApiConflictResponse({
    description:
      'La persona ya tiene un reclamo FAILED (se devuelve su estado) o la promoción no está vigente',
    content: {
      'application/json': {
        schema: {
          oneOf: [
            { $ref: getSchemaPath(ClaimResponseDto) },
            { $ref: getSchemaPath(ApiErrorDto) },
          ],
        },
        examples: {
          reclamo_fallido: {
            summary: 'El reclamo de la persona fue rechazado',
            value: { claim_id: EXAMPLE_CLAIM_ID, status: 'FAILED' },
          },
          fuera_de_vigencia: {
            summary: 'La promoción no está vigente',
            value: {
              statusCode: 409,
              error: 'Conflict',
              message: 'La promoción no está vigente',
            },
          },
        },
      },
    },
  })
  async create(
    @Param('id', promotionIdPipe()) promotionId: string,
    @Body() body: CreateClaimDto,
    @Res({ passthrough: true }) res: StatusResponse,
  ): Promise<ClaimResponseDto> {
    const result = await this.claims.claim(promotionId, body.user_id);
    res.status(result.created ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return result.claim;
  }
}
