/**
 * Página mínima para reclamar un cupo y ver cambiar su estado sin recargar.
 * Usa solo la API pública: POST /promotions/{id}/claims y GET /claims/{id} cada segundo
 * hasta un estado final. Va como texto para no sumar pasos de build ni archivos a la imagen.
 * Todo texto que viene del usuario o de la API se muestra con textContent, nunca como HTML.
 */
export const CLAIM_PAGE = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reclamar un cupo</title>
<style>
  :root { font-family: system-ui, sans-serif; color: #1f2328; background: #f6f8fa; }
  main { max-width: 32rem; margin: 3rem auto; padding: 2rem; background: #fff;
         border: 1px solid #d0d7de; border-radius: 12px; }
  h1 { margin-top: 0; font-size: 1.4rem; }
  label { display: block; margin: 1rem 0 .3rem; font-weight: 600; font-size: .9rem; }
  input { width: 100%; box-sizing: border-box; padding: .6rem; font: inherit;
          border: 1px solid #d0d7de; border-radius: 6px; }
  button { margin-top: 1.2rem; width: 100%; padding: .7rem; font: inherit; font-weight: 600;
           color: #fff; background: #1f6feb; border: 0; border-radius: 6px; cursor: pointer; }
  button:disabled { background: #8c959f; cursor: default; }
  #result { margin-top: 1.5rem; }
  .badge { display: inline-block; padding: .35rem .8rem; border-radius: 999px;
           font-weight: 700; letter-spacing: .02em; }
  .PENDING { background: #fff8c5; color: #7d4e00; }
  .WAITLISTED { background: #ddf4ff; color: #0550ae; }
  .CONFIRMED { background: #dafbe1; color: #116329; }
  .FAILED, .ERROR { background: #ffebe9; color: #a40e26; }
  #detail { margin: .6rem 0 0; color: #57606a; font-size: .9rem; }
  #claim { font-family: ui-monospace, monospace; font-size: .8rem; color: #57606a; }
</style>
</head>
<body>
<main>
  <h1>Reclamar un cupo</h1>
  <form id="form">
    <label for="promo">Id de la promoción</label>
    <input id="promo" name="promo" required placeholder="UUID de la promoción">
    <label for="user">Tu identificador</label>
    <input id="user" name="user" required maxlength="200" placeholder="user-123">
    <button id="submit" type="submit">Reclamar</button>
  </form>
  <section id="result" hidden aria-live="polite">
    <span id="status" class="badge"></span>
    <p id="detail"></p>
    <p id="claim"></p>
  </section>
</main>
<script>
  const LABELS = {
    PENDING: ['Pendiente', 'Tienes un cupo reservado; lo estamos confirmando con el proveedor.'],
    WAITLISTED: ['En espera', 'No quedan cupos libres. Estás en la lista de espera, en orden de llegada.'],
    CONFIRMED: ['Confirmado', 'Tu cupo está confirmado.'],
    FAILED: ['No obtenido', 'El reclamo no prosperó: el proveedor lo rechazó o la promoción terminó.'],
  };
  const FINAL = ['CONFIRMED', 'FAILED'];
  const $ = (id) => document.getElementById(id);
  const promo = new URLSearchParams(location.search).get('promo');
  if (promo) $('promo').value = promo;
  let timer;

  function show(status, detail, claimId) {
    const [label, text] = LABELS[status] || ['Error', ''];
    $('result').hidden = false;
    $('status').className = 'badge ' + (LABELS[status] ? status : 'ERROR');
    $('status').textContent = label;
    $('detail').textContent = detail || text;
    $('claim').textContent = claimId ? 'Reclamo ' + claimId : '';
  }

  async function follow(claimId) {
    clearTimeout(timer);
    try {
      const res = await fetch('/claims/' + encodeURIComponent(claimId));
      if (res.ok) {
        const body = await res.json();
        show(body.status, '', body.claim_id);
        if (FINAL.includes(body.status)) return;
      }
    } catch {
      // Sin red por un momento: se reintenta en el próximo segundo.
    }
    timer = setTimeout(() => follow(claimId), 1000);
  }

  $('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearTimeout(timer);
    $('submit').disabled = true;
    try {
      const res = await fetch('/promotions/' + encodeURIComponent($('promo').value.trim()) + '/claims', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user_id: $('user').value }),
      });
      const body = await res.json().catch(() => ({}));
      if (body.claim_id) {
        show(body.status, '', body.claim_id);
        if (!FINAL.includes(body.status)) follow(body.claim_id);
      } else {
        const fields = (body.errors || []).map((e) => e.messages.join(', ')).join('; ');
        show('ERROR', fields || body.message || 'No se pudo reclamar (' + res.status + ').');
      }
    } catch {
      show('ERROR', 'No se pudo contactar a la API.');
    } finally {
      $('submit').disabled = false;
    }
  });
</script>
</body>
</html>
`;
