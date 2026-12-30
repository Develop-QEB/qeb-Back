import { randomUUID } from 'crypto';
import prisma from '../utils/prisma';
import { Prisma } from '@prisma/client';
import { emitToAll, SOCKET_EVENTS } from '../config/socket';
import { logHistorial } from '../utils/historial';
import { enviarCorreoTareaAsignada } from './correoTareas.service';

// Servicio de pruebas de color — feedback 2026-08-15.
// Punto de entrada desde: (a) botones de accion del renglón de propuestas,
// (b) botones de accion del renglón de campañas, (c) screen gestion de artes
// en detalle de campaña. Los tres usan el mismo modal y la misma tabla.
//
// Fase 1 (este servicio): CRUD + hooks de vinculacion. Solo notificacion
// interna a Produccion — el envio de correo al proveedor se pospone a Fase 2
// porque hoy no existe una relacion proveedor <-> circuito en el schema.

// Estados del flujo de prueba de color. Feedback Jos 2026-09-25:
//   revision_artes → arte_aprobado → enviada_proveedor → aprobada
//                                                     ↘ rechazada
//   revision_artes → rechazada (rechazo directo en revisión)
//
// - revision_artes: estado inicial, existe tarea "Revisión de artes" activa
//   para el equipo de Diseño.
// - arte_aprobado: revisión aprobada, se crea tarea "Seguimiento Prueba de
//   color" para el analista/creador para gestionar el envío al proveedor.
// - enviada_proveedor: analista/producción marcó que se envió al proveedor.
// - aprobada: analista finalizó la tarea de Seguimiento; terminal.
// - rechazada: terminal, la siguiente iteración se resuelve creando v2.
//
// Compat: 'solicitada' se acepta como sinónimo de 'revision_artes' para no
// romper pruebas viejas ya guardadas. Las nuevas siempre nacen en
// 'revision_artes'.
export type EstatusPruebaColor =
  | 'solicitada'
  | 'revision_artes'
  | 'arte_aprobado'
  | 'enviada_proveedor'
  | 'aprobada'
  | 'rechazada';

const ESTATUS_VALIDOS: EstatusPruebaColor[] = [
  'solicitada',
  'revision_artes',
  'arte_aprobado',
  'enviada_proveedor',
  'aprobada',
  'rechazada',
];

const TRANSICIONES: Record<EstatusPruebaColor, EstatusPruebaColor[]> = {
  // 'solicitada' se mantiene por compat: se comporta como revision_artes.
  solicitada: ['arte_aprobado', 'enviada_proveedor', 'aprobada', 'rechazada'],
  revision_artes: ['arte_aprobado', 'rechazada'],
  arte_aprobado: ['enviada_proveedor', 'aprobada', 'rechazada'],
  enviada_proveedor: ['aprobada', 'rechazada'],
  aprobada: [],
  rechazada: [],
};

// Roles con permiso para solicitar / editar estatus de pruebas de color.
// Feedback Jos 2026-10-02: habilitar también a Analista de Servicio al
// Cliente — este rol es quien manejaria el flujo de prueba de color desde
// la propuesta (como lo hacen hoy con gestor de artes).
export const ROLES_PRUEBA_COLOR = new Set([
  'Coordinador de Diseño',
  'Coordinador de Diseno',
  'Diseñador',
  'Diseñadores',
  'Encargado de Producción',
  'Coordinador de Producción',
  'Producción',
  'Asesor Comercial',
  'Asesor Comercial Aeropuerto',
  'Asesor Analista',
  'Analista de Servicio al Cliente',
  'Administrador',
  'DEV',
]);

export function puedeGestionarPruebaColor(rol: string | null | undefined): boolean {
  return !!rol && ROLES_PRUEBA_COLOR.has(rol);
}

// Jos 2026-10-12: separar permisos.
// CREAR / SOLICITAR / REENVIAR: solo analistas y administradores.
// Jos 2026-11-24: ampliar a Asesores Comerciales — ellos tambien manejan el flujo
// de pruebas de color y revisiones anticipadas desde propuestas.
const ROLES_CREAR_PRUEBA_COLOR = new Set<string>([
  'Analista de Servicio al Cliente',
  'Asesor Comercial',
  'Asesor Comercial Aeropuerto',
  'Asesor Analista',
  'Administrador',
  'DEV',
]);
// APROBAR / RECHAZAR tarea de Revisión: solo área de Diseño.
const ROLES_REVISAR_PRUEBA_COLOR = new Set<string>([
  'Coordinador de Diseño',
  'Coordinador de Diseno',
  'Diseñador',
  'Diseñadores',
  'Administrador',
  'DEV',
]);
export function puedeCrearPruebaColor(rol: string | null | undefined): boolean {
  return !!rol && ROLES_CREAR_PRUEBA_COLOR.has(rol);
}
export function puedeRevisarPruebaColor(rol: string | null | undefined): boolean {
  return !!rol && ROLES_REVISAR_PRUEBA_COLOR.has(rol);
}

// Jos 2026-10-23: expansion del modulo "Prueba de Color" a "Revision de Artes
// Anticipada". Dos flujos conviven en la misma tabla, se distinguen por `tipo`.
//   'prueba_color'       -> flujo original (default)
//   'revision_anticipada'-> arte revisado antes de pisada; al aprobar se vincula
//                           a la biblioteca de artes con badge "RA vN".
export type TipoPrueba = 'prueba_color' | 'revision_anticipada';

const TIPOS_VALIDOS: TipoPrueba[] = ['prueba_color', 'revision_anticipada'];

export function esTipoPruebaValido(v: unknown): v is TipoPrueba {
  return typeof v === 'string' && (TIPOS_VALIDOS as string[]).includes(v);
}

interface CrearPruebaInput {
  propuestaId: number;
  scId: number;
  // Archivo: URL del upload (opcional si viene enlace_externo).
  archivo: string;
  archivo_data?: string | null;
  // Jos 2026-10-12: link externo (Drive, Dropbox, etc.). Puede venir junto
  // al archivo o en lugar del archivo. Al menos uno debe existir.
  enlace_externo?: string | null;
  nombre_arte?: string | null;
  notas?: string | null;
  tipo?: TipoPrueba;
  createdBy: number;
  createdByNombre: string;
}

/**
 * Determina la siguiente version disponible para (propuesta_id, sc_id) y
 * crea el registro. Si campania_id ya existe para esa propuesta, tambien
 * queda vinculado desde el inicio. Feedback 2026-08-15.
 */
export async function crearPruebaColor(input: CrearPruebaInput) {
  const { propuestaId, scId, archivo, archivo_data, enlace_externo, nombre_arte, notas, createdBy, createdByNombre } = input;
  const tipo: TipoPrueba = input.tipo || 'prueba_color';
  // Al menos uno de archivo o enlace_externo debe existir.
  if ((!archivo || !archivo.trim()) && (!enlace_externo || !enlace_externo.trim())) {
    throw new Error('Debes subir un archivo o pegar un link del arte');
  }

  // Validar propuesta y circuito
  const sc = await prisma.solicitudCaras.findFirst({
    where: { id: scId, idquote: String(propuestaId) },
    select: { id: true, articulo: true, formato: true, ciudad: true },
  });
  if (!sc) throw new Error('Circuito no encontrado en la propuesta');

  // Ultima version del circuito dentro del MISMO tipo. Jos 2026-10-23: PC y RA
  // llevan numeracion independiente para que las etiquetas "PC v1/v2" y
  // "RA v1/v2" no se mezclen en biblioteca ni en tareas.
  const ultima = await prisma.pruebas_color.findFirst({
    where: { propuesta_id: propuestaId, sc_id: scId, tipo, deleted_at: null },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const nextVersion = (ultima?.version ?? 0) + 1;

  // Buscar campania_id si la propuesta ya avanzó (no obligatorio)
  const campaniaId = await resolverCampaniaIdDePropuesta(propuestaId);

  const prueba = await prisma.pruebas_color.create({
    data: {
      propuesta_id: propuestaId,
      sc_id: scId,
      campania_id: campaniaId,
      reserva_id: null,
      archivo: archivo || '',
      archivo_data: archivo_data || null,
      enlace_externo: enlace_externo || null,
      nombre_arte: nombre_arte || null,
      notas: notas || null,
      estatus: 'revision_artes',
      tipo,
      version: nextVersion,
      created_by: createdBy,
      created_by_nombre: createdByNombre,
    },
  });

  // Efectos secundarios: si alguno falla, log y sigue. La prueba ya se
  // guardó y no queremos regresar 500 al usuario por una tarea/historial
  // colgado. Cada uno tiene su propio try/catch para no cortar los otros.
  try {
    const tareaId = await crearTareaRevisionArte(prueba.id, propuestaId, scId, sc.articulo || null, sc.formato || null, sc.ciudad || null, createdByNombre, createdBy, archivo, nombre_arte || null, { tipo: prueba.tipo });
    // Jos 2026-11-27: enlaza la prueba a su tarea de Revisión activa para que
    // el front pueda agrupar (batch) y no se vean cards duplicadas.
    if (tareaId) {
      try {
        await prisma.pruebas_color.update({ where: { id: prueba.id }, data: { tarea_revision_id: tareaId } });
      } catch (e) {
        console.error('[pruebasColor.crear] enlazar tarea_revision_id falló:', e);
      }
    }
  } catch (e) {
    console.error('[pruebasColor.crear] crearTareaRevisionArte falló:', e);
  }

  try {
    await logHistorial({
      tipo: 'Propuesta',
      refId: propuestaId,
      accion: `Solicitó prueba de color v${nextVersion} para circuito #${scId}`,
      usuario: createdByNombre,
      usuarioId: createdBy,
      origen: 'pruebas_color',
      extras: { pruebaId: prueba.id, scId, articulo: sc.articulo, formato: sc.formato, ciudad: sc.ciudad, campaniaId },
    });
  } catch (e) {
    console.error('[pruebasColor.crear] logHistorial falló:', e);
  }

  try {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: prueba.id,
      tipo: 'Prueba de Color',
      propuestaId,
      scId,
    });
  } catch (e) {
    console.error('[pruebasColor.crear] emitToAll falló:', e);
  }

  return prueba;
}

// Jos 2026-11-24: crea N pruebas de color en batch para UNA misma tarea de
// Revisión. Antes el front hacía N POST individuales y se generaban N tareas
// separadas; ahora se agrupan en UNA sola tarea cuyo contenido lleva
// `pruebaColorIds` array. Diseño las aprueba/rechaza individual o masivo y
// la tarea solo se cierra cuando TODAS están resueltas.
//
// Cada input es similar a `crearPruebaColor` individual. Todos los inputs
// deben compartir propuesta_id y tipo. sc_id puede variar (N artes × M
// circuitos se envían como N*M inputs y se agrupan por sc_id en una tarea
// por circuito — cada circuito tiene su propia tarea agrupada).
export async function crearPruebaColorBatch(input: {
  propuestaId: number;
  tipo?: TipoPrueba;
  createdBy: number;
  createdByNombre: string;
  // Array de artes. Cada arte lleva su propio sc_id → se agrupa en UNA
  // tarea por circuito (sc_id) con todos sus artes.
  artes: Array<{
    scId: number;
    archivo: string;
    archivo_data?: string | null;
    enlace_externo?: string | null;
    nombre_arte?: string | null;
    notas?: string | null;
  }>;
}) {
  const { propuestaId, createdBy, createdByNombre, artes } = input;
  const tipo: TipoPrueba = input.tipo || 'prueba_color';
  if (!artes || artes.length === 0) throw new Error('Debes enviar al menos un arte');
  for (const a of artes) {
    if ((!a.archivo || !a.archivo.trim()) && (!a.enlace_externo || !a.enlace_externo.trim())) {
      throw new Error('Cada arte debe tener archivo o enlace');
    }
  }

  // Agrupar inputs por sc_id — cada circuito recibe su propia tarea con los
  // artes que le correspondan.
  const porCircuito = new Map<number, typeof artes>();
  for (const a of artes) {
    const arr = porCircuito.get(a.scId) || [];
    arr.push(a);
    porCircuito.set(a.scId, arr);
  }

  const campaniaId = await resolverCampaniaIdDePropuesta(propuestaId);
  const resultados: Array<{ scId: number; pruebas: Array<{ id: number }> ; tareaId: number | null }> = [];

  for (const [scId, artesDeCircuito] of porCircuito.entries()) {
    const sc = await prisma.solicitudCaras.findFirst({
      where: { id: scId, idquote: String(propuestaId) },
      select: { id: true, articulo: true, formato: true, ciudad: true },
    });
    if (!sc) throw new Error(`Circuito #${scId} no encontrado en la propuesta`);

    // Numeración: siguiente version para el primer arte; los demás del mismo
    // batch comparten "lote" pero cada prueba sigue teniendo su version
    // individual incremental para preservar trazabilidad.
    const ultima = await prisma.pruebas_color.findFirst({
      where: { propuesta_id: propuestaId, sc_id: scId, tipo, deleted_at: null },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    let next = (ultima?.version ?? 0) + 1;

    const pruebasCreadas: Array<{ id: number }> = [];
    for (const a of artesDeCircuito) {
      const p = await prisma.pruebas_color.create({
        data: {
          propuesta_id: propuestaId,
          sc_id: scId,
          campania_id: campaniaId,
          reserva_id: null,
          archivo: a.archivo || '',
          archivo_data: a.archivo_data || null,
          enlace_externo: a.enlace_externo || null,
          nombre_arte: a.nombre_arte || null,
          notas: a.notas || null,
          estatus: 'revision_artes',
          tipo,
          version: next,
          created_by: createdBy,
          created_by_nombre: createdByNombre,
        },
        select: { id: true },
      });
      pruebasCreadas.push(p);
      next += 1;
    }

    // Una sola tarea para todas las pruebas del circuito. El arte primario
    // (visible en la tabla de tareas y el correo) es el primero del batch.
    const primero = artesDeCircuito[0];
    let tareaId: number | null = null;
    try {
      tareaId = await crearTareaRevisionArte(
        pruebasCreadas[0].id,
        propuestaId,
        scId,
        sc.articulo || null,
        sc.formato || null,
        sc.ciudad || null,
        createdByNombre,
        createdBy,
        primero.archivo || '',
        primero.nombre_arte || null,
        { pruebaIdsBatch: pruebasCreadas.map(p => p.id), tipo },
      );
      // Jos 2026-11-27: enlaza las N pruebas del batch a la tarea compartida
      // para que el front las colapse en UNA sola card con N artes.
      if (tareaId) {
        try {
          await prisma.pruebas_color.updateMany({
            where: { id: { in: pruebasCreadas.map(p => p.id) } },
            data: { tarea_revision_id: tareaId },
          });
        } catch (e) {
          console.error('[pruebasColor.crearBatch] enlazar tarea_revision_id falló:', e);
        }
      }
    } catch (e) {
      console.error('[pruebasColor.crearBatch] crearTareaRevisionArte falló:', e);
    }

    try {
      await logHistorial({
        tipo: 'Propuesta',
        refId: propuestaId,
        accion: `Solicitó revisión de ${artesDeCircuito.length} arte(s) para circuito #${scId}`,
        usuario: createdByNombre,
        usuarioId: createdBy,
        origen: 'pruebas_color',
        extras: {
          pruebaIds: pruebasCreadas.map(p => p.id),
          scId,
          articulo: sc.articulo,
          formato: sc.formato,
          ciudad: sc.ciudad,
          campaniaId,
          tareaId,
        },
      });
    } catch (e) {
      console.error('[pruebasColor.crearBatch] logHistorial falló:', e);
    }

    try {
      emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
        tareaId: pruebasCreadas[0].id,
        tipo: 'Prueba de Color',
        propuestaId,
        scId,
      });
    } catch (e) {
      console.error('[pruebasColor.crearBatch] emitToAll falló:', e);
    }

    resultados.push({ scId, pruebas: pruebasCreadas, tareaId });
  }

  return resultados;
}

// Reenviar prueba rechazada — Jos 2026-10-12: en lugar de crear una v2
// nueva, el analista edita la MISMA prueba rechazada subiendo nuevo arte
// (y opcionalmente nuevo nombre/notas). La prueba vuelve a 'revision_artes'
// y se crea una nueva tarea de Revisión para los mismos reviewers.
// El historial del rechazo anterior queda intacto (ya quedó registrado
// cuando se rechazó).
// Jos 2026-12-15: agrega la nota de una corrección a las notas de la prueba
// sin pisar las anteriores (quedan como historial; el revisor las ve en la
// tarea de Revisión).
function notasConCorreccion(notasBase: string | null | undefined, nota: string | null | undefined, autor: string): string | null {
  const n = (nota || '').trim();
  if (!n) return notasBase ?? null;
  const fecha = new Date().toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City' });
  return [notasBase || '', `Corrección (${autor}, ${fecha}): ${n}`].filter(Boolean).join('\n\n');
}

