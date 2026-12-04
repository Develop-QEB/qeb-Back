// Backfill: marca arte_aprobado='Aprobado' en reservas cuya Recepción
// provino de "Cliente imprime" desde el Gestor de Artes.
//
// Contexto: Asana #1219988146956092 (Jos, 2026-12-01). Al usar Cliente Imprime
// desde Revisar y Aprobar, el arte se saltaba la revisión (correcto) pero
// quedaba con arte_aprobado='Pendiente' en BD, y por eso aparecia replicado
// en "Sin revisar" + "Instaladas". El fix de código (30-nov en front,
// 01-dic en back) ya lo marca al crear la tarea, pero las tareas creadas
// ANTES del fix quedaron huérfanas. Este script repara.
//
// Modo de uso:
//   node scripts/backfill_cliente_imprime_aprobado.cjs            -> DRY RUN
//   node scripts/backfill_cliente_imprime_aprobado.cjs --apply    -> aplica
//   node scripts/backfill_cliente_imprime_aprobado.cjs --campania <id>  -> solo esa campaña
//
// Detección (union de dos reglas):
//   (a) Explícita: tareas Recepción cuya evidencia.origen === 'cliente_imprime'.
//   (b) Heurística legacy: Recepción huérfana — no existe tarea Impresión
//       en la misma campaña cuyos ids_reservas intersecten con los de la
//       Recepción. Esta huerfaneidad es la característica estructural del
//       Cliente Imprime (crea Recepción directo sin Impresión previa).
//
// Idempotencia: solo toca reservas cuyo arte_aprobado esta en NULL,'' o
// 'Pendiente'. Correr multiples veces sin efecto.

const { PrismaClient } = require('@prisma/client');
require('dotenv').config();

const APPLY = process.argv.includes('--apply');
const campIdx = process.argv.indexOf('--campania');
const SOLO_CAMPANIA = campIdx >= 0 && process.argv[campIdx + 1] ? parseInt(process.argv[campIdx + 1]) : null;

const prisma = new PrismaClient();

function parseIds(s) {
  return String(s || '')
    .split(/[,*]/)
    .map(x => parseInt(x.trim()))
    .filter(n => !isNaN(n));
}

