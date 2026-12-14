// Fase 2 del Chat de Autorizaciones DG/DCM (Jos 2026-11-24, Asana #1220488881277680).
// Correo resumen con los chats de autorización que tienen mensajes SIN LEER.
// Jos pidió que no se mande un correo por cada mensaje ("tipo spam") sino
// "algo que se ejecute durante el día": corre a las 9:00 y 16:00 CDMX, mismo
// horario que el resumen de autorizaciones pendientes (ver server.ts).
//
// Destinatarios por autorización: el asesor dueño de la solicitud y los
// directores involucrados (asignados en la tarea de Autorización DG/DCM o que
// ya escribieron en el chat). Un solo correo por persona con todas sus
// autorizaciones con mensajes nuevos; respeta la preferencia de correo de la
// categoría 'autorizacion_chat'. "Sin leer" = mensajes posteriores al último
// leído registrado en autorizacion_chat_vistas y que no escribió esa persona.
import prisma from '../utils/prisma';
import nodemailer from 'nodemailer';
import { correoPermitido } from '../utils/correoPrefs';

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: process.env.SMTP_PORT === '465',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  tls: { rejectUnauthorized: false },
});

const TIPOS_TAREA_AUTORIZACION = ['Autorización DG', 'Autorización DCM'];
// Solo chats con actividad en esta ventana: los viejos ya quedaron resueltos.
const DIAS_VENTANA = 30;

