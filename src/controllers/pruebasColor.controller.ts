import { Response } from 'express';
import { AuthRequest } from '../types';
import {
  crearPruebaColor,
  crearPruebaColorBatch,
  crearPruebaColorSolicitudCarpetas,
  listarCarpetasPorPropuesta,
  listarCarpetasPorTarea,
  actualizarEnlaceClienteCarpeta,
  actualizarEnlaceInternoCarpeta,
  actualizarEstatusPruebaColor,
  listarPruebasColor,
  eliminarPruebaColor,
  puedeGestionarPruebaColor,
  puedeCrearPruebaColor,
  puedeRevisarPruebaColor,
  listarTareasAsociadas,
  resolverTareaAsociada,
  reenviarPruebaRechazada,
  reenviarPruebasBatch,
  agregarArteACarpeta,
  editarArtePrueba,
  esTipoPruebaValido,
  EstatusPruebaColor,
  TipoPrueba,
} from '../services/pruebasColor.service';

// Endpoints del modulo Prueba de Color. Feedback 2026-08-15.
// Se acceden desde: propuestas (boton de accion), campañas (boton de accion)
// y gestion de artes en detalle de campaña. Todos usan el mismo modal.

// Distingue un error interno (Prisma, TypeError, etc.) de uno de validación o
// de negocio (throw new Error('mensaje para el usuario')). El interno debe
// salir como 500: si sale como 400, el front lo muestra como "revisa la
// información" aunque los datos del usuario estén bien (stage 2026-12-03:
// faltaba una migración en la BD y parecía un error de captura).
function esErrorInterno(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (/^PrismaClient/.test(error.name) || /^PrismaClient/.test(error.constructor?.name || '')) return true;
  return error instanceof TypeError || error instanceof ReferenceError
    || error instanceof RangeError || error instanceof SyntaxError;
}

export async function crear(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    // Jos 2026-10-12: solo analistas y administradores crean pruebas.
    if (!puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo analistas y administradores pueden solicitar pruebas de color' });
      return;
    }

    const { propuesta_id, sc_id, archivo, archivo_data, enlace_externo, nombre_arte, notas, tipo } = req.body as {
      propuesta_id?: number | string;
      sc_id?: number | string;
      archivo?: string;
      archivo_data?: string | null;
      enlace_externo?: string | null;
      nombre_arte?: string | null;
      notas?: string | null;
      tipo?: string;
    };

    const propuestaId = Number(propuesta_id);
    const scId = Number(sc_id);
    if (!Number.isFinite(propuestaId) || propuestaId <= 0) { res.status(400).json({ success: false, error: 'propuesta_id requerido' }); return; }
    if (!Number.isFinite(scId) || scId <= 0) { res.status(400).json({ success: false, error: 'sc_id requerido' }); return; }
    // Jos 2026-10-12: al menos uno de archivo o enlace_externo requerido.
    const archivoLimpio = typeof archivo === 'string' ? archivo.trim() : '';
    const enlaceLimpio = typeof enlace_externo === 'string' ? enlace_externo.trim() : '';
    if (!archivoLimpio && !enlaceLimpio) {
      res.status(400).json({ success: false, error: 'Debes subir un archivo o pegar un link del arte' });
      return;
    }
    const nombreArteLimpio = typeof nombre_arte === 'string' ? nombre_arte.trim() : '';
    if (!nombreArteLimpio) { res.status(400).json({ success: false, error: 'nombre_arte requerido' }); return; }
    // Jos 2026-10-23: tipo opcional, default prueba_color. Whitelist estricta.
    const tipoFinal: TipoPrueba = tipo && esTipoPruebaValido(tipo) ? tipo : 'prueba_color';

    const prueba = await crearPruebaColor({
      propuestaId,
      scId,
      archivo: archivoLimpio,
      archivo_data: archivo_data || null,
      enlace_externo: enlaceLimpio || null,
      nombre_arte: nombreArteLimpio,
      notas: notas || null,
      tipo: tipoFinal,
      createdBy: userId,
      createdByNombre: userNombre,
    });
    res.status(201).json({ success: true, data: prueba });
  } catch (error) {
    console.error('Error crear prueba color:', error);
    const message = error instanceof Error ? error.message : 'Error al crear prueba de color';
    res.status(500).json({ success: false, error: message });
  }
}

