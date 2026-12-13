import { Module } from '@nestjs/common';
import { ProviderClient } from './provider.client.js';

/** Integración con el proveedor externo de confirmaciones. */
@Module({
  providers: [ProviderClient],
  exports: [ProviderClient],
})
export class ProviderModule {}
