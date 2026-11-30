// Controller del Chat de Autorizaciones DG/DCM.
// Jos 2026-11-30 (Asana #1220488881277680).
//
// Flujo: el asesor manda una solicitud a autorización → DG/DCM revisa → si
// surge una duda cualquiera de los dos puede escribir en el chat ligado a
// `idquote`. El chat se congela cuando TODAS las caras quedan aprobado /
// rechazado (derivado de solicitudCaras.autorizacion_dg/dcm).
//
// Permisos: solo DG/DCM y el asesor creador de la solicitud (otros roles 403).
// Reutiliza el patrón de ticket_chat (controllers/tickets.controller.ts).

import { Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { AuthRequest } from '../types';
import { getIO, SOCKET_EVENTS } from '../config/socket';

const prisma = new PrismaClient();

// ─── Helpers ──────────────────────────────────────────────────────────────

// Lee la solicitud a la que pertenece el idquote (idquote = propuesta.id).
// Regresa el id del asesor creador para los checks de permiso y la
// notificación cuando el DG escribe el primer mensaje.
async function resolverSolicitudDelIdquote(idquote: string): Promise<{
  solicitudId: number | null;
  asesorId: number | null;
  asesorNombre: string | null;
} | null> {
  const propuestaId = parseInt(idquote);
  if (!Number.isFinite(propuestaId)) return null;
  const propuesta = await prisma.propuesta.findUnique({
    where: { id: propuestaId },
    select: { solicitud_id: true },
  });
  if (!propuesta) return null;
  const sol = await prisma.solicitud.findUnique({
    where: { id: propuesta.solicitud_id },
    select: { id: true, usuario_id: true, nombre_usuario: true },
  });
  if (!sol) return null;
  return {
    solicitudId: sol.id,
    asesorId: sol.usuario_id ?? null,
    asesorNombre: sol.nombre_usuario,
  };
}

// Permisos: DG/DCM (por puesto) o el asesor creador.
function esDirectorPorPuesto(puesto: string | null | undefined): { dg: boolean; dcm: boolean } {
  const p = (puesto || '').toUpperCase().trim();
  const dg = p === 'DG' || p === 'DIRECTOR GENERAL' || p === 'DIRECCIÓN GENERAL' || p === 'DIRECCION GENERAL';
  const dcm =
    p === 'DCM' ||
    p === 'DIRECTOR COMERCIAL' ||
    p === 'DIRECCIÓN COMERCIAL' ||
    p === 'DIRECCION COMERCIAL' ||
    p === 'DIRECTOR COMERCIAL AEROPUERTO';
  return { dg, dcm };
}

async function puedeAccederChat(
  userId: number,
  idquote: string,
): Promise<{ allowed: boolean; esAsesor: boolean; esDG: boolean; esDCM: boolean }> {
  const [usuario, sol] = await Promise.all([
    prisma.usuario.findUnique({ where: { id: userId }, select: { puesto: true } }),
    resolverSolicitudDelIdquote(idquote),
  ]);
  const { dg, dcm } = esDirectorPorPuesto(usuario?.puesto ?? null);
  const esAsesor = !!sol && sol.asesorId === userId;
  return { allowed: dg || dcm || esAsesor, esAsesor, esDG: dg, esDCM: dcm };
}

// true cuando TODAS las caras ya están resueltas (no queda ninguna pendiente),
// o sea el chat está congelado. Si alguna cara sigue pendiente, el chat
// acepta mensajes nuevos.
async function chatEstaCongelado(idquote: string): Promise<boolean> {
  const caras = await prisma.solicitudCaras.findMany({
    where: { idquote },
    select: { autorizacion_dg: true, autorizacion_dcm: true },
  });
  if (caras.length === 0) return false;
  return caras.every(c => c.autorizacion_dg !== 'pendiente' && c.autorizacion_dcm !== 'pendiente');
}

// ─── Endpoints ────────────────────────────────────────────────────────────

export const getAutorizacionChat = async (req: AuthRequest, res: Response) => {
  try {
    const { idquote } = req.params;
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'No autenticado' });

    const perm = await puedeAccederChat(userId, idquote);
    if (!perm.allowed) return res.status(403).json({ success: false, error: 'Sin permiso para ver este chat' });

    const [mensajes, congelado] = await Promise.all([
      prisma.autorizacion_chat.findMany({
        where: { idquote },
        orderBy: { created_at: 'asc' },
      }),
      chatEstaCongelado(idquote),
    ]);

    res.json({ success: true, data: { mensajes, congelado } });
  } catch (error) {
    console.error('[autorizacionChat] Error getAutorizacionChat:', error);
    res.status(500).json({ success: false, error: 'Error al obtener chat de autorización' });
  }
};

