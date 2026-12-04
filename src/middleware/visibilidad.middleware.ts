import { Response, NextFunction } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';
import { puedeVerPropuesta, puedeVerCampana } from '../utils/permissions';

/**
 * Valida en el SERVIDOR que el usuario pueda ver el registro que pide por id.
 *
 * Por qué vive aquí y no dentro de cada controlador: propuestas tiene ~25
 * rutas con `:id` y campañas ~60, todas detrás de `authMiddleware` y nada más.
 * Parchar método por método son 85 ediciones y la siguiente ruta que alguien
 * agregue nace sin el filtro. Montado como `router.param('id', ...)` corre una
 * vez por petición en cuanto la ruta trae `:id`, así que cubre las de hoy y
 * las que vengan.
 *
 * Responde 404 y no 403 a propósito: un 403 confirmaría que la propuesta
 * existe, y eso ya es información. El intento se registra en el log del
 * servidor para que soporte pueda distinguir "no existe" de "no te toca".
 *
 * ALCANCE DE ESTA PASADA: solo lecturas (GET). Las escrituras también deberían
 * validarse — es el siguiente paso — pero hay ~60 rutas de escritura y varios
 * roles (Diseño, Artes, Operaciones) cuya visibilidad entra por una tarea
 * asignada, así que necesita una pasada de QA con usuarios reales de cada rol
 * antes de encenderse. Cerrar las lecturas tapa la fuga de información sin
 * arriesgar que alguien no pueda trabajar el lunes.
 */
type Clase = 'propuesta' | 'campana';

const mensajeNoEncontrado: Record<Clase, string> = {
  propuesta: 'Propuesta no encontrada',
  campana: 'Campaña no encontrada',
};

export function visibilidadPorId(clase: Clase) {
  return async (req: AuthRequest, res: Response, next: NextFunction, valor: string): Promise<void> => {
    if (req.method !== 'GET') {
      next();
      return;
    }

    const id = Number.parseInt(valor, 10);
    if (!Number.isFinite(id)) {
      next();
      return;
    }

    try {
      const permitido = clase === 'propuesta'
        ? await puedeVerPropuesta(prisma, id, req.user?.userId, req.user?.rol)
        : await puedeVerCampana(prisma, id, req.user?.userId, req.user?.rol);

      if (!permitido) {
        console.warn(
          `[visibilidad] BLOQUEADO: usuario ${req.user?.userId ?? '?'} ` +
          `(${req.user?.rol || 'sin rol'}) pidió ${clase} ${id} — ${req.method} ${req.originalUrl}`
        );
        res.status(404).json({ success: false, error: mensajeNoEncontrado[clase] });
        return;
      }

      next();
    } catch (error) {
      // Falla cerrada: si no se puede comprobar la visibilidad, no se entrega
      // el registro. La consulta vive en la misma base que el controlador, así
      // que si esto truena el controlador habría tronado igual.
      console.error(`[visibilidad] error comprobando ${clase} ${id}:`, error);
      res.status(500).json({ success: false, error: 'No se pudo validar el acceso al registro' });
    }
  };
}
