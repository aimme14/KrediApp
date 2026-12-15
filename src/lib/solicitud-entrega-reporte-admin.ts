/**
 * Flujo: trabajador crea solicitud → administrador aprueba (ejecuta traspaso) o rechaza.
 */

import type { MarcaCommit } from "@/lib/financial-idempotency";
import type { DocumentReference, Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { fechaDiaColombiaHoy } from "@/lib/colombia-day-bounds";
import { buildCierreDiaSnapshot } from "@/lib/cierre-dia-snapshot";
import { getInicioPeriodoActual } from "@/lib/periodo-reporte-empleado";
import { buildReporteCierrePdf } from "@/lib/reporte-cierre-pdf";
import { uploadReporteCierrePdfBuffer } from "@/lib/reporte-cierre-storage";
import {
  EMPRESAS_COLLECTION,
  REPORTES_DIA_SUBCOLLECTION,
  RUTAS_SUBCOLLECTION,
  SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION,
} from "@/lib/empresas-db";
import {
  cerrarSolicitudEntregaLegacyEnTransaccion,
  entregarReporteTrabajadorARutaConValidacion,
  getPreviewEntregaReporteTrabajador,
} from "@/lib/entregar-reporte-empleado-admin";
import { purgeTransferenciaEvidenciasDelCierre } from "@/lib/cierre-dia-evidencia-purge";
import { resolverEstadoSolicitudesEmpleado } from "@/lib/resolver-estado-solicitudes-empleado";

export type EstadoSolicitudEntrega = "pendiente" | "aprobada" | "rechazada";
export { resolverEstadoSolicitudesEmpleado };

export type SolicitudEntregaReporteDoc = {
  id: string;
  empleadoUid: string;
  empleadoNombre: string;
  rutaId: string;
  rutaNombre: string;
  adminId: string;
  estado: EstadoSolicitudEntrega;
  comentarioTrabajador: string | null;
  montoAlSolicitar: number;
  creadaEn: Date | null;
  resueltaEn: Date | null;
  resueltaPorUid: string | null;
  motivoRechazo: string | null;
  /** Seteado al aprobar: monto transferido desde `cajaEmpleado` a la ruta. */
  montoEntregadoEfectivo: number | null;
};

function mapSolicitud(id: string, data: Record<string, unknown>): SolicitudEntregaReporteDoc {
  const creada = data.creadaEn as { toDate?: () => Date } | undefined;
  const resuelta = data.resueltaEn as { toDate?: () => Date } | undefined;
  return {
    id,
    empleadoUid: typeof data.empleadoUid === "string" ? data.empleadoUid : "",
    empleadoNombre: typeof data.empleadoNombre === "string" ? data.empleadoNombre : "",
    rutaId: typeof data.rutaId === "string" ? data.rutaId : "",
    rutaNombre: typeof data.rutaNombre === "string" ? data.rutaNombre : "",
    adminId: typeof data.adminId === "string" ? data.adminId : "",
    estado: (data.estado as EstadoSolicitudEntrega) ?? "pendiente",
    comentarioTrabajador:
      typeof data.comentarioTrabajador === "string" && data.comentarioTrabajador.trim()
        ? data.comentarioTrabajador.trim()
        : null,
    montoAlSolicitar: typeof data.montoAlSolicitar === "number" ? data.montoAlSolicitar : 0,
    creadaEn: creada?.toDate?.() ?? null,
    resueltaEn: resuelta?.toDate?.() ?? null,
    resueltaPorUid: typeof data.resueltaPorUid === "string" ? data.resueltaPorUid : null,
    motivoRechazo:
      typeof data.motivoRechazo === "string" && data.motivoRechazo.trim()
        ? data.motivoRechazo.trim()
        : null,
    montoEntregadoEfectivo:
      typeof data.montoEntregadoEfectivo === "number" ? data.montoEntregadoEfectivo : null,
  };
}

async function solicitudPendienteDeEmpleado(
  db: Firestore,
  empresaId: string,
  empleadoUid: string
): Promise<{ id: string; data: Record<string, unknown> } | null> {
  const snap = await db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION)
    .where("estado", "==", "pendiente")
    .where("empleadoUid", "==", empleadoUid)
    .orderBy("creadaEn", "desc")
    .limit(1)
    .get();

  const d = snap.docs[0];
  if (!d) return null;
  return { id: d.id, data: d.data() as Record<string, unknown> };
}

