// UDC (aeropuerto AICM) — mapeo artículo → pantallas, lado BACK.
//
// ESPEJO MÍNIMO de `front/src/lib/udc.ts` (solo lo que necesita la auto-reserva
// al pasar solicitud → propuesta). Si en el front cambian los artículos UDC o
// las pantallas que representan (UDC_ARTICULO_PANTALLAS), hay que actualizar
// ESTE archivo también para que el auto-reservado siga empatando.
//
// Un artículo UDC comercial (ItemCode SAP, p.ej. RT-PANT-1-A) representa una o
// varias pantallas FÍSICAS del aeropuerto. El prefijo de operación
// (RT/BF/CF/CT/IN/IM/ES) NO cambia la pantalla, así que se ignora y el mapeo va
// por la clave_base. `articuloUDCPantallas` devuelve los números canónicos de
// pantalla, o `null` si el artículo NO tiene pantallas definidas (→ se queda en
// reserva manual).

const PREFIJOS_REALES = new Set(['RT', 'BF', 'CF', 'CT', 'IN', 'IM', 'ES']);

// Normaliza en-dash/em-dash (U+2012..U+2015) a guion ASCII y pasa a MAYÚSCULAS.
const normCode = (s?: string | null): string =>
  (s || '').normalize('NFKC').replace(/[‒-―]/g, '-').trim().toUpperCase();

// Normaliza cualquier código de pantalla del inventario a un número canónico.
// "DIG- 02_Flujo_Ciudad…"→"2", "DIGITAL 2"→"2", "DIGITAL 1-A"→"1A",
// "DIGITAL T2"→"T2". Debe quedar idéntico a udcPantallaNum del front.
export function udcPantallaNum(codigo?: string | null): string {
  let s = String(codigo || '').split('_')[0];              // quita sufijo _Flujo_Ciudad…
  s = s.toUpperCase().replace(/^(DIGITAL|DIG)-?\s*/, '').trim();
  s = s.replace(/[-\s]/g, '');                              // "1-A"→"1A"
  if (s.includes('T2')) return 'T2';
  if (/^\d+$/.test(s)) return String(parseInt(s, 10));      // "02"→"2"
  return s;                                                 // "1A", "1B", …
}

const udcRangoNums = (desde: number, hasta: number): string[] => {
  const out: string[] = [];
  for (let n = desde; n <= hasta; n++) out.push(String(n));
  return out;
};

// clave_base (ItemCode SIN el prefijo de operación) → números canónicos de
// pantalla. Fuente: Excel "aicm_articulos_filtros" (23 pantallas confirmadas).
// IDÉNTICO a UDC_ARTICULO_PANTALLAS del front.
const UDC_ARTICULO_PANTALLAS: Record<string, string[]> = {
  'PANT-1-A': ['1A'],
  'PANT-1-B': ['1B'],
  'PANT-NAL-01': ['2'],
  'PANT-P10-03': ['3'],
  'PANT-MIGRA': ['17'],
  'PANT-DUPLA': ['18', '19'],
  'CIR-8-PANT-INT': udcRangoNums(20, 27),
  'CIR-5-PANT-SUE-INT': udcRangoNums(34, 38),
  'PANT-41-ASC-VP': ['41'],
  'PANT-LLEGD-INT-43': ['43'],
  'PANT-SAL-INT-T2': ['T2'],
  // Sin mapeo a propósito (corren en TODAS las pantallas / sin inventario):
  // PANT-PAS-VIP, PANT-FIL-INT, PANT-SAL-NAC-T2, CIR-PAN-SUES-L-T2,
  // CIR-PAN-TAXIS, UDC-ESP-T1-01, PDOOH-AERO-CDMX → quedan en reserva manual.
};

/**
 * Números canónicos de pantalla que representa un artículo UDC, o `null` si el
 * artículo no tiene pantallas definidas (→ reserva manual).
 */
export function articuloUDCPantallas(itemCode?: string | null): string[] | null {
  const c = normCode(itemCode);
  if (!c) return null;
  const partes = c.split('-');
  const claveBase = PREFIJOS_REALES.has(partes[0]) ? partes.slice(1).join('-') : c;
  return UDC_ARTICULO_PANTALLAS[claveBase] ?? null;
}