export async function reenviarPruebaRechazada(input: {
  pruebaId: number;
  archivo: string;
  archivo_data?: string | null;
  enlace_externo?: string | null;
  nombre_arte?: string | null;
  formato?: string | null;
  notas?: string | null;
  // Jos 2026-12-15: nota de la corrección para Diseño. Se agrega a las notas
  // de la prueba y a la descripción/contenido de la nueva tarea de Revisión.
  nota_correccion?: string | null;
  userId: number;
  userNombre: string;
}) {
  const { pruebaId, archivo, archivo_data, enlace_externo, nombre_arte, formato, notas, nota_correccion, userId, userNombre } = input;
  // Jos 2026-12-15: ya no es obligatorio subir archivo o link. Si no viene
  // nada, se reenvía el arte actual de la prueba (p.ej. link del cliente ya
  // actualizado) y la nota le llega a Diseño.
  const cambiaArte = !!((archivo && archivo.trim()) || (enlace_externo && enlace_externo.trim()));

  const prueba = await prisma.pruebas_color.findFirst({
    where: { id: pruebaId, deleted_at: null },
  });
  if (!prueba) throw new Error('Prueba no encontrada');
  if (prueba.estatus !== 'rechazada') {
    throw new Error(`Solo se puede reenviar una prueba rechazada (estatus actual: ${prueba.estatus})`);
  }

  // Sobreescribe en sitio: archivo, nombre, notas, y vuelve a revision_artes.
  const updated = await prisma.pruebas_color.update({
    where: { id: pruebaId },
    data: {
      archivo: cambiaArte ? (archivo || '') : prueba.archivo,
      archivo_data: cambiaArte ? (archivo_data || null) : prueba.archivo_data,
      enlace_externo: cambiaArte ? (enlace_externo || null) : prueba.enlace_externo,
      nombre_arte: nombre_arte || prueba.nombre_arte,
      formato: formato !== undefined ? ((formato || '').trim() || null) : prueba.formato,
      notas: notasConCorreccion(notas != null ? notas : prueba.notas, nota_correccion, userNombre),
      estatus: 'revision_artes',
    },
  });

  // Datos del circuito para la nueva tarea de Revisión.
  const sc = await prisma.solicitudCaras.findFirst({ where: { id: prueba.sc_id } });

  try {
    const nuevaTareaId = await crearTareaRevisionArte(
      prueba.id,
      prueba.propuesta_id,
      prueba.sc_id,
      sc?.articulo || null,
      sc?.formato || null,
      sc?.ciudad || null,
      userNombre,
      userId,
      updated.archivo,
      updated.nombre_arte,
      { notaCorreccion: (nota_correccion || '').trim() || null, tipo: prueba.tipo },
    );
    // Jos 2026-11-27: enlazar al reenviar — pero SOLO si la prueba no ya
    // pertenecía a un batch (tarea_revision_id del lote original). Si sí
    // pertenecía, mantenemos el id original para que el front siga
    // agrupando v1+v2 en el mismo lote y el drawer de hermanas encuentre
    // la nueva Revisión via el pruebaColorId en contenido. Para pruebas
    // individuales (sin batch) sí seteamos el nuevo id.
    if (nuevaTareaId && !prueba.tarea_revision_id) {
      try {
        await prisma.pruebas_color.update({ where: { id: prueba.id }, data: { tarea_revision_id: nuevaTareaId } });
      } catch (e) {
        console.error('[pruebasColor.reenviar] enlazar tarea_revision_id falló:', e);
      }
    }
    // Jos 2026-12-07: multi-carpeta — si la prueba pertenece a un articulo
    // (carpeta), la carpeta sigue apuntando a la vieja tarea de Revision.
    // Apuntamos la carpeta a la nueva tarea y enriquecemos el contenido con
    // esMultiCarpeta + carpetas[] para que el modal detecte multi-carpeta.
    if (nuevaTareaId && prueba.carpeta_id) {
      try {
        await prisma.prueba_color_carpeta.update({
          where: { id: prueba.carpeta_id },
          data: { tarea_revision_id: nuevaTareaId },
        });
        const carp = await prisma.prueba_color_carpeta.findFirst({
          where: { id: prueba.carpeta_id, deleted_at: null },
          select: { id: true, nombre_articulo: true, enlace_cliente: true, enlace_interno: true },
        });
        if (carp) {
          const t = await prisma.tareas.findUnique({ where: { id: nuevaTareaId }, select: { contenido: true } });
          let contenidoObj: Record<string, unknown> = {};
          try { if (t?.contenido) contenidoObj = JSON.parse(t.contenido); } catch { /* noop */ }
          contenidoObj.esMultiCarpeta = true;
          contenidoObj.carpetas = [{
            id: carp.id,
            nombre: carp.nombre_articulo,
            enlaceCliente: carp.enlace_cliente,
            enlaceInterno: carp.enlace_interno,
          }];
          await prisma.tareas.update({ where: { id: nuevaTareaId }, data: { contenido: JSON.stringify(contenidoObj) } });
        }
      } catch (e) {
        console.error('[pruebasColor.reenviar] vincular carpeta a nueva Revision falló:', e);
      }
    }
  } catch (e) {
    console.error('[pruebasColor.reenviar] crearTareaRevisionArte falló:', e);
  }

  try {
    await logHistorial({
      tipo: 'Propuesta',
      refId: prueba.propuesta_id,
      accion: `Reenvió prueba de color v${prueba.version} para re-revisión (circuito #${prueba.sc_id})`,
      usuario: userNombre,
      usuarioId: userId,
      origen: 'pruebas_color',
      cambios: [{ campo: 'estatus', label: 'Estatus prueba color', antes: 'rechazada', despues: 'revision_artes' }],
      extras: { pruebaId: prueba.id, scId: prueba.sc_id },
    });
  } catch (e) {
    console.error('[pruebasColor.reenviar] logHistorial falló:', e);
  }

  // Jos 2026-11-27: al reenviar, cerrar la tarea 'Corrección' pendiente
  // (aviso de rechazo que el asesor venía atendiendo) — ya hay una nueva
  // Revisión de artes para Diseño que la reemplaza en el flujo.
  try {
    await cerrarTareaAsociada(prueba.id, 'Corrección', userNombre);
    // Compat: tareas viejas que aún estén como 'Prueba de Color'.
    await cerrarTareaAsociada(prueba.id, 'Prueba de Color', userNombre);
  } catch (e) {
    console.error('[pruebasColor.reenviar] cerrar tarea Corrección falló:', e);
  }

  try {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: prueba.id,
      tipo: 'Prueba de Color',
      propuestaId: prueba.propuesta_id,
      scId: prueba.sc_id,
    });
  } catch (e) {
    console.error('[pruebasColor.reenviar] emitToAll falló:', e);
  }

  return updated;
}

// Jos 2026-11-27: reenvío EN LOTE de N pruebas rechazadas del mismo batch.
// Reemplaza el arte de cada una, las vuelve a 'revision_artes' y crea
// UNA sola tarea 'Revisión de artes' agrupada con las N pruebas para que
// Diseño las revise juntas (no N tareas individuales).
export async function reenviarPruebasBatch(input: {
  pruebas: Array<{
    pruebaId: number;
    archivo: string;
    archivo_data?: string | null;
    enlace_externo?: string | null;
    nombre_arte?: string | null;
    notas?: string | null;
    // Jos 2026-12-15: nota de la corrección para Diseño (opcional, por arte).
    nota_correccion?: string | null;
  }>;
  userId: number;
  userNombre: string;
}) {
  const { pruebas: items, userId, userNombre } = input;
  if (!items || items.length === 0) throw new Error('No hay pruebas para reenviar');

  // Validar y sobreescribir cada prueba en orden.
  const pruebasActualizadas: Array<any> = [];
  for (const it of items) {
    // Jos 2026-12-15: archivo/link opcionales; sin ellos se reenvía el arte actual.
    const cambiaArte = !!((it.archivo && it.archivo.trim()) || (it.enlace_externo && it.enlace_externo.trim()));
    const prueba = await prisma.pruebas_color.findFirst({ where: { id: it.pruebaId, deleted_at: null } });
    if (!prueba) throw new Error(`Prueba #${it.pruebaId} no encontrada`);
    if (prueba.estatus !== 'rechazada') {
      throw new Error(`Solo se puede reenviar una prueba rechazada (prueba #${it.pruebaId}, estatus actual: ${prueba.estatus})`);
    }
    const updated = await prisma.pruebas_color.update({
      where: { id: it.pruebaId },
      data: {
        archivo: cambiaArte ? (it.archivo || '') : prueba.archivo,
        archivo_data: cambiaArte ? (it.archivo_data || null) : prueba.archivo_data,
        enlace_externo: cambiaArte ? (it.enlace_externo || null) : prueba.enlace_externo,
        nombre_arte: it.nombre_arte || prueba.nombre_arte,
        notas: notasConCorreccion(it.notas != null ? it.notas : prueba.notas, it.nota_correccion, userNombre),
        estatus: 'revision_artes',
      },
    });
    pruebasActualizadas.push(updated);
  }

  // Todas las pruebas deben ser del mismo propuesta_id (para crear UNA tarea).
  const propuestaId = pruebasActualizadas[0].propuesta_id;
  const scId = pruebasActualizadas[0].sc_id;

  // Crear UNA sola tarea Revisión de artes batch con las N pruebas —
  // reutiliza crearTareaRevisionArte con pruebaIdsBatch.
  let nuevaTareaId: number | null = null;
  try {
    const sc = await prisma.solicitudCaras.findFirst({ where: { id: scId } });
    const pivot = pruebasActualizadas[0];
    nuevaTareaId = await crearTareaRevisionArte(
      pivot.id,
      propuestaId,
      scId,
      sc?.articulo || null,
      sc?.formato || null,
      sc?.ciudad || null,
      userNombre,
      userId,
      pivot.archivo || '',
      pivot.nombre_arte || null,
      {
        pruebaIdsBatch: pruebasActualizadas.map(p => p.id),
        tipo: (pivot && typeof pivot.tipo === 'string') ? pivot.tipo : null,
        // Jos 2026-12-15: notas de la corrección (una por arte) para Diseño.
        notaCorreccion: items
          .filter(it => (it.nota_correccion || '').trim())
          .map(it => {
            const p = pruebasActualizadas.find(x => x.id === it.pruebaId);
            const nombre = p?.nombre_arte ? `${p.nombre_arte}: ` : '';
            return `${nombre}${(it.nota_correccion || '').trim()}`;
          })
          .join(' | ') || null,
      },
    );
    if (nuevaTareaId) {
      // Jos 2026-11-27: SOLO actualizar tarea_revision_id de pruebas que no
      // tenían una (nunca estuvieron en un batch). Para pruebas que SÍ venían
      // de un batch, mantener el id original — si lo cambiamos, v2 deja de
      // ser "hermana" de v1 en el drawer y las tareas asociadas de v1
      // (Seguimiento, Corrección) desaparecen de la vista.
      const sinBatchPrevio = pruebasActualizadas.filter(p => !p.tarea_revision_id).map(p => p.id);
      if (sinBatchPrevio.length > 0) {
        await prisma.pruebas_color.updateMany({
          where: { id: { in: sinBatchPrevio } },
          data: { tarea_revision_id: nuevaTareaId },
        });
      }
    }
  } catch (e) {
    console.error('[pruebasColor.reenviarBatch] crear tarea Revisión batch falló:', e);
  }

  // Jos 2026-12-07: multi-carpeta — las carpetas (prueba_color_carpeta)
  // seguían apuntando a la vieja tarea Revisión, así que al abrir la
  // nueva tarea el modal no detectaba multi-carpeta y mostraba los artes
  // en una lista plana sin tabs. Apuntamos las carpetas a la nueva tarea y
  // enriquecemos el contenido con esMultiCarpeta + carpetas[] para que el
  // modal AtenderRevisionBatchModal detecte el modo multi-carpeta vía
  // tarea.contenido (path primario) y vía pruebas.carpeta_id (fallback).
  if (nuevaTareaId) {
    try {
      const carpetaIdsPruebas = Array.from(new Set(
        pruebasActualizadas
          .map(p => p.carpeta_id)
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ));
      if (carpetaIdsPruebas.length > 0) {
        await prisma.prueba_color_carpeta.updateMany({
          where: { id: { in: carpetaIdsPruebas }, deleted_at: null },
          data: { tarea_revision_id: nuevaTareaId },
        });
        const carpetasInfo = await prisma.prueba_color_carpeta.findMany({
          where: { id: { in: carpetaIdsPruebas }, deleted_at: null },
          select: { id: true, nombre_articulo: true, enlace_cliente: true, enlace_interno: true },
        });
        const prev = await prisma.tareas.findUnique({
          where: { id: nuevaTareaId },
          select: { contenido: true },
        });
        let contenidoObj: Record<string, unknown> = {};
        try { if (prev?.contenido) contenidoObj = JSON.parse(prev.contenido); } catch { /* noop */ }
        contenidoObj.esMultiCarpeta = true;
        contenidoObj.carpetas = carpetasInfo.map(c => ({
          id: c.id,
          nombre: c.nombre_articulo,
          enlaceCliente: c.enlace_cliente,
          enlaceInterno: c.enlace_interno,
        }));
        await prisma.tareas.update({
          where: { id: nuevaTareaId },
          data: { contenido: JSON.stringify(contenidoObj) },
        });
      }
    } catch (e) {
      console.error('[pruebasColor.reenviarBatch] vincular carpetas a nueva Revisión falló:', e);
    }
  }

  // Cerrar la tarea Corrección batch que estaban atendiendo (busca por
  // pruebaColorIds del contenido que coincida con las ids reenviadas).
  try {
    const tareasCorreccion = await prisma.tareas.findMany({
      where: {
        tipo: { in: ['Corrección', 'Prueba de Color'] },
        estatus: { in: ['Pendiente', 'En proceso', 'En Proceso'] },
      },
      select: { id: true, contenido: true },
    });
    const idsAtender = new Set(pruebasActualizadas.map(p => p.id));
    const cerrar = tareasCorreccion.filter(t => {
      if (!t.contenido) return false;
      try {
        const c = JSON.parse(t.contenido);
        if (Array.isArray(c.pruebaColorIds)) {
          return (c.pruebaColorIds as unknown[]).every(v => idsAtender.has(Number(v)));
        }
        return idsAtender.has(Number(c.pruebaColorId));
      } catch { return false; }
    });
    if (cerrar.length > 0) {
      const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
      await prisma.tareas.updateMany({
        where: { id: { in: cerrar.map(t => t.id) } },
        // Jos 2026-11-30: unificar estatus terminal de tareas de revisión
        // de artes (Gestor + PC + RA) a 'Atendido' — antes esta línea cerraba
        // Corrección batch con 'Finalizada' mientras Gestor usaba 'Atendido'.
        data: { estatus: 'Atendido', fecha_fin: now },
      });
    }
  } catch (e) {
    console.error('[pruebasColor.reenviarBatch] cerrar tareas Corrección falló:', e);
  }

  // Log historial + socket.
  try {
    await logHistorial({
      tipo: 'Propuesta',
      refId: propuestaId,
      accion: `Reenvió ${pruebasActualizadas.length} artes de prueba de color en lote para re-revisión`,
      usuario: userNombre,
      usuarioId: userId,
      origen: 'pruebas_color',
      cambios: pruebasActualizadas.map(p => ({ campo: 'estatus', label: `Prueba v${p.version}`, antes: 'rechazada', despues: 'revision_artes' })),
      extras: { pruebaIds: pruebasActualizadas.map(p => p.id), scId, tareaId: nuevaTareaId },
    });
  } catch (e) {
    console.error('[pruebasColor.reenviarBatch] logHistorial falló:', e);
  }

  try {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tipo: 'Revisión de artes',
      propuestaId,
      scId,
      tareaId: nuevaTareaId,
    });
    // Jos 2026-11-27: emitir también TAREA_CREADA (nueva Revisión batch) y
    // TAREA_ACTUALIZADA (Corrección cerrada) para que el modal real-time
    // (useSocketPruebasColor) refresque todo el drawer en vivo.
    if (nuevaTareaId) {
      emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: nuevaTareaId, tipo: 'Revisión de artes', propuestaId });
    }
    emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tipo: 'Corrección', propuestaId });
    for (const p of pruebasActualizadas) {
      emitToAll(SOCKET_EVENTS.ARTE_SUBIDO, { pruebaColorId: p.id, propuestaId, scId });
    }
  } catch (e) {
    console.error('[pruebasColor.reenviarBatch] emitToAll falló:', e);
  }

  return { pruebas: pruebasActualizadas, tareaId: nuevaTareaId };
}

async function resolverCampaniaIdDePropuesta(propuestaId: number): Promise<number | null> {
  const cot = await prisma.cotizacion.findFirst({
    where: { id_propuesta: propuestaId },
    select: { id: true },
  });
  if (!cot) return null;
  const cm = await prisma.campania.findFirst({
    where: { cotizacion_id: cot.id },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  return cm?.id ?? null;
}

// Al crear una prueba de color se dispara una tarea de tipo "Revisión de
// artes" al equipo de Diseño para que primero validen el arte cargado.
// Feedback Jos 2026-09-25: la prueba de color arranca con revisión del
// arte, y solo cuando se aprueba se genera la tarea de Seguimiento para
// el analista que la solicitó.
// Jos 2026-11-30 / 2026-12-03: en la info del artículo debe salir la PLAZA
// (campo del inventario, ej. "CIUDAD DE MÉXICO"), no el listado de ciudades
// de solicitudCaras. La tabla no tiene columna plaza: se resuelve igual que
// en campañas — plaza del inventario ya reservado y, si el circuito aún no
// tiene reservas (propuesta), la plaza del inventario cuyo municipio coincide
// con la primera ciudad del circuito. Si nada resuelve, cae a `ciudad`.
async function resolverPlazaCircuito(scId: number, ciudadFallback: string | null): Promise<string | null> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ plaza: string | null }[]>(
      `SELECT COALESCE(
         (SELECT MIN(inv.plaza) FROM reservas rsv
            INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
            INNER JOIN inventarios inv ON inv.id = epIn.inventario_id
          WHERE rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
            AND inv.plaza IS NOT NULL AND inv.plaza != ''),
         (SELECT inv_pl.plaza FROM inventarios inv_pl
          WHERE inv_pl.municipio = SUBSTRING_INDEX(sc.ciudad, ',', 1)
            AND inv_pl.plaza IS NOT NULL AND inv_pl.plaza != '' LIMIT 1)
       ) AS plaza
       FROM solicitudCaras sc WHERE sc.id = ?`,
      scId,
    );
    const plaza = (rows[0]?.plaza || '').trim();
    return plaza || ciudadFallback;
  } catch (e) {
    console.warn('[pruebasColor] resolverPlazaCircuito falló, se usa ciudad:', e);
    return ciudadFallback;
  }
}

// Feedback Jos 2026-10-02: mientras la prueba vive en propuesta las tareas
// NO deben aparecer en el gestor de artes de la campaña (que aún no
// existe); se consumen desde la ventana de prueba de color via los
// endpoints de aprobar/rechazar/finalizar que leen la tarea por
// contenido.pruebaColorId. Por eso `campania_id` queda null al crear y
// solo se sincroniza cuando la propuesta avanza (ver sincronizarTareasConCampania).
// Jos 2026-11-24: soporta N artes por tarea (batch). Si llega 1 arte, el
// contenido usa `pruebaColorId` singular (compat flujo individual). Si
// llegan N, usa `pruebaColorIds` array + `pruebaColorId = ids[0]` (compat
// con queries existentes que solo esperan singular). Se devuelve el id
// de la tarea creada para que el caller pueda devolverlo al front.
// Jos 2026-12-17 (Asana 1216760439486661): en el listado de tareas el título
// de la Revisión debe decir solo "Revisión anticipada" / "Prueba de color" +
// cliente + nombre de campaña (antes "Revisión de N artes - Propuesta #id";
// el #propuesta ya sale aparte en el renglón). Cliente con el mismo COALESCE
// que usa el listado de tareas (T2_U_Marca > T0_U_Cliente > razón social).
async function tituloTareaRevision(tipo: string | null | undefined, propuestaId: number): Promise<string> {
  const etiqueta = tipo === 'revision_anticipada' ? 'Revisión anticipada' : 'Prueba de color';
  try {
    const rows = await prisma.$queryRaw<{ cliente_nombre: string | null; nombre_campania: string | null }[]>`
      SELECT
        COALESCE(
          NULLIF(NULLIF(cl.T2_U_Marca, ''), 'Marca'),
          NULLIF(NULLIF(cl.T0_U_Cliente, ''), 'Cliente'),
          NULLIF(s.razon_social, '')
        ) AS cliente_nombre,
        (SELECT ct.nombre_campania FROM cotizacion ct WHERE ct.id_propuesta = s.id ORDER BY ct.id DESC LIMIT 1) AS nombre_campania
      FROM solicitud s
      LEFT JOIN cliente cl ON cl.CUIC = CAST(s.cuic AS UNSIGNED)
      WHERE s.id = ${propuestaId}
      LIMIT 1`;
    const r = rows[0];
    const partes = [etiqueta, (r?.cliente_nombre || '').trim(), (r?.nombre_campania || '').trim()].filter(Boolean);
    return partes.length > 1 ? partes.join(' - ') : `${etiqueta} - Propuesta #${propuestaId}`;
  } catch (e) {
    console.error('[pruebasColor] tituloTareaRevision falló:', e);
    return `${etiqueta} - Propuesta #${propuestaId}`;
  }
}

