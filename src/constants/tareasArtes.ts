import { Prisma } from '@prisma/client';

// Jos 2026-12-30 (tickets Diseño 671/673/674/675): tareas del flujo de artes
// (Revisión, Corrección, Prueba de Color, Seguimiento, Impresión, Recepción).
// Se cierran solo con su propio flujo (aprobar/rechazar artes, subir foto,
// recibir, etc.), nunca en bloque al aprobar la propuesta ni al atender la
// solicitud: antes quedaban 'Aprobada'/'Atendido' con artes pendientes y
// desaparecían de la bandeja de Diseño.
export const TIPOS_TAREA_FLUJO_ARTES = [
  'Revisión de artes', 'Revision de artes',
  'Corrección', 'Correccion',
  'Prueba de Color', 'Prueba de color',
  'Seguimiento Prueba de color', 'Seguimiento Prueba de Color',
  'Impresión', 'Impresion',
  'Orden de Impresión', 'Orden de Impresion',
  'Recepción', 'Recepcion',
  'Gestión de Recepción Parcial', 'Gestion de Recepcion Parcial',
];

// Filtro para updateMany "en bloque": deja fuera las tareas del flujo de artes.
// (tipo NULL se conserva dentro, como antes.)
export const fueraDelFlujoDeArtes: Prisma.tareasWhereInput = {
  OR: [{ tipo: null }, { tipo: { notIn: TIPOS_TAREA_FLUJO_ARTES } }],
};