// Jos 2026-11-24: crea N pruebas de un mismo "lote" (varios artes para
// uno o varios circuitos) en una sola operación. Genera UNA tarea de
// Revisión por cada circuito que agrupa todos los artes de ese circuito.
export async function crearBatch(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo analistas y administradores pueden solicitar revisiones' });
      return;
    }

    const { propuesta_id, tipo, artes } = req.body as {
      propuesta_id?: number | string;
      tipo?: string;
      artes?: Array<{
        sc_id?: number | string;
        archivo?: string;
        archivo_data?: string | null;
        enlace_externo?: string | null;
        nombre_arte?: string | null;
        notas?: string | null;
      }>;
    };

    const propuestaId = Number(propuesta_id);
    if (!Number.isFinite(propuestaId) || propuestaId <= 0) { res.status(400).json({ success: false, error: 'propuesta_id requerido' }); return; }
    if (!Array.isArray(artes) || artes.length === 0) {
      res.status(400).json({ success: false, error: 'artes[] requerido con al menos 1 elemento' });
      return;
    }

    const tipoFinal: TipoPrueba = tipo && esTipoPruebaValido(tipo) ? tipo : 'prueba_color';
    const artesLimpios = artes.map((a, idx) => {
      const scId = Number(a.sc_id);
      if (!Number.isFinite(scId) || scId <= 0) throw new Error(`artes[${idx}].sc_id inválido`);
      const archivoLimpio = typeof a.archivo === 'string' ? a.archivo.trim() : '';
      const enlaceLimpio = typeof a.enlace_externo === 'string' ? a.enlace_externo.trim() : '';
      if (!archivoLimpio && !enlaceLimpio) throw new Error(`artes[${idx}] debe tener archivo o enlace`);
      const nombreLimpio = typeof a.nombre_arte === 'string' ? a.nombre_arte.trim() : '';
      if (!nombreLimpio) throw new Error(`artes[${idx}].nombre_arte requerido`);
      return {
        scId,
        archivo: archivoLimpio,
        archivo_data: a.archivo_data || null,
        enlace_externo: enlaceLimpio || null,
        nombre_arte: nombreLimpio,
        notas: a.notas || null,
      };
    });

    const data = await crearPruebaColorBatch({
      propuestaId,
      tipo: tipoFinal,
      createdBy: userId,
      createdByNombre: userNombre,
      artes: artesLimpios,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    console.error('Error crear batch prueba color:', error);
    const message = error instanceof Error ? error.message : 'Error al crear batch';
    res.status(400).json({ success: false, error: message });
  }
}

export async function listar(req: AuthRequest, res: Response): Promise<void> {
  try {
    const propuestaId = req.query.propuesta_id ? Number(req.query.propuesta_id) : undefined;
    const campaniaId = req.query.campania_id ? Number(req.query.campania_id) : undefined;
    const scId = req.query.sc_id ? Number(req.query.sc_id) : undefined;
    const tipoRaw = typeof req.query.tipo === 'string' ? req.query.tipo : undefined;
    const tipo: TipoPrueba | undefined = tipoRaw && esTipoPruebaValido(tipoRaw) ? tipoRaw : undefined;
    if (!propuestaId && !campaniaId && !scId) {
      res.status(400).json({ success: false, error: 'Filtro requerido (propuesta_id, campania_id o sc_id)' });
      return;
    }
    const data = await listarPruebasColor({
      propuesta_id: propuestaId,
      campania_id: campaniaId,
      sc_id: scId,
      tipo,
    });
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error listar pruebas color:', error);
    const message = error instanceof Error ? error.message : 'Error al listar pruebas de color';
    res.status(500).json({ success: false, error: message });
  }
}