export const createAutorizacionChatMessage = async (req: AuthRequest, res: Response) => {
  try {
    const { idquote } = req.params;
    const userId = req.user?.userId;
    const userName = req.user?.nombre || 'Usuario';
    const { mensaje, archivo_url, archivo_nombre, archivo_tipo } = req.body as {
      mensaje?: string;
      archivo_url?: string;
      archivo_nombre?: string;
      archivo_tipo?: string;
    };

    if (!userId) return res.status(401).json({ success: false, error: 'No autenticado' });
    if (!mensaje && !archivo_url) {
      return res.status(400).json({ success: false, error: 'Mensaje o archivo requerido' });
    }

    const perm = await puedeAccederChat(userId, idquote);
    if (!perm.allowed) return res.status(403).json({ success: false, error: 'Sin permiso para escribir en este chat' });

    // Congelado: ya no se puede escribir — el histórico queda visible pero
    // nuevos mensajes se rechazan.
    const congelado = await chatEstaCongelado(idquote);
    if (congelado) {
      return res
        .status(409)
        .json({ success: false, error: 'El chat está cerrado: la autorización ya fue resuelta.' });
    }

    const sol = await resolverSolicitudDelIdquote(idquote);

    const nuevoMensaje = await prisma.autorizacion_chat.create({
      data: {
        idquote,
        solicitud_id: sol?.solicitudId ?? null,
        usuario_id: userId,
        usuario_nombre: userName,
        es_sistema: false,
        mensaje: mensaje || null,
        archivo_url: archivo_url || null,
        archivo_nombre: archivo_nombre || null,
        archivo_tipo: archivo_tipo || null,
      },
    });

    // El autor ya leyó su propio mensaje.
    await prisma.autorizacion_chat_vistas.upsert({
      where: { idquote_usuario_id: { idquote, usuario_id: userId } },
      create: { idquote, usuario_id: userId, ultimo_mensaje_leido_id: nuevoMensaje.id },
      update: { ultimo_mensaje_leido_id: nuevoMensaje.id },
    });

    // Socket: notifica al room del chat y al usuario destinatario.
    try {
      const io = getIO();
      io.to(`autorizacion-chat-${idquote}`).emit(SOCKET_EVENTS.AUTORIZACION_CHAT_NUEVO, nuevoMensaje);

      // Si el que escribió es DG/DCM, avisar al asesor (y crear la tarea de
      // bandeja si aún no existe para que le suene la campanita). Si escribió
      // el asesor, avisar a los directores que ya estén involucrados.
      if (sol?.asesorId && sol.asesorId !== userId && (perm.esDG || perm.esDCM)) {
        io.to(`user-notifications-${sol.asesorId}`).emit(SOCKET_EVENTS.AUTORIZACION_CHAT_NUEVO, { idquote });

        // Crear tarea "Autorización DG - Chat" al asesor en su primer mensaje
        // del director — mismo patrón que tickets: la tarea nace cuando hay
        // algo que leer (feedback Akary 2026-11-30).
        const yaExiste = await prisma.tareas.findFirst({
          where: {
            tipo: 'Autorización DG - Chat',
            id_propuesta: idquote,
          },
          select: { id: true },
        });
        if (!yaExiste) {
          const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
          const fechaFin = new Date(now);
          fechaFin.setDate(fechaFin.getDate() + 3);
          await prisma.tareas.create({
            data: {
              tipo: 'Autorización DG - Chat',
              titulo: `Mensaje del director en la autorización #${idquote}`,
              descripcion: `Tienes un mensaje del director en el chat de la autorización de la solicitud #${idquote}. Abre la tarea para responder.`,
              estatus: 'Pendiente',
              id_responsable: userId,
              responsable: userName,
              id_solicitud: sol.solicitudId ? String(sol.solicitudId) : '',
              id_propuesta: idquote,
              id_asignado: String(sol.asesorId),
              asignado: sol.asesorNombre || '',
              contenido: JSON.stringify({ origen: 'autorizacion_chat', idquote, solicitudId: sol.solicitudId }),
              fecha_inicio: now,
              fecha_fin: fechaFin,
            },
          });
        }
      }
    } catch (socketErr) {
      console.error('[autorizacionChat] socket/notificación falló:', socketErr);
    }

    res.status(201).json({ success: true, data: nuevoMensaje });
  } catch (error) {
    console.error('[autorizacionChat] Error createAutorizacionChatMessage:', error);
    res.status(500).json({ success: false, error: 'Error al crear mensaje' });
  }
};