async function crearTareaRevisionArte(
  pruebaId: number,
  propuestaId: number,
  scId: number,
  articulo: string | null,
  formato: string | null,
  ciudad: string | null,
  solicitanteNombre: string,
  solicitanteId: number,
  arteUrl: string,
  nombreArte: string | null,
  extras?: { pruebaIdsBatch?: number[]; notaCorreccion?: string | null; tipo?: string | null },
): Promise<number | null> {
  const usuariosDiseno = await prisma.usuario.findMany({
    where: {
      deleted_at: null,
      OR: [
        { user_role: 'Coordinador de Diseño' },
        { user_role: 'Coordinador de Diseno' },
        { user_role: 'Diseñador' },
        { user_role: 'Diseñadores' },
      ],
    },
    select: { id: true, nombre: true, user_role: true },
  });
  if (usuariosDiseno.length === 0) {
    console.warn('[pruebasColor] Sin usuarios de Diseño configurados — solo se guarda la prueba.');
    return null;
  }

  // Jos 2026-12-17 (Asana 1216760439486661): el responsable ya no es el
  // Coordinador de Diseño sino quien solicitó (sale como "Creador" en el
  // listado); Diseño queda solo en asignado. Antes salía dos veces la misma
  // persona en el renglón de la tarea.

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now); fechaFin.setDate(fechaFin.getDate() + 3);

  const plaza = await resolverPlazaCircuito(scId, ciudad);
  const detalleCircuito = [articulo, formato, plaza].filter(Boolean).join(' · ') || `#${scId}`;

  const nombreArteSafe = nombreArte || 'sin nombre';
  const pruebaIdsBatch = extras?.pruebaIdsBatch && extras.pruebaIdsBatch.length > 1
    ? extras.pruebaIdsBatch
    : null;
  const esBatch = !!pruebaIdsBatch;
  const nTotal = pruebaIdsBatch ? pruebaIdsBatch.length : 1;

  const descripcionBase = esBatch
    ? [
        `${solicitanteNombre} solicitó una revisión de artes para el circuito #${scId} (${detalleCircuito}).`,
        `${nTotal} artes para revisar.`,
        `Revisa cada arte individualmente — aprueba o rechaza los que correspondan antes de cerrar la tarea.`,
      ].filter(Boolean).join(' ')
    : [
        `${solicitanteNombre} solicitó una prueba de color para el circuito #${scId} (${detalleCircuito}).`,
        `Arte: ${nombreArteSafe}.`,
        arteUrl ? `URL del arte: ${arteUrl}.` : null,
        `Revisar el arte y aprobar o rechazar antes de enviar al proveedor.`,
      ].filter(Boolean).join(' ');
  // Jos 2026-12-15: nota que escribió el asesor al reenviar desde Corrección.
  const notaCorreccion = (extras?.notaCorreccion || '').trim() || null;
  const descripcion = notaCorreccion ? `${descripcionBase} Nota de la corrección: ${notaCorreccion}` : descripcionBase;
  const titulo = await tituloTareaRevision(extras?.tipo, propuestaId);

  const contenidoJson = {
    // pruebaColorId singular = primer id del batch (o el único cuando N=1).
    // Compat con queries existentes que solo esperan singular.
    pruebaColorId: pruebaId,
    // Solo cuando N>1 incluimos el array. El resolver detecta array y exige
    // el id especifico a resolver via `pruebaIdObjetivo`.
    ...(pruebaIdsBatch ? { pruebaColorIds: pruebaIdsBatch } : {}),
    scId,
    propuestaId,
    solicitanteId,
    arte: arteUrl || null,
    nombreArte: nombreArte || null,
    ...(notaCorreccion ? { notaCorreccion } : {}),
    origen: 'prueba_color_revision',
  };

  const tarea = await prisma.tareas.create({
    data: {
      tipo: 'Revisión de artes',
      titulo,
      descripcion,
      estatus: 'Pendiente',
      id_responsable: solicitanteId,
      responsable: solicitanteNombre,
      id_solicitud: '',
      id_propuesta: String(propuestaId),
      // Feedback Jos 2026-10-02: mientras es propuesta la tarea no se
      // vincula a la campaña aunque exista. Se sincronizará vía hook
      // cuando la propuesta avance a campaña definitiva.
      campania_id: null,
      // Archivo del arte queda accesible desde la tarea para que el
      // revisor pueda abrirlo directo sin volver al modal.
      archivo: arteUrl || null,
      id_asignado: usuariosDiseno.map(u => u.id).join(','),
      asignado: usuariosDiseno.map(u => u.nombre).join(', '),
      contenido: JSON.stringify(contenidoJson),
      fecha_inicio: now,
      fecha_fin: fechaFin,
    },
  });
  // Jos 2026-12-17 (Asana 1216760439486661): correo a Diseño por la Revisión.
  // El solicitante es responsable solo para el listado: el correo va a Diseño.
  void enviarCorreoTareaAsignada(tarea.id, { excluirUsuarioId: solicitanteId }).catch(e => console.error('[pruebasColor] correo Revisión falló:', e));
  return tarea.id;
}

interface ActualizarEstatusInput {
  pruebaId: number;
  nuevoEstatus: EstatusPruebaColor;
  userId: number;
  userNombre: string;
  // Jos 2026-11-27: cuando la prueba pertenece a un batch de Revisión con
  // artes aún pendientes, diferimos los side-effects (crear Seguimiento,
  // vincular biblioteca, notificar, emit) hasta que TODAS las pruebas del
  // batch estén resueltas. Se dispara `aplicarHooksEstatus` por cada una al
  // cerrar la tarea batch.
  diferirHooks?: boolean;
  // Comentario opcional (ej. motivo de rechazo capturado desde el modal).
  // Se concatena a la accion del historial para que quede trazabilidad.
  comentario?: string;
  // Jos 2026-10-12: al rechazar se pueden adjuntar archivo/link para dar
  // mas contexto al creador en la notificacion.
  archivo_adjunto?: string | null;
  enlace_adjunto?: string | null;
}

// Jos 2026-12-30: estatus en los que una Revisión todavía se puede resolver.
// Incluye 'Aprobada' porque así quedaban por error las revisiones al aprobar
// la propuesta y Diseño todavía tiene que poder atender sus artes.
const ESTATUS_REVISION_ABIERTA = ['Pendiente', 'En proceso', 'En Proceso', 'Activo', 'Aprobada'];

// Historial del cambio de estatus de una prueba (mismo texto que
// actualizarEstatusPruebaColor).
async function registrarHistorialEstatusPrueba(
  prueba: { id: number; version: number; sc_id: number; propuesta_id: number },
  antes: string,
  nuevoEstatus: string,
  userId: number,
  userNombre: string,
  comentario?: string,
) {
  const comentarioTrim = (comentario || '').trim();
  const accionHistorial = comentarioTrim
    ? `Prueba de color v${prueba.version} → '${nuevoEstatus}' (circuito #${prueba.sc_id}) — Motivo: ${comentarioTrim}`
    : `Prueba de color v${prueba.version} → '${nuevoEstatus}' (circuito #${prueba.sc_id})`;
  await logHistorial({
    tipo: 'Propuesta',
    refId: prueba.propuesta_id,
    accion: accionHistorial,
    usuario: userNombre,
    usuarioId: userId,
    origen: 'pruebas_color',
    cambios: [{ campo: 'estatus', label: 'Estatus prueba color', antes, despues: nuevoEstatus }],
    extras: { pruebaId: prueba.id, scId: prueba.sc_id, ...(comentarioTrim ? { comentario: comentarioTrim } : {}) },
  });
}

// Jos 2026-12-30 (tickets Diseño): transición de una prueba DENTRO de una
// transacción, con la fila bloqueada. Si la prueba ya está en el estatus
// pedido (reintento después de un error) no falla: devuelve cambio=false para
// que solo se registre en la tarea la resolución que faltaba.
async function transicionarPruebaTx(
  tx: Prisma.TransactionClient,
  pruebaId: number,
  nuevoEstatus: EstatusPruebaColor,
  extra: { archivo?: string; referencia?: string },
) {
  const filas = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM pruebas_color WHERE id = ${pruebaId} AND deleted_at IS NULL FOR UPDATE`;
  if (filas.length === 0) throw new Error('Prueba no encontrada');
  const prueba = await tx.pruebas_color.findUnique({ where: { id: pruebaId } });
  if (!prueba) throw new Error('Prueba no encontrada');
  const antes = prueba.estatus as EstatusPruebaColor;
  const data: Prisma.pruebas_colorUpdateInput = {};
  if (extra.archivo) data.archivo = extra.archivo;
  if (extra.referencia) data.referencia = extra.referencia;
  let cambio = false;
  if (antes !== nuevoEstatus) {
    const permitidas = TRANSICIONES[antes] || [];
    if (!permitidas.includes(nuevoEstatus)) {
      throw new Error(`Este arte ya está como '${antes}' y no se puede pasar a '${nuevoEstatus}'. Recarga la tarea para ver su estado actual.`);
    }
    data.estatus = nuevoEstatus;
    cambio = true;
  }
  const actualizada = Object.keys(data).length > 0
    ? await tx.pruebas_color.update({ where: { id: pruebaId }, data })
    : prueba;
  return { prueba: actualizada, antes, cambio };
}

export async function actualizarEstatusPruebaColor(input: ActualizarEstatusInput) {
  const { pruebaId, nuevoEstatus, userId, userNombre, comentario, archivo_adjunto, enlace_adjunto } = input;
  if (!ESTATUS_VALIDOS.includes(nuevoEstatus)) {
    throw new Error(`estatus invalido: ${nuevoEstatus}`);
  }
  const prueba = await prisma.pruebas_color.findFirst({
    where: { id: pruebaId, deleted_at: null },
  });
  if (!prueba) throw new Error('Prueba no encontrada');

  const actual = prueba.estatus as EstatusPruebaColor;
  const permitidas = TRANSICIONES[actual] || [];
  if (!permitidas.includes(nuevoEstatus)) {
    throw new Error(`No se puede pasar de '${actual}' a '${nuevoEstatus}'`);
  }

  const upd = await prisma.pruebas_color.update({
    where: { id: pruebaId },
    data: { estatus: nuevoEstatus },
  });

  const comentarioTrim = (comentario || '').trim();
  const accionHistorial = comentarioTrim
    ? `Prueba de color v${prueba.version} → '${nuevoEstatus}' (circuito #${prueba.sc_id}) — Motivo: ${comentarioTrim}`
    : `Prueba de color v${prueba.version} → '${nuevoEstatus}' (circuito #${prueba.sc_id})`;

  await logHistorial({
    tipo: 'Propuesta',
    refId: prueba.propuesta_id,
    accion: accionHistorial,
    usuario: userNombre,
    usuarioId: userId,
    origen: 'pruebas_color',
    cambios: [{ campo: 'estatus', label: 'Estatus prueba color', antes: actual, despues: nuevoEstatus }],
    extras: { pruebaId, scId: prueba.sc_id, ...(comentarioTrim ? { comentario: comentarioTrim } : {}) },
  });

  // Jos 2026-11-27: side-effects (crear Seguimiento, cerrar tareas, vincular
  // biblioteca, notificar creador, emit socket) se extraen a una función
  // reutilizable. En resoluciones de batch los diferimos hasta que TODAS las
  // pruebas del batch estén resueltas, para no generar la tarea Seguimiento
  // de una prueba cuando otras del mismo batch siguen pendientes.
  if (!input.diferirHooks) {
    await aplicarHooksEstatus(prueba, nuevoEstatus, {
      userId,
      userNombre,
      comentario: comentarioTrim,
      archivo_adjunto,
      enlace_adjunto,
    });
  }

  return upd;
}

// Jos 2026-11-27: dispara los side-effects asociados a un cambio de estatus
// de prueba (crear Seguimiento, cerrar Revisión, vincular biblioteca RA,
// notificar creador, emit socket). Se llama al final de
// `actualizarEstatusPruebaColor` y, para batches, se difiere hasta cerrar la
// tarea de Revisión agrupada para que no haya artefactos a medias.
export async function aplicarHooksEstatus(
  prueba: {
    id: number;
    tipo: string | null;
    propuesta_id: number;
    sc_id: number;
    campania_id: number | null;
    archivo: string;
    enlace_externo: string | null;
    nombre_arte: string | null;
    version: number;
    created_by: number;
    created_by_nombre: string;
  },
  nuevoEstatus: EstatusPruebaColor,
  input: {
    userId: number;
    userNombre: string;
    comentario?: string;
    archivo_adjunto?: string | null;
    enlace_adjunto?: string | null;
    // Jos 2026-12-30 (Asana 1216760439486661): referencia que Diseño adjunta al
    // aprobar/rechazar (no reemplaza el arte).
    referencia_adjunto?: string | null;
    // Jos 2026-11-27: en batch, las tareas Seguimiento (aprobadas) y
    // Prueba de Color aviso (rechazadas) NO se crean 1-a-1 por prueba —
    // resolverEnBatch las crea AGRUPADAS por estatus al final para evitar
    // ruido (N artes aprobados → 1 Seguimiento con los N, no N tareas).
    skipTareasAgregadas?: boolean;
  },
) {
  const { userId, userNombre, comentario, archivo_adjunto, enlace_adjunto, referencia_adjunto, skipTareasAgregadas } = input;
  const comentarioTrim = (comentario || '').trim();
  const pruebaId = prueba.id;

  // Hook 1: al aprobar el arte se cierra la tarea Revisión y se abre la
  // tarea Seguimiento para el analista/creador (Feedback Jos 2026-09-25).
  if (nuevoEstatus === 'arte_aprobado') {
    try {
      await cerrarTareaAsociada(pruebaId, 'Revisión de artes', userNombre);
      if (!skipTareasAgregadas) {
        await crearTareaSeguimiento(prueba, userNombre, {
          comentario: comentarioTrim,
          archivo_adjunto,
          enlace_adjunto,
          referencia: referencia_adjunto,
        });
      }
      // Jos 2026-11-12: cerrar notificaciones Pendientes asociadas a esta
      // prueba — ya hay Seguimiento que las reemplaza. Cubre 'Prueba de Color'
      // (aviso informativo) y 'Corrección' (aviso de rechazo renombrado).
      await cerrarTareaAsociada(pruebaId, 'Prueba de Color', userNombre);
      await cerrarTareaAsociada(pruebaId, 'Corrección', userNombre);
    } catch (e) {
      console.error('[pruebasColor.aplicarHooks] arte_aprobado falló:', e);
    }
    if (prueba.tipo === 'revision_anticipada' && prueba.campania_id) {
      try {
        await vincularArteAprobadoABibliotecaCampania(prueba as any);
      } catch (e) {
        console.error('[pruebasColor.aplicarHooks] vincular RA (arte_aprobado) falló:', e);
      }
    }
  }

  if (nuevoEstatus === 'aprobada') {
    try {
      await cerrarTareaAsociada(pruebaId, 'Seguimiento Prueba de color', userNombre);
    } catch (e) {
      console.error('[pruebasColor.aplicarHooks] aprobada falló:', e);
    }
    if (prueba.tipo === 'revision_anticipada' && prueba.campania_id) {
      try {
        await vincularArteAprobadoABibliotecaCampania(prueba as any);
      } catch (e) {
        console.error('[pruebasColor.aplicarHooks] vincular RA (aprobada) falló:', e);
      }
    }
  }

  if (nuevoEstatus === 'rechazada') {
    try {
      await cerrarTareaAsociada(pruebaId, 'Revisión de artes', userNombre);
      await cerrarTareaAsociada(pruebaId, 'Seguimiento Prueba de color', userNombre);
    } catch (e) {
      console.error('[pruebasColor.aplicarHooks] rechazada falló:', e);
    }
  }

  if (!skipTareasAgregadas) {
    await notificarActualizacionEstatus({
      prueba,
      nuevoEstatus,
      actor: userNombre,
      actorId: userId,
      comentario: comentarioTrim,
      archivo_adjunto,
      enlace_adjunto,
      referencia_adjunto,
    });
  }

  emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
    tareaId: pruebaId,
    tipo: 'Prueba de Color',
    estatus: nuevoEstatus,
  });
}