export async function actualizarEstatus(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeGestionarPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Rol no autorizado' });
      return;
    }

    const pruebaId = Number(req.params.id);
    const { estatus } = req.body as { estatus?: string };
    if (!Number.isFinite(pruebaId) || pruebaId <= 0) { res.status(400).json({ success: false, error: 'id invalido' }); return; }
    if (!estatus) { res.status(400).json({ success: false, error: 'estatus requerido' }); return; }

    const upd = await actualizarEstatusPruebaColor({
      pruebaId,
      nuevoEstatus: estatus as EstatusPruebaColor,
      userId,
      userNombre,
    });
    res.json({ success: true, data: upd });
  } catch (error) {
    console.error('Error actualizar estatus prueba color:', error);
    const message = error instanceof Error ? error.message : 'Error al actualizar estatus';
    res.status(400).json({ success: false, error: message });
  }
}

export async function eliminar(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeGestionarPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Rol no autorizado' });
      return;
    }

    const pruebaId = Number(req.params.id);
    if (!Number.isFinite(pruebaId) || pruebaId <= 0) { res.status(400).json({ success: false, error: 'id invalido' }); return; }

    await eliminarPruebaColor(pruebaId, userId, userNombre);
    res.json({ success: true });
  } catch (error) {
    console.error('Error eliminar prueba color:', error);
    const message = error instanceof Error ? error.message : 'Error al eliminar';
    res.status(500).json({ success: false, error: message });
  }
}

// Lista las tareas asociadas a una prueba de color (revisión + seguimiento).
// Feedback Jos 2026-10-02: la ventana de prueba de color las muestra para
// que el analista no vaya al módulo de Tareas.
export async function listarTareas(req: AuthRequest, res: Response): Promise<void> {
  try {
    const pruebaId = Number(req.params.id);
    if (!Number.isFinite(pruebaId) || pruebaId <= 0) {
      res.status(400).json({ success: false, error: 'id invalido' });
      return;
    }
    const tareas = await listarTareasAsociadas(pruebaId);
    res.json({ success: true, data: tareas });
  } catch (error) {
    console.error('Error listar tareas prueba color:', error);
    const message = error instanceof Error ? error.message : 'Error al listar tareas';
    res.status(500).json({ success: false, error: message });
  }
}

// Resuelve una tarea asociada (aprobar / rechazar / finalizar) desde el
// modal de prueba de color. Reusa los endpoints internos de aprobar y
// finalizar pero validando que la tarea pertenezca a la prueba.
export async function resolverTarea(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }

    const pruebaId = Number(req.params.id);
    const tareaId = Number(req.params.tareaId);
    if (!Number.isFinite(pruebaId) || pruebaId <= 0) { res.status(400).json({ success: false, error: 'id invalido' }); return; }
    if (!Number.isFinite(tareaId) || tareaId <= 0) { res.status(400).json({ success: false, error: 'tareaId invalido' }); return; }

    const { accion, comentario, archivo_adjunto, enlace_adjunto, referencia_adjunto, prueba_id_objetivo } = req.body as {
      accion?: string;
      comentario?: string;
      archivo_adjunto?: string | null;
      enlace_adjunto?: string | null;
      // Jos 2026-12-30 (Asana 1216760439486661): referencia al aprobar/rechazar.
      referencia_adjunto?: string | null;
      // Jos 2026-11-24: cuando la tarea agrupa N pruebas (batch), el revisor
      // resuelve una a la vez. Este campo indica cuál del array se está
      // resolviendo. Si la tarea es individual (contenido.pruebaColorId), se
      // ignora. Para masivo (aprobar/rechazar todos), el front hace N requests.
      prueba_id_objetivo?: number | string;
    };
    if (accion !== 'aprobar' && accion !== 'rechazar' && accion !== 'finalizar') {
      res.status(400).json({ success: false, error: "accion debe ser 'aprobar' | 'rechazar' | 'finalizar'" });
      return;
    }
    // Jos 2026-10-12: permisos separados por accion.
    // - aprobar / rechazar → area de Diseño
    // - finalizar (seguimiento) → analista / admin (quien la solicito)
    if ((accion === 'aprobar' || accion === 'rechazar') && !puedeRevisarPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo el area de Diseño puede aprobar o rechazar' });
      return;
    }
    if (accion === 'finalizar' && !puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo analistas y administradores pueden finalizar la tarea de seguimiento' });
      return;
    }
    // Jos 2026-10-12: motivo obligatorio al rechazar.
    if (accion === 'rechazar' && (!comentario || typeof comentario !== 'string' || !comentario.trim())) {
      res.status(400).json({ success: false, error: 'El motivo del rechazo es obligatorio' });
      return;
    }

    const pruebaObjetivoRaw = prueba_id_objetivo != null ? Number(prueba_id_objetivo) : NaN;
    const pruebaIdObjetivo = Number.isFinite(pruebaObjetivoRaw) && pruebaObjetivoRaw > 0 ? pruebaObjetivoRaw : undefined;

    const result = await resolverTareaAsociada({
      pruebaId,
      tareaId,
      accion,
      comentario: comentario || undefined,
      archivo_adjunto: archivo_adjunto || null,
      enlace_adjunto: enlace_adjunto || null,
      referencia_adjunto: typeof referencia_adjunto === 'string' && referencia_adjunto.trim() ? referencia_adjunto.trim().slice(0, 1000) : null,
      userId,
      userNombre,
      pruebaIdObjetivo,
    });
    res.json({ success: true, data: result });
  } catch (error) {
    console.error('Error resolver tarea prueba color:', error);
    const message = error instanceof Error ? error.message : 'Error al resolver tarea';
    res.status(400).json({ success: false, error: message });
  }
}

