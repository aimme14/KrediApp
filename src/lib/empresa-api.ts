/**
 * Cliente para las APIs de empresa (rutas, clientes, préstamos, gastos).
 * Requiere el token de Firebase para autorización.
 */

import { fetchConAuth } from "@/lib/offline/red";
import { isPrestamoCerrado, normalizeEstadoPrestamo } from "@/lib/prestamo-estado";

/**
 * Error específico para respuestas 429 (rate limit).
 * Incluye retryAfter en segundos para que la UI pueda mostrar un mensaje claro.
 */
export class RateLimitError extends Error {
  constructor(public readonly retryAfter: number) {
    super(
      retryAfter > 0
        ? `Demasiadas solicitudes. Por favor espera ${retryAfter} segundo${retryAfter !== 1 ? "s" : ""} antes de intentarlo de nuevo.`
        : "Demasiadas solicitudes. Por favor espera un momento antes de intentarlo de nuevo."
    );
    this.name = "RateLimitError";
  }
}
import type { EstadoPrestamo } from "@/types/firestore";

export type RutaItem = {
  id: string;
  nombre: string;
  ubicacion: string;
  base: string;
  descripcion: string;
  adminId: string;
  empleadoId: string;
  fechaCreacion: string | null;
  /** Código legible (ej. RT-001-002). Id técnico sigue siendo id. */
  codigo?: string;
  /** Efectivo operable en la ruta (base para prestar / mover). */
  cajaRuta?: number;
  /** Efectivo asignado a empleados (cajas de trabajadores en ruta). */
  cajasEmpleados?: number;
  /** Capital colocado en préstamos (inversión). */
  inversiones?: number;
  /** Intereses / ganancias acumuladas. */
  ganancias?: number;
  /** Gastos operativos acumulados de la ruta. */
  gastos?: number;
  /** Pérdidas acumuladas del período. */
  perdidas?: number;
  /**
   * Patrimonio total de la ruta: cajaRuta + cajasEmpleados + inversiones.
   * `ganancias` y `perdidas` son informativos; las pérdidas ya se reflejan al bajar inversiones.
   */
  capitalTotal?: number;
};

export type ClienteItem = {
  id: string;
  nombre: string;
  ubicacion: string;
  direccion: string;
  telefono: string;
  cedula: string;
  rutaId: string;
  adminId: string;
  prestamo_activo: boolean;
  moroso?: boolean;
  fechaCreacion: string | null;
  /** Código legible (ej. CL-001-002-045). Id técnico sigue siendo id. */
  codigo?: string;
  creadoPorRol?: string;
  creadoPorNombre?: string;
  creadoPorUid?: string;
};

/**
 * Para admin/trabajador: código corto CL-{ruta}-{cliente} (ej. CL-002-045).
 * Para jefe conviene mostrar el codigo completo (CL-001-002-045).
 */
export function formatClienteCodigoCorto(codigo: string | undefined): string {
  if (!codigo || typeof codigo !== "string") return "—";
  const m = codigo.match(/^CL-(\d+)-(\d+)-(\d+)$/);
  if (!m) return codigo;
  return `CL-${m[2]}-${m[3]}`;
}

/**
 * Solo ruta y número de cliente (sin prefijo CL- ni código de empresa).
 * Ej: "CL-001-002-045" → "002-045"
 */
export function formatClienteCodigoRutaYNumero(codigo: string | undefined): string {
  if (!codigo || typeof codigo !== "string") return "—";
  const m = codigo.match(/^CL-\d+-(\d+)-(\d+)$/);
  if (!m) return codigo;
  return `${m[1]}-${m[2]}`;
}

/**
 * Extrae las últimas tres cifras del código de cliente (número dentro de la ruta).
 * Ej: clienteNumFromCodigo("CL-001-002-045") → "045"
 */
export function clienteNumFromCodigo(codigo: string | undefined): string {
  if (!codigo || typeof codigo !== "string") return "";
  const m = codigo.match(/^CL-\d+-\d+-(\d+)$/);
  return m ? m[1] : "";
}

export type PrestamoItem = {
  id: string;
  clienteId: string;
  rutaId: string;
  adminId: string;
  empleadoId: string;
  monto: number;
  interes: number;
  modalidad: string;
  numeroCuotas: number;
  totalAPagar: number;
  saldoPendiente: number;
  estado: string;
  fechaInicio: string | null;
  /**
   * Fecha final efectiva (YYYY-MM-DD): `fechaFinal` manual o fallback de `fechaVencimiento` legado.
   */
  fechaFinal: string | null;
  /**
   * Modo de días de cobro (lun–vie / lun–sáb). null en préstamos legacy.
   */
  diasCobroModo?: "5" | "6" | null;
  /**
   * @deprecated Usar `fechaFinal`. Se mantiene poblado con el valor efectivo por compatibilidad.
   */
  fechaVencimiento: string | null;
  /** Timestamp de creación del documento (ISO). Fallback visual: fechaInicio. */
  creadoEn?: string | null;
  /** Adelanto aplicado a la(s) siguiente(s) cuota(s). La próxima sugerencia es valorCuota - (adelanto % valorCuota). */
  adelantoCuota?: number;
  /** Fecha del último pago (ISO). Para semáforo "cuota del día pagada" en ruta del día. */
  ultimoPagoFecha?: string | null;
  /** Veces que se registró «no pago» consecutivo (informativo para alertas en ruta). */
  intentosFallidos?: number;
  /** Cliente marcado moroso por administrador (sincronizado desde cliente.moroso). */
  moroso?: boolean;
  /** Suma acumulada de castigos parciales reconocidos. */
  totalCastigado?: number;
  /** Cobro bruto acumulado antes del castigo. */
  cobradoAcumulado?: number;
  /** Fecha de cierre del préstamo (ISO). */
  fechaCierre?: string | null;
  /** Cómo se cerró: cobro o castigo. */
  cerradoPor?: "cobro" | "castigo" | null;
};

export type GastoItem = {
  id: string;
  descripcion: string;
  monto: number;
  fecha: string | null;
  tipo: string;
  creadoPor: string;
  /** Nombre de quien registró el gasto (solo en listado para admin) */
  creadoPorNombre?: string;
  rol: string;
  rutaId: string;
  adminId: string;
  empleadoId: string;
  evidencia: string;
  /** empresa | admin | ruta | empleado (según subcolección / legacy) */
  alcance?: string;
};

/** Item de la subcolección pagos de un préstamo (historial de cobros / no pago / pérdida). */
export type PagoItem = {
  id: string;
  monto: number;
  fecha: string | null;
  tipo: "pago" | "no_pago" | "perdida" | "pasa_mas_tarde";
  metodoPago: string | null;
  motivoNoPago?: string | null;
  motivoPerdida?: string | null;
  registradoPorUid: string | null;
  registradoPorNombre: string | null;
};

/** Con o sin conexión: ver `src/lib/offline/red.ts`. */
const fetchWithAuth = fetchConAuth;

/** Evita el error críptico «Unexpected token '<'» cuando el servidor devuelve HTML en lugar de JSON.
 *  También lanza RateLimitError si el servidor responde 429 o 503 (Redis caído). */
async function parseJsonResponse(res: Response): Promise<Record<string, unknown>> {
  // 429: rate limit superado → RateLimitError con retryAfter en segundos.
  if (res.status === 429) {
    const retryAfterHeader = res.headers.get("Retry-After");
    const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 0;
    throw new RateLimitError(isNaN(retryAfter) ? 0 : retryAfter);
  }

  // 503: Redis caído (fail-closed) → misma clase, retryAfter=30 como indica el header.
  if (res.status === 503) {
    const retryAfterHeader = res.headers.get("Retry-After");
    const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 30;
    throw new RateLimitError(isNaN(retryAfter) ? 30 : retryAfter);
  }

  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    const looksHtml = text.trimStart().startsWith("<");
    throw new Error(
      looksHtml
        ? `Respuesta inválida (${res.status}): el servidor envió HTML en lugar de JSON. Revisa la terminal donde corre «next dev».`
        : `Respuesta inválida (${res.status}): ${text.slice(0, 180)}`
    );
  }
}