// Notifica al creador de la prueba (el asesor / diseñador que la solicito)
// cada vez que su estatus cambia. Si quien esta cambiando el estatus es el
// mismo creador (raro pero posible), no se auto-notifica.
async function notificarActualizacionEstatus(input: {
  prueba: { id: number; propuesta_id: number; sc_id: number; version: number; created_by: number; created_by_nombre: string };
  nuevoEstatus: EstatusPruebaColor;
  actor: string;
  actorId: number;
  // Motivo capturado al rechazar (opcional). Se incluye en la descripcion
  // de la tarea del creador y en el contenido JSON para que el frontend
  // pueda renderizar un flujo de 'subir nueva version' con el contexto.
  comentario?: string;
  // Jos 2026-10-12: adjuntos opcionales del rechazo (archivo/link).
  archivo_adjunto?: string | null;
  enlace_adjunto?: string | null;
  // Jos 2026-12-30: referencia adjunta por Diseño (no reemplaza el arte).
  referencia_adjunto?: string | null;
}) {
  const { prueba, nuevoEstatus, actor, actorId, comentario, archivo_adjunto, enlace_adjunto, referencia_adjunto } = input;
  // Jos 2026-11-27: en rechazos siempre se crea la tarea de aviso al creador
  // (aunque el revisor sea el mismo que la creó — p.ej. al probar), para que
  // quede en Mis Tareas la acción "subir nueva versión". En otros estatus se
  // mantiene el skip para no auto-notificar al creador.
  if (prueba.created_by === actorId && nuevoEstatus !== 'rechazada') return;

  // Jos 2026-11-12: al pasar a 'arte_aprobado' el hook ya crea la tarea
  // Seguimiento (es la que el creador debe atender). La notificación
  // 'Prueba de Color' tipo "arte aprobado" queda redundante y se veía
  // colgada en Mis Tareas (feedback Akary). Se omite para evitar duplicados.
  // Jos 2026-11-27: lo mismo al llegar a 'aprobada' — es el estado FINAL,
  // llega cuando el asesor finaliza el Seguimiento; no tiene sentido crear
  // otra notif "Prueba de Color aprobada" Pendiente (quedaba colgada).
  if (nuevoEstatus === 'arte_aprobado' || nuevoEstatus === 'aprobada') return;

  const labelEstatus: Record<EstatusPruebaColor, string> = {
    solicitada: 'en revisión de arte',
    revision_artes: 'en revisión de arte',
    arte_aprobado: 'con arte aprobado',
    enviada_proveedor: 'enviada al proveedor',
    aprobada: 'aprobada',
    rechazada: 'rechazada',
  };
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now); fechaFin.setDate(fechaFin.getDate() + 7);

  const motivoTrim = (comentario || '').trim();
  const esRechazo = nuevoEstatus === 'rechazada';
  const descripcionBase = `${actor} marcó la prueba de color v${prueba.version} del circuito #${prueba.sc_id} como ${labelEstatus[nuevoEstatus]}.`;
  const descripcion = esRechazo && motivoTrim
    ? `${descripcionBase}\nMotivo: ${motivoTrim}\nAbre la tarea para subir una nueva versión del arte.`
    : esRechazo
      ? `${descripcionBase}\nAbre la tarea para subir una nueva versión del arte.`
      : descripcionBase;

  // Jos 2026-11-27: la tarea de RECHAZO debe ser tipo 'Corrección' (el que
  // ya se usaba antes en el gestor de artes) — "Prueba de Color" confunde
  // porque sugiere crear una prueba, no corregir el arte. Los estatus
  // informativos (no rechazo) siguen usando 'Prueba de Color'.
  const tipoTarea = esRechazo ? 'Corrección' : 'Prueba de Color';
  // Jos 2026-12-15: si el arte pertenece a una carpeta (modelo de carpetas),
  // la tarea lleva carpetaId/carpetaNombre/enlaceCliente/enlaceInterno
  // (formato singular que ya entiende el front) para que la Corrección de
  // UN arte muestre los enlaces del artículo igual que las tareas en lote.
  let carpetaInfo: { carpetaId: number; carpetaNombre: string; enlaceCliente: string | null; enlaceInterno: string | null } | null = null;
  try {
    const fila = await prisma.pruebas_color.findUnique({ where: { id: prueba.id }, select: { carpeta_id: true } });
    if (fila?.carpeta_id) {
      const carp = await prisma.prueba_color_carpeta.findFirst({
        where: { id: fila.carpeta_id, deleted_at: null },
        select: { id: true, nombre_articulo: true, enlace_cliente: true, enlace_interno: true },
      });
      if (carp) carpetaInfo = { carpetaId: carp.id, carpetaNombre: carp.nombre_articulo, enlaceCliente: carp.enlace_cliente, enlaceInterno: carp.enlace_interno };
    }
  } catch (e) {
    console.error('[pruebasColor.notificarActualizacionEstatus] carpeta de la prueba falló:', e);
  }
  const tareaEstatus = await prisma.tareas.create({
    data: {
      tipo: tipoTarea,
      titulo: esRechazo
        ? `Corrección de arte - Propuesta #${prueba.propuesta_id} (subir nueva versión)`
        : `Prueba de color ${labelEstatus[nuevoEstatus]} - Propuesta #${prueba.propuesta_id}`,
      descripcion,
      estatus: 'Pendiente',
      id_responsable: prueba.created_by,
      responsable: prueba.created_by_nombre,
      id_solicitud: '',
      id_propuesta: String(prueba.propuesta_id),
      id_asignado: String(prueba.created_by),
      asignado: prueba.created_by_nombre,
      contenido: JSON.stringify({
        pruebaColorId: prueba.id,
        scId: prueba.sc_id,
        propuestaId: prueba.propuesta_id,
        version: prueba.version,
        estatus: nuevoEstatus,
        // Flags para el drawer de notificaciones (front)
        origen: esRechazo ? 'prueba_color_rechazo' : 'prueba_color_estatus',
        requiereNuevaVersion: esRechazo,
        ...(carpetaInfo || {}),
        ...(motivoTrim ? { motivoRechazo: motivoTrim } : {}),
        // Adjuntos opcionales del rechazo (archivo/link). Si existen, el
        // drawer del creador los muestra junto al motivo.
        ...(archivo_adjunto ? { archivoAdjunto: archivo_adjunto } : {}),
        ...(enlace_adjunto ? { enlaceAdjunto: enlace_adjunto } : {}),
        ...(referencia_adjunto ? { referenciaAdjunta: referencia_adjunto } : {}),
      }),
      fecha_inicio: now,
      fecha_fin: fechaFin,
    },
  });
  // Jos 2026-12-17 (Asana 1216760439486661): correo de la Corrección al analista.
  if (esRechazo) {
    void enviarCorreoTareaAsignada(tareaEstatus.id).catch(e => console.error('[pruebasColor] correo Corrección falló:', e));
  }
}

export interface ListarFiltro {
  propuesta_id?: number;
  campania_id?: number;
  sc_id?: number;
  // Jos 2026-10-23: opcional. Si no viene, devuelve ambos tipos; el modal
  // filtra en front por pestana activa. Mantener opcional evita tener que
  // tocar los callers que ya consumen /pruebas-color.
  tipo?: TipoPrueba;
}

export async function listarPruebasColor(filtro: ListarFiltro) {
  return prisma.pruebas_color.findMany({
    where: {
      deleted_at: null,
      ...(filtro.propuesta_id ? { propuesta_id: filtro.propuesta_id } : {}),
      ...(filtro.campania_id ? { campania_id: filtro.campania_id } : {}),
      ...(filtro.sc_id ? { sc_id: filtro.sc_id } : {}),
      ...(filtro.tipo ? { tipo: filtro.tipo } : {}),
    },
    orderBy: [{ sc_id: 'asc' }, { version: 'desc' }],
  });
}

export async function eliminarPruebaColor(pruebaId: number, userId: number, userNombre: string) {
  const prueba = await prisma.pruebas_color.findFirst({
    where: { id: pruebaId, deleted_at: null },
  });
  if (!prueba) throw new Error('Prueba no encontrada');

  await prisma.pruebas_color.update({
    where: { id: pruebaId },
    data: { deleted_at: new Date() },
  });

  // Jos 2026-11-12: al borrar una prueba de color, cerrar también todas las
  // tareas asociadas (Revisión / Seguimiento / Impresión / Recepción /
  // notificación "Prueba de Color") de ESA versión específica para que no
  // queden huérfanas en Mis Tareas (feedback Akary). Cada cerrarTareaAsociada
  // filtra por pruebaColorId en contenido, así que no toca tareas de otras
  // versiones de la misma propuesta/circuito.
  for (const tipoTarea of ['Revisión de artes', 'Seguimiento Prueba de color', 'Impresión', 'Recepción', 'Prueba de Color', 'Corrección']) {
    try {
      await cerrarTareaAsociada(pruebaId, tipoTarea, userNombre);
    } catch (e) {
      console.error(`[pruebasColor.eliminar] cerrar tareas tipo '${tipoTarea}' falló:`, e);
    }
  }

  await logHistorial({
    tipo: 'Propuesta',
    refId: prueba.propuesta_id,
    accion: `Eliminó prueba de color v${prueba.version} (circuito #${prueba.sc_id})`,
    usuario: userNombre,
    usuarioId: userId,
    origen: 'pruebas_color',
    extras: { pruebaId },
  });
}

/**
 * Hook: al aprobar propuesta y crear campaña, ligar todas las pruebas de
 * color pendientes de esa propuesta al campania_id nuevo. Idempotente.
 * Feedback Jos 2026-10-02: también se sincronizan las tareas asociadas
 * (Revisión de artes y Seguimiento Prueba de color) actualizando su
 * campania_id para que empiecen a verse en el gestor de artes de la
 * campaña (sin dejar de ser visibles desde la ventana de prueba de color).
 */
export async function vincularPruebasConCampania(propuestaId: number, campaniaId: number): Promise<number> {
  const r = await prisma.pruebas_color.updateMany({
    where: { propuesta_id: propuestaId, campania_id: null, deleted_at: null },
    data: { campania_id: campaniaId },
  });
  if (r.count > 0) {
    console.log(`[pruebasColor.vincularConCampania] Propuesta #${propuestaId} → Campaña #${campaniaId}: ${r.count} prueba(s) vinculadas`);
  }

  // Sincronizar tareas asociadas: filtrar por id_propuesta + tipo relevante +
  // sin campania_id, y actualizar en bloque. La relación semántica real está
  // en contenido.pruebaColorId, pero id_propuesta + tipo basta para delimitar
  // el conjunto correcto sin tener que parsear JSON de cada fila.
  try {
    const sync = await prisma.tareas.updateMany({
      where: {
        id_propuesta: String(propuestaId),
        tipo: { in: ['Revisión de artes', 'Seguimiento Prueba de color'] },
        campania_id: null,
      },
      data: { campania_id: campaniaId },
    });
    if (sync.count > 0) {
      console.log(`[pruebasColor.vincularConCampania] ${sync.count} tarea(s) de prueba de color sincronizadas con campaña #${campaniaId}`);
    }
  } catch (e) {
    console.error('[pruebasColor.vincularConCampania] fallo sincronizando tareas:', e);
  }

  return r.count;
}

// Crea la tarea "Seguimiento Prueba de color" para el analista/creador de
// la prueba una vez que Diseño aprobó el arte. Incluye arte aprobado,
// nombre, circuito, formato y detalles como pidió Jos 2026-09-25.
async function crearTareaSeguimiento(
  prueba: { id: number; propuesta_id: number; sc_id: number; version: number; created_by: number; created_by_nombre: string; archivo: string; nombre_arte: string | null; tipo?: string | null },
  actorNombre: string,
  // Jos 2026-10-29: motivo + archivo + enlace de la aprobacion RA (si vienen)
  // para que el analista los vea en la tarea Seguimiento.
  aprobacion?: { comentario?: string; archivo_adjunto?: string | null; enlace_adjunto?: string | null; referencia?: string | null },
) {
  const sc = await prisma.solicitudCaras.findFirst({
    where: { id: prueba.sc_id },
    select: { articulo: true, formato: true, ciudad: true, estados: true },
  });
  const plazaSeguimiento = sc ? await resolverPlazaCircuito(prueba.sc_id, sc.ciudad || sc.estados) : null;
  const detalleCircuito = sc
    ? [sc.articulo, sc.formato, plazaSeguimiento].filter(Boolean).join(' · ')
    : `#${prueba.sc_id}`;

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now); fechaFin.setDate(fechaFin.getDate() + 5);

  const motivoAprobacion = (aprobacion?.comentario || '').trim();
  const descripcion = [
    `${actorNombre} aprobó el arte de la prueba de color v${prueba.version}.`,
    `Arte: ${prueba.nombre_arte || 'sin nombre'} (${prueba.archivo}).`,
    `Circuito #${prueba.sc_id} — ${detalleCircuito}.`,
    motivoAprobacion ? `Motivo de aprobación: ${motivoAprobacion}.` : null,
    'Gestiona el envío al proveedor y finaliza esta tarea cuando la prueba esté aprobada.',
  ].filter(Boolean).join(' ');

  // Feedback Jos 2026-10-02: la tarea queda sin campania_id al crear;
  // se sincroniza vía hook (sincronizarTareasConCampania) cuando la
  // propuesta avanza a campaña. Mientras tanto es consumible solo desde
  // la ventana de prueba de color.
  await prisma.tareas.create({
    data: {
      tipo: 'Seguimiento Prueba de color',
      titulo: `Seguimiento prueba de color v${prueba.version} - Propuesta #${prueba.propuesta_id}`,
      descripcion,
      estatus: 'Pendiente',
      id_responsable: prueba.created_by,
      responsable: prueba.created_by_nombre,
      id_solicitud: '',
      id_propuesta: String(prueba.propuesta_id),
      campania_id: null,
      archivo: prueba.archivo || null,
      id_asignado: String(prueba.created_by),
      asignado: prueba.created_by_nombre,
      contenido: JSON.stringify({
        pruebaColorId: prueba.id,
        scId: prueba.sc_id,
        propuestaId: prueba.propuesta_id,
        arte: prueba.archivo,
        nombreArte: prueba.nombre_arte,
        origen: 'prueba_color_seguimiento',
        // Jos 2026-10-29: motivo de aprobacion + adjuntos (solo en RA)
        ...(motivoAprobacion ? { motivoAprobacion } : {}),
        ...(aprobacion?.archivo_adjunto ? { aprobacionArchivo: aprobacion.archivo_adjunto } : {}),
        ...(aprobacion?.enlace_adjunto ? { aprobacionEnlace: aprobacion.enlace_adjunto } : {}),
        ...(aprobacion?.referencia ? { referenciaAdjunta: aprobacion.referencia } : {}),
      }),
      fecha_inicio: now,
      fecha_fin: fechaFin,
    },
  });
}

// Jos 2026-11-27: crea UNA sola tarea Seguimiento para N pruebas aprobadas
// en el mismo batch. El contenido lleva `pruebaColorIds` (array) para que
// el front pueda renderizar la lista de artes a atender.
// Jos 2026-12-01 (Fase 5): acepta `carpetaId` opcional — cuando las pruebas
// vienen del modelo multi-carpeta, el contenido guarda la carpeta + nombre
// articulo + enlace cliente (readonly) + enlace interno (editable Diseño).
async function crearTareaSeguimientoAgrupada(
  pruebas: Array<{
    id: number; propuesta_id: number; sc_id: number; version: number;
    created_by: number; created_by_nombre: string; archivo: string;
    nombre_arte: string | null; carpeta_id?: number | null;
  }>,
  actorNombre: string,
  resoluciones: Record<string, unknown>,
) {
  // Caso borde: 1 prueba Y sin carpeta → degenera al flujo legacy. Si tiene
  // carpeta, mantenemos el formato agrupado para que el front renderice la
  // vista por carpeta aunque sea 1 arte solo.
  const unicaSinCarpeta = pruebas.length === 1 && !pruebas[0].carpeta_id;
  if (unicaSinCarpeta) {
    const p = pruebas[0];
    const r = (resoluciones[String(p.id)] as Record<string, unknown> | undefined) || undefined;
    return crearTareaSeguimiento(p as any, actorNombre, {
      comentario: typeof r?.comentario === 'string' ? r.comentario as string : undefined,
      archivo_adjunto: typeof r?.archivoAdjunto === 'string' ? r.archivoAdjunto as string : null,
      enlace_adjunto: typeof r?.enlaceAdjunto === 'string' ? r.enlaceAdjunto as string : null,
      referencia: typeof r?.referenciaAdjunta === 'string' ? r.referenciaAdjunta as string : null,
    });
  }

  const ref = pruebas[0];
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now); fechaFin.setDate(fechaFin.getDate() + 5);

  // Jos 2026-12-04: resolver TODAS las carpetas distintas involucradas (antes
  // se pasaba un solo carpetaId). Se guardan en contenido.carpetas[] para que
  // el modal del front muestre sección por cada una con sus enlaces.
  const carpetaIdsDistintas = Array.from(new Set(
    pruebas.map(p => p.carpeta_id).filter((id): id is number => typeof id === 'number' && id > 0)
  ));
  let carpetasInfo: Array<{
    id: number;
    nombre_articulo: string;
    enlace_cliente: string | null;
    enlace_interno: string | null;
  }> = [];
  if (carpetaIdsDistintas.length > 0) {
    carpetasInfo = await prisma.prueba_color_carpeta.findMany({
      where: { id: { in: carpetaIdsDistintas }, deleted_at: null },
      select: { id: true, nombre_articulo: true, enlace_cliente: true, enlace_interno: true },
    });
  }

  const detallePorPrueba = pruebas.map(p => {
    const r = (resoluciones[String(p.id)] as Record<string, unknown> | undefined) || {};
    return {
      pruebaColorId: p.id,
      version: p.version,
      scId: p.sc_id,
      nombreArte: p.nombre_arte,
      arte: p.archivo,
      carpetaId: p.carpeta_id ?? null,
      motivoAprobacion: typeof r?.comentario === 'string' ? (r.comentario as string).trim() || null : null,
      aprobacionArchivo: typeof r?.archivoAdjunto === 'string' ? r.archivoAdjunto as string : null,
      aprobacionEnlace: typeof r?.enlaceAdjunto === 'string' ? r.enlaceAdjunto as string : null,
      referenciaAdjunta: typeof r?.referenciaAdjunta === 'string' ? r.referenciaAdjunta as string : null,
    };
  });

  const nombresCarpetas = carpetasInfo.map(c => c.nombre_articulo);
  const descripcionCarpetas = nombresCarpetas.length > 0
    ? ` Carpeta${nombresCarpetas.length === 1 ? '' : 's'}: ${nombresCarpetas.join(', ')}.`
    : '';
  const descripcion = [
    `${actorNombre} aprobó ${pruebas.length} arte${pruebas.length === 1 ? '' : 's'} de la propuesta #${ref.propuesta_id}.${descripcionCarpetas}`,
    `Artes: ${pruebas.map(p => `v${p.version} (${p.nombre_arte || 'sin nombre'})`).join(', ')}.`,
    'Gestiona el envío al proveedor y finaliza esta tarea cuando las pruebas estén aprobadas.',
  ].join(' ');

  // Compat: si hay exactamente 1 carpeta, conservamos los campos singulares
  // (carpetaId/carpetaNombre/enlaceCliente/enlaceInterno) para no romper
  // consumidores viejos del contenido. El array `carpetas` es la fuente
  // canónica a partir de 2026-12-04.
  const unica = carpetasInfo.length === 1 ? carpetasInfo[0] : null;

  await prisma.tareas.create({
    data: {
      tipo: 'Seguimiento Prueba de color',
      titulo: `Seguimiento de ${pruebas.length} arte${pruebas.length === 1 ? '' : 's'} aprobado${pruebas.length === 1 ? '' : 's'} - Propuesta #${ref.propuesta_id}`,
      descripcion,
      estatus: 'Pendiente',
      id_responsable: ref.created_by,
      responsable: ref.created_by_nombre,
      id_solicitud: '',
      id_propuesta: String(ref.propuesta_id),
      campania_id: null,
      archivo: ref.archivo || null,
      id_asignado: String(ref.created_by),
      asignado: ref.created_by_nombre,
      contenido: JSON.stringify({
        pruebaColorIds: pruebas.map(p => p.id),
        propuestaId: ref.propuesta_id,
        scId: ref.sc_id,
        origen: 'prueba_color_seguimiento',
        esBatch: true,
        artes: detallePorPrueba,
        carpetas: carpetasInfo.map(c => ({
          id: c.id,
          nombre: c.nombre_articulo,
          enlaceCliente: c.enlace_cliente,
          enlaceInterno: c.enlace_interno,
        })),
        ...(unica ? {
          carpetaId: unica.id,
          carpetaNombre: unica.nombre_articulo,
          enlaceCliente: unica.enlace_cliente,
          enlaceInterno: unica.enlace_interno,
        } : {}),
      }),
      fecha_inicio: now,
      fecha_fin: fechaFin,
    },
  });
}