// Reenviar una prueba rechazada — edita en sitio sobre la misma prueba
// (archivo, nombre, notas), vuelve a revision_artes y crea nueva tarea
// para los reviewers. Jos 2026-10-12.
export async function reenviar(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    // Jos 2026-10-12: solo analistas/admins reenvian (el analista
    // que la solicito originalmente); diseñadores NO pueden editar
    // una tarea ya rechazada.
    if (!puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo analistas y administradores pueden reenviar una prueba rechazada' });
      return;
    }

    const pruebaId = Number(req.params.id);
    if (!Number.isFinite(pruebaId) || pruebaId <= 0) {
      res.status(400).json({ success: false, error: 'id de prueba invalido' });
      return;
    }
    const { archivo, archivo_data, enlace_externo, nombre_arte, formato, notas, nota_correccion } = req.body as {
      archivo?: string;
      archivo_data?: string;
      enlace_externo?: string;
      nombre_arte?: string;
      formato?: string | null;
      notas?: string;
      nota_correccion?: string;
    };
    const archivoLimpio = typeof archivo === 'string' ? archivo.trim() : '';
    const enlaceLimpio = typeof enlace_externo === 'string' ? enlace_externo.trim() : '';
    // Jos 2026-12-15: archivo/link ya no son obligatorios al reenviar; sin
    // ellos el servicio conserva el arte actual y solo agrega la nota.

    const result = await reenviarPruebaRechazada({
      pruebaId,
      archivo: archivoLimpio,
      archivo_data: archivo_data || null,
      enlace_externo: enlaceLimpio || null,
      nombre_arte: nombre_arte != null ? String(nombre_arte).trim() : undefined,
      formato: formato !== undefined ? (formato == null ? null : String(formato)) : undefined,
      notas: notas != null ? String(notas) : undefined,
      nota_correccion: nota_correccion != null ? String(nota_correccion) : null,
      userId,
      userNombre,
    });

    res.json({ success: true, data: result });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Error al reenviar prueba';
    res.status(400).json({ success: false, error: message });
  }
}

// Jos 2026-11-27: reenvío en LOTE de N pruebas rechazadas del mismo batch.
// El back crea UNA sola tarea Revisión de artes agrupada para Diseño en
// vez de N tareas individuales.
export async function reenviarBatch(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo analistas y administradores pueden reenviar pruebas' });
      return;
    }
    const { pruebas } = req.body as {
      pruebas?: Array<{
        pruebaId: number;
        archivo?: string;
        archivo_data?: string;
        enlace_externo?: string;
        nombre_arte?: string;
        notas?: string;
        nota_correccion?: string;
      }>;
    };
    if (!Array.isArray(pruebas) || pruebas.length === 0) {
      res.status(400).json({ success: false, error: 'Debes enviar al menos una prueba' });
      return;
    }
    const sanitizadas = pruebas.map(p => ({
      pruebaId: Number(p.pruebaId),
      archivo: typeof p.archivo === 'string' ? p.archivo.trim() : '',
      archivo_data: p.archivo_data || null,
      enlace_externo: typeof p.enlace_externo === 'string' ? p.enlace_externo.trim() : null,
      nombre_arte: p.nombre_arte != null ? String(p.nombre_arte).trim() : undefined,
      notas: p.notas != null ? String(p.notas) : undefined,
      nota_correccion: p.nota_correccion != null ? String(p.nota_correccion) : null,
    }));
    const result = await reenviarPruebasBatch({ pruebas: sanitizadas, userId, userNombre });
    res.json({ success: true, data: result });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Error al reenviar pruebas en lote';
    res.status(400).json({ success: false, error: message });
  }
}