(async () => {
  console.log(`=== Backfill Cliente Imprime -> arte_aprobado=Aprobado (${APPLY ? 'APPLY' : 'DRY RUN'}) ===`);
  if (SOLO_CAMPANIA) console.log(`Filtro: solo campaña ${SOLO_CAMPANIA}`);
  console.log('');

  const whereCamp = SOLO_CAMPANIA ? `AND campania_id = ${SOLO_CAMPANIA}` : '';

  // 1) Traer todas las Recepciones candidatas (con campania_id para agrupar).
  const recepciones = await prisma.$queryRawUnsafe(`
    SELECT id, campania_id, titulo, ids_reservas, evidencia, estatus, created_at
    FROM tareas
    WHERE tipo = 'Recepción'
      ${whereCamp}
      AND ids_reservas IS NOT NULL
      AND ids_reservas <> ''
  `);
  console.log(`Recepciones totales a evaluar: ${recepciones.length}`);

  // 2) Traer todas las Impresiones (para la heurística de huerfaneidad).
  const impresiones = await prisma.$queryRawUnsafe(`
    SELECT id, campania_id, ids_reservas
    FROM tareas
    WHERE tipo = 'Impresión'
      ${whereCamp}
      AND ids_reservas IS NOT NULL
      AND ids_reservas <> ''
  `);

  // Set de rsv_ids cubiertos por Impresiones, por campania.
  const impresionCoverage = new Map(); // campaniaId -> Set<rsvId>
  for (const imp of impresiones) {
    const camp = Number(imp.campania_id);
    if (!impresionCoverage.has(camp)) impresionCoverage.set(camp, new Set());
    for (const id of parseIds(imp.ids_reservas)) {
      impresionCoverage.get(camp).add(id);
    }
  }

  // 3) Clasificar cada Recepción.
  const candidatas = []; // { tareaId, campaniaId, rsvIds, motivo }
  for (const rec of recepciones) {
    const rsvIds = parseIds(rec.ids_reservas);
    if (rsvIds.length === 0) continue;

    // Regla (a): evidencia.origen === 'cliente_imprime'
    let esExplicita = false;
    if (rec.evidencia) {
      try {
        const ev = JSON.parse(rec.evidencia);
        if (ev?.origen === 'cliente_imprime') esExplicita = true;
      } catch {}
    }

    // Regla (b): Recepción huérfana (ningún rsv coincide con Impresión de la misma campaña)
    let esHuerfana = false;
    if (!esExplicita) {
      const camp = Number(rec.campania_id);
      const cover = impresionCoverage.get(camp) || new Set();
      const algunoEnImpresion = rsvIds.some(id => cover.has(id));
      if (!algunoEnImpresion) esHuerfana = true;
    }

    if (esExplicita || esHuerfana) {
      candidatas.push({
        tareaId: Number(rec.id),
        campaniaId: Number(rec.campania_id),
        rsvIds,
        motivo: esExplicita ? 'explicita' : 'huerfana',
      });
    }
  }

  console.log(`Recepciones Cliente Imprime detectadas: ${candidatas.length}`);
  const porMotivo = { explicita: 0, huerfana: 0 };
  candidatas.forEach(c => { porMotivo[c.motivo]++; });
  console.log(`  explicita: ${porMotivo.explicita}`);
  console.log(`  huerfana : ${porMotivo.huerfana}`);
  console.log('');

  // 4) Recopilar reservas directas + propagación por grupo_completo_id.
  const todosLosRsvIds = new Set();
  for (const c of candidatas) c.rsvIds.forEach(id => todosLosRsvIds.add(id));
  const rsvArr = [...todosLosRsvIds];

  if (rsvArr.length === 0) {
    console.log('No hay reservas que evaluar. Fin.');
    await prisma.$disconnect();
    return;
  }

  // Estado actual.
  const placeholders = rsvArr.map(() => '?').join(',');
  const estados = await prisma.$queryRawUnsafe(
    `SELECT id, arte_aprobado, grupo_completo_id FROM reservas WHERE id IN (${placeholders})`,
    ...rsvArr
  );
  const idx = new Map(estados.map(r => [Number(r.id), r]));

  // Mapear a reservas en Pendiente/NULL/vacío por campaña.
  const porCampaniaDirectas = new Map(); // campId -> Set<rsvId>
  for (const c of candidatas) {
    for (const id of c.rsvIds) {
      const row = idx.get(id);
      if (!row) continue;
      const estado = (row.arte_aprobado || '').trim();
      if (estado === '' || estado === 'Pendiente') {
        if (!porCampaniaDirectas.has(c.campaniaId)) porCampaniaDirectas.set(c.campaniaId, new Set());
        porCampaniaDirectas.get(c.campaniaId).add(id);
      }
    }
  }

  // Grupos a propagar (mismos grupo_completo_id).
  const gruposSet = new Set();
  for (const camp of porCampaniaDirectas.keys()) {
    for (const id of porCampaniaDirectas.get(camp)) {
      const grupo = idx.get(id)?.grupo_completo_id;
      if (grupo) gruposSet.add(Number(grupo));
    }
  }

  // Resumen por campaña.
  console.log('=== Resumen por campaña ===');
  let totalDirectas = 0;
  for (const [camp, set] of porCampaniaDirectas.entries()) {
    console.log(`  campaña ${camp}: ${set.size} reserva(s) directa(s) a marcar Aprobado`);
    totalDirectas += set.size;
  }
  console.log('');
  console.log(`TOTAL reservas directas: ${totalDirectas}`);
  console.log(`TOTAL grupos a propagar: ${gruposSet.size}`);
  console.log('');

  if (!APPLY) {
    console.log('(dry-run) Nada se escribió. Re-corre con --apply para aplicar.');
    await prisma.$disconnect();
    return;
  }

  // 5) Aplicar.
  let afectadasDirectas = 0;
  let afectadasPorGrupo = 0;

  for (const [camp, set] of porCampaniaDirectas.entries()) {
    const ids = [...set];
    if (ids.length === 0) continue;
    const ph = ids.map(() => '?').join(',');
    const resDir = await prisma.$executeRawUnsafe(
      `UPDATE reservas
       SET arte_aprobado = 'Aprobado'
       WHERE id IN (${ph})
         AND (arte_aprobado IS NULL OR arte_aprobado = '' OR arte_aprobado = 'Pendiente')`,
      ...ids
    );
    afectadasDirectas += Number(resDir) || 0;
    console.log(`campaña ${camp}: ${resDir} reserva(s) directa(s) actualizada(s)`);
  }

  if (gruposSet.size > 0) {
    const gruposArr = [...gruposSet];
    const ph = gruposArr.map(() => '?').join(',');
    const resGrp = await prisma.$executeRawUnsafe(
      `UPDATE reservas
       SET arte_aprobado = 'Aprobado'
       WHERE grupo_completo_id IN (${ph})
         AND (arte_aprobado IS NULL OR arte_aprobado = '' OR arte_aprobado = 'Pendiente')`,
      ...gruposArr
    );
    afectadasPorGrupo = Number(resGrp) || 0;
    console.log(`propagación por grupo_completo_id: ${resGrp} reserva(s) adicional(es)`);
  }

  console.log('');
  console.log(`=== RESULTADO ===`);
  console.log(`Directas actualizadas  : ${afectadasDirectas}`);
  console.log(`Por grupo actualizadas : ${afectadasPorGrupo}`);
  console.log(`TOTAL                  : ${afectadasDirectas + afectadasPorGrupo}`);

  await prisma.$disconnect();
})().catch(e => {
  console.error('ERROR:', e);
  process.exit(1);
});