// Jos 2026-11-27: crea UNA sola tarea Prueba de Color (aviso de rechazo)
// para N pruebas rechazadas en el mismo batch. El front renderiza la lista
// de artes con su motivo y botón "Subir nueva versión" por cada uno.
// Jos 2026-12-01 (Fase 5): acepta carpetaId opcional — cuando las pruebas
// vienen de modelo multi-carpeta, el contenido incluye los datos de la
// carpeta (nombre + enlaces) para que el modal de Corrección los pinte.
async function crearTareaRechazoAgrupada(
  pruebas: Array<{
    id: number; propuesta_id: number; sc_id: number; version: number;
    created_by: number; created_by_nombre: string; archivo: string;
    nombre_arte: string | null; carpeta_id?: number | null;
  }>,
  actorNombre: string,
  actorId: number,
  resoluciones: Record<string, unknown>,
) {
  // Caso borde: 1 prueba Y sin carpeta → degenera al flujo legacy (notificarActualizacionEstatus).
  const unicaSinCarpeta = pruebas.length === 1 && !pruebas[0].carpeta_id;
  if (unicaSinCarpeta) {
    const p = pruebas[0];
    const r = (resoluciones[String(p.id)] as Record<string, unknown> | undefined) || undefined;
    return notificarActualizacionEstatus({
      prueba: p as any,
      nuevoEstatus: 'rechazada',
      actor: actorNombre,
      actorId,
      comentario: typeof r?.comentario === 'string' ? r.comentario as string : undefined,
      archivo_adjunto: typeof r?.archivoAdjunto === 'string' ? r.archivoAdjunto as string : null,
      enlace_adjunto: typeof r?.enlaceAdjunto === 'string' ? r.enlaceAdjunto as string : null,
      referencia_adjunto: typeof r?.referenciaAdjunta === 'string' ? r.referenciaAdjunta as string : null,
    });
  }

  const ref = pruebas[0];
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now); fechaFin.setDate(fechaFin.getDate() + 7);

  // Jos 2026-12-04: idéntico a Seguimiento — traer TODAS las carpetas
  // distintas en lugar de una sola. El modal Corrección pinta sección por
  // carpeta con sus enlaces.
  const carpetaIdsDistintas = Array.from(new Set(
    pruebas.map(p => p.carpeta_id).filter((id): id is number => typeof id === 'number' && id > 0)
  ));
  let carpetasInfo: Array<{
    id: number;
    nombre_articulo: string;
    enlace_cliente: string | null;
    enlace_interno: string | null;
  }> = [];
  if (carpetaIdsDistintas.length > 0) {
    carpetasInfo = await prisma.prueba_color_carpeta.findMany({
      where: { id: { in: carpetaIdsDistintas }, deleted_at: null },
      select: { id: true, nombre_articulo: true, enlace_cliente: true, enlace_interno: true },
    });
  }

  const detallePorPrueba = pruebas.map(p => {
    const r = (resoluciones[String(p.id)] as Record<string, unknown> | undefined) || {};
    return {
      pruebaColorId: p.id,
      version: p.version,
      scId: p.sc_id,
      nombreArte: p.nombre_arte,
      arte: p.archivo,
      carpetaId: p.carpeta_id ?? null,
      motivoRechazo: typeof r?.comentario === 'string' ? (r.comentario as string).trim() || null : null,
      archivoAdjunto: typeof r?.archivoAdjunto === 'string' ? r.archivoAdjunto as string : null,
      enlaceAdjunto: typeof r?.enlaceAdjunto === 'string' ? r.enlaceAdjunto as string : null,
      referenciaAdjunta: typeof r?.referenciaAdjunta === 'string' ? r.referenciaAdjunta as string : null,
    };
  });

  const nombresCarpetas = carpetasInfo.map(c => c.nombre_articulo);
  const descripcionCarpetas = nombresCarpetas.length > 0
    ? ` Carpeta${nombresCarpetas.length === 1 ? '' : 's'}: ${nombresCarpetas.join(', ')}.`
    : '';
  const descripcion = [
    `${actorNombre} rechazó ${pruebas.length} arte${pruebas.length === 1 ? '' : 's'} de la propuesta #${ref.propuesta_id}.${descripcionCarpetas}`,
    `Artes: ${pruebas.map(p => `v${p.version} (${p.nombre_arte || 'sin nombre'})`).join(', ')}.`,
    'Abre la tarea para revisar motivos y subir una nueva versión de cada arte.',
  ].join(' ');

  const unica = carpetasInfo.length === 1 ? carpetasInfo[0] : null;

  const tareaCorreccion = await prisma.tareas.create({
    data: {
      tipo: 'Corrección',
      titulo: `Corrección de ${pruebas.length} arte${pruebas.length === 1 ? '' : 's'} - Propuesta #${ref.propuesta_id} (subir nueva versión)`,
      descripcion,
      estatus: 'Pendiente',
      id_responsable: ref.created_by,
      responsable: ref.created_by_nombre,
      id_solicitud: '',
      id_propuesta: String(ref.propuesta_id),
      id_asignado: String(ref.created_by),
      asignado: ref.created_by_nombre,
      contenido: JSON.stringify({
        pruebaColorIds: pruebas.map(p => p.id),
        propuestaId: ref.propuesta_id,
        scId: ref.sc_id,
        origen: 'prueba_color_rechazo',
        requiereNuevaVersion: true,
        esBatch: true,
        artes: detallePorPrueba,
        carpetas: carpetasInfo.map(c => ({
          id: c.id,
          nombre: c.nombre_articulo,
          enlaceCliente: c.enlace_cliente,
          enlaceInterno: c.enlace_interno,
        })),
        ...(unica ? {
          carpetaId: unica.id,
          carpetaNombre: unica.nombre_articulo,
          enlaceCliente: unica.enlace_cliente,
          enlaceInterno: unica.enlace_interno,
        } : {}),
      }),
      fecha_inicio: now,
      fecha_fin: fechaFin,
    },
  });
  // Jos 2026-12-17 (Asana 1216760439486661): correo de la Corrección al analista.
  void enviarCorreoTareaAsignada(tareaCorreccion.id).catch(e => console.error('[pruebasColor] correo Corrección (lote) falló:', e));
}

// Cierra (marca como Atendido) la tarea abierta ligada a una prueba
// de color específica. Usa el campo `contenido` (JSON) para localizarla
// por pruebaColorId. Idempotente.
// Jos 2026-11-30: terminal unificado a 'Atendido' en los 3 flujos de
// revisión de artes. El filtro de "abiertas" NO incluye 'Atendido' (si ya
// está cerrada, nada que hacer).
async function cerrarTareaAsociada(pruebaId: number, tipo: string, actorNombre: string) {
  const ESTATUS_ABIERTAS = ['Pendiente', 'En proceso', 'En Proceso', 'Activo'];
  const tareas = await prisma.tareas.findMany({
    where: {
      tipo,
      estatus: { in: ESTATUS_ABIERTAS },
    },
    select: { id: true, contenido: true },
  });
  const esRevision = tipo === 'Revisión de artes' || tipo === 'Revision de artes';
  const objetivo: number[] = [];
  const batchConPrueba: { id: number; ids: number[] }[] = [];
  for (const t of tareas) {
    if (!t.contenido) continue;
    try {
      const c = JSON.parse(t.contenido);
      // Jos 2026-11-24: tareas batch de Revisión (N pruebas en pruebaColorIds)
      // se cierran por resolverEnBatch cuando TODAS están resueltas. Evitamos
      // cerrarlas prematuramente desde el hook por cada prueba individual.
      if (Array.isArray(c.pruebaColorIds) && c.pruebaColorIds.length > 1) {
        const ids = (c.pruebaColorIds as unknown[]).map(Number).filter(n => Number.isFinite(n) && n > 0);
        if (esRevision && ids.includes(pruebaId)) batchConPrueba.push({ id: t.id, ids });
        continue;
      }
      if (c.pruebaColorId === pruebaId) objetivo.push(t.id);
    } catch { /* contenido de texto (Gestor de Artes) */ }
  }
  const fechaFin = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  if (objetivo.length > 0) {
    await prisma.tareas.updateMany({
      where: { id: { in: objetivo } },
      data: { estatus: 'Atendido', fecha_fin: fechaFin },
    });
    console.log(`[pruebasColor] ${objetivo.length} tarea(s) '${tipo}' cerradas por ${actorNombre} (prueba #${pruebaId})`);
    for (const id of objetivo) emitirTareaRevisionActualizada(id, 'Atendido');
  }
  // Jos 2026-12-30 (tickets Diseño 671/673): una Revisión batch se quedaba
  // 'Pendiente' para siempre si alguna de sus pruebas se resolvía por otro
  // camino (aprobación individual, otra tarea, etc.). Si ya no le queda
  // ninguna prueba pendiente se cierra aquí con la misma regla que
  // resolverEnBatch: alguna rechazada -> Rechazado; si no -> Atendido.
  for (const b of batchConPrueba) {
    const pruebas = await prisma.pruebas_color.findMany({
      where: { id: { in: b.ids }, deleted_at: null },
      select: { estatus: true },
    });
    if (pruebas.length === 0) continue;
    if (pruebas.some(p => p.estatus === 'revision_artes' || p.estatus === 'solicitada')) continue;
    const estatusFinal = pruebas.some(p => p.estatus === 'rechazada') ? 'Rechazado' : 'Atendido';
    const r = await prisma.tareas.updateMany({
      where: { id: b.id, estatus: { in: ESTATUS_ABIERTAS } },
      data: { estatus: estatusFinal, fecha_fin: fechaFin },
    });
    if (r.count > 0) {
      console.log(`[pruebasColor] Revisión batch #${b.id} cerrada (${estatusFinal}) por ${actorNombre}: ya no le quedan artes pendientes (prueba #${pruebaId})`);
      emitirTareaRevisionActualizada(b.id, estatusFinal);
    }
  }
}

/**
 * Lista las tareas asociadas a una prueba de color específica. Las tareas
 * se asocian via contenido JSON (pruebaColorId). Feedback Jos 2026-10-02:
 * la ventana de prueba de color muestra estas tareas para que el analista
 * las consuma sin ir al módulo de Tareas.
 */
// Jos 2026-12-17 (Asana 1216760439486661): bitácora de comentarios compartida.
// Devuelve los ids de TODAS las tareas de la misma cadena de artes (revisión,
// corrección, seguimiento, impresión, recepción...) a partir de cualquiera de
// ellas. La cadena se arma con las pruebas de color referenciadas en
// contenido (pruebaColorId / pruebaColorIds / carpetaIds), sus hermanas por
// tarea_revision_id y por lote de carpetas (solicitud_batch_id). Si la tarea
// no es de pruebas de color devuelve solo su propio id (comportamiento previo).
const TIPOS_CADENA_ARTES = [
  'Revisión de artes', 'Revision de artes', 'Corrección', 'Correccion',
  'Seguimiento Prueba de color', 'Prueba de Color', 'Impresión', 'Recepción',
];
export async function resolverCadenaTareas(tareaId: number): Promise<number[]> {
  const tarea = await prisma.tareas.findUnique({ where: { id: tareaId }, select: { id: true, contenido: true } });
  if (!tarea?.contenido) return [tareaId];
  let c: Record<string, unknown> | null = null;
  try { c = JSON.parse(tarea.contenido); } catch { return [tareaId]; }
  if (!c || typeof c !== 'object') return [tareaId];

  const idsPrueba = new Set<number>();
  const base = Number(c.pruebaColorId);
  if (Number.isFinite(base) && base > 0) idsPrueba.add(base);
  if (Array.isArray(c.pruebaColorIds)) {
    for (const v of c.pruebaColorIds as unknown[]) { const n = Number(v); if (Number.isFinite(n) && n > 0) idsPrueba.add(n); }
  }
  const carpetaIdsContenido = Array.isArray(c.carpetaIds)
    ? (c.carpetaIds as unknown[]).map(v => Number(v)).filter(n => Number.isFinite(n) && n > 0)
    : [];
  if (carpetaIdsContenido.length > 0) {
    const deCarpetas = await prisma.pruebas_color.findMany({ where: { carpeta_id: { in: carpetaIdsContenido }, deleted_at: null }, select: { id: true } });
    for (const p of deCarpetas) idsPrueba.add(p.id);
  }
  if (idsPrueba.size === 0) return [tareaId];

  const pruebas = await prisma.pruebas_color.findMany({
    where: { id: { in: [...idsPrueba] } },
    select: { id: true, tarea_revision_id: true, carpeta_id: true, propuesta_id: true, campania_id: true },
  });
  const revisionIds = [...new Set(pruebas.map(p => p.tarea_revision_id).filter((v): v is number => !!v))];
  const carpetaIds = [...new Set(pruebas.map(p => p.carpeta_id).filter((v): v is number => !!v))];
  let carpetasLote: number[] = [];
  if (carpetaIds.length > 0) {
    const carpetas = await prisma.prueba_color_carpeta.findMany({ where: { id: { in: carpetaIds } }, select: { solicitud_batch_id: true } });
    const lotes = [...new Set(carpetas.map(k => k.solicitud_batch_id).filter((v): v is string => !!v))];
    if (lotes.length > 0) {
      const delLote = await prisma.prueba_color_carpeta.findMany({ where: { solicitud_batch_id: { in: lotes } }, select: { id: true } });
      carpetasLote = delLote.map(k => k.id);
    }
  }
  const condHermanas: Array<Record<string, unknown>> = [];
  if (revisionIds.length > 0) condHermanas.push({ tarea_revision_id: { in: revisionIds } });
  if (carpetasLote.length > 0) condHermanas.push({ carpeta_id: { in: carpetasLote } });
  if (condHermanas.length > 0) {
    const hermanas = await prisma.pruebas_color.findMany({ where: { deleted_at: null, OR: condHermanas }, select: { id: true } });
    for (const h of hermanas) idsPrueba.add(h.id);
  }

  const propuestaIds = [...new Set(pruebas.map(p => p.propuesta_id).filter((v): v is number => !!v))];
  const campaniaIds = [...new Set(pruebas.map(p => p.campania_id).filter((v): v is number => !!v))];
  const condAlcance: Array<Record<string, unknown>> = [];
  if (propuestaIds.length > 0) condAlcance.push({ id_propuesta: { in: propuestaIds.map(String) } });
  if (campaniaIds.length > 0) condAlcance.push({ campania_id: { in: campaniaIds } });
  if (condAlcance.length === 0) return [tareaId];

  const tareas = await prisma.tareas.findMany({
    where: { tipo: { in: TIPOS_CADENA_ARTES }, OR: condAlcance },
    select: { id: true, contenido: true },
  });
  const cadena = new Set<number>([tareaId]);
  for (const t of tareas) {
    if (!t.contenido) continue;
    try {
      const tc = JSON.parse(t.contenido);
      const pid = Number(tc?.pruebaColorId);
      if (Number.isFinite(pid) && idsPrueba.has(pid)) { cadena.add(t.id); continue; }
      if (Array.isArray(tc?.pruebaColorIds) && (tc.pruebaColorIds as unknown[]).some(v => idsPrueba.has(Number(v)))) cadena.add(t.id);
    } catch { /* contenido no JSON: no pertenece a la cadena */ }
  }
  return [...cadena];
}

export async function listarTareasAsociadas(pruebaId: number) {
  // Jos 2026-11-27: si la prueba pertenece a un batch (tarea_revision_id),
  // el drawer muestra las tareas de TODAS las pruebas del batch (aprobadas,
  // rechazadas, etc.), no solo del representante. Así se ven en una vista
  // la Seguimiento de las aprobadas + la "Prueba de color rechazada" del
  // aviso de cada rechazo + la tarea batch de Revisión.
  const pruebaBase = await prisma.pruebas_color.findUnique({
    where: { id: pruebaId },
    select: { id: true, tarea_revision_id: true },
  });
  let pruebaIdsRelevantes: number[] = [pruebaId];
  if (pruebaBase?.tarea_revision_id) {
    const hermanas = await prisma.pruebas_color.findMany({
      where: { tarea_revision_id: pruebaBase.tarea_revision_id, deleted_at: null },
      select: { id: true },
    });
    pruebaIdsRelevantes = [...new Set([pruebaId, ...hermanas.map(h => h.id)])];
  }
  const setIds = new Set(pruebaIdsRelevantes);

  // Pre-filtrar por tipos relevantes para no scanear toda la tabla tareas.
  // Jos 2026-11-12: incluimos 'Impresión' para que el pedido de impresión
  // creado desde Seguimiento aparezca en el drawer TAREAS DE LA PRUEBA
  // (el front guarda pruebaColorId en contenido al disparar createTarea).
  const tareas = await prisma.tareas.findMany({
    where: {
      // Jos 2026-11-27: incluir 'Prueba de Color' (aviso informativo) y
      // 'Corrección' (aviso de rechazo — tipo renombrado desde 'Prueba de
      // Color' porque ese nombre confundía) para que ambas aparezcan en el
      // drawer de "Tareas de la prueba" del modal.
      tipo: { in: ['Revisión de artes', 'Seguimiento Prueba de color', 'Prueba de Color', 'Corrección', 'Impresión', 'Recepción'] },
    },
    orderBy: { id: 'desc' },
    take: 200,
  });
  return tareas.filter(t => {
    if (!t.contenido) return false;
    try {
      const c = JSON.parse(t.contenido);
      const pid = Number(c.pruebaColorId);
      if (Number.isFinite(pid) && setIds.has(pid)) return true;
      // Jos 2026-11-24: tareas batch de Revisión agrupan N pruebas en
      // `pruebaColorIds` array. Cada PruebaCard de las N pruebas debe ver
      // la misma tarea compartida en su drawer de tareas.
      if (Array.isArray(c.pruebaColorIds)) {
        return (c.pruebaColorIds as unknown[]).some(v => setIds.has(Number(v)));
      }
      return false;
    } catch { return false; }
  });
}

/**
 * Resuelve una tarea asociada a una prueba de color desde el modal.
 * Soporta las transiciones:
 *   - 'aprobar' sobre Revisión de artes → marca tarea Atendido + llama al
 *     flujo de arte_aprobado (crea tarea Seguimiento).
 *   - 'rechazar' sobre Revisión de artes → marca tarea Rechazado + llama
 *     al flujo rechazada (crea v2 implícita el siguiente POST).
 *   - 'finalizar' sobre Seguimiento Prueba de color → marca tarea
 *     Finalizada + llama al hook que pone prueba en 'aprobada'.
 */
// Jos 2026-12-29 (tickets Diseño 671/673): al resolver/cerrar una tarea de
// Revisión desde el modal, los listados de Tareas de los demás clientes no se
// enteraban (no se emitía socket) y la tarea seguía viéndose Pendiente hasta
// recargar. Se avisa igual que lo hace el resto del módulo de tareas.
function emitirTareaRevisionActualizada(tareaId: number, estatus: string): void {
  try {
    emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tareaId, estatus, origen: 'pruebas_color' });
    emitToAll(SOCKET_EVENTS.NOTIFICACION_LEIDA, { ids: [tareaId], estatus });
  } catch (e) {
    console.error('[pruebasColor] emitirTareaRevisionActualizada falló:', e);
  }
}