// ─── Fase 3: solicitud con carpetas ────────────────────────────────────
// Jos 2026-12-01 (Asana #1216760439486661). El asesor seleccionó N circuitos
// de M artículos únicos; el front los agrupó en M carpetas (una por artículo)
// y envía artes + enlace cliente POR CARPETA. Reemplaza al batch legacy para
// nuevas solicitudes; batch legacy sigue funcionando para compat.
export async function crearSolicitudCarpetas(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'Solo analistas y administradores pueden solicitar revisiones' });
      return;
    }

    const { propuesta_id, tipo, notas, carpetas } = req.body as {
      propuesta_id?: number | string;
      tipo?: string;
      notas?: string | null;
      carpetas?: Array<{
        nombre_articulo?: string;
        sc_ids?: Array<number | string>;
        enlace_cliente?: string | null;
        artes?: Array<{
          archivo?: string;
          archivo_data?: string | null;
          nombre_arte?: string;
          formato?: string | null;
          referencia?: string | null;
        }>;
      }>;
    };

    const propuestaId = Number(propuesta_id);
    if (!Number.isFinite(propuestaId) || propuestaId <= 0) {
      res.status(400).json({ success: false, error: 'propuesta_id requerido' });
      return;
    }
    if (!Array.isArray(carpetas) || carpetas.length === 0) {
      res.status(400).json({ success: false, error: 'carpetas[] requerido con al menos 1 carpeta' });
      return;
    }

    const tipoFinal: TipoPrueba = tipo && esTipoPruebaValido(tipo) ? tipo : 'prueba_color';

    const carpetasLimpias = carpetas.map((c, i) => {
      const nombre = typeof c.nombre_articulo === 'string' ? c.nombre_articulo.trim() : '';
      if (!nombre) throw new Error(`carpetas[${i}].nombre_articulo requerido`);
      const scIds = Array.isArray(c.sc_ids)
        ? c.sc_ids.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)
        : [];
      if (scIds.length === 0) throw new Error(`carpetas[${i}].sc_ids requerido con al menos 1 circuito`);
      const artes = Array.isArray(c.artes) ? c.artes : [];
      const enlace = typeof c.enlace_cliente === 'string' ? c.enlace_cliente.trim() : '';
      // Aylin/IMU 2026-12-15 (vía Jos): sin artes solo si viene el enlace del cliente.
      if (artes.length === 0 && !enlace) throw new Error(`carpetas[${i}]: sube al menos un arte o indica el enlace del cliente`);
      const artesLimpios = artes.map((a, j) => {
        const archivo = typeof a.archivo === 'string' ? a.archivo.trim() : '';
        const nombreArte = typeof a.nombre_arte === 'string' ? a.nombre_arte.trim() : '';
        // Jos 2026-12-17 (ticket IMU 82501): un arte con puro nombre (sin
        // archivo) también es una versión; el service le pone el enlace del
        // cliente de la carpeta. Lo único obligatorio es el nombre.
        if (!nombreArte) throw new Error(`carpetas[${i}].artes[${j}].nombre_arte requerido`);
        // Jos 2026-12-17 (Asana 1216760439486661): formato y referencia opcionales por arte.
        const formato = typeof a.formato === 'string' ? (a.formato.trim() || null) : null;
        const referencia = typeof a.referencia === 'string' ? (a.referencia.trim() || null) : null;
        return { archivo, archivo_data: archivo ? (a.archivo_data || null) : null, nombre_arte: nombreArte, formato, referencia };
      });
      return {
        nombre_articulo: nombre,
        sc_ids: scIds,
        enlace_cliente: enlace || null,
        artes: artesLimpios,
      };
    });

    const data = await crearPruebaColorSolicitudCarpetas({
      propuestaId,
      tipo: tipoFinal,
      notas: typeof notas === 'string' ? notas : null,
      createdBy: userId,
      createdByNombre: userNombre,
      carpetas: carpetasLimpias,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    console.error('Error crear solicitud con carpetas:', error);
    if (esErrorInterno(error)) {
      res.status(500).json({
        success: false,
        error: 'Error interno al crear la solicitud. Inténtalo de nuevo; si persiste, repórtalo a sistemas.',
      });
      return;
    }
    const message = error instanceof Error ? error.message : 'Error al crear solicitud';
    res.status(400).json({ success: false, error: message });
  }
}