export async function getMiSolicitudEntregaPendiente(
  db: Firestore,
  empresaId: string,
  empleadoUid: string
): Promise<SolicitudEntregaReporteDoc | null> {
  const found = await solicitudPendienteDeEmpleado(db, empresaId, empleadoUid);
  if (!found) return null;
  return mapSolicitud(found.id, found.data);
}

export type MiEstadoSolicitudesEmpleado = {
  pendiente: SolicitudEntregaReporteDoc | null;
  ultimaRechazada: SolicitudEntregaReporteDoc | null;
  /** Solicitud más reciente por `creadaEn` (cualquier estado). */
  masReciente: SolicitudEntregaReporteDoc | null;
};

/**
 * Estado actual para el trabajador según la solicitud más reciente (`creadaEn`).
 * Sin historial en UI: un rechazo viejo no se muestra si luego hubo otra solicitud.
 */
export async function getMiEstadoSolicitudesEmpleado(
  db: Firestore,
  empresaId: string,
  empleadoUid: string
): Promise<MiEstadoSolicitudesEmpleado> {
  const snap = await db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION)
    .where("empleadoUid", "==", empleadoUid)
    .get();

  const mapped = snap.docs.map((d) => mapSolicitud(d.id, d.data() as Record<string, unknown>));
  return resolverEstadoSolicitudesEmpleado(mapped);
}

export async function listSolicitudesEntregaPendientesAdmin(
  db: Firestore,
  empresaId: string,
  adminUid: string
): Promise<SolicitudEntregaReporteDoc[]> {
  const snap = await db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION)
    .where("estado", "==", "pendiente")
    .where("adminId", "==", adminUid)
    .get();

  const out = snap.docs.map((d) =>
    mapSolicitud(d.id, d.data() as Record<string, unknown>)
  );
  out.sort((a, b) => (b.creadaEn?.getTime() ?? 0) - (a.creadaEn?.getTime() ?? 0));
  return out;
}

export type CrearSolicitudEntregaResult = {
  solicitudId: string;
  montoAlSolicitar: number;
  rutaId: string;
  adminId: string;
  empleadoNombre: string;
  rutaNombre: string;
};

export async function crearSolicitudEntregaReporte(
  db: Firestore,
  empresaId: string,
  empleadoUid: string,
  comentarioTrabajador: string | null,
  opciones: { solicitudId?: string | null; marca?: MarcaCommit } = {}
): Promise<CrearSolicitudEntregaResult> {
  const existing = await solicitudPendienteDeEmpleado(db, empresaId, empleadoUid);
  if (existing) {
    throw new Error("Ya enviaste una solicitud pendiente. Esperá la confirmación del administrador.");
  }

  const preview = await getPreviewEntregaReporteTrabajador(db, empresaId, empleadoUid);
  if (!preview.adminId) {
    throw new Error("La ruta no tiene administrador asignado");
  }

  const col = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION);

  const now = Timestamp.now();
  const ref = opciones.solicitudId ? col.doc(opciones.solicitudId) : col.doc();
  await db.runTransaction(async (tx) => {
    tx.create(ref, {
      empleadoUid,
      empleadoNombre: preview.empleadoNombre,
      rutaId: preview.rutaId,
      rutaNombre: preview.rutaNombre,
      adminId: preview.adminId,
      estado: "pendiente" as EstadoSolicitudEntrega,
      comentarioTrabajador,
      montoAlSolicitar: preview.monto,
      creadaEn: now,
    });
    opciones.marca?.(tx, {
      ok: true,
      solicitudId: ref.id,
      montoAlSolicitar: preview.monto,
      rutaId: preview.rutaId,
      mensaje: "",
    });
  });

  return {
    solicitudId: ref.id,
    montoAlSolicitar: preview.monto,
    rutaId: preview.rutaId,
    adminId: preview.adminId,
    empleadoNombre: preview.empleadoNombre,
    rutaNombre: preview.rutaNombre,
  };
}

