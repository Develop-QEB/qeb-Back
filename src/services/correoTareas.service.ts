// Jos 2026-12-17 (Asana 1216760439486661): correos para las tareas que nacen
// del flujo de pruebas de color / Revisión Anticipada (Revisión de artes a
// Diseño y Corrección al analista). Las tareas del gestor de campañas ya
// mandan correo desde createTarea (campanas.controller); las de
// pruebasColor.service no mandaban nada.
//
// Reglas:
//  - Un correo por destinatario (responsable + asignados, sin repetir) para
//    respetar la preferencia de cada quien (correoPermitido, opt-out).
//  - Se marca contenido.correoEnviadoAt en la tarea para no duplicar si se
//    vuelve a llamar (reenvíos, reintentos).
//  - Nunca bloquea el flujo: se llama como fire-and-forget y solo loguea.
import nodemailer from 'nodemailer';
import prisma from '../utils/prisma';
import { correoPermitido } from '../utils/correoPrefs';

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const appUrl = (): string =>
  (process.env.FRONTEND_URL || 'https://app.qeb.mx').split(',')[0].trim().replace(/\/+$/, '');

function renderCorreoTarea(opts: {
  destinatarioNombre: string;
  tipo: string;
  titulo: string;
  descripcion: string | null;
  creadoPor: string | null;
  fechaFin: Date | null;
  enlace: string;
}): string {
  const fecha = opts.fechaFin
    ? opts.fechaFin.toLocaleDateString('es-MX', { year: 'numeric', month: 'long', day: 'numeric' })
    : 'Sin fecha';
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f4f4f7;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f4f7;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="background:#ffffff;border-radius:12px;overflow:hidden;max-width:600px;">
        <tr><td style="background:#6d28d9;padding:20px 28px;color:#ffffff;font-size:18px;font-weight:bold;">QEB · Nueva tarea asignada</td></tr>
        <tr><td style="padding:24px 28px;color:#1f2937;font-size:14px;line-height:1.6;">
          <p style="margin:0 0 12px;">Hola ${escapeHtml(opts.destinatarioNombre)},</p>
          <p style="margin:0 0 16px;">Se te asignó una tarea de <strong>${escapeHtml(opts.tipo)}</strong>.</p>
          <table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border:1px solid #e5e7eb;border-radius:8px;">
            <tr><td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Tarea:</strong> ${escapeHtml(opts.titulo)}</td></tr>
            ${opts.descripcion ? `<tr><td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Detalle:</strong> ${escapeHtml(opts.descripcion)}</td></tr>` : ''}
            ${opts.creadoPor ? `<tr><td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Solicitó:</strong> ${escapeHtml(opts.creadoPor)}</td></tr>` : ''}
            <tr><td style="padding:10px 14px;"><strong>Fecha límite:</strong> ${escapeHtml(fecha)}</td></tr>
          </table>
          <p style="margin:20px 0 0;">
            <a href="${opts.enlace}" style="display:inline-block;background:#6d28d9;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Abrir la tarea en QEB</a>
          </p>
        </td></tr>
        <tr><td style="padding:14px 28px;color:#6b7280;font-size:11px;border-top:1px solid #e5e7eb;">Este correo se envía automáticamente desde QEB. Puedes ajustar qué correos recibes en tus preferencias de notificaciones.</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export async function enviarCorreoTareaAsignada(
  tareaId: number,
  opts?: { excluirUsuarioId?: number | null },
): Promise<void> {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return;

  const tarea = await prisma.tareas.findUnique({
    where: { id: tareaId },
    select: {
      id: true, tipo: true, titulo: true, descripcion: true, contenido: true,
      id_responsable: true, responsable: true, id_asignado: true, fecha_fin: true,
    },
  });
  if (!tarea) return;

  // Guardia anti-duplicado (contenido JSON de la tarea).
  let contenidoObj: Record<string, unknown> | null = null;
  if (tarea.contenido) {
    try {
      const parsed = JSON.parse(tarea.contenido);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) contenidoObj = parsed as Record<string, unknown>;
    } catch { contenidoObj = null; }
  }
  if (contenidoObj?.correoEnviadoAt) return;

  const ids = new Set<number>();
  if (tarea.id_responsable) ids.add(tarea.id_responsable);
  for (const parte of String(tarea.id_asignado || '').split(',')) {
    const n = parseInt(parte.trim(), 10);
    if (!isNaN(n) && n > 0) ids.add(n);
  }
  if (opts?.excluirUsuarioId) ids.delete(opts.excluirUsuarioId);
  if (ids.size === 0) return;

  const usuarios = await prisma.usuario.findMany({
    where: { id: { in: [...ids] }, deleted_at: null },
    select: { id: true, nombre: true, correo_electronico: true },
  });

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_PORT === '465',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    tls: { rejectUnauthorized: false },
  });

  const tipo = tarea.tipo || 'Tarea';
  const titulo = tarea.titulo || tipo;
  const asunto = `Nueva tarea: ${titulo}`;
  const enlace = `${appUrl()}/notificaciones?tareaId=${tarea.id}`;
  let enviados = 0;

  for (const u of usuarios) {
    if (!u.correo_electronico) continue;
    if (!(await correoPermitido(u.id, 'tarea', tipo))) continue;
    const html = renderCorreoTarea({
      destinatarioNombre: u.nombre,
      tipo,
      titulo,
      descripcion: tarea.descripcion,
      creadoPor: tarea.responsable,
      fechaFin: tarea.fecha_fin,
      enlace,
    });
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
        to: u.correo_electronico,
        subject: asunto,
        html,
      });
      enviados += 1;
      await prisma.correos_enviados.create({
        data: { remitente: 'no-reply@qeb.mx', destinatario: u.correo_electronico, asunto, cuerpo: html },
      }).catch(err => console.error('[correoTareas] no se pudo guardar correos_enviados:', err));
    } catch (err) {
      console.error(`[correoTareas] correo de tarea #${tarea.id} a ${u.correo_electronico} falló:`, err);
    }
  }

  if (enviados > 0 && contenidoObj) {
    await prisma.tareas.update({
      where: { id: tarea.id },
      data: { contenido: JSON.stringify({ ...contenidoObj, correoEnviadoAt: new Date().toISOString() }) },
    }).catch(err => console.error('[correoTareas] no se pudo marcar correoEnviadoAt:', err));
  }
  console.log(`[correoTareas] tarea #${tarea.id} (${tipo}): ${enviados} correo(s) enviado(s)`);
}