export async function listarCarpetas(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.userId;
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }

    const propuestaId = Number(req.query.propuesta_id);
    if (!Number.isFinite(propuestaId) || propuestaId <= 0) {
      res.status(400).json({ success: false, error: 'propuesta_id requerido' });
      return;
    }
    const tipoRaw = typeof req.query.tipo === 'string' ? req.query.tipo : undefined;
    const tipo: TipoPrueba | undefined = tipoRaw && esTipoPruebaValido(tipoRaw) ? tipoRaw : undefined;

    const data = await listarCarpetasPorPropuesta(propuestaId, tipo);
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error listar carpetas:', error);
    const message = error instanceof Error ? error.message : 'Error al listar carpetas';
    res.status(500).json({ success: false, error: message });
  }
}

export async function actualizarEnlaceCliente(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.userId;
    const rol = req.user?.rol;
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }

    const carpetaId = Number(req.params.id);
    if (!Number.isFinite(carpetaId) || carpetaId <= 0) {
      res.status(400).json({ success: false, error: 'id de carpeta inválido' });
      return;
    }
    const { enlace_cliente } = req.body as { enlace_cliente?: string | null };
    const upd = await actualizarEnlaceClienteCarpeta({
      carpetaId,
      enlaceCliente: typeof enlace_cliente === 'string' ? enlace_cliente : null,
      userId,
      rol,
    });
    res.json({ success: true, data: upd });
  } catch (error) {
    console.error('Error actualizar enlace cliente carpeta:', error);
    const message = error instanceof Error ? error.message : 'Error al actualizar enlace cliente';
    res.status(400).json({ success: false, error: message });
  }
}

// Jos 2026-12-01 (Fase 4): enlace interno (lo pone Diseño al aprobar/rechazar
// masivamente la carpeta). Único enlace que se propaga a impresión/recepción.
export async function actualizarEnlaceInterno(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.userId;
    const rol = req.user?.rol;
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }

    const carpetaId = Number(req.params.id);
    if (!Number.isFinite(carpetaId) || carpetaId <= 0) {
      res.status(400).json({ success: false, error: 'id de carpeta inválido' });
      return;
    }
    const { enlace_interno } = req.body as { enlace_interno?: string | null };
    const upd = await actualizarEnlaceInternoCarpeta({
      carpetaId,
      enlaceInterno: typeof enlace_interno === 'string' ? enlace_interno : null,
      userId,
      rol,
    });
    res.json({ success: true, data: upd });
  } catch (error) {
    console.error('Error actualizar enlace interno carpeta:', error);
    const message = error instanceof Error ? error.message : 'Error al actualizar enlace interno';
    res.status(400).json({ success: false, error: message });
  }
}

// Jos 2026-12-01 (Fase 4): lista carpetas de una tarea de revision
// multi-carpeta. El modal de atencion de la tarea lo consume para pintar la
// vista agrupada.
export async function listarCarpetasDeTarea(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.userId;
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    const tareaId = Number(req.params.tareaId);
    if (!Number.isFinite(tareaId) || tareaId <= 0) {
      res.status(400).json({ success: false, error: 'tareaId inválido' });
      return;
    }
    const data = await listarCarpetasPorTarea(tareaId);
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error listar carpetas de tarea:', error);
    const message = error instanceof Error ? error.message : 'Error al listar carpetas de tarea';
    res.status(500).json({ success: false, error: message });
  }
}

