import { NotFoundException, ParseUUIDPipe } from '@nestjs/common';

/**
 * Valida un id de la ruta. Un id que no es UUID no puede existir: se responde 404
 * con el mismo cuerpo que un id válido que no está, en vez de un 400.
 */
export function uuidOr404(message: string): ParseUUIDPipe {
  return new ParseUUIDPipe({
    exceptionFactory: () =>
      new NotFoundException({ statusCode: 404, error: 'Not Found', message }),
  });
}