async function appendReporteDia(
  db: Firestore,
  empresaId: string,
  docRef: DocumentReference,
  params: {
    solicitudId: string;
    rutaId: string;
    empleadoId: string;
    empleadoNombre: string;
    montoEntregado: number;
    adminId: string;
    comentario: string | null;
    fechaDesde?: Date | null;
    fechaHasta?: Date | null;
  }
): Promise<{ id: string; fechaDia: string }> {
  const fechaDia = fechaDiaColombiaHoy();

  await docRef.set({
    fecha: Timestamp.now(),
    fechaDia,
    rutaId: params.rutaId,
    empleadoId: params.empleadoId,
    empleadoNombre: params.empleadoNombre,
    montoEntregado: params.montoEntregado,
    adminId: params.adminId,
    comentario: params.comentario,
    solicitudId: params.solicitudId,
    fechaDesde: params.fechaDesde ? Timestamp.fromDate(params.fechaDesde) : null,
    fechaHasta: params.fechaHasta
      ? Timestamp.fromDate(params.fechaHasta)
      : Timestamp.now(),
  });

  return { id: docRef.id, fechaDia };
}

export type AprobarSolicitudEntregaResult = {
  monto: number;
  rutaId: string;
  reporteDiaId: string;
};

export async function aprobarSolicitudEntregaReporte(
  db: Firestore,
  empresaId: string,
  adminUid: string,
  solicitudId: string
): Promise<AprobarSolicitudEntregaResult> {
  const solRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION)
    .doc(solicitudId);

  const solSnap = await solRef.get();
  if (!solSnap.exists) throw new Error("Solicitud no encontrada");
  const sol = solSnap.data() as Record<string, unknown>;

  const empleadoUid = typeof sol.empleadoUid === "string" ? sol.empleadoUid : "";
  if (!empleadoUid) throw new Error("Solicitud inválida");

  const rutaIdSol = typeof sol.rutaId === "string" ? sol.rutaId : "";
  const rutaRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(RUTAS_SUBCOLLECTION)
    .doc(rutaIdSol);
  const rutaSnap = await rutaRef.get();
  if (!rutaSnap.exists || (rutaSnap.data()?.adminId as string) !== adminUid) {
    throw new Error("La ruta ya no está bajo tu administración");
  }

  // El id del reporte se reserva antes de mover dinero y se guarda dentro de la
  // misma transacción: así la solicitud aprobada nunca queda sin referencia,
  // aunque la generación del reporte o del PDF falle después.
  const reporteRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(REPORTES_DIA_SUBCOLLECTION)
    .doc();
  const cierre = { reporteDiaId: reporteRef.id };

  // Compatibilidad: solicitudes pendientes creadas con traspaso anticipado (campo legacy en Firestore).
  const legacyTraspasoAnticipado =
    sol.traspasoEjecutadoEn != null &&
    typeof sol.montoEntregadoEfectivo === "number" &&
    (sol.montoEntregadoEfectivo as number) > 0;

  let result: { monto: number; rutaId: string };
  if (legacyTraspasoAnticipado) {
    const montoLegacy = sol.montoEntregadoEfectivo as number;
    await cerrarSolicitudEntregaLegacyEnTransaccion(
      db,
      solRef,
      adminUid,
      montoLegacy,
      cierre
    );
    result = { monto: montoLegacy, rutaId: rutaIdSol };
  } else {
    result = await entregarReporteTrabajadorARutaConValidacion(
      db,
      empresaId,
      empleadoUid,
      solRef,
      adminUid,
      cierre
    );
  }

  const comentarioTrabajador =
    typeof sol.comentarioTrabajador === "string" && sol.comentarioTrabajador.trim()
      ? sol.comentarioTrabajador.trim()
      : null;

  const empleadoNombre =
    typeof sol.empleadoNombre === "string" && sol.empleadoNombre.trim()
      ? sol.empleadoNombre.trim()
      : "—";

  const { fechaDesde, fechaHasta } = await getInicioPeriodoActual(db, {
    empresaId,
    empleadoUid,
    rutaId: result.rutaId,
    adminId: adminUid,
  });

  const { id: reporteDiaId, fechaDia } = await appendReporteDia(
    db,
    empresaId,
    reporteRef,
    {
      solicitudId,
      rutaId: result.rutaId,
      empleadoId: empleadoUid,
      empleadoNombre,
      montoEntregado: result.monto,
      adminId: adminUid,
      comentario: comentarioTrabajador,
      fechaDesde,
      fechaHasta,
    }
  );

  const snapshot = await buildCierreDiaSnapshot(db, {
    empresaId,
    empleadoUid,
    rutaId: result.rutaId,
    fechaDia,
    fechaDesde,
    fechaHasta,
  });

  try {
    const rutaNombre =
      typeof sol.rutaNombre === "string" && sol.rutaNombre.trim()
        ? sol.rutaNombre.trim()
        : result.rutaId;
    const rutaData = rutaSnap.data() as Record<string, unknown>;
    const rutaCapitalTotal = typeof rutaData?.capitalTotal === "number" ? rutaData.capitalTotal : 0;
    const rutaInversiones = typeof rutaData?.inversiones === "number" ? rutaData.inversiones : 0;
    const rutaGanancias = typeof rutaData?.ganancias === "number" ? rutaData.ganancias : 0;
    const pdfBytes = await buildReporteCierrePdf(snapshot, {
      rutaNombre,
      empleadoNombre,
      montoEntregado: result.monto,
      comentarioTrabajador,
      rutaCapitalTotal,
      rutaInversiones,
      rutaGanancias,
      aprobadoEn: new Date(),
      totalCobrosEfectivoDia: snapshot.totalCobrosEfectivoDia,
    });
    const pdfStoragePath = await uploadReporteCierrePdfBuffer(empresaId, reporteDiaId, pdfBytes);
    await reporteRef.update({
      pdfStoragePath,
      pdfGeneradoEn: Timestamp.now(),
      snapshotVersion: 1,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[reporte-cierre] No se pudo generar o subir el PDF:", msg);
    await reporteRef.update({
      pdfError: msg,
    });
  }

  // La solicitud ya quedó aprobada dentro de la transacción del traspaso.

  try {
    await purgeTransferenciaEvidenciasDelCierre(db, empresaId, snapshot);
  } catch (e) {
    console.error("[evidencia-purge] Fallo general:", e);
  }

  return { monto: result.monto, rutaId: result.rutaId, reporteDiaId };
}

export async function rechazarSolicitudEntregaReporte(
  db: Firestore,
  empresaId: string,
  adminUid: string,
  solicitudId: string,
  motivoRechazo: string | null
): Promise<void> {
  const solRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(SOLICITUDES_ENTREGA_REPORTE_SUBCOLLECTION)
    .doc(solicitudId);

  const solSnap = await solRef.get();
  if (!solSnap.exists) throw new Error("Solicitud no encontrada");
  const sol = solSnap.data() as Record<string, unknown>;
  if (sol.estado !== "pendiente") throw new Error("La solicitud ya fue resuelta");
  if (sol.adminId !== adminUid) throw new Error("No podés rechazar solicitudes de otra administración");

  const now = Timestamp.now();
  await solRef.update({
    estado: "rechazada",
    resueltaEn: now,
    resueltaPorUid: adminUid,
    motivoRechazo: motivoRechazo && motivoRechazo.trim() ? motivoRechazo.trim() : null,
  });
}