// Jos 2026-12-17 (Asana 1216760439486661): Diseño agrega un arte a una carpeta
// desde la tarea de Revisión (también puede el solicitante). El arte queda
// pendiente dentro de la misma tarea y debe aprobarse o rechazarse.
export async function agregarArteCarpeta(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeRevisarPruebaColor(rol) && !puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'No tienes permiso para agregar artes a esta revisión' });
      return;
    }
    const carpetaId = Number(req.params.id);
    if (!Number.isFinite(carpetaId) || carpetaId <= 0) { res.status(400).json({ success: false, error: 'id de carpeta invalido' }); return; }

    const { archivo, archivo_data, enlace_externo, nombre_arte, formato, referencia } = req.body as {
      archivo?: string;
      archivo_data?: string | null;
      enlace_externo?: string | null;
      nombre_arte?: string;
      formato?: string | null;
      referencia?: string | null;
    };
    const data = await agregarArteACarpeta({
      carpetaId,
      archivo: typeof archivo === 'string' ? archivo.trim() : '',
      archivo_data: archivo_data || null,
      enlace_externo: typeof enlace_externo === 'string' ? enlace_externo.trim() : null,
      nombre_arte: typeof nombre_arte === 'string' ? nombre_arte.trim() : '',
      formato: typeof formato === 'string' ? formato : null,
      referencia: typeof referencia === 'string' ? referencia : null,
      userId,
      userNombre,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    console.error('Error agregar arte a carpeta:', error);
    if (esErrorInterno(error)) {
      res.status(500).json({ success: false, error: 'Error interno al agregar el arte. Inténtalo de nuevo; si persiste, repórtalo a sistemas.' });
      return;
    }
    const message = error instanceof Error ? error.message : 'Error al agregar el arte';
    res.status(400).json({ success: false, error: message });
  }
}

// Jos 2026-12-17 (Asana 1216760439486661): editar un arte pendiente (nombre,
// formato, enlace, referencia, reemplazar archivo). Diseño y administradores
// editan cualquiera; los demás solo los que ellos crearon.
export async function editarArte(req: AuthRequest, res: Response): Promise<void> {
  try {
    const rol = req.user?.rol;
    const userId = req.user?.userId;
    const userNombre = req.user?.nombre || 'Usuario';
    if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
    if (!puedeRevisarPruebaColor(rol) && !puedeCrearPruebaColor(rol)) {
      res.status(403).json({ success: false, error: 'No tienes permiso para editar artes' });
      return;
    }
    const pruebaId = Number(req.params.id);
    if (!Number.isFinite(pruebaId) || pruebaId <= 0) { res.status(400).json({ success: false, error: 'id de prueba invalido' }); return; }

    const { archivo, archivo_data, enlace_externo, nombre_arte, formato, referencia } = req.body as {
      archivo?: string | null;
      archivo_data?: string | null;
      enlace_externo?: string | null;
      nombre_arte?: string | null;
      formato?: string | null;
      referencia?: string | null;
    };
    const data = await editarArtePrueba({
      pruebaId,
      nombre_arte: nombre_arte !== undefined ? (nombre_arte == null ? '' : String(nombre_arte)) : undefined,
      formato: formato !== undefined ? (formato == null ? null : String(formato)) : undefined,
      enlace_externo: enlace_externo !== undefined ? (enlace_externo == null ? null : String(enlace_externo)) : undefined,
      referencia: referencia !== undefined ? (referencia == null ? null : String(referencia)) : undefined,
      archivo: archivo !== undefined ? (archivo == null ? '' : String(archivo)) : undefined,
      archivo_data: archivo_data || null,
      userId,
      userNombre,
      puedeEditarCualquiera: puedeRevisarPruebaColor(rol),
    });
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error editar arte:', error);
    if (esErrorInterno(error)) {
      res.status(500).json({ success: false, error: 'Error interno al editar el arte. Inténtalo de nuevo; si persiste, repórtalo a sistemas.' });
      return;
    }
    const message = error instanceof Error ? error.message : 'Error al editar el arte';
    res.status(400).json({ success: false, error: message });
  }
}