interface ItemResumen {
  idquote: string;
  nuevos: number;
  ultimoAutor: string;
  ultimoTexto: string;
  // Tarea que abre el chat: la 'Autorización DG - Chat' para el asesor, la de
  // Autorización DG/DCM para el director. Null → cae al listado de notificaciones.
  tareaId: number | null;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function enviarResumenChatAutorizaciones(): Promise<void> {
  const desde = new Date(Date.now() - DIAS_VENTANA * 24 * 60 * 60 * 1000);
  const mensajes = await prisma.autorizacion_chat.findMany({
    where: { created_at: { gte: desde }, es_sistema: false },
    orderBy: { id: 'asc' },
    select: { id: true, idquote: true, usuario_id: true, usuario_nombre: true, mensaje: true, archivo_nombre: true },
  });
  if (mensajes.length === 0) {
    console.log('[ResumenChatAutorizaciones] Sin mensajes recientes, no se envía nada');
    return;
  }

  const porIdquote = new Map<string, typeof mensajes>();
  for (const m of mensajes) {
    const arr = porIdquote.get(m.idquote) || [];
    arr.push(m);
    porIdquote.set(m.idquote, arr);
  }
  const idquotes = Array.from(porIdquote.keys());
  const propuestaIds = idquotes.map(q => parseInt(q)).filter(n => Number.isFinite(n));

  const [vistas, tareasAut, tareasChat, propuestas] = await Promise.all([
    prisma.autorizacion_chat_vistas.findMany({
      where: { idquote: { in: idquotes } },
      select: { idquote: true, usuario_id: true, ultimo_mensaje_leido_id: true },
    }),
    prisma.tareas.findMany({
      where: { id_propuesta: { in: idquotes }, tipo: { in: TIPOS_TAREA_AUTORIZACION } },
      select: { id: true, id_propuesta: true, id_asignado: true },
      orderBy: { id: 'desc' },
    }),
    prisma.tareas.findMany({
      where: { id_propuesta: { in: idquotes }, tipo: 'Autorización DG - Chat' },
      select: { id: true, id_propuesta: true },
      orderBy: { id: 'desc' },
    }),
    prisma.propuesta.findMany({
      where: { id: { in: propuestaIds } },
      select: { id: true, solicitud_id: true },
    }),
  ]);
  const solicitudes = await prisma.solicitud.findMany({
    where: { id: { in: propuestas.map(p => p.solicitud_id) } },
    select: { id: true, usuario_id: true },
  });
  const asesorPorSolicitud = new Map(solicitudes.map(s => [s.id, s.usuario_id]));
  const asesorPorIdquote = new Map<string, number | null>();
  for (const p of propuestas) asesorPorIdquote.set(String(p.id), asesorPorSolicitud.get(p.solicitud_id) ?? null);

  // `${idquote}|${usuarioId}` → id del último mensaje leído.
  const leidoPor = new Map<string, number>();
  for (const v of vistas) leidoPor.set(`${v.idquote}|${v.usuario_id}`, v.ultimo_mensaje_leido_id ?? 0);

  const tareaChatPorIdquote = new Map<string, number>();
  for (const t of tareasChat) {
    if (t.id_propuesta && !tareaChatPorIdquote.has(t.id_propuesta)) tareaChatPorIdquote.set(t.id_propuesta, t.id);
  }
  const tareaDeDirector = (idquote: string, directorId: number): number | null => {
    const propias = tareasAut.filter(t => t.id_propuesta === idquote);
    const mia = propias.find(t =>
      String(t.id_asignado || '').split(',').map(s => s.trim()).includes(String(directorId))
    );
    return mia?.id ?? propias[0]?.id ?? null;
  };

  // Participantes por autorización: asesor + directores involucrados.
  const pendientesPorUsuario = new Map<number, ItemResumen[]>();
  for (const [idquote, msgs] of porIdquote) {
    const asesorId = asesorPorIdquote.get(idquote) ?? null;
    const participantes = new Set<number>();
    if (asesorId != null) participantes.add(asesorId);
    for (const t of tareasAut) {
      if (t.id_propuesta !== idquote) continue;
      String(t.id_asignado || '')
        .split(',')
        .map(s => parseInt(s.trim()))
        .filter(n => Number.isFinite(n) && n > 0)
        .forEach(n => participantes.add(n));
    }
    for (const m of msgs) participantes.add(m.usuario_id);

    for (const usuarioId of participantes) {
      const leido = leidoPor.get(`${idquote}|${usuarioId}`) ?? 0;
      const nuevos = msgs.filter(m => m.id > leido && m.usuario_id !== usuarioId);
      if (nuevos.length === 0) continue;
      const ultimo = nuevos[nuevos.length - 1];
      const texto = (ultimo.mensaje || '').trim()
        || (ultimo.archivo_nombre ? `Adjuntó: ${ultimo.archivo_nombre}` : 'Archivo adjunto');
      const esAsesor = usuarioId === asesorId;
      const item: ItemResumen = {
        idquote,
        nuevos: nuevos.length,
        ultimoAutor: ultimo.usuario_nombre,
        ultimoTexto: texto.length > 140 ? `${texto.slice(0, 140)}…` : texto,
        tareaId: esAsesor ? (tareaChatPorIdquote.get(idquote) ?? null) : tareaDeDirector(idquote, usuarioId),
      };
      const arr = pendientesPorUsuario.get(usuarioId) || [];
      arr.push(item);
      pendientesPorUsuario.set(usuarioId, arr);
    }
  }

  if (pendientesPorUsuario.size === 0) {
    console.log('[ResumenChatAutorizaciones] Nadie tiene mensajes sin leer');
    return;
  }

  const usuarios = await prisma.usuario.findMany({
    where: { id: { in: Array.from(pendientesPorUsuario.keys()) }, deleted_at: null },
    select: { id: true, nombre: true, correo_electronico: true },
  });

  let enviados = 0;
  for (const u of usuarios) {
    const items = pendientesPorUsuario.get(u.id);
    if (!items || items.length === 0 || !u.correo_electronico) continue;
    if (!(await correoPermitido(u.id, 'notificacion', 'autorizacion_chat'))) continue;
    try {
      await enviarCorreoResumenChat(u.correo_electronico, u.nombre, items);
      enviados++;
    } catch (err) {
      console.error(`[ResumenChatAutorizaciones] Error enviando a ${u.correo_electronico}:`, err);
    }
  }
  console.log(`[ResumenChatAutorizaciones] Enviados ${enviados} correos (${pendientesPorUsuario.size} usuarios con mensajes sin leer)`);
}

async function enviarCorreoResumenChat(email: string, nombre: string, items: ItemResumen[]): Promise<void> {
  const frontUrl = process.env.FRONTEND_URL?.split(',')[0]?.trim() || 'https://app.qeb.mx';
  const totalNuevos = items.reduce((acc, it) => acc + it.nuevos, 0);
  const filas = items.map(it => {
    const link = it.tareaId ? `${frontUrl}/notificaciones?tareaId=${it.tareaId}` : `${frontUrl}/notificaciones`;
    const plural = it.nuevos === 1 ? '' : 's';
    return `
            <tr>
              <td style="padding:12px 16px;border-bottom:1px solid #e5e7eb;">
                <div style="font-size:14px;font-weight:600;color:#1f2937;">Autorización #${escapeHtml(it.idquote)} <span style="color:#6366f1;">· ${it.nuevos} mensaje${plural} nuevo${plural}</span></div>
                <div style="font-size:13px;color:#4b5563;margin-top:4px;"><strong>${escapeHtml(it.ultimoAutor)}:</strong> ${escapeHtml(it.ultimoTexto)}</div>
                <a href="${link}" style="display:inline-block;margin-top:8px;font-size:13px;color:#6366f1;text-decoration:none;font-weight:600;">Abrir chat</a>
              </td>
            </tr>`;
  }).join('');

  const htmlBody = `
  <!DOCTYPE html>
  <html>
  <body style="margin:0;padding:0;font-family:Arial,sans-serif;background-color:#f3f4f6;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f3f4f6;padding:24px 0;">
      <tr>
        <td align="center">
          <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 4px 6px rgba(0,0,0,0.1);">
            <tr>
              <td style="background:linear-gradient(135deg,#4f46e5 0%,#6366f1 100%);padding:28px 40px;color:#ffffff;">
                <h1 style="margin:0;font-size:20px;font-weight:600;">Chat de autorizaciones QEB</h1>
                <p style="margin:8px 0 0 0;color:#e0e7ff;font-size:14px;">Tienes ${totalNuevos} mensaje${totalNuevos === 1 ? '' : 's'} sin leer en ${items.length} autorizaci${items.length === 1 ? 'ón' : 'ones'}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 40px 8px 40px;color:#374151;">
                <p style="margin:0 0 8px 0;font-size:15px;">Hola <strong>${escapeHtml(nombre)}</strong>,</p>
                <p style="margin:0;font-size:14px;line-height:1.5;color:#4b5563;">Este es el resumen de los chats de autorización con mensajes que aún no has leído. Se envía dos veces al día; no recibirás un correo por cada mensaje.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:8px 24px 24px 24px;">
                <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
                  ${filas}
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:0 40px 28px 40px;color:#9ca3af;font-size:12px;">
                Puedes desactivar este correo en tus preferencias de notificaciones (categoría "Chat de autorización DG/DCM").
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
  </html>`;

  await transporter.sendMail({
    from: `"QEB Sistema" <${process.env.SMTP_USER}>`,
    to: email,
    subject: `Chat de autorización: ${totalNuevos} mensaje${totalNuevos === 1 ? '' : 's'} sin leer`,
    html: htmlBody,
  });
}