export async function resolverTareaAsociada(input: {
  pruebaId: number;
  tareaId: number;
  accion: 'aprobar' | 'rechazar' | 'finalizar';
  comentario?: string;
  // Jos 2026-10-12: al rechazar se pueden adjuntar archivo o link para que
  // el revisor justifique mejor y el creador vea referencia en su notif.
  archivo_adjunto?: string | null;
  enlace_adjunto?: string | null;
  // Jos 2026-12-30 (Asana 1216760439486661): referencia que Diseño adjunta al
  // aprobar/rechazar. A diferencia de archivo_adjunto NO reemplaza el arte.
  referencia_adjunto?: string | null;
  userId: number;
  userNombre: string;
  // Jos 2026-11-24: cuando la tarea de Revisión agrupa N pruebas (batch),
  // el revisor resuelve una a la vez — `pruebaIdObjetivo` indica cuál del
  // array. Si la tarea es individual (contenido.pruebaColorId) se ignora.
  pruebaIdObjetivo?: number;
}): Promise<{ tareaId: number; nuevoEstatus: string }> {
  const { pruebaId, tareaId, accion, comentario, archivo_adjunto, enlace_adjunto, referencia_adjunto, userId, userNombre, pruebaIdObjetivo } = input;

  const tarea = await prisma.tareas.findUnique({ where: { id: tareaId } });
  if (!tarea) throw new Error('Tarea no encontrada');
  // Validar que la tarea pertenece a la prueba (anti-tampering).
  const contenido = tarea.contenido ? (() => {
    try { return JSON.parse(tarea.contenido); } catch { return null; }
  })() : null;
  if (!contenido) throw new Error('La tarea no pertenece a esta prueba de color');

  // Jos 2026-11-24: detectar si la tarea agrupa N pruebas (batch) o es individual.
  const pruebaIdsBatch: number[] | null = Array.isArray(contenido.pruebaColorIds)
    ? (contenido.pruebaColorIds as unknown[]).map(v => Number(v)).filter(n => Number.isFinite(n) && n > 0)
    : null;
  const esBatch = pruebaIdsBatch && pruebaIdsBatch.length > 1;

  // ID específico sobre el cual se actúa:
  //   - Batch: pruebaIdObjetivo (si viene) o input.pruebaId
  //   - Individual: contenido.pruebaColorId o, si no viene, el único id de
  //     contenido.pruebaColorIds (ver pruebaIdIndividualDeTarea)
  const pruebaIdIndividual = pruebaIdIndividualDeTarea(contenido.pruebaColorId, pruebaIdsBatch);
  const pruebaIdAccion = esBatch
    ? (pruebaIdObjetivo || pruebaId)
    : pruebaIdIndividual;

  if (esBatch) {
    if (!pruebaIdsBatch!.includes(pruebaIdAccion)) {
      throw new Error('La prueba indicada no pertenece a esta tarea agrupada');
    }
  } else {
    if (pruebaIdIndividual !== pruebaId) {
      throw new Error('La tarea no pertenece a esta prueba de color');
    }
  }

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));

  // Helper: persiste el comentario de resolucion (y/o adjuntos opcionales)
  // en tarea.evidencia (JSON). Si no hay nada que persistir devuelve undefined.
  // Jos 2026-12-30: recibe la evidencia leída DENTRO de la transacción (fila
  // bloqueada), no la copia que se leyó al inicio, para no pisar cambios.
  const buildEvidenciaConComentario = (baseRaw: string | null): string | undefined => {
    const texto = (comentario || '').trim();
    const referenciaTrim = (referencia_adjunto || '').trim();
    if (!texto && !archivo_adjunto && !enlace_adjunto && !referenciaTrim) return undefined;
    const base: Record<string, unknown> = (() => {
      if (!baseRaw) return {};
      try { return JSON.parse(baseRaw); } catch { return {}; }
    })();
    if (referenciaTrim) base.referenciaAdjunta = referenciaTrim;
    if (texto) base[accion === 'rechazar' ? 'motivoRechazo' : 'comentarioResolucion'] = texto;
    base.resueltaPor = userNombre;
    base.resueltaPorId = userId;
    base.resueltaAt = now.toISOString();
    if (archivo_adjunto) base.archivoAdjunto = archivo_adjunto;
    if (enlace_adjunto) base.enlaceAdjunto = enlace_adjunto;
    return JSON.stringify(base);
  };

  // Jos 2026-11-24: para batch guardamos una resolucion POR prueba dentro
  // de evidencia.resolucionesPorPrueba, y actualizamos la prueba individual.
  // La tarea solo se cierra cuando TODAS las pruebas estan resueltas.
  const resolverEnBatch = async (nuevoEstatusPrueba: 'arte_aprobado' | 'rechazada'): Promise<{ tareaId: number; nuevoEstatus: string }> => {
    // Jos 2026-12-30 (tickets Diseño): TODO O NADA. El cambio del arte, su
    // registro en la tarea y, si era el último, el cierre de la tarea van en
    // una sola transacción con la tarea bloqueada. Antes eran pasos sueltos: si
    // algo fallaba a la mitad o dos personas resolvían la misma tarea al mismo
    // tiempo, el arte quedaba resuelto sin registrarse y la tarea se quedaba
    // Pendiente ("en el limbo"). Un reintento ya no falla en el arte que sí se
    // había guardado: solo registra la resolución que faltaba.
    const archivoReemplazo = (archivo_adjunto || '').trim() || undefined;
    const referencia = (referencia_adjunto || '').trim() || undefined;
    const r = await prisma.$transaction(async (tx) => {
      const filas = await tx.$queryRaw<{ estatus: string | null; evidencia: string | null }[]>`SELECT estatus, evidencia FROM tareas WHERE id = ${tareaId} FOR UPDATE`;
      if (filas.length === 0) throw new Error('Tarea no encontrada');
      const estatusPrevio = filas[0].estatus || '';
      const evidenciaActual: Record<string, unknown> = (() => {
        if (!filas[0].evidencia) return {};
        try { return JSON.parse(filas[0].evidencia) as Record<string, unknown>; } catch { return {}; }
      })();
      const resoluciones: Record<string, unknown> = typeof evidenciaActual.resolucionesPorPrueba === 'object' && evidenciaActual.resolucionesPorPrueba
        ? (evidenciaActual.resolucionesPorPrueba as Record<string, unknown>)
        : {};
      resoluciones[String(pruebaIdAccion)] = {
        accion,
        comentario: (comentario || '').trim() || null,
        archivoAdjunto: archivo_adjunto || null,
        enlaceAdjunto: enlace_adjunto || null,
        referenciaAdjunta: referencia || null,
        resueltaPor: userNombre,
        resueltaPorId: userId,
        resueltaAt: now.toISOString(),
      };
      evidenciaActual.resolucionesPorPrueba = resoluciones;

      // Jos 2026-11-27: el archivo que sube Diseño REEMPLAZA al arte original.
      // Jos 2026-12-30: la referencia NO reemplaza, se guarda aparte.
      const transicion = await transicionarPruebaTx(tx, pruebaIdAccion, nuevoEstatusPrueba, { archivo: archivoReemplazo, referencia });

      const pruebas = await tx.pruebas_color.findMany({
        where: { id: { in: pruebaIdsBatch! }, deleted_at: null },
      });
      const pendientes = pruebas.filter(p => p.estatus === 'revision_artes' || p.estatus === 'solicitada');
      const seCierraAhora = pendientes.length === 0 && ESTATUS_REVISION_ABIERTA.includes(estatusPrevio);
      if (!seCierraAhora) {
        // Aún hay pendientes (o la tarea ya estaba cerrada): solo se registra.
        await tx.tareas.update({
          where: { id: tareaId },
          data: { evidencia: JSON.stringify(evidenciaActual) },
        });
        return { cerrada: false, pendientes: pendientes.length, estatusPrevio, pruebas, resoluciones, transicion, estatusFinal: '' };
      }
      // Todas resueltas: si al menos 1 rechazada -> Rechazado; si no -> Atendido.
      const estatusFinal = pruebas.some(p => p.estatus === 'rechazada') ? 'Rechazado' : 'Atendido';
      await tx.tareas.update({
        where: { id: tareaId },
        data: {
          estatus: estatusFinal,
          fecha_fin: now,
          evidencia: JSON.stringify(evidenciaActual),
        },
      });
      return { cerrada: true, pendientes: 0, estatusPrevio, pruebas, resoluciones, transicion, estatusFinal };
    }, { maxWait: 10000, timeout: 20000 });

    if (r.transicion.cambio) {
      try {
        await registrarHistorialEstatusPrueba(r.transicion.prueba, r.transicion.antes, nuevoEstatusPrueba, userId, userNombre, comentario);
      } catch (e) {
        console.error('[pruebasColor.resolverEnBatch] historial falló:', e);
      }
    }

    if (!r.cerrada) {
      const estatusTarea = r.pendientes > 0 ? 'Pendiente' : (r.estatusPrevio || 'Pendiente');
      emitirTareaRevisionActualizada(tareaId, estatusTarea);
      return { tareaId, nuevoEstatus: r.pendientes > 0 ? `Pendiente (${r.pendientes} por resolver)` : estatusTarea };
    }

    // Jos 2026-11-27: todas las pruebas ya están resueltas. Disparamos los
    // side-effects (vincular RA a biblioteca, emit socket) con
    // skipTareasAgregadas=true porque las tareas Seguimiento/Prueba de Color
    // se crean AGRUPADAS por estatus. Jos 2026-12-30: ya fuera de la
    // transacción y solo una vez (cuando la tarea se cierra en esta llamada).
    for (const p of r.pruebas) {
      const resPrueba = (r.resoluciones[String(p.id)] as Record<string, unknown> | undefined) || undefined;
      const comentarioPrueba = typeof resPrueba?.comentario === 'string' ? resPrueba.comentario as string : undefined;
      const archivoAdjPrueba = typeof resPrueba?.archivoAdjunto === 'string' ? resPrueba.archivoAdjunto as string : null;
      const enlaceAdjPrueba = typeof resPrueba?.enlaceAdjunto === 'string' ? resPrueba.enlaceAdjunto as string : null;
      const referenciaPrueba = typeof resPrueba?.referenciaAdjunta === 'string' ? resPrueba.referenciaAdjunta as string : null;
      try {
        await aplicarHooksEstatus(p, p.estatus as EstatusPruebaColor, {
          userId,
          userNombre,
          comentario: comentarioPrueba,
          archivo_adjunto: archivoAdjPrueba,
          enlace_adjunto: enlaceAdjPrueba,
          referencia_adjunto: referenciaPrueba,
          skipTareasAgregadas: true,
        });
      } catch (e) {
        console.error(`[pruebasColor.resolverEnBatch] hooks de prueba ${p.id} fallaron:`, e);
      }
    }

    // Jos 2026-12-04: UNA sola tarea Seguimiento (todos los aprobados) y UNA
    // sola Corrección (todos los rechazados), aunque sean varias carpetas.
    const aprobadas = r.pruebas.filter(p => p.estatus === 'arte_aprobado' || p.estatus === 'aprobada');
    const rechazadas = r.pruebas.filter(p => p.estatus === 'rechazada');

    if (aprobadas.length > 0) {
      try {
        await crearTareaSeguimientoAgrupada(aprobadas, userNombre, r.resoluciones);
      } catch (e) {
        console.error('[pruebasColor.resolverEnBatch] Seguimiento agrupado falló:', e);
      }
    }

    if (rechazadas.length > 0) {
      try {
        await crearTareaRechazoAgrupada(rechazadas, userNombre, userId, r.resoluciones);
      } catch (e) {
        console.error('[pruebasColor.resolverEnBatch] Rechazo agrupado falló:', e);
      }
    }

    emitirTareaRevisionActualizada(tareaId, r.estatusFinal);
    return { tareaId, nuevoEstatus: r.estatusFinal };
  };

  if ((accion === 'aprobar' || accion === 'rechazar') && tarea.tipo === 'Revisión de artes') {
    const nuevoEstatusPrueba: 'arte_aprobado' | 'rechazada' = accion === 'aprobar' ? 'arte_aprobado' : 'rechazada';
    if (esBatch) return resolverEnBatch(nuevoEstatusPrueba);
    const estatusTarea = accion === 'aprobar' ? 'Atendido' : 'Rechazado';
    // Jos 2026-11-27: el archivo que sube Diseño REEMPLAZA al arte original.
    // Jos 2026-12-30: la referencia se guarda aparte (no reemplaza).
    const archivoReemplazo = (archivo_adjunto || '').trim() || undefined;
    const referencia = (referencia_adjunto || '').trim() || undefined;
    // Jos 2026-12-30 (tickets Diseño): TODO O NADA. Antes la tarea se cerraba
    // primero y luego se cambiaba el arte; si eso fallaba quedaba la tarea
    // cerrada con el arte pendiente.
    const r = await prisma.$transaction(async (tx) => {
      const filas = await tx.$queryRaw<{ estatus: string | null; evidencia: string | null }[]>`SELECT estatus, evidencia FROM tareas WHERE id = ${tareaId} FOR UPDATE`;
      if (filas.length === 0) throw new Error('Tarea no encontrada');
      const transicion = await transicionarPruebaTx(tx, pruebaId, nuevoEstatusPrueba, { archivo: archivoReemplazo, referencia });
      const evidenciaNueva = buildEvidenciaConComentario(filas[0].evidencia);
      await tx.tareas.update({
        where: { id: tareaId },
        data: {
          estatus: estatusTarea,
          fecha_fin: now,
          ...(evidenciaNueva ? { evidencia: evidenciaNueva } : {}),
        },
      });
      return { transicion };
    }, { maxWait: 10000, timeout: 20000 });

    // Fuera de la transacción y solo si el arte cambió en esta llamada (un
    // reintento no duplica el Seguimiento ni el aviso de rechazo).
    if (r.transicion.cambio) {
      try {
        await registrarHistorialEstatusPrueba(r.transicion.prueba, r.transicion.antes, nuevoEstatusPrueba, userId, userNombre, comentario);
      } catch (e) {
        console.error('[pruebasColor.resolverTareaAsociada] historial falló:', e);
      }
      try {
        // Jos 2026-10-29: en Revision Anticipada la aprobacion tambien lleva
        // motivo + archivo + enlace; se propagan a la tarea Seguimiento.
        await aplicarHooksEstatus(r.transicion.prueba, nuevoEstatusPrueba, {
          userId,
          userNombre,
          comentario,
          archivo_adjunto,
          enlace_adjunto,
          referencia_adjunto: referencia || null,
        });
      } catch (e) {
        console.error('[pruebasColor.resolverTareaAsociada] hooks fallaron:', e);
      }
    }
    emitirTareaRevisionActualizada(tareaId, estatusTarea);
    return { tareaId, nuevoEstatus: estatusTarea };
  }

  if (accion === 'finalizar' && tarea.tipo === 'Seguimiento Prueba de color') {
    // Jos 2026-11-30: terminal unificado 'Atendido' (antes 'Finalizada').
    await prisma.tareas.update({
      where: { id: tareaId },
      data: { estatus: 'Atendido', fecha_fin: now },
    });
    // Hook: pasa la prueba a aprobada.
    await onFinalizarTareaSeguimiento(
      { id: tarea.id, tipo: tarea.tipo, contenido: tarea.contenido },
      userId,
      userNombre,
    );
    emitirTareaRevisionActualizada(tareaId, 'Atendido');
    return { tareaId, nuevoEstatus: 'Atendido' };
  }

  throw new Error(`Acción '${accion}' inválida para tarea tipo '${tarea.tipo}'`);
}

// Akary 2026-12-03: id de la prueba a la que pertenece una tarea NO agrupada.
// Normalmente viene en contenido.pruebaColorId. Las tareas por carpeta con un
// solo arte (crearTareaSeguimientoAgrupada / crearTareaRechazoAgrupada)
// conservan el formato agrupado: pruebaColorIds: [id], sin pruebaColorId. Antes
// solo se leía pruebaColorId y "Finalizar" esas tareas fallaba con "La tarea no
// pertenece a esta prueba de color". Devuelve NaN si no se puede determinar.
function pruebaIdIndividualDeTarea(pruebaColorId: unknown, pruebaColorIds: number[] | null): number {
  const raiz = Number(pruebaColorId);
  if (Number.isFinite(raiz) && raiz > 0) return raiz;
  return pruebaColorIds && pruebaColorIds.length === 1 ? pruebaColorIds[0] : NaN;
}

/**
 * Hook inverso: cuando el analista finaliza (o marca "Finalizada") una
 * tarea de tipo 'Seguimiento Prueba de color', la prueba asociada debe
 * pasar automaticamente a estatus 'aprobada' (feedback Jos 2026-09-25).
 * Se invoca desde el controller de tareas al detectar el update.
 *
 * Devuelve el id de la prueba actualizada, o null si la tarea no era de
 * seguimiento de prueba de color o no tenia pruebaColorId valido.
 */
export async function onFinalizarTareaSeguimiento(
  tarea: { id: number; tipo: string | null; contenido: string | null },
  userId: number,
  userNombre: string,
): Promise<number | null> {
  if (tarea.tipo !== 'Seguimiento Prueba de color') return null;
  if (!tarea.contenido) return null;
  // Jos 2026-11-27: la tarea puede ser individual (pruebaColorId) o batch
  // (pruebaColorIds: array). En batch aprobamos TODAS las pruebas del grupo.
  let pruebaIds: number[] = [];
  try {
    const c = JSON.parse(tarea.contenido);
    if (c.origen !== 'prueba_color_seguimiento') return null;
    if (Array.isArray(c.pruebaColorIds)) {
      pruebaIds = (c.pruebaColorIds as unknown[])
        .map(v => Number(v))
        .filter(n => Number.isFinite(n) && n > 0);
    } else {
      const pid = Number(c.pruebaColorId);
      if (Number.isFinite(pid) && pid > 0) pruebaIds = [pid];
    }
    if (pruebaIds.length === 0) return null;
  } catch {
    return null;
  }

  let ultimoActualizado: number | null = null;
  for (const pid of pruebaIds) {
    const prueba = await prisma.pruebas_color.findFirst({
      where: { id: pid, deleted_at: null },
    });
    if (!prueba) continue;
    if (prueba.estatus === 'aprobada' || prueba.estatus === 'rechazada') continue;
    try {
      await actualizarEstatusPruebaColor({
        pruebaId: pid,
        nuevoEstatus: 'aprobada',
        userId,
        userNombre,
      });
      ultimoActualizado = pid;
    } catch (e) {
      console.error(`[pruebasColor.onFinalizarTareaSeguimiento] no se pudo aprobar prueba #${pid}:`, e);
    }
  }
  return ultimoActualizado;
}

/**
 * Hook: al asignar APS a reservas, ligar las pruebas de color de esos
 * circuitos al reserva_id correspondiente. Se pasa la lista de reservaIds
 * y el servicio se encarga del match por sc_id.
 */
export async function vincularPruebasConReservas(reservaIds: number[]): Promise<number> {
  if (reservaIds.length === 0) return 0;
  const reservas = await prisma.reservas.findMany({
    where: { id: { in: reservaIds }, deleted_at: null },
    select: { id: true, solicitudCaras_id: true },
  });
  let vinculadas = 0;
  for (const r of reservas) {
    if (!r.solicitudCaras_id) continue;
    const upd = await prisma.pruebas_color.updateMany({
      where: { sc_id: r.solicitudCaras_id, reserva_id: null, deleted_at: null },
      data: { reserva_id: r.id },
    });
    vinculadas += upd.count;
  }
  if (vinculadas > 0) {
    console.log(`[pruebasColor.vincularConReservas] Vinculadas ${vinculadas} prueba(s) a ${reservas.length} reserva(s)`);
  }
  return vinculadas;
}