export const markAutorizacionChatRead = async (req: AuthRequest, res: Response) => {
  try {
    const { idquote } = req.params;
    const userId = req.user?.userId;
    const { ultimo_mensaje_id } = req.body as { ultimo_mensaje_id?: number };
    if (!userId) return res.status(401).json({ success: false, error: 'No autenticado' });

    const perm = await puedeAccederChat(userId, idquote);
    if (!perm.allowed) return res.status(403).json({ success: false, error: 'Sin permiso' });

    await prisma.autorizacion_chat_vistas.upsert({
      where: { idquote_usuario_id: { idquote, usuario_id: userId } },
      create: { idquote, usuario_id: userId, ultimo_mensaje_leido_id: ultimo_mensaje_id ?? null },
      update: { ultimo_mensaje_leido_id: ultimo_mensaje_id ?? null },
    });

    res.json({ success: true });
  } catch (error) {
    console.error('[autorizacionChat] Error markAutorizacionChatRead:', error);
    res.status(500).json({ success: false, error: 'Error al marcar como leído' });
  }
};

export const getAutorizacionChatUnreadCount = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'No autenticado' });

    // El asesor ve el conteo de autorizaciones donde él es dueño de la
    // solicitud. Para directores (DG/DCM) el conteo lo cubrimos en Fase 2.
    const solicitudes = await prisma.solicitud.findMany({
      where: { usuario_id: userId },
      select: { id: true },
    });
    const solicitudIds = solicitudes.map(s => s.id);
    if (solicitudIds.length === 0) return res.json({ success: true, data: { total: 0, porIdquote: {} } });
    const autorizaciones = await prisma.propuesta.findMany({
      where: { solicitud_id: { in: solicitudIds } },
      select: { id: true },
    });
    const idquotes = autorizaciones.map(p => String(p.id));
    if (idquotes.length === 0) return res.json({ success: true, data: { total: 0, porIdquote: {} } });

    const [mensajes, vistas] = await Promise.all([
      prisma.autorizacion_chat.findMany({
        where: { idquote: { in: idquotes } },
        orderBy: { id: 'desc' },
        select: { id: true, idquote: true, usuario_id: true },
      }),
      prisma.autorizacion_chat_vistas.findMany({
        where: { idquote: { in: idquotes }, usuario_id: userId },
        select: { idquote: true, ultimo_mensaje_leido_id: true },
      }),
    ]);

    const ultimoPorIdquote = new Map<string, { id: number; usuario_id: number }>();
    for (const m of mensajes) {
      if (!ultimoPorIdquote.has(m.idquote)) ultimoPorIdquote.set(m.idquote, { id: m.id, usuario_id: m.usuario_id });
    }
    const vistoPorIdquote = new Map(vistas.map(v => [v.idquote, v.ultimo_mensaje_leido_id ?? 0]));

    const porIdquote: Record<string, number> = {};
    let total = 0;
    for (const [idq, ult] of ultimoPorIdquote) {
      const leido = vistoPorIdquote.get(idq) ?? 0;
      // Si el último mensaje es mío no cuenta como no leído.
      if (ult.usuario_id === userId) continue;
      if (ult.id > leido) {
        porIdquote[idq] = 1;
        total++;
      }
    }

    res.json({ success: true, data: { total, porIdquote } });
  } catch (error) {
    console.error('[autorizacionChat] Error getAutorizacionChatUnreadCount:', error);
    res.status(500).json({ success: false, error: 'Error al contar no leídos' });
  }
};
