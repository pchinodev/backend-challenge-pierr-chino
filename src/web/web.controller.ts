import { Controller, Get, Header } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { CLAIM_PAGE } from './page.js';

/** Sirve la página mínima de reclamo en la raíz. No es parte de la API documentada. */
@ApiExcludeController()
@Controller()
export class WebController {
  @Get()
  @Header('content-type', 'text/html; charset=utf-8')
  @Header('cache-control', 'no-cache')
  page(): string {
    return CLAIM_PAGE;
  }
}
