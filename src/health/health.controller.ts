import {
  Controller,
  Get,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type pg from 'pg';
import { PG_POOL } from '../database/database.module.js';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  @Get('live')
  @ApiOperation({ summary: 'El proceso está vivo (no consulta dependencias)' })
  @ApiOkResponse({ description: 'Proceso vivo', example: { status: 'ok' } })
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  @ApiOperation({
    summary: 'El servicio puede atender: la base de datos responde',
  })
  @ApiOkResponse({
    description: 'Listo',
    example: { status: 'ok', database: 'up' },
  })
  @ApiServiceUnavailableResponse({
    description: 'La base de datos no responde',
    example: { status: 'error', database: 'down' },
  })
  async ready(): Promise<{ status: 'ok'; database: 'up' }> {
    try {
      await this.pool.query('SELECT 1');
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
      });
    }
    return { status: 'ok', database: 'up' };
  }
}