export async function listRutas(
  token: string,
  options?: { sinEmpleado?: boolean }
): Promise<RutaItem[]> {
  const params = new URLSearchParams();
  if (options?.sinEmpleado) params.set("sinEmpleado", "true");
  const qs = params.toString();
  const url = qs ? `/api/empresa/rutas?${qs}` : "/api/empresa/rutas";
  const res = await fetchWithAuth(url, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar rutas");
  return data.rutas ?? [];
}

/** Rutas del administrador para la vista «ruta del día». */
export type RutaDelDiaEmpleadoItem = {
  uid: string;
  nombre: string;
};

export type RutaDelDiaItem = {
  id: string;
  nombre: string;
  codigo?: string;
  ubicacion: string;
  cajaRuta: number;
  empleados: RutaDelDiaEmpleadoItem[];
};

export async function getRutaDelDia(token: string): Promise<RutaDelDiaItem[]> {
  const res = await fetchWithAuth("/api/empresa/ruta-del-dia", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar ruta del día");
  return data.rutas ?? [];
}

/** Pasa efectivo de la base de la ruta a la caja del trabajador (`cajaEmpleado`). */
export async function asignarBaseEmpleadoDesdeRuta(
  token: string,
  rutaId: string,
  params: { empleadoUid: string; monto: number }
): Promise<{ cajaRuta: number; cajasEmpleados: number; baseTrabajador: number }> {
  const res = await fetchWithAuth(
    `/api/empresa/rutas/${encodeURIComponent(rutaId)}/asignar-base-empleado`,
    token,
    {
      method: "POST",
      body: JSON.stringify({
        empleadoUid: params.empleadoUid,
        monto: params.monto,
      }),
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al asignar base");
  return data;
}

export type SolicitudEntregaReporteApi = {
  id: string;
  empleadoUid: string;
  empleadoNombre: string;
  rutaId: string;
  rutaNombre: string;
  adminId: string;
  estado: string;
  comentarioTrabajador: string | null;
  montoAlSolicitar: number;
  creadaEn: string | null;
  resueltaEn: string | null;
  resueltaPorUid: string | null;
  motivoRechazo: string | null;
  montoEntregadoEfectivo: number | null;
};

/**
 * Trabajador: solicita entregar el reporte (el admin debe aprobar para que el efectivo pase a la base de la ruta).
 */
export async function solicitarEntregaReporteDia(
  token: string,
  options?: { comentario?: string }
): Promise<{
  solicitudId: string;
  montoAlSolicitar: number;
  rutaId: string;
  mensaje: string;
}> {
  const body: Record<string, string> = {};
  if (options?.comentario !== undefined) {
    body.comentario = options.comentario;
  }
  const res = await fetchWithAuth("/api/empresa/empleado/entregar-reporte", token, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al solicitar entrega de reporte");
  return {
    solicitudId: data.solicitudId ?? "",
    montoAlSolicitar: typeof data.montoAlSolicitar === "number" ? data.montoAlSolicitar : 0,
    rutaId: data.rutaId ?? "",
    mensaje: typeof data.mensaje === "string" ? data.mensaje : "",
  };
}

export async function getMiSolicitudEntregaReporte(token: string): Promise<{
  pendiente: SolicitudEntregaReporteApi | null;
  ultimaRechazada: SolicitudEntregaReporteApi | null;
  masReciente: SolicitudEntregaReporteApi | null;
}> {
  const res = await fetchWithAuth("/api/empresa/empleado/mi-solicitud-reporte", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar solicitud");
  return {
    pendiente: data.pendiente ?? null,
    ultimaRechazada: data.ultimaRechazada ?? null,
    masReciente: data.masReciente ?? null,
  };
}

export type SolicitudEntregaPendienteAdmin = {
  id: string;
  empleadoUid: string;
  empleadoNombre: string;
  rutaId: string;
  rutaNombre: string;
  estado: string;
  comentarioTrabajador: string | null;
  montoAlSolicitar: number;
  creadaEn: string | null;
};

export async function getSolicitudesEntregaReportePendientes(
  token: string
): Promise<SolicitudEntregaPendienteAdmin[]> {
  const res = await fetchWithAuth("/api/empresa/solicitudes-entrega-reporte", token);
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(String(data.error ?? "Error al cargar solicitudes"));
  return Array.isArray(data.solicitudes) ? data.solicitudes : [];
}

export async function aprobarSolicitudEntregaReporte(
  token: string,
  solicitudId: string
): Promise<{ monto: number; rutaId: string; reporteDiaId: string }> {
  const res = await fetchWithAuth(
    `/api/empresa/solicitudes-entrega-reporte/${encodeURIComponent(solicitudId)}/aprobar`,
    token,
    { method: "POST", body: "{}" }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al aprobar");
  return {
    monto: typeof data.monto === "number" ? data.monto : 0,
    rutaId: data.rutaId ?? "",
    reporteDiaId: data.reporteDiaId ?? "",
  };
}

export async function rechazarSolicitudEntregaReporte(
  token: string,
  solicitudId: string,
  options?: { motivo?: string }
): Promise<void> {
  const res = await fetchWithAuth(
    `/api/empresa/solicitudes-entrega-reporte/${encodeURIComponent(solicitudId)}/rechazar`,
    token,
    {
      method: "POST",
      body: JSON.stringify({ motivo: options?.motivo ?? "" }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Error al rechazar");
}

export type SolicitudPrestamoApi = {
  id: string;
  empleadoUid: string;
  empleadoNombre: string;
  clienteId: string;
  clienteNombre: string;
  monto: number;
  interes: number;
  numeroCuotas: number;
  modalidad: string;
  fechaInicio: string;
  /** Fecha final informativa (YYYY-MM-DD), requerida al solicitar. */
  fechaFinal: string;
  /** Modo de días de cobro al solicitar. */
  diasCobroModo?: string;
  adminId: string;
  rutaId: string;
  estado: string;
  motivoRechazo: string | null;
  prestamoId: string | null;
  creadaEn: string | null;
  resueltaEn: string | null;
};

export type EvaluacionAprobacionPrestamoApi = {
  requiereAprobacionAdmin: boolean;
  motivo: "cliente_sin_historial" | "monto_supera_ultimo_prestamo" | "auto_aprobado";
  montoUltimoPrestamo: number | null;
  cantidadPrestamosHistoricos: number;
};

export type ResultadoPrestamoEmpleadoApi = {
  tipo: "solicitud" | "prestamo_creado";
  solicitudId?: string;
  prestamoId?: string;
  requiereAprobacionAdmin: boolean;
  montoUltimoPrestamo: number | null;
  motivo?: EvaluacionAprobacionPrestamoApi["motivo"];
  mensaje: string;
  /** Quedó en el dispositivo: aún no se sabe si se crea o pide aprobación. */
  pendienteDeEnvio?: boolean;
};

/** Trabajador: crea préstamo o envía solicitud según historial y monto. */
export async function solicitarPrestamoEmpleado(
  token: string,
  params: {
    clienteId: string;
    monto: number;
    interes?: number;
    modalidad?: "diario" | "semanal" | "mensual";
    numeroCuotas: number;
    fechaInicio?: string;
    /** Fecha final informativa (YYYY-MM-DD), obligatoria. */
    fechaFinal: string;
    /** 5 = lun–vie · 6 = lun–sáb — default servidor "6" si se omite. */
    diasCobroModo?: "5" | "6";
  }
): Promise<ResultadoPrestamoEmpleadoApi> {
  const res = await fetchWithAuth("/api/empresa/solicitudes-prestamo", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al procesar préstamo");
  return {
    tipo: data.tipo === "prestamo_creado" ? "prestamo_creado" : "solicitud",
    solicitudId: typeof data.solicitudId === "string" ? data.solicitudId : undefined,
    prestamoId: typeof data.prestamoId === "string" ? data.prestamoId : undefined,
    requiereAprobacionAdmin: data.requiereAprobacionAdmin === true,
    montoUltimoPrestamo:
      typeof data.montoUltimoPrestamo === "number" ? data.montoUltimoPrestamo : null,
    motivo: data.motivo,
    mensaje: typeof data.mensaje === "string" ? data.mensaje : "",
    pendienteDeEnvio: data.pendienteDeEnvio === true,
  };
}

/** Trabajador: evalúa si el préstamo requiere aprobación del administrador. */
export async function evaluarAprobacionPrestamoEmpleado(
  token: string,
  clienteId: string,
  monto: number
): Promise<EvaluacionAprobacionPrestamoApi> {
  const qs = new URLSearchParams({
    clienteId: clienteId.trim(),
    monto: String(monto),
  });
  const res = await fetchWithAuth(
    `/api/empresa/solicitudes-prestamo/evaluar?${qs.toString()}`,
    token
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al evaluar préstamo");
  return {
    requiereAprobacionAdmin: data.requiereAprobacionAdmin === true,
    motivo: data.motivo ?? "cliente_sin_historial",
    montoUltimoPrestamo:
      typeof data.montoUltimoPrestamo === "number" ? data.montoUltimoPrestamo : null,
    cantidadPrestamosHistoricos:
      typeof data.cantidadPrestamosHistoricos === "number"
        ? data.cantidadPrestamosHistoricos
        : 0,
  };
}

export async function getMiSolicitudPrestamoPendiente(
  token: string
): Promise<SolicitudPrestamoApi | null> {
  const res = await fetchWithAuth("/api/empresa/solicitudes-prestamo", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar solicitud");
  return data.pendiente ?? null;
}

export async function getSolicitudesPrestamoPendientes(
  token: string
): Promise<SolicitudPrestamoApi[]> {
  const res = await fetchWithAuth("/api/empresa/solicitudes-prestamo", token);
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(String(data.error ?? "Error al cargar solicitudes"));
  return Array.isArray(data.solicitudes) ? data.solicitudes : [];
}

export async function aprobarSolicitudPrestamo(
  token: string,
  solicitudId: string
): Promise<{ prestamoId: string }> {
  const res = await fetchWithAuth(
    `/api/empresa/solicitudes-prestamo/${encodeURIComponent(solicitudId)}/aprobar`,
    token,
    { method: "POST", body: "{}" }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al aprobar");
  return { prestamoId: data.prestamoId ?? "" };
}

export async function rechazarSolicitudPrestamo(
  token: string,
  solicitudId: string,
  options?: { motivo?: string }
): Promise<void> {
  const res = await fetchWithAuth(
    `/api/empresa/solicitudes-prestamo/${encodeURIComponent(solicitudId)}/rechazar`,
    token,
    {
      method: "POST",
      body: JSON.stringify({ motivo: options?.motivo ?? "" }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Error al rechazar");
}

export type CobroDiaItem = {
  pagoId: string;
  prestamoId: string;
  clienteId: string;
  clienteNombre: string;
  monto: number;
  metodoPago: string | null;
  fecha: string | null;
  /** Total del préstamo (`totalAPagar`). */
  totalAPagar: number;
  saldoPendienteTrasPago: number;
  saldoPendientePrestamoActual: number;
  /** Estimado con cuotas iguales. */
  cuotasFaltantes: number;
  numeroCuotas: number;
  /** URL de evidencia (transferencia); vacío si no hay. */
  evidencia?: string | null;
};

/** Registros «no pagó» que el trabajador confirmó ese día (ruta del empleado). */
export type NoPagoDiaItem = {
  pagoId: string;
  prestamoId: string;
  clienteId: string;
  clienteNombre: string;
  fecha: string | null;
  motivoNoPago: string;
  nota: string | null;
  saldoPendientePrestamoActual: number;
  totalAPagar: number;
  numeroCuotas: number;
  cuotasPendientes: number;
};

export type GastoDiaItem = {
  id: string;
  monto: number;
  descripcion: string;
  fecha: string | null;
  motivo: string;
};

export type PrestamoDesembolsoDiaItem = {
  prestamoId: string;
  clienteId: string;
  clienteNombre: string;
  monto: number;
  fecha: string | null;
  totalAPagar: number;
};

export type PerdidaDiaSnapshotItem = {
  pagoId: string;
  prestamoId: string;
  clienteId: string;
  clienteNombre: string;
  monto: number;
  motivoPerdida: string | null;
  fecha: string | null;
  saldoPendienteTrasPerdida: number;
};

export type DiaPeriodoItem = {
  fechaDia: string;
  cobros: CobroDiaItem[];
  noPagos: NoPagoDiaItem[];
  perdidasDelDia: PerdidaDiaSnapshotItem[];
  gastosDelDia: GastoDiaItem[];
  totalCobrosEfectivo: number;
  totalCobrosTransferencia: number;
  totalGastos: number;
  totalCobros: number;
};

export type CobrosDelDiaEmpleadoResponse = {
  fechaDia: string;
  fechaDesdeISO?: string | null;
  fechaHastaISO?: string | null;
  rutaId: string;
  cobros: CobroDiaItem[];
  noPagos: NoPagoDiaItem[];
  perdidasDelDia: PerdidaDiaSnapshotItem[];
  totalPerdidasDia: number;
  totalCobrosLista: number;
  totalCobrosEfectivoDia: number;
  /** Saldo en `empresas/{empresaId}/usuarios/{uid}.cajaEmpleado` (si la API lo incluye). */
  cajaEmpleado?: number;
  /** Total cobrado en ruta + base − gastos − préstamos del día (desglose diario; la tarjeta «Tu caja actual» usa `cajaEmpleado`). */
  tuCajaDelDia: number;
  /** Cobros en efectivo del día por este trabajador (acreditan a su caja; transferencias van a cajaRuta). */
  totalCobrosAcreditanTuCaja: number;
  totalGastosDia: number;
  gastosDelDia: GastoDiaItem[];
  /** Suma de traspasos base ruta → tu caja ese día (`asignacionesBase`). */
  totalBaseAsignadaDia: number;
  prestamosDesembolsoDelDia: PrestamoDesembolsoDiaItem[];
  totalPrestamosDesembolsoDia: number;
  diasDelPeriodo?: DiaPeriodoItem[];
};

function mapDiasDelPeriodoFromApi(raw: unknown): DiaPeriodoItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((row: Record<string, unknown>) => ({
    fechaDia: String(row.fechaDia ?? ""),
    cobros: Array.isArray(row.cobros) ? (row.cobros as CobroDiaItem[]) : [],
    noPagos: Array.isArray(row.noPagos) ? (row.noPagos as NoPagoDiaItem[]) : [],
    perdidasDelDia: Array.isArray(row.perdidasDelDia)
      ? (row.perdidasDelDia as PerdidaDiaSnapshotItem[])
      : [],
    gastosDelDia: Array.isArray(row.gastosDelDia) ? (row.gastosDelDia as GastoDiaItem[]) : [],
    totalCobrosEfectivo: typeof row.totalCobrosEfectivo === "number" ? row.totalCobrosEfectivo : 0,
    totalCobrosTransferencia:
      typeof row.totalCobrosTransferencia === "number" ? row.totalCobrosTransferencia : 0,
    totalGastos: typeof row.totalGastos === "number" ? row.totalGastos : 0,
    totalCobros: typeof row.totalCobros === "number" ? row.totalCobros : 0,
  }));
}

/** Admin: vista previa del cierre (misma data que cobros del día del trabajador). Solo solicitudes pendientes. */
export async function getPreviewEntregaReporteAdmin(
  token: string,
  solicitudId: string
): Promise<{
  fechaDiaPreview: string;
  solicitud: {
    id: string;
    empleadoNombre: string;
    rutaNombre: string;
    rutaId: string;
    montoAlSolicitar: number;
    comentarioTrabajador: string | null;
  };
  snapshot: CobrosDelDiaEmpleadoResponse;
}> {
  const res = await fetchWithAuth(
    `/api/empresa/solicitudes-entrega-reporte/${encodeURIComponent(solicitudId)}/preview`,
    token
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar la vista previa");
  const gastosPrevRaw = Array.isArray(data.snapshot?.gastosDelDia) ? data.snapshot.gastosDelDia : [];
  const gastosDelDiaPreview: GastoDiaItem[] = gastosPrevRaw.map((row: Record<string, unknown>) => ({
    id: String(row.id ?? ""),
    monto: typeof row.monto === "number" ? row.monto : 0,
    descripcion: typeof row.descripcion === "string" ? row.descripcion : "",
    fecha: typeof row.fecha === "string" ? row.fecha : null,
    motivo: typeof row.motivo === "string" ? row.motivo : "—",
  }));
  const prestamosPrevRaw = Array.isArray(data.snapshot?.prestamosDesembolsoDelDia)
    ? data.snapshot.prestamosDesembolsoDelDia
    : [];
  const prestamosDesembolsoDelDia: PrestamoDesembolsoDiaItem[] = prestamosPrevRaw.map(
    (row: Record<string, unknown>) => ({
      prestamoId: String(row.prestamoId ?? ""),
      clienteId: String(row.clienteId ?? ""),
      clienteNombre: String(row.clienteNombre ?? ""),
      monto: typeof row.monto === "number" ? row.monto : 0,
      fecha: typeof row.fecha === "string" ? row.fecha : null,
      totalAPagar: typeof row.totalAPagar === "number" ? row.totalAPagar : 0,
    })
  );
  const perdidasPrevRaw = Array.isArray(data.snapshot?.perdidasDelDia)
    ? data.snapshot.perdidasDelDia
    : [];
  const perdidasDelDia: PerdidaDiaSnapshotItem[] = perdidasPrevRaw.map(
    (row: Record<string, unknown>) => ({
      pagoId: String(row.pagoId ?? ""),
      prestamoId: String(row.prestamoId ?? ""),
      clienteId: String(row.clienteId ?? ""),
      clienteNombre: String(row.clienteNombre ?? ""),
      monto: typeof row.monto === "number" ? row.monto : 0,
      motivoPerdida:
        typeof row.motivoPerdida === "string" && row.motivoPerdida.trim()
          ? row.motivoPerdida.trim()
          : null,
      fecha: typeof row.fecha === "string" ? row.fecha : null,
      saldoPendienteTrasPerdida:
        typeof row.saldoPendienteTrasPerdida === "number" ? row.saldoPendienteTrasPerdida : 0,
    })
  );

  return {
    fechaDiaPreview: data.fechaDiaPreview ?? "",
    solicitud: data.solicitud ?? {},
    snapshot: {
      fechaDia: data.snapshot?.fechaDia ?? "",
      fechaDesdeISO:
        typeof data.snapshot?.fechaDesdeISO === "string" ? data.snapshot.fechaDesdeISO : null,
      fechaHastaISO:
        typeof data.snapshot?.fechaHastaISO === "string" ? data.snapshot.fechaHastaISO : null,
      rutaId: data.snapshot?.rutaId ?? "",
      cobros: Array.isArray(data.snapshot?.cobros) ? data.snapshot.cobros : [],
      noPagos: Array.isArray(data.snapshot?.noPagos) ? data.snapshot.noPagos : [],
      perdidasDelDia,
      totalPerdidasDia:
        typeof data.snapshot?.totalPerdidasDia === "number" ? data.snapshot.totalPerdidasDia : 0,
      totalCobrosLista: typeof data.snapshot?.totalCobrosLista === "number" ? data.snapshot.totalCobrosLista : 0,
      totalCobrosEfectivoDia:
        typeof data.snapshot?.totalCobrosEfectivoDia === "number"
          ? data.snapshot.totalCobrosEfectivoDia
          : 0,
      tuCajaDelDia: typeof data.snapshot?.tuCajaDelDia === "number" ? data.snapshot.tuCajaDelDia : 0,
      totalCobrosAcreditanTuCaja:
        typeof data.snapshot?.totalCobrosAcreditanTuCaja === "number"
          ? data.snapshot.totalCobrosAcreditanTuCaja
          : 0,
      totalGastosDia: typeof data.snapshot?.totalGastosDia === "number" ? data.snapshot.totalGastosDia : 0,
      gastosDelDia: gastosDelDiaPreview,
      totalBaseAsignadaDia:
        typeof data.snapshot?.totalBaseAsignadaDia === "number" ? data.snapshot.totalBaseAsignadaDia : 0,
      prestamosDesembolsoDelDia,
      totalPrestamosDesembolsoDia:
        typeof data.snapshot?.totalPrestamosDesembolsoDia === "number"
          ? data.snapshot.totalPrestamosDesembolsoDia
          : 0,
      diasDelPeriodo: mapDiasDelPeriodoFromApi(data.snapshot?.diasDelPeriodo),
    },
  };
}

/** Admin: URL firmada (corta) para descargar el PDF del reporte. */
export async function getReporteDiaPdfUrl(
  token: string,
  reporteId: string
): Promise<{ url: string; expiresInSeconds: number }> {
  const res = await fetchWithAuth(
    `/api/empresa/reportes-dia/${encodeURIComponent(reporteId)}/pdf`,
    token
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al generar enlace de descarga");
  return {
    url: typeof data.url === "string" ? data.url : "",
    expiresInSeconds: typeof data.expiresInSeconds === "number" ? data.expiresInSeconds : 0,
  };
}

/** Admin: vuelve a generar y sube el PDF (p. ej. tras corregir el generador o un fallo de Storage). */
export async function regenerarReporteDiaPdf(
  token: string,
  reporteId: string
): Promise<void> {
  const res = await fetchWithAuth(
    `/api/empresa/reportes-dia/${encodeURIComponent(reporteId)}/regenerar-pdf`,
    token,
    { method: "POST", body: "{}" }
  );
  const data = (await res.json()) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? "No se pudo regenerar el PDF");
}

export async function getCobrosDelDiaEmpleado(
  token: string
): Promise<CobrosDelDiaEmpleadoResponse> {
  const res = await fetchWithAuth(`/api/empresa/empleado/cobros-del-dia`, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar cobros del día");

  const cobrosRaw = Array.isArray(data.cobros) ? data.cobros : [];
  const cobros: CobroDiaItem[] = cobrosRaw.map((row: Record<string, unknown>) => ({
    pagoId: String(row.pagoId ?? ""),
    prestamoId: String(row.prestamoId ?? ""),
    clienteId: String(row.clienteId ?? ""),
    clienteNombre: String(row.clienteNombre ?? ""),
    monto: typeof row.monto === "number" ? row.monto : 0,
    metodoPago:
      row.metodoPago === "transferencia" || row.metodoPago === "efectivo"
        ? (row.metodoPago as string)
        : null,
    fecha: typeof row.fecha === "string" ? row.fecha : null,
    totalAPagar: typeof row.totalAPagar === "number" ? row.totalAPagar : 0,
    saldoPendienteTrasPago:
      typeof row.saldoPendienteTrasPago === "number" ? row.saldoPendienteTrasPago : 0,
    saldoPendientePrestamoActual:
      typeof row.saldoPendientePrestamoActual === "number"
        ? row.saldoPendientePrestamoActual
        : 0,
    cuotasFaltantes: typeof row.cuotasFaltantes === "number" ? row.cuotasFaltantes : 0,
    numeroCuotas: typeof row.numeroCuotas === "number" ? row.numeroCuotas : 0,
    evidencia:
      typeof row.evidencia === "string" && row.evidencia.trim() ? row.evidencia.trim() : null,
  }));

  const gastosRaw = Array.isArray(data.gastosDelDia) ? data.gastosDelDia : [];
  const gastosDelDia: GastoDiaItem[] = gastosRaw.map((row: Record<string, unknown>) => ({
    id: String(row.id ?? ""),
    monto: typeof row.monto === "number" ? row.monto : 0,
    descripcion: typeof row.descripcion === "string" ? row.descripcion : "",
    fecha: typeof row.fecha === "string" ? row.fecha : null,
    motivo: typeof row.motivo === "string" ? row.motivo : "—",
  }));

  const noPagosRaw = Array.isArray(data.noPagos) ? data.noPagos : [];
  const noPagos: NoPagoDiaItem[] = noPagosRaw.map((row: Record<string, unknown>) => ({
    pagoId: String(row.pagoId ?? ""),
    prestamoId: String(row.prestamoId ?? ""),
    clienteId: String(row.clienteId ?? ""),
    clienteNombre: String(row.clienteNombre ?? ""),
    fecha: typeof row.fecha === "string" ? row.fecha : null,
    motivoNoPago: typeof row.motivoNoPago === "string" ? row.motivoNoPago : "",
    nota: typeof row.nota === "string" && row.nota.trim() ? row.nota : null,
    saldoPendientePrestamoActual:
      typeof row.saldoPendientePrestamoActual === "number"
        ? row.saldoPendientePrestamoActual
        : 0,
    totalAPagar: typeof row.totalAPagar === "number" ? row.totalAPagar : 0,
    numeroCuotas: typeof row.numeroCuotas === "number" ? row.numeroCuotas : 0,
    cuotasPendientes: typeof row.cuotasPendientes === "number" ? row.cuotasPendientes : 0,
  }));

  const prestamosRaw = Array.isArray(data.prestamosDesembolsoDelDia)
    ? data.prestamosDesembolsoDelDia
    : [];
  const prestamosDesembolsoDelDia: PrestamoDesembolsoDiaItem[] = prestamosRaw.map(
    (row: Record<string, unknown>) => ({
      prestamoId: String(row.prestamoId ?? ""),
      clienteId: String(row.clienteId ?? ""),
      clienteNombre: String(row.clienteNombre ?? ""),
      monto: typeof row.monto === "number" ? row.monto : 0,
      fecha: typeof row.fecha === "string" ? row.fecha : null,
      totalAPagar: typeof row.totalAPagar === "number" ? row.totalAPagar : 0,
    })
  );

  const perdidasRaw = Array.isArray(data.perdidasDelDia) ? data.perdidasDelDia : [];
  const perdidasDelDia: PerdidaDiaSnapshotItem[] = perdidasRaw.map(
    (row: Record<string, unknown>) => ({
      pagoId: String(row.pagoId ?? ""),
      prestamoId: String(row.prestamoId ?? ""),
      clienteId: String(row.clienteId ?? ""),
      clienteNombre: String(row.clienteNombre ?? ""),
      monto: typeof row.monto === "number" ? row.monto : 0,
      motivoPerdida:
        typeof row.motivoPerdida === "string" && row.motivoPerdida.trim()
          ? row.motivoPerdida.trim()
          : null,
      fecha: typeof row.fecha === "string" ? row.fecha : null,
      saldoPendienteTrasPerdida:
        typeof row.saldoPendienteTrasPerdida === "number" ? row.saldoPendienteTrasPerdida : 0,
    })
  );

  return {
    fechaDia: data.fechaDia ?? "",
    fechaDesdeISO: typeof data.fechaDesdeISO === "string" ? data.fechaDesdeISO : null,
    fechaHastaISO: typeof data.fechaHastaISO === "string" ? data.fechaHastaISO : null,
    rutaId: data.rutaId ?? "",
    cobros,
    noPagos,
    perdidasDelDia,
    totalPerdidasDia: typeof data.totalPerdidasDia === "number" ? data.totalPerdidasDia : 0,
    totalCobrosLista: typeof data.totalCobrosLista === "number" ? data.totalCobrosLista : 0,
    totalCobrosEfectivoDia:
      typeof data.totalCobrosEfectivoDia === "number" ? data.totalCobrosEfectivoDia : 0,
    tuCajaDelDia: typeof data.tuCajaDelDia === "number" ? data.tuCajaDelDia : 0,
    totalCobrosAcreditanTuCaja:
      typeof data.totalCobrosAcreditanTuCaja === "number"
        ? data.totalCobrosAcreditanTuCaja
        : 0,
    totalGastosDia: typeof data.totalGastosDia === "number" ? data.totalGastosDia : 0,
    gastosDelDia,
    totalBaseAsignadaDia:
      typeof data.totalBaseAsignadaDia === "number" ? data.totalBaseAsignadaDia : 0,
    prestamosDesembolsoDelDia,
    totalPrestamosDesembolsoDia:
      typeof data.totalPrestamosDesembolsoDia === "number" ? data.totalPrestamosDesembolsoDia : 0,
    diasDelPeriodo: mapDiasDelPeriodoFromApi(data.diasDelPeriodo),
  };
}

export type ReporteDiaItem = {
  id: string;
  fechaDia: string;
  rutaId: string;
  rutaNombre: string;
  empleadoId: string;
  empleadoNombre: string;
  montoEntregado: number;
  fecha: string | null;
  /** Nota opcional del trabajador al entregar el reporte */
  comentario?: string | null;
  tienePdf?: boolean;
  pdfError?: string | null;
};

export async function getReportesDia(
  token: string,
  fecha?: string
): Promise<{ fechaDia: string; items: ReporteDiaItem[]; totalMonto: number }> {
  const url = fecha
    ? `/api/empresa/reportes-dia?fecha=${encodeURIComponent(fecha)}`
    : "/api/empresa/reportes-dia";
  const res = await fetchWithAuth(url, token);
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(String(data.error ?? "Error al cargar reportes"));
  const itemsRaw = Array.isArray(data.items) ? data.items : [];
  const items: ReporteDiaItem[] = itemsRaw.map((row: Record<string, unknown>) => ({
    id: String(row.id ?? ""),
    fechaDia: String(row.fechaDia ?? ""),
    rutaId: String(row.rutaId ?? ""),
    rutaNombre: String(row.rutaNombre ?? ""),
    empleadoId: String(row.empleadoId ?? ""),
    empleadoNombre: String(row.empleadoNombre ?? ""),
    montoEntregado: typeof row.montoEntregado === "number" ? row.montoEntregado : 0,
    fecha: typeof row.fecha === "string" ? row.fecha : null,
    comentario:
      typeof row.comentario === "string" && row.comentario.trim() ? row.comentario : null,
    tienePdf: Boolean(row.tienePdf),
    pdfError:
      typeof row.pdfError === "string" && row.pdfError.trim() ? row.pdfError : null,
  }));

  return {
    fechaDia: typeof data.fechaDia === "string" ? data.fechaDia : "",
    items,
    totalMonto: typeof data.totalMonto === "number" ? data.totalMonto : 0,
  };
}

export async function createRuta(
  token: string,
  params: { nombre: string; ubicacion?: string; capitalInicial?: number }
): Promise<string> {
  const res = await fetchWithAuth("/api/empresa/rutas", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al crear ruta");
  return data.id;
}

export async function listClientes(
  token: string,
  rutaId?: string,
  options?: { moroso?: boolean }
): Promise<ClienteItem[]> {
  const params = new URLSearchParams();
  if (rutaId) params.set("rutaId", rutaId);
  if (options?.moroso) params.set("moroso", "true");
  const url = params.toString() ? `/api/empresa/clientes?${params}` : "/api/empresa/clientes";
  const res = await fetchWithAuth(url, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar clientes");
  return data.clientes ?? [];
}

/** Búsqueda puntual en servidor por cédula o código (1–2 lecturas). */
export async function searchClientes(
  token: string,
  q: string
): Promise<ClienteItem[]> {
  const params = new URLSearchParams();
  params.set("q", q.trim());
  const res = await fetchWithAuth(`/api/empresa/clientes?${params}`, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al buscar cliente");
  return data.clientes ?? [];
}

export async function createCliente(
  token: string,
  params: {
    nombre: string;
    ubicacion?: string;
    direccion?: string;
    telefono?: string;
    cedula?: string;
    rutaId: string;
  }
): Promise<string> {
  const res = await fetchWithAuth("/api/empresa/clientes", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al crear cliente");
  return data.id;
}

/** Actualiza datos de contacto del cliente (solo admin; no modifica ruta, código ni préstamos). */
export async function updateCliente(
  token: string,
  clienteId: string,
  params: {
    nombre: string;
    ubicacion?: string;
    direccion?: string;
    telefono?: string;
    cedula?: string;
  }
): Promise<void> {
  const res = await fetchWithAuth(`/api/empresa/clientes/${encodeURIComponent(clienteId)}`, token, {
    method: "PATCH",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al actualizar cliente");
}

/** Elimina un cliente sin préstamo activo (solo admin). Decrementa totalClientes. */
export async function deleteCliente(token: string, clienteId: string): Promise<void> {
  const res = await fetchWithAuth(`/api/empresa/clientes/${encodeURIComponent(clienteId)}`, token, {
    method: "DELETE",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al eliminar cliente");
}

export async function listPrestamos(token: string): Promise<PrestamoItem[]> {
  const res = await fetchWithAuth("/api/empresa/prestamos", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar préstamos");
  return data.prestamos ?? [];
}

/** Fila del historial de préstamos anteriores de un cliente (máx. 3). */
export type PrestamoHistorialClienteItem = {
  id: string;
  monto: number;
  interes: number;
  modalidad: string;
  numeroCuotas: number;
  totalAPagar: number;
  saldoPendiente: number;
  estado: string;
  totalCastigado: number;
  fechaInicio: string | null;
  fechaCierre: string | null;
  creadoEn: string | null;
};

/** Préstamos de un cliente (por defecto los últimos 3, para historial al crear préstamo).
 *  Pasa un `max` mayor para traer el historial completo. */
export async function listUltimosPrestamosCliente(
  token: string,
  clienteId: string,
  max?: number
): Promise<PrestamoHistorialClienteItem[]> {
  const qs = new URLSearchParams({ clienteId: clienteId.trim() });
  if (typeof max === "number" && max > 0) qs.set("max", String(Math.floor(max)));
  const res = await fetchWithAuth(
    `/api/empresa/prestamos/ultimos-cliente?${qs.toString()}`,
    token
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar historial del cliente");
  return Array.isArray(data.prestamos) ? data.prestamos : [];
}

/** Un pago del historial del cliente, enriquecido con el préstamo al que pertenece. */
export type PagoHistorialClienteItem = PagoItem & {
  prestamoId: string;
  prestamoMonto: number;
  prestamoEstado: string;
  prestamoFechaInicio: string | null;
};

/** Tope de préstamos a inspeccionar por cliente al construir su historial de pagos. */
const MAX_PRESTAMOS_HISTORIAL_CLIENTE = 50;

/**
 * Historial de pagos COMPLETO de un cliente: recorre sus préstamos y junta los
 * pagos de cada uno, ordenados por fecha (más reciente primero). Una sola llamada
 * de préstamos + una por préstamo (en paralelo). Pensado para cachearse en el cliente.
 */
export async function listHistorialPagosCliente(
  token: string,
  clienteId: string
): Promise<PagoHistorialClienteItem[]> {
  const prestamos = await listUltimosPrestamosCliente(
    token,
    clienteId,
    MAX_PRESTAMOS_HISTORIAL_CLIENTE
  );
  if (prestamos.length === 0) return [];

  const porPrestamo = await Promise.all(
    prestamos.map(async (pr) => {
      const pagos = await listPagos(token, pr.id);
      return pagos.map<PagoHistorialClienteItem>((p) => ({
        ...p,
        prestamoId: pr.id,
        prestamoMonto: pr.monto,
        prestamoEstado: pr.estado,
        prestamoFechaInicio: pr.fechaInicio,
      }));
    })
  );

  return porPrestamo.flat().sort((a, b) => {
    const ta = a.fecha ? new Date(a.fecha).getTime() : 0;
    const tb = b.fecha ? new Date(b.fecha).getTime() : 0;
    return tb - ta;
  });
}

/** Sincroniza moroso de clientes hacia sus préstamos en Firestore. */
export async function syncMorosoPrestamos(token: string): Promise<void> {
  const res = await fetchWithAuth("/api/empresa/prestamos/sync-moroso", token, {
    method: "POST",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al sincronizar moroso");
}

/** True si el préstamo o su cliente están marcados morosos. */
export function esPrestamoDeClienteMoroso(
  prestamo: PrestamoItem,
  clienteMoroso?: boolean
): boolean {
  return prestamo.moroso === true || clienteMoroso === true;
}

/** Moroso con saldo pendiente (activo, no pagado). */
export function esPrestamoMorosoPendiente(
  prestamo: PrestamoItem,
  clienteMoroso?: boolean
): boolean {
  if (!esPrestamoDeClienteMoroso(prestamo, clienteMoroso)) return false;
  if (isPrestamoCerrado(prestamo)) return false;
  return (prestamo.saldoPendiente ?? 0) > 0;
}

/** Consulta si un cobro con clave de idempotencia ya fue procesado en el servidor. */
export async function checkCobroIdempotency(
  token: string,
  prestamoId: string,
  key: string
): Promise<{
  processed: boolean;
  failed?: boolean;
  processing?: boolean;
  payload?: {
    saldoPendiente: number;
    pagoId: string;
    estado: string;
    montoAplicado: number;
  };
  error?: string;
}> {
  const res = await fetchWithAuth(
    `/api/empresa/prestamos/${encodeURIComponent(prestamoId)}/pagos/check-idempotency?key=${encodeURIComponent(key)}`,
    token
  );
  if (!res.ok) {
    if (res.status === 403) console.warn("[checkCobroIdempotency] Sin acceso");
    return { processed: false };
  }
  return res.json();
}

/** Lista los últimos pagos de un préstamo (para historial). */
export async function listPagos(token: string, prestamoId: string): Promise<PagoItem[]> {
  const res = await fetchWithAuth(`/api/empresa/prestamos/${encodeURIComponent(prestamoId)}/pagos`, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar pagos");
  return data.pagos ?? [];
}

/** Registra un pago (cobro) en un préstamo. */
export async function registrarPago(
  token: string,
  prestamoId: string,
  params: {
    monto: number;
    metodoPago: "efectivo" | "transferencia";
    evidencia?: string;
    registradoPorUid?: string;
    registradoPorNombre?: string;
    /** Clave de idempotencia: mismo key = misma respuesta, sin duplicar pago */
    idempotencyKey?: string;
  }
): Promise<{ saldoPendiente: number; adelantoCuota?: number; pagoId?: string; estado: EstadoPrestamo }> {
  const res = await fetchWithAuth(`/api/empresa/prestamos/${encodeURIComponent(prestamoId)}/pagos`, token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al registrar pago");
  return {
    saldoPendiente: data.saldoPendiente ?? 0,
    adelantoCuota: data.adelantoCuota,
    pagoId: data.pagoId,
    estado: normalizeEstadoPrestamo(data.estado),
  };
}

/** Registra un intento sin pago en la subcolección pagos del préstamo (tipo no_pago). */
export async function registrarNoPago(
  token: string,
  prestamoId: string,
  params: {
    motivoNoPago: string;
    nota?: string;
    registradoPorUid?: string;
    registradoPorNombre?: string;
    /** Clave de idempotencia — el backend deduplica si la operación ya fue procesada. */
    idempotencyKey?: string;
  }
): Promise<void> {
  const res = await fetchWithAuth(`/api/empresa/prestamos/${encodeURIComponent(prestamoId)}/pagos`, token, {
    method: "POST",
    body: JSON.stringify({
      tipo: "no_pago",
      motivoNoPago: params.motivoNoPago,
      nota: params.nota?.trim() || undefined,
      registradoPorUid: params.registradoPorUid,
      registradoPorNombre: params.registradoPorNombre,
      idempotencyKey: params.idempotencyKey,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al registrar no pago");
}

/** Marca que el cliente pidió posponer el cobro (hoy); no afecta intentos fallidos ni caja. */
export async function registrarPasaMasTarde(
  token: string,
  prestamoId: string,
  params: {
    nota?: string;
    registradoPorUid?: string;
    registradoPorNombre?: string;
    idempotencyKey?: string;
  }
): Promise<{ pagoId: string }> {
  const res = await fetchWithAuth(`/api/empresa/prestamos/${encodeURIComponent(prestamoId)}/pagos`, token, {
    method: "POST",
    body: JSON.stringify({
      tipo: "pasa_mas_tarde",
      nota: params.nota?.trim() || undefined,
      registradoPorUid: params.registradoPorUid,
      registradoPorNombre: params.registradoPorNombre,
      idempotencyKey: params.idempotencyKey,
    }),
  });
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(String(data.error ?? "Error al registrar pasa más tarde"));
  return { pagoId: typeof data.pagoId === "string" ? data.pagoId : "" };
}

/**
 * Registra pérdida/castigo del préstamo: el servidor castiga todo el saldo pendiente
 * (el `monto` se valida como positivo; el valor efectivo es el saldo completo).
 * Cierra el préstamo como castigado y ajusta inversiones/ganancias/pérdidas de la ruta.
 */
export async function registrarPerdida(
  token: string,
  prestamoId: string,
  params: {
    monto: number;
    motivoPerdida: string;
    nota?: string;
    registradoPorUid?: string;
    registradoPorNombre?: string;
  }
): Promise<{ saldoPendiente: number; adelantoCuota?: number; estado: EstadoPrestamo }> {
  const res = await fetchWithAuth(`/api/empresa/prestamos/${encodeURIComponent(prestamoId)}/pagos`, token, {
    method: "POST",
    body: JSON.stringify({
      tipo: "perdida",
      monto: params.monto,
      motivoPerdida: params.motivoPerdida,
      nota: params.nota?.trim() || undefined,
      registradoPorUid: params.registradoPorUid,
      registradoPorNombre: params.registradoPorNombre,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al registrar pérdida");
  return {
    saldoPendiente: data.saldoPendiente ?? 0,
    adelantoCuota: data.adelantoCuota,
    estado: normalizeEstadoPrestamo(data.estado),
  };
}

export async function createPrestamo(
  token: string,
  params: {
    clienteId: string;
    rutaId?: string;
    empleadoId?: string;
    monto: number;
    interes?: number;
    modalidad?: "diario" | "semanal" | "mensual";
    numeroCuotas: number;
    fechaInicio?: string;
    /** Fecha final informativa (YYYY-MM-DD), obligatoria. */
    fechaFinal: string;
    /** 5 = lun–vie · 6 = lun–sáb — default servidor "6" si se omite. */
    diasCobroModo?: "5" | "6";
    /** Clave de idempotencia — el backend deduplica si la operación ya fue procesada. */
    idempotencyKey?: string;
  }
): Promise<string> {
  const res = await fetchWithAuth("/api/empresa/prestamos", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al crear préstamo");
  return data.id;
}

/**
 * Elimina un préstamo sin movimientos de cobro. El backend revierte el desembolso
 * a la base de la ruta y libera al cliente. Solo admin/adminEmpresa.
 */
export async function deletePrestamo(
  token: string,
  prestamoId: string,
  idempotencyKey?: string
): Promise<void> {
  const res = await fetchWithAuth(
    `/api/empresa/prestamos/${encodeURIComponent(prestamoId)}`,
    token,
    {
      method: "DELETE",
      body: JSON.stringify(idempotencyKey ? { idempotencyKey } : {}),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Error al eliminar préstamo");
}

export async function listGastos(token: string): Promise<GastoItem[]> {
  const res = await fetchWithAuth("/api/empresa/gastos", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar gastos");
  return data.gastos ?? [];
}

/** Obtiene la base del administrador (solo role admin). */
export async function getCajaAdmin(token: string): Promise<number> {
  const res = await fetchWithAuth("/api/empresa/admin-caja", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar la base del administrador");
  return typeof data.cajaAdmin === "number" ? data.cajaAdmin : 0;
}

export interface IngresoBaseAdminEmpresaItem {
  id: string;
  monto: number;
  cajaAnterior: number;
  cajaNueva: number;
  at: string;
}

/** Ingreso externo a la base (solo adminEmpresa). */
export async function ingresarBaseAdminEmpresa(
  token: string,
  params: { monto: number; idempotencyKey?: string }
): Promise<{ cajaAdmin: number }> {
  const res = await fetchWithAuth("/api/admin-empresa/ingresar-base", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al ingresar a la base");
  return { cajaAdmin: typeof data.cajaAdmin === "number" ? data.cajaAdmin : 0 };
}

export async function listIngresosBaseAdminEmpresa(
  token: string,
  cursor?: string
): Promise<{ ingresos: IngresoBaseAdminEmpresaItem[]; hasMore: boolean }> {
  const url = cursor
    ? `/api/admin-empresa/ingresos-base?cursor=${encodeURIComponent(cursor)}`
    : "/api/admin-empresa/ingresos-base";
  const res = await fetchWithAuth(url, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar historial de ingresos");
  return { ingresos: data.ingresos ?? [], hasMore: data.hasMore === true };
}

/** Transfiere monto de la base del admin a la base de una ruta (solo rutas propias). */
export async function invertirEnCajaRuta(
  token: string,
  params: { rutaId: string; monto: number; idempotencyKey?: string }
): Promise<{ cajaAdmin: number; cajaRuta: number; capitalTotal: number }> {
  const res = await fetchWithAuth("/api/empresa/invertir-caja-ruta", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al invertir en la ruta");
  return {
    cajaAdmin: typeof data.cajaAdmin === "number" ? data.cajaAdmin : 0,
    cajaRuta: typeof data.cajaRuta === "number" ? data.cajaRuta : 0,
    capitalTotal: typeof data.capitalTotal === "number" ? data.capitalTotal : 0,
  };
}

export type InversionCajaRutaItem = {
  id: string;
  rutaId: string;
  rutaNombre: string;
  monto: number;
  fecha: string | null;
  invertidoPorUid: string;
  invertidoPorNombre: string;
};

export async function listInversionesCajaRuta(
  token: string,
  cursor?: string
): Promise<{ items: InversionCajaRutaItem[]; hasMore: boolean }> {
  const url = cursor
    ? `/api/empresa/inversiones-caja-ruta?cursor=${encodeURIComponent(cursor)}`
    : "/api/empresa/inversiones-caja-ruta";
  const res = await fetchWithAuth(url, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar historial de inversiones");
  return { items: Array.isArray(data.items) ? data.items : [], hasMore: data.hasMore === true };
}

/** Transfiere monto de la base de una ruta a la base del administrador (solo rutas propias). */
export async function invertirEnCajaAdmin(
  token: string,
  params: { rutaId: string; monto: number; idempotencyKey?: string }
): Promise<{ cajaAdmin: number; cajaRuta: number; capitalTotal: number }> {
  const res = await fetchWithAuth("/api/empresa/invertir-caja-admin", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al invertir en la base del administrador");
  return {
    cajaAdmin: typeof data.cajaAdmin === "number" ? data.cajaAdmin : 0,
    cajaRuta: typeof data.cajaRuta === "number" ? data.cajaRuta : 0,
    capitalTotal: typeof data.capitalTotal === "number" ? data.capitalTotal : 0,
  };
}

export type InversionRutaCajaAdminItem = {
  id: string;
  rutaId: string;
  rutaNombre: string;
  monto: number;
  fecha: string | null;
  invertidoPorUid: string;
  invertidoPorNombre: string;
};

export async function listInversionesCajaAdmin(
  token: string,
  cursor?: string
): Promise<{ items: InversionRutaCajaAdminItem[]; hasMore: boolean }> {
  const url = cursor
    ? `/api/empresa/inversiones-caja-admin?cursor=${encodeURIComponent(cursor)}`
    : "/api/empresa/inversiones-caja-admin";
  const res = await fetchWithAuth(url, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar historial de inversiones al admin");
  return { items: Array.isArray(data.items) ? data.items : [], hasMore: data.hasMore === true };
}

export type ResumenRutaItem = {
  rutaId: string;
  nombre: string;
  ubicacion: string;
  ingreso: number;
  egreso: number;
  gastos: number;
  salidas: number;
  inversion: number;
  bolsa: number;
  cajaRuta: number;
  cajasEmpleados: number;
  ganancias: number;
  perdidas: number;
  utilidad: number;
  capitalRuta: number;
  adminId: string;
};

export type ResumenEconomicoResponse = {
  rutas: ResumenRutaItem[];
  utilidadGlobal: number;
  /** Capital del administrador (solo role admin; en otros roles suele ser 0). */
  capitalAdmin: number;
};

export async function getResumenEconomico(token: string): Promise<ResumenEconomicoResponse> {
  const res = await fetchWithAuth("/api/empresa/resumen", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar resumen");
  const rutas: ResumenRutaItem[] = (data.rutas ?? []).map((r: ResumenRutaItem) => ({
    ...r,
    capitalRuta: typeof r.capitalRuta === "number" ? r.capitalRuta : 0,
    adminId: typeof r.adminId === "string" ? r.adminId : "",
  }));
  return {
    rutas,
    utilidadGlobal: typeof data.utilidadGlobal === "number" ? data.utilidadGlobal : 0,
    capitalAdmin: typeof data.capitalAdmin === "number" ? data.capitalAdmin : 0,
  };
}

export async function createGasto(
  token: string,
  params: {
    descripcion: string;
    monto: number;
    fecha?: string;
    tipo?: "transporte" | "alimentacion" | "otro";
    evidencia?: string;
    /** Solo administrador: gasto de una ruta o gasto personal/administrativo */
    alcance?: "ruta" | "admin";
    rutaId?: string;
    creadoPorNombre?: string;
  }
): Promise<string> {
  const res = await fetchWithAuth("/api/empresa/gastos", token, {
    method: "POST",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al registrar gasto");
  return data.id;
}

/** Habilita o deshabilita un empleado (solo el admin que lo creó). Requiere token. */
export async function setEmpleadoEnabled(
  token: string,
  empleadoUid: string,
  enabled: boolean
): Promise<void> {
  const res = await fetchWithAuth(`/api/empresa/empleados/${encodeURIComponent(empleadoUid)}/enabled`, token, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al actualizar empleado");
}

/** Actualiza datos de contacto del empleado (solo admin creador; no modifica correo, contraseña ni ruta). */
export async function updateEmpleado(
  token: string,
  empleadoUid: string,
  params: {
    displayName: string;
    lugar?: string;
    direccion?: string;
    telefono?: string;
    cedula?: string;
  }
): Promise<void> {
  const res = await fetchWithAuth(`/api/empresa/empleados/${encodeURIComponent(empleadoUid)}`, token, {
    method: "PATCH",
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al actualizar empleado");
}

/** Marca o desmarca un cliente como moroso (excluido de ruta, no volver a prestar) */
export async function setClienteMoroso(
  token: string,
  clienteId: string,
  moroso: boolean
): Promise<void> {
  const res = await fetchWithAuth(`/api/empresa/clientes/${encodeURIComponent(clienteId)}`, token, {
    method: "PATCH",
    body: JSON.stringify({ moroso }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al actualizar cliente");
}

// ── Periodos contables (admin: apertura / cierre) ───────────────────────────

export type PeriodoAdminSnapshotAdmin = {
  cajaAdmin: number;
  capitalAdmin: number;
  /** Suma de ganancias de las rutas del admin (snapshot). Opcional en periodos antiguos. */
  gananciasRutas?: number;
  /** Gastos generales del admin (no asignados a ruta). Opcional en periodos antiguos. */
  gastosAdmin?: number;
  /** Gastos admin + suma de gastos por ruta/empleado. Opcional en periodos antiguos. */
  gastosTotales?: number;
};

export type PeriodoAdminSnapshotRuta = {
  rutaId: string;
  nombre: string;
  cajaRuta: number;
  cajasEmpleados: number;
  inversiones: number;
  /** Préstamos desembolsados en el periodo (se reinicia al cerrar). */
  totalPrestado?: number;
  ganancias: number;
  perdidas: number;
  gastosRuta: number;
  gastosAdmin: number;
  gastosEmpleados: number;
  gastosTotales: number;
  capitalRuta: number;
};

export type PeriodoAdminSnapshot = {
  admin: PeriodoAdminSnapshotAdmin;
  rutas: PeriodoAdminSnapshotRuta[];
  fechaSnapshot?: string;
};

export type PeriodoAdminListaItem = {
  id: string;
  estado: "abierto" | "cerrado";
  fechaApertura: string | null;
  fechaCierre: string | null;
  abiertoPorUid: string;
  cerradoPorUid: string | null;
};

export type PeriodoAdminDetalle = PeriodoAdminListaItem & {
  apertura: PeriodoAdminSnapshot | null;
  cierre: PeriodoAdminSnapshot | null;
};

export async function listPeriodosAdmin(token: string): Promise<PeriodoAdminListaItem[]> {
  const res = await fetchWithAuth("/api/empresa/periodos-admin", token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar periodos");
  return data.periodos ?? [];
}

export async function getPeriodoAdmin(token: string, periodoId: string): Promise<PeriodoAdminDetalle> {
  const res = await fetchWithAuth(`/api/empresa/periodos-admin/${encodeURIComponent(periodoId)}`, token);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al cargar periodo");
  return data as PeriodoAdminDetalle;
}

export async function abrirPeriodoAdmin(
  token: string
): Promise<{ id: string; estado: string; fechaApertura: string | null; apertura: PeriodoAdminSnapshot }> {
  const res = await fetchWithAuth("/api/empresa/periodos-admin/abrir", token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Error al abrir periodo");
  return data;
}

export async function cerrarPeriodoAdmin(
  token: string
): Promise<{
  id: string;
  estado: string;
  fechaApertura: string | null;
  fechaCierre: string | null;
  apertura: PeriodoAdminSnapshot;
  cierre: PeriodoAdminSnapshot;
}> {
  const res = await fetchWithAuth("/api/empresa/periodos-admin/cerrar", token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(String(data.error ?? "Error al cerrar periodo"));
  return data as {
    id: string;
    estado: string;
    fechaApertura: string | null;
    fechaCierre: string | null;
    apertura: PeriodoAdminSnapshot;
    cierre: PeriodoAdminSnapshot;
  };
}

/** Admin: descarga directamente en el navegador el PDF del período. */
export async function downloadPeriodoAdminPdf(
  token: string,
  periodoId: string
): Promise<void> {
  const res = await fetchWithAuth(
    `/api/empresa/periodos-admin/${encodeURIComponent(periodoId)}/pdf`,
    token
  );
  if (!res.ok) {
    const data = (await res.json()) as { error?: string };
    throw new Error(data.error ?? "Error al descargar PDF del período");
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `periodo-admin-${periodoId}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