/**
 * Jos 2026-10-29: cuando se aprueba una Revision Anticipada, el arte entra
 * a la biblioteca_artes de la campania (tab Aprobados en el Gestor de Artes
 * de Campaña) para que el analista pueda seleccionarlo sin volver a pasar
 * por revision de artes. Mismo patron INSERT ... ON DUPLICATE KEY UPDATE
 * que usa campanas.controller.handleUploadArt. Las Pruebas de Color NO
 * vinculan — solo RA.
 *
 * biblioteca_artes.archivo es NOT NULL + UNIQUE(campania_id, archivo), asi
 * que si la prueba solo tiene link (enlace_externo) sin archivo subido,
 * usamos el link como "archivo" para preservar el flujo. El tab Aprobados
 * del front ya maneja URLs externas.
 *
 * Jos 2026-11-24: cuando Diseño respondió con archivo/enlace en el comentario
 * de aprobación de la Revisión, ESE es el arte que entra a biblioteca_artes
 * (no el archivo original del asesor). Las URLs del enlace de aprobación
 * también se integran como filas adicionales. Si no hay adjuntos de Diseño,
 * fallback al comportamiento viejo (prueba.archivo o prueba.enlace_externo).
 */
async function vincularArteAprobadoABibliotecaCampania(
  prueba: {
    id: number;
    campania_id: number | null;
    archivo: string;
    enlace_externo: string | null;
    nombre_arte: string | null;
    created_by: number | null;
  },
  override?: { archivo_adjunto?: string | null; enlace_adjunto?: string | null },
) {
  if (!prueba.campania_id) return;
  const archivosAVincular: string[] = [];
  const archivoAdj = (override?.archivo_adjunto || '').trim();
  const enlaceAdj = (override?.enlace_adjunto || '').trim();
  if (archivoAdj || enlaceAdj) {
    // Prioridad al adjunto que respondió Diseño en el comentario de aprobación.
    if (archivoAdj) archivosAVincular.push(archivoAdj);
    if (enlaceAdj) archivosAVincular.push(enlaceAdj);
  } else {
    // Fallback legacy: archivo o enlace original de la prueba.
    const fallback = (prueba.archivo && prueba.archivo.trim()) || (prueba.enlace_externo && prueba.enlace_externo.trim()) || null;
    if (fallback) archivosAVincular.push(fallback);
  }
  if (archivosAVincular.length === 0) return;
  // tipo 'tradicional' por default; si el archivo trae indicio digital
  // (JPG/PNG/MP4 marcados por path), el back ya los diferencia. Para RA
  // asumimos tradicional porque es el flujo documentado de la brochita.
  const nombreArte = (prueba.nombre_arte && prueba.nombre_arte.trim()) || null;
  for (const archivo of archivosAVincular) {
    await prisma.$executeRawUnsafe(`
      INSERT INTO biblioteca_artes (campania_id, archivo, tipo, nombre_arte, nota, estatus_operaciones, nombre_generico, created_by_id)
      VALUES (?, ?, 'tradicional', ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        nombre_arte = COALESCE(VALUES(nombre_arte), nombre_arte),
        nota = COALESCE(VALUES(nota), nota)
    `, prueba.campania_id, archivo, nombreArte, `Aprobado desde Revisión Anticipada #${prueba.id}`, null, null, prueba.created_by || null);
  }
  console.log(`[pruebasColor.vincularArteAprobadoABibliotecaCampania] RA #${prueba.id} -> biblioteca_artes campania=${prueba.campania_id} archivos=${archivosAVincular.join(' | ')}`);
}

/**
 * Jos 2026-11-24: lee los adjuntos (archivo/enlace) que Diseño respondió en
 * la aprobación de la última tarea de "Revisión de artes" de esta prueba.
 * Se usa en el hook `aprobada` para mantener consistencia con lo vinculado
 * en el hook `arte_aprobado` cuando el analista finaliza Seguimiento.
 */
async function leerAdjuntosDeUltimaRevisionAprobada(pruebaId: number): Promise<{ archivo_adjunto: string | null; enlace_adjunto: string | null }> {
  type Row = { evidencia: string | null };
  const rows = await prisma.$queryRawUnsafe<Row[]>(
    `SELECT evidencia FROM tareas
     WHERE tipo = 'Revisión de artes'
       AND estatus = 'Atendido'
       AND JSON_EXTRACT(contenido, '$.pruebaColorId') = ?
     ORDER BY id DESC
     LIMIT 1`,
    pruebaId,
  );
  const evidenciaRaw = rows && rows[0]?.evidencia;
  if (!evidenciaRaw) return { archivo_adjunto: null, enlace_adjunto: null };
  try {
    const obj = JSON.parse(evidenciaRaw);
    const archivo = typeof obj?.archivoAdjunto === 'string' ? obj.archivoAdjunto : null;
    const enlace = typeof obj?.enlaceAdjunto === 'string' ? obj.enlaceAdjunto : null;
    return { archivo_adjunto: archivo, enlace_adjunto: enlace };
  } catch {
    return { archivo_adjunto: null, enlace_adjunto: null };
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Jos 2026-12-01 (Asana #1216760439486661, Fase 3): solicitud con "carpetas"
// (clasificaciones por artículo único). Reemplaza al batch legacy para nuevas
// solicitudes. Cada carpeta agrupa N circuitos del mismo articulo + K artes
// + 1 enlace cliente. La solicitud madre crea UNA sola tarea de revisión que
// agrupa todas las carpetas y todos sus artes. Retrocompat: pruebas viejas
// (sin carpeta_id) siguen funcionando con el flujo original.

export interface CrearSolicitudCarpetasInput {
  propuestaId: number;
  tipo?: TipoPrueba;
  notas?: string | null;
  createdBy: number;
  createdByNombre: string;
  carpetas: Array<{
    nombre_articulo: string;
    sc_ids: number[];
    enlace_cliente?: string | null;
    artes: Array<{
      // Jos 2026-12-17: '' = arte con puro nombre (sin archivo); se crea con
      // el enlace del cliente de la carpeta como enlace_externo.
      archivo: string;
      archivo_data?: string | null;
      nombre_arte: string;
      // Jos 2026-12-17: formato opcional del arte (mixtos digitales) y archivo
      // de referencia (solo visible en revisión/seguimiento/corrección).
      formato?: string | null;
      referencia?: string | null;
    }>;
  }>;
}

export interface CrearSolicitudCarpetasResult {
  solicitud_batch_id: string;
  tarea_revision_id: number | null;
  carpetas: Array<{
    id: number;
    nombre_articulo: string;
    sc_ids: number[];
    pruebas_ids: number[];
  }>;
}

export async function crearPruebaColorSolicitudCarpetas(
  input: CrearSolicitudCarpetasInput,
): Promise<CrearSolicitudCarpetasResult> {
  const { propuestaId, createdBy, createdByNombre } = input;
  const tipo: TipoPrueba = input.tipo || 'prueba_color';
  const carpetas = input.carpetas || [];
  if (carpetas.length === 0) throw new Error('Debes enviar al menos una carpeta/artículo');

  // Validación previa de contenido. Hago todo el chequeo antes de escribir
  // para que un error no deje medias carpetas creadas.
  for (const [i, c] of carpetas.entries()) {
    if (!c.nombre_articulo || !c.nombre_articulo.trim()) throw new Error(`carpetas[${i}].nombre_articulo requerido`);
    if (!Array.isArray(c.sc_ids) || c.sc_ids.length === 0) throw new Error(`carpetas[${i}].sc_ids debe incluir al menos un circuito`);
    // Aylin/IMU 2026-12-15 (vía Jos): se permite mandar la solicitud solo con
    // el enlace del cliente cuando aún no tienen los artes.
    if (!Array.isArray(c.artes)) throw new Error(`carpetas[${i}].artes debe ser un arreglo`);
    if (c.artes.length === 0 && !(c.enlace_cliente || '').trim()) throw new Error(`carpetas[${i}]: sube al menos un arte o indica el enlace del cliente`);
    for (const [j, a] of c.artes.entries()) {
      // Jos 2026-12-17 (ticket IMU 82501): archivo opcional; un arte con puro
      // nombre es una versión que va con el enlace del cliente de la carpeta.
      if (!a.nombre_arte || !a.nombre_arte.trim()) throw new Error(`carpetas[${i}].artes[${j}].nombre_arte requerido`);
    }
  }

  // Resolver circuitos de todas las carpetas en un solo query para validar
  // que pertenecen a la propuesta y traer su articulo/formato/ciudad.
  const allScIds = Array.from(new Set(carpetas.flatMap(c => c.sc_ids)));
  const caras = await prisma.solicitudCaras.findMany({
    where: { id: { in: allScIds }, idquote: String(propuestaId) },
    select: { id: true, articulo: true, formato: true, ciudad: true },
  });
  const carasById = new Map<number, typeof caras[number]>();
  for (const sc of caras) carasById.set(sc.id, sc);
  for (const scId of allScIds) {
    if (!carasById.has(scId)) throw new Error(`Circuito #${scId} no pertenece a la propuesta #${propuestaId}`);
  }

  const campaniaId = await resolverCampaniaIdDePropuesta(propuestaId);
  const solicitudBatchId = randomUUID();

  const carpetasCreadas: CrearSolicitudCarpetasResult['carpetas'] = [];
  const todasPruebasIds: number[] = [];

  // Crear cada carpeta + sus circuitos + sus artes. Hago cada carpeta en su
  // propio bloque; si una falla, revierto manualmente las anteriores. Para
  // simplicidad uso una transaction unica.
  await prisma.$transaction(async (tx) => {
    for (const c of carpetas) {
      const enlaceCliente = (c.enlace_cliente || '').trim();
      const carpeta = await tx.prueba_color_carpeta.create({
        data: {
          propuesta_id: propuestaId,
          tipo,
          nombre_articulo: c.nombre_articulo.trim(),
          enlace_cliente: enlaceCliente || null,
          enlace_interno: null,
          solicitud_batch_id: solicitudBatchId,
          tarea_revision_id: null, // se actualiza al crear la tarea más abajo
          estatus: 'pendiente',
          created_by: createdBy,
          created_by_nombre: createdByNombre,
        },
        select: { id: true, nombre_articulo: true },
      });

      // Circuitos de la carpeta (M:N). createMany no soporta skipDuplicates
      // en MySQL con Prisma 5 para unique composite, pero el UNIQUE garantiza
      // que no se dupliquen. Si acaso, el catch de la tx los atrapa.
      await tx.prueba_color_carpeta_circuito.createMany({
        data: c.sc_ids.map(scId => ({ carpeta_id: carpeta.id, sc_id: scId })),
      });

      // Pruebas (artes) dentro de la carpeta. sc_id usa el primer circuito
      // como "representativo" (la relación real está en la M:N), carpeta_id
      // enlaza al modelo nuevo. version crece con N artes dentro de la carpeta.
      const scRepresentativo = c.sc_ids[0];
      const pruebasIds: number[] = [];
      let v = 1;
      // Aylin/IMU 2026-12-15 (vía Jos): carpeta sin artes = solo enlace del
      // cliente. Se crea UNA prueba "enlace" (archivo vacío y enlace_externo =
      // enlace cliente, como las pruebas legacy por link) para que revisión,
      // aprobación y seguimiento sigan funcionando igual. Diseño revisa desde
      // el link y al aprobar puede adjuntar el arte final.
      // Jos 2026-12-17 (ticket IMU 82501): un arte con puro nombre (sin
      // archivo) también es una versión: se crea con archivo vacío y con el
      // enlace del cliente de la carpeta como enlace_externo (igual que la
      // prueba "enlace"), respetando el nombre que capturó el usuario. Antes
      // el front los descartaba y solo quedaba la prueba "Enlace del cliente".
      const artesACrear: Array<{ archivo: string; archivo_data: string | null; nombre_arte: string; enlace_externo: string | null; formato: string | null; referencia: string | null }> =
        c.artes.length > 0
          ? c.artes.map(a => {
              const archivo = (a.archivo || '').trim();
              return {
                archivo,
                archivo_data: archivo ? (a.archivo_data || null) : null,
                nombre_arte: a.nombre_arte.trim(),
                enlace_externo: archivo ? null : (enlaceCliente || null),
                formato: (a.formato || '').trim() || null,
                referencia: (a.referencia || '').trim() || null,
              };
            })
          : [{ archivo: '', archivo_data: null, nombre_arte: 'Enlace del cliente', enlace_externo: enlaceCliente || null, formato: null, referencia: null }];
      for (const a of artesACrear) {
        const prueba = await tx.pruebas_color.create({
          data: {
            propuesta_id: propuestaId,
            sc_id: scRepresentativo,
            campania_id: campaniaId,
            reserva_id: null,
            archivo: a.archivo,
            archivo_data: a.archivo_data,
            // Jos 2026-12-01: enlace_externo por arte queda deprecado — los
            // enlaces viven ahora en la carpeta (cliente + interno). Solo la
            // prueba "enlace" de una carpeta sin artes lo trae (2026-12-15).
            enlace_externo: a.enlace_externo,
            nombre_arte: a.nombre_arte,
            formato: a.formato,
            referencia: a.referencia,
            notas: input.notas || null,
            estatus: 'revision_artes',
            tipo,
            version: v,
            carpeta_id: carpeta.id,
            created_by: createdBy,
            created_by_nombre: createdByNombre,
          },
          select: { id: true },
        });
        pruebasIds.push(prueba.id);
        todasPruebasIds.push(prueba.id);
        v += 1;
      }

      carpetasCreadas.push({
        id: carpeta.id,
        nombre_articulo: carpeta.nombre_articulo,
        sc_ids: [...c.sc_ids],
        pruebas_ids: pruebasIds,
      });
    }
  });

  // UNA sola tarea de Revisión para TODAS las carpetas de la solicitud. Pasa
  // multiCarpeta en contenido para que el front sepa pintar la vista de
  // carpetas en vez del batch plano. Resumen mostrado en titulo/descripcion.
  let tareaRevisionId: number | null = null;
  try {
    const primeraCarpeta = carpetasCreadas[0];
    const scPrimario = primeraCarpeta.sc_ids[0];
    const scDatos = carasById.get(scPrimario);
    const totalArtes = todasPruebasIds.length;
    const totalCarpetas = carpetasCreadas.length;
    const detalleCarpetas = carpetasCreadas
      .map(cc => `${cc.nombre_articulo} (${cc.pruebas_ids.length} arte${cc.pruebas_ids.length === 1 ? '' : 's'})`)
      .join(', ');

    tareaRevisionId = await crearTareaRevisionArteMultiCarpeta({
      pruebasIds: todasPruebasIds,
      carpetasIds: carpetasCreadas.map(cc => cc.id),
      propuestaId,
      solicitanteNombre: createdByNombre,
      solicitanteId: createdBy,
      scPrimario,
      articuloPrimario: scDatos?.articulo || primeraCarpeta.nombre_articulo,
      formatoPrimario: scDatos?.formato || null,
      ciudadPrimario: scDatos?.ciudad || null,
      resumenCarpetas: detalleCarpetas,
      totalCarpetas,
      totalArtes,
      tipo,
    });
  } catch (e) {
    console.error('[pruebasColor.crearSolicitudCarpetas] crear tarea revision multi-carpeta falló:', e);
  }

  if (tareaRevisionId) {
    try {
      // Propaga tarea a cada carpeta + a cada prueba del batch.
      await prisma.prueba_color_carpeta.updateMany({
        where: { id: { in: carpetasCreadas.map(cc => cc.id) } },
        data: { tarea_revision_id: tareaRevisionId },
      });
      await prisma.pruebas_color.updateMany({
        where: { id: { in: todasPruebasIds } },
        data: { tarea_revision_id: tareaRevisionId },
      });
    } catch (e) {
      console.error('[pruebasColor.crearSolicitudCarpetas] enlazar tarea_revision_id falló:', e);
    }
  }

  try {
    await logHistorial({
      tipo: 'Propuesta',
      refId: propuestaId,
      accion: `Solicitó ${tipo === 'revision_anticipada' ? 'revisión anticipada' : 'prueba de color'} con ${carpetasCreadas.length} artículo(s) y ${todasPruebasIds.length} arte(s)`,
      usuario: createdByNombre,
      usuarioId: createdBy,
      origen: 'pruebas_color',
      extras: {
        solicitud_batch_id: solicitudBatchId,
        tarea_revision_id: tareaRevisionId,
        carpetas: carpetasCreadas.map(cc => ({ id: cc.id, articulo: cc.nombre_articulo, sc_ids: cc.sc_ids, pruebas: cc.pruebas_ids.length })),
        campaniaId,
      },
    });
  } catch (e) {
    console.error('[pruebasColor.crearSolicitudCarpetas] logHistorial falló:', e);
  }

  try {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: tareaRevisionId,
      tipo: tipo === 'revision_anticipada' ? 'Revisión Anticipada' : 'Prueba de Color',
      propuestaId,
      solicitudBatchId,
    });
  } catch (e) {
    console.error('[pruebasColor.crearSolicitudCarpetas] emitToAll falló:', e);
  }

  return {
    solicitud_batch_id: solicitudBatchId,
    tarea_revision_id: tareaRevisionId,
    carpetas: carpetasCreadas,
  };
}

// Jos 2026-12-01: variante de crearTareaRevisionArte que acepta multi-carpeta.
// Reusa la estructura de contenido pero añade carpetasIds + esMultiCarpeta
// para que el front resuelva el modal nuevo.
async function crearTareaRevisionArteMultiCarpeta(opts: {
  pruebasIds: number[];
  carpetasIds: number[];
  propuestaId: number;
  solicitanteNombre: string;
  solicitanteId: number;
  scPrimario: number;
  articuloPrimario: string | null;
  formatoPrimario: string | null;
  ciudadPrimario: string | null;
  resumenCarpetas: string;
  totalCarpetas: number;
  totalArtes: number;
  tipo: string | null;
}): Promise<number | null> {
  const usuariosDiseno = await prisma.usuario.findMany({
    where: {
      deleted_at: null,
      OR: [
        { user_role: 'Coordinador de Diseño' },
        { user_role: 'Coordinador de Diseno' },
        { user_role: 'Diseñador' },
        { user_role: 'Diseñadores' },
      ],
    },
    select: { id: true, nombre: true, user_role: true },
  });
  if (usuariosDiseno.length === 0) {
    console.warn('[pruebasColor] Sin usuarios de Diseño configurados — solicitud multi-carpeta guardada sin tarea.');
    return null;
  }
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now); fechaFin.setDate(fechaFin.getDate() + 3);
  // Jos 2026-12-17 (Asana 1216760439486661): título corto + responsable =
  // solicitante (ver crearTareaRevisionArte).
  const titulo = await tituloTareaRevision(opts.tipo, opts.propuestaId);

  const detalleCircuito = [opts.articuloPrimario, opts.formatoPrimario, opts.ciudadPrimario].filter(Boolean).join(' · ') || `#${opts.scPrimario}`;
  const descripcion = [
    `${opts.solicitanteNombre} solicitó una revisión anticipada con ${opts.totalCarpetas} artículo${opts.totalCarpetas === 1 ? '' : 's'} (${opts.totalArtes} arte${opts.totalArtes === 1 ? '' : 's'} en total).`,
    `Artículos: ${opts.resumenCarpetas}.`,
    `Revisa cada arte y aprueba o rechaza antes de cerrar la tarea.`,
  ].join(' ');

  const contenidoJson = {
    // Compat singular (algunas queries antiguas solo revisan pruebaColorId).
    pruebaColorId: opts.pruebasIds[0],
    pruebaColorIds: opts.pruebasIds,
    carpetaIds: opts.carpetasIds,
    esMultiCarpeta: true,
    scId: opts.scPrimario,
    propuestaId: opts.propuestaId,
    solicitanteId: opts.solicitanteId,
    origen: 'prueba_color_revision_multi_carpeta',
  };

  const tarea = await prisma.tareas.create({
    data: {
      tipo: 'Revisión de artes',
      titulo,
      descripcion,
      estatus: 'Pendiente',
      id_responsable: opts.solicitanteId,
      responsable: opts.solicitanteNombre,
      id_solicitud: '',
      id_propuesta: String(opts.propuestaId),
      campania_id: null,
      archivo: null,
      id_asignado: usuariosDiseno.map(u => u.id).join(','),
      asignado: usuariosDiseno.map(u => u.nombre).join(', '),
      contenido: JSON.stringify(contenidoJson),
      fecha_inicio: now,
      fecha_fin: fechaFin,
    },
    select: { id: true },
  });
  // detalleCircuito queda en el descripcion/contenido para visibilidad del
  // revisor; no existe columna propia en el modelo de tareas.
  void detalleCircuito;
  // Jos 2026-12-17 (Asana 1216760439486661): correo a Diseño por la Revisión.
  void enviarCorreoTareaAsignada(tarea.id, { excluirUsuarioId: opts.solicitanteId }).catch(e => console.error('[pruebasColor] correo Revisión (carpetas) falló:', e));
  return tarea.id;
}

