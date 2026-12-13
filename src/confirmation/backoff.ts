/**
 * Demora antes de volver a entregar un mensaje: exponencial con jitter completo
 * (un valor al azar entre 0 y el techo), con un tope. El jitter evita que muchos
 * reintentos golpeen al proveedor al mismo tiempo cuando se recupera.
 *
 * @param deliveries entregas ya hechas del mensaje (desde 1).
 */
export function backoffDelay(
  deliveries: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, deliveries - 1);
  // 2^exponent crece sin límite: se corta antes de multiplicar para no llegar a Infinity.
  const ceiling =
    exponent >= 30 ? maxMs : Math.min(maxMs, baseMs * 2 ** exponent);
  return Math.floor(random() * ceiling);
}
