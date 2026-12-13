import {
  BadRequestException,
  type INestApplication,
  ValidationPipe,
  type ValidationError,
} from '@nestjs/common';
import { setupSwagger } from './swagger.js';

export interface FieldError {
  field: string;
  messages: string[];
}

/** Aplana los errores de class-validator, con la ruta completa de cada campo. */
export function toFieldErrors(
  errors: ValidationError[],
  parent = '',
): FieldError[] {
  return errors.flatMap((error) => {
    const field = parent ? `${parent}.${error.property}` : error.property;
    const own = error.constraints
      ? [{ field, messages: Object.values(error.constraints) }]
      : [];
    return [...own, ...toFieldErrors(error.children ?? [], field)];
  });
}

/**
 * Configuración común de la API: validación de entrada y Swagger.
 * La usan main.ts y las pruebas de servicio, para probar la app tal como corre.
 */
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: (errors) =>
        new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Datos de entrada inválidos',
          errors: toFieldErrors(errors),
        }),
    }),
  );
  setupSwagger(app);
}
