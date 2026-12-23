import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { ApiErrorDto } from '../claims/dto/claim.dto.js';
import { uuidOr404 } from '../common/uuid-param.js';
import { CreatePromotionDto } from './dto/create-promotion.dto.js';
import { PromotionReportDto } from './dto/promotion-report.dto.js';
import { PromotionDto, ValidationErrorDto } from './dto/promotion.dto.js';
import { PromotionsService } from './promotions.service.js';

const EXAMPLE_PROMOTION_ID = '6f1c2a4e-8b3d-4f6a-9c2e-1d7b5a3e9f10';

@ApiTags('promociones')
@ApiExtraModels(
  PromotionDto,
  PromotionReportDto,
  ValidationErrorDto,
  ApiErrorDto,
)
@Controller('promotions')
export class PromotionsController {
  constructor(private readonly promotions: PromotionsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Crear una promoción',
    description:
      'Crea la promoción con exactamente total_slots cupos libres. La vigencia va de starts_at a ends_at.',
  })
  @ApiBody({
    type: CreatePromotionDto,
    examples: {
      navidad: {
        summary: 'Promoción de 100 cupos',
        value: {
          name: 'Promo navidad 2026',
          total_slots: 100,
          starts_at: '2026-12-20T00:00:00Z',
          ends_at: '2026-12-26T00:00:00Z',
        },
      },
    },
  })
  @ApiCreatedResponse({
    description: 'Promoción creada, con todos sus cupos libres',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(PromotionDto) },
        examples: {
          creada: {
            summary: 'Promoción de 100 cupos',
            value: {
              id: EXAMPLE_PROMOTION_ID,
              name: 'Promo navidad 2026',
              total_slots: 100,
              starts_at: '2026-12-20T00:00:00.000Z',
              ends_at: '2026-12-26T00:00:00.000Z',
              created_at: '2026-12-13T08:00:00.000Z',
            },
          },
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description:
      'Datos inválidos: falta un campo, sobra un campo, total_slots fuera de 1 a 100000 o ends_at no es posterior a starts_at',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(ValidationErrorDto) },
        examples: {
          fechas_invertidas: {
            summary: 'ends_at anterior a starts_at',
            value: {
              statusCode: 400,
              error: 'Bad Request',
              message: 'Datos de entrada inválidos',
              errors: [
                {
                  field: 'ends_at',
                  messages: ['ends_at debe ser posterior a starts_at'],
                },
              ],
            },
          },
        },
      },
    },
  })
  create(@Body() body: CreatePromotionDto): Promise<PromotionDto> {
    return this.promotions.create(body);
  }

  @Get(':id/report')
  @ApiOperation({
    summary: 'Reporte de la promoción',
    description:
      'Reclamos por estado (confirmados, pendientes, en espera y fallidos) y cupos en cuarentena. ' +
      'Los pendientes incluyen a quienes recibieron un cupo reasignado al terminar una cuarentena. ' +
      'Todos los conteos salen de la misma consulta, así que son consistentes entre sí.',
  })
  @ApiParam({
    name: 'id',
    description: 'Id de la promoción.',
    format: 'uuid',
    example: EXAMPLE_PROMOTION_ID,
  })
  @ApiOkResponse({
    description: 'Conteos de la promoción',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath(PromotionReportDto) },
        examples: {
          en_curso: {
            summary: 'Promoción en curso, con cupos en cuarentena',
            value: {
              promotion_id: EXAMPLE_PROMOTION_ID,
              total_slots: 100,
              confirmed: 61,
              pending: 35,
              waitlisted: 12,
              failed: 7,
              quarantined_slots: 4,
              awaiting_approval_slots: 1,
            },
          },
        },
      },
    },
  })
  @ApiNotFoundResponse({
    description: 'La promoción no existe (o el id no es un UUID)',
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
  report(
    @Param('id', uuidOr404('Promoción no encontrada')) promotionId: string,
  ): Promise<PromotionReportDto> {
    return this.promotions.report(promotionId);
  }
}
