import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { CreatePromotionDto } from './dto/create-promotion.dto.js';
import { PromotionDto, ValidationErrorDto } from './dto/promotion.dto.js';
import { PromotionsService } from './promotions.service.js';

@ApiTags('promociones')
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
  @ApiCreatedResponse({ type: PromotionDto, description: 'Promoción creada' })
  @ApiBadRequestResponse({
    type: ValidationErrorDto,
    description:
      'Datos inválidos: falta un campo, sobra un campo, total_slots fuera de 1 a 100000 o ends_at no es posterior a starts_at',
  })
  create(@Body() body: CreatePromotionDto): Promise<PromotionDto> {
    return this.promotions.create(body);
  }
}