// Listar carpetas de una propuesta con sus artes + circuitos resueltos. El
// front usa este listado para pintar el flujo nuevo de "carpetas" cuando
// detecta carpeta_id en las pruebas o cuando se abre una tarea multi-carpeta.
export async function listarCarpetasPorPropuesta(
  propuestaId: number,
  tipo?: TipoPrueba,
): Promise<Array<{
  id: number;
  nombre_articulo: string;
  tipo: string;
  enlace_cliente: string | null;
  enlace_interno: string | null;
  solicitud_batch_id: string | null;
  tarea_revision_id: number | null;
  estatus: string;
  created_at: Date;
  sc_ids: number[];
  pruebas: Array<{
    id: number;
    archivo: string;
    enlace_externo: string | null;
    nombre_arte: string | null;
    formato: string | null;
    referencia: string | null;
    estatus: string;
    version: number;
  }>;
}>> {
  const where: { propuesta_id: number; deleted_at: null; tipo?: string } = { propuesta_id: propuestaId, deleted_at: null };
  if (tipo) where.tipo = tipo;

  const carpetas = await prisma.prueba_color_carpeta.findMany({
    where,
    orderBy: { id: 'desc' },
  });
  if (carpetas.length === 0) return [];

  const carpetaIds = carpetas.map(c => c.id);
  const [circuitos, pruebas] = await Promise.all([
    prisma.prueba_color_carpeta_circuito.findMany({
      where: { carpeta_id: { in: carpetaIds } },
      select: { carpeta_id: true, sc_id: true },
    }),
    prisma.pruebas_color.findMany({
      where: { carpeta_id: { in: carpetaIds }, deleted_at: null },
      orderBy: { version: 'asc' },
      select: { id: true, carpeta_id: true, archivo: true, enlace_externo: true, nombre_arte: true, formato: true, referencia: true, estatus: true, version: true },
    }),
  ]);

  const scPorCarpeta = new Map<number, number[]>();
  for (const r of circuitos) {
    const arr = scPorCarpeta.get(r.carpeta_id) || [];
    arr.push(r.sc_id);
    scPorCarpeta.set(r.carpeta_id, arr);
  }
  const pruebasPorCarpeta = new Map<number, typeof pruebas>();
  for (const p of pruebas) {
    if (p.carpeta_id == null) continue;
    const arr = pruebasPorCarpeta.get(p.carpeta_id) || [];
    arr.push(p);
    pruebasPorCarpeta.set(p.carpeta_id, arr);
  }

  return carpetas.map(c => ({
    id: c.id,
    nombre_articulo: c.nombre_articulo,
    tipo: c.tipo,
    enlace_cliente: c.enlace_cliente,
    enlace_interno: c.enlace_interno,
    solicitud_batch_id: c.solicitud_batch_id,
    tarea_revision_id: c.tarea_revision_id,
    estatus: c.estatus,
    created_at: c.created_at,
    sc_ids: scPorCarpeta.get(c.id) || [],
    pruebas: (pruebasPorCarpeta.get(c.id) || []).map(p => ({
      id: p.id,
      archivo: p.archivo,
      enlace_externo: p.enlace_externo,
      nombre_arte: p.nombre_arte,
      formato: p.formato,
      referencia: p.referencia,
      estatus: p.estatus,
      version: p.version,
    })),
  }));
}

// Jos 2026-12-01: actualizar enlace cliente de una carpeta (editable desde
// la tarea de revision). Solo el creador o un admin pueden editarlo.
export async function actualizarEnlaceClienteCarpeta(input: {
  carpetaId: number;
  enlaceCliente: string | null;
  userId: number;
  rol: string | null | undefined;
}): Promise<{ id: number; enlace_cliente: string | null }> {
  const carpeta = await prisma.prueba_color_carpeta.findFirst({
    where: { id: input.carpetaId, deleted_at: null },
    select: { id: true, created_by: true, enlace_cliente: true },
  });
  if (!carpeta) throw new Error('Carpeta no encontrada');
  const esCreador = carpeta.created_by === input.userId;
  const esAdmin = input.rol === 'Administrador' || input.rol === 'DEV';
  if (!esCreador && !esAdmin) throw new Error('Solo el creador puede editar el enlace cliente');

  const clean = input.enlaceCliente == null ? null : String(input.enlaceCliente).trim() || null;
  const upd = await prisma.prueba_color_carpeta.update({
    where: { id: input.carpetaId },
    data: { enlace_cliente: clean },
    select: { id: true, enlace_cliente: true },
  });
  return upd;
}

// Jos 2026-12-01 (Fase 4): actualizar enlace interno de una carpeta. Lo pone
// Diseño al aprobar/rechazar masivamente la carpeta. Es el ÚNICO enlace que
// se propaga a las tareas de impresion/recepcion (el enlace_cliente queda
// atras en la fase de revision).
export async function actualizarEnlaceInternoCarpeta(input: {
  carpetaId: number;
  enlaceInterno: string | null;
  userId: number;
  rol: string | null | undefined;
}): Promise<{ id: number; enlace_interno: string | null }> {
  if (!puedeRevisarPruebaColor(input.rol)) {
    throw new Error('Solo Diseño puede editar el enlace interno');
  }
  const carpeta = await prisma.prueba_color_carpeta.findFirst({
    where: { id: input.carpetaId, deleted_at: null },
    select: { id: true, enlace_interno: true },
  });
  if (!carpeta) throw new Error('Carpeta no encontrada');

  const clean = input.enlaceInterno == null ? null : String(input.enlaceInterno).trim() || null;
  const upd = await prisma.prueba_color_carpeta.update({
    where: { id: input.carpetaId },
    data: { enlace_interno: clean },
    select: { id: true, enlace_interno: true },
  });
  return upd;
}

// Jos 2026-12-01 (Fase 4): obtener las carpetas de una tarea de revisión
// multi-carpeta, con sus artes + circuitos resueltos. El modal de atención
// lo consume para agrupar la vista por carpeta.
export async function listarCarpetasPorTarea(tareaId: number): Promise<Array<{
  id: number;
  nombre_articulo: string;
  tipo: string;
  enlace_cliente: string | null;
  enlace_interno: string | null;
  solicitud_batch_id: string | null;
  tarea_revision_id: number | null;
  estatus: string;
  sc_ids: number[];
  pruebas: Array<{ id: number; archivo: string; enlace_externo: string | null; nombre_arte: string | null; formato: string | null; referencia: string | null; estatus: string; version: number }>;
}>> {
  const carpetas = await prisma.prueba_color_carpeta.findMany({
    where: { tarea_revision_id: tareaId, deleted_at: null },
    orderBy: { id: 'asc' },
  });
  if (carpetas.length === 0) return [];

  const carpetaIds = carpetas.map(c => c.id);
  const [circuitos, pruebas] = await Promise.all([
    prisma.prueba_color_carpeta_circuito.findMany({
      where: { carpeta_id: { in: carpetaIds } },
      select: { carpeta_id: true, sc_id: true },
    }),
    prisma.pruebas_color.findMany({
      where: { carpeta_id: { in: carpetaIds }, deleted_at: null },
      orderBy: { version: 'asc' },
      select: { id: true, carpeta_id: true, archivo: true, enlace_externo: true, nombre_arte: true, formato: true, referencia: true, estatus: true, version: true },
    }),
  ]);

  const scPorCarpeta = new Map<number, number[]>();
  for (const r of circuitos) {
    const arr = scPorCarpeta.get(r.carpeta_id) || [];
    arr.push(r.sc_id);
    scPorCarpeta.set(r.carpeta_id, arr);
  }
  const pruebasPorCarpeta = new Map<number, typeof pruebas>();
  for (const p of pruebas) {
    if (p.carpeta_id == null) continue;
    const arr = pruebasPorCarpeta.get(p.carpeta_id) || [];
    arr.push(p);
    pruebasPorCarpeta.set(p.carpeta_id, arr);
  }

  return carpetas.map(c => ({
    id: c.id,
    nombre_articulo: c.nombre_articulo,
    tipo: c.tipo,
    enlace_cliente: c.enlace_cliente,
    enlace_interno: c.enlace_interno,
    solicitud_batch_id: c.solicitud_batch_id,
    tarea_revision_id: c.tarea_revision_id,
    estatus: c.estatus,
    sc_ids: scPorCarpeta.get(c.id) || [],
    pruebas: (pruebasPorCarpeta.get(c.id) || []).map(p => ({
      id: p.id,
      archivo: p.archivo,
      enlace_externo: p.enlace_externo,
      nombre_arte: p.nombre_arte,
      formato: p.formato,
      referencia: p.referencia,
      estatus: p.estatus,
      version: p.version,
    })),
  }));
}

// Jos 2026-12-17 (Asana 1216760439486661): Diseño (o el solicitante) agrega un
// arte a una carpeta mientras la Revisión sigue abierta. El arte nace pendiente
// (revision_artes), se suma a contenido.pruebaColorIds de la misma tarea y hay
// que aprobarlo o rechazarlo antes de finalizar. created_by se conserva como el
// solicitante de la carpeta para que Corrección/Seguimiento le lleguen a él.
export async function agregarArteACarpeta(input: {
  carpetaId: number;
  archivo: string;
  archivo_data?: string | null;
  enlace_externo?: string | null;
  nombre_arte: string;
  formato?: string | null;
  referencia?: string | null;
  userId: number;
  userNombre: string;
}): Promise<{ id: number; version: number; tarea_revision_id: number | null }> {
  const { carpetaId, userId, userNombre } = input;
  const carpeta = await prisma.prueba_color_carpeta.findFirst({ where: { id: carpetaId, deleted_at: null } });
  if (!carpeta) throw new Error('Carpeta no encontrada');
  const nombreArte = (input.nombre_arte || '').trim();
  const archivo = (input.archivo || '').trim();
  if (!nombreArte && !archivo) throw new Error('Indica el nombre del arte o sube un archivo');

  let tarea: { id: number; estatus: string | null; contenido: string | null } | null = null;
  if (carpeta.tarea_revision_id) {
    tarea = await prisma.tareas.findUnique({
      where: { id: carpeta.tarea_revision_id },
      select: { id: true, estatus: true, contenido: true },
    });
    const estatusBajo = String(tarea?.estatus || '').toLowerCase();
    if (!tarea || ['atendido', 'rechazado', 'finalizada', 'finalizado', 'cerrada', 'cerrado', 'cancelado'].includes(estatusBajo)) {
      throw new Error('La revisión de esta carpeta ya está cerrada; pide un reenvío o una solicitud nueva');
    }
  }

  const circuitos = await prisma.prueba_color_carpeta_circuito.findMany({
    where: { carpeta_id: carpetaId },
    select: { sc_id: true },
    orderBy: { sc_id: 'asc' },
  });
  const scRepresentativo = circuitos[0]?.sc_id;
  if (!scRepresentativo) throw new Error('La carpeta no tiene circuitos');
  const hermanas = await prisma.pruebas_color.findMany({
    where: { carpeta_id: carpetaId, deleted_at: null },
    select: { id: true, version: true, campania_id: true },
  });
  const version = hermanas.reduce((m, p) => Math.max(m, p.version), 0) + 1;
  const campaniaId = hermanas.find(p => p.campania_id != null)?.campania_id ?? await resolverCampaniaIdDePropuesta(carpeta.propuesta_id);
  const enlace = (input.enlace_externo || '').trim() || (archivo ? null : (carpeta.enlace_cliente || null));

  const prueba = await prisma.pruebas_color.create({
    data: {
      propuesta_id: carpeta.propuesta_id,
      sc_id: scRepresentativo,
      campania_id: campaniaId,
      reserva_id: null,
      archivo,
      archivo_data: archivo ? (input.archivo_data || null) : null,
      enlace_externo: enlace,
      nombre_arte: nombreArte || `Arte v${version}`,
      formato: (input.formato || '').trim() || null,
      referencia: (input.referencia || '').trim() || null,
      notas: `Agregado por ${userNombre} durante la revisión.`,
      estatus: 'revision_artes',
      tipo: carpeta.tipo,
      version,
      carpeta_id: carpeta.id,
      tarea_revision_id: carpeta.tarea_revision_id,
      created_by: carpeta.created_by,
      created_by_nombre: carpeta.created_by_nombre,
    },
    select: { id: true },
  });

  if (tarea) {
    try {
      const contenido: Record<string, unknown> = (() => {
        try { return tarea!.contenido ? (JSON.parse(tarea!.contenido) as Record<string, unknown>) : {}; } catch { return {}; }
      })();
      const idsPrevios: number[] = Array.isArray(contenido.pruebaColorIds)
        ? (contenido.pruebaColorIds as unknown[]).map(v => Number(v)).filter(n => Number.isFinite(n) && n > 0)
        : (Number(contenido.pruebaColorId) > 0 ? [Number(contenido.pruebaColorId)] : []);
      if (!idsPrevios.includes(prueba.id)) idsPrevios.push(prueba.id);
      contenido.pruebaColorIds = idsPrevios;
      if (!contenido.pruebaColorId) contenido.pruebaColorId = idsPrevios[0];
      await prisma.tareas.update({ where: { id: tarea.id }, data: { contenido: JSON.stringify(contenido) } });
    } catch (e) {
      console.error('[pruebasColor.agregarArteACarpeta] no se pudo ligar el arte a la tarea:', e);
    }
  }

  try {
    await logHistorial({
      tipo: 'Propuesta',
      refId: carpeta.propuesta_id,
      accion: `Agregó el arte "${nombreArte || `v${version}`}" (v${version}) a la carpeta ${carpeta.nombre_articulo} durante la revisión`,
      usuario: userNombre,
      usuarioId: userId,
      origen: 'pruebas_color',
      extras: { pruebaId: prueba.id, carpetaId: carpeta.id, tareaRevisionId: carpeta.tarea_revision_id, formato: (input.formato || '').trim() || null },
    });
  } catch (e) {
    console.error('[pruebasColor.agregarArteACarpeta] logHistorial falló:', e);
  }

  return { id: prueba.id, version, tarea_revision_id: carpeta.tarea_revision_id };
}

// Jos 2026-12-17 (Asana 1216760439486661): editar un arte que sigue pendiente
// de revisión (nombre, formato, enlace, referencia y/o reemplazar el archivo)
// sin cambiar versión ni estatus. Lo usa Diseño desde la tarea de Revisión; el
// creador y los administradores también pueden.
export async function editarArtePrueba(input: {
  pruebaId: number;
  nombre_arte?: string | null;
  formato?: string | null;
  enlace_externo?: string | null;
  referencia?: string | null;
  archivo?: string | null;
  archivo_data?: string | null;
  userId: number;
  userNombre: string;
  puedeEditarCualquiera: boolean;
}) {
  const prueba = await prisma.pruebas_color.findFirst({ where: { id: input.pruebaId, deleted_at: null } });
  if (!prueba) throw new Error('Prueba no encontrada');
  if (!input.puedeEditarCualquiera && prueba.created_by !== input.userId) throw new Error('No tienes permiso para editar este arte');
  if (prueba.estatus !== 'revision_artes' && prueba.estatus !== 'solicitada') {
    throw new Error(`Solo se puede editar un arte pendiente de revisión (estatus actual: ${prueba.estatus})`);
  }

  const data: { nombre_arte?: string; formato?: string | null; enlace_externo?: string | null; referencia?: string | null; archivo?: string; archivo_data?: string | null } = {};
  const cambios: string[] = [];
  if (input.nombre_arte !== undefined) {
    const n = (input.nombre_arte || '').trim();
    if (!n) throw new Error('El nombre del arte no puede quedar vacío');
    if (n !== (prueba.nombre_arte || '')) { data.nombre_arte = n; cambios.push(`nombre "${prueba.nombre_arte || ''}" a "${n}"`); }
  }
  if (input.formato !== undefined) {
    const f = (input.formato || '').trim() || null;
    if (f !== (prueba.formato || null)) { data.formato = f; cambios.push(`formato "${prueba.formato || ''}" a "${f || ''}"`); }
  }
  if (input.enlace_externo !== undefined) {
    const e = (input.enlace_externo || '').trim() || null;
    if (e !== (prueba.enlace_externo || null)) { data.enlace_externo = e; cambios.push('enlace'); }
  }
  if (input.referencia !== undefined) {
    const r = (input.referencia || '').trim() || null;
    if (r !== (prueba.referencia || null)) { data.referencia = r; cambios.push(r ? 'referencia adjunta' : 'referencia quitada'); }
  }
  if (input.archivo !== undefined) {
    const a = (input.archivo || '').trim();
    if (a && a !== prueba.archivo) { data.archivo = a; data.archivo_data = input.archivo_data || null; cambios.push('archivo reemplazado'); }
  }
  if (cambios.length === 0) return prueba;

  const updated = await prisma.pruebas_color.update({ where: { id: prueba.id }, data });
  try {
    await logHistorial({
      tipo: 'Propuesta',
      refId: prueba.propuesta_id,
      accion: `Editó el arte "${updated.nombre_arte || `#${prueba.id}`}" (v${prueba.version}) en revisión: ${cambios.join(', ')}`,
      usuario: input.userNombre,
      usuarioId: input.userId,
      origen: 'pruebas_color',
      extras: { pruebaId: prueba.id, carpetaId: prueba.carpeta_id, tareaRevisionId: prueba.tarea_revision_id, cambios },
    });
  } catch (e) {
    console.error('[pruebasColor.editarArtePrueba] logHistorial falló:', e);
  }
  return updated;
}
