/**
 * Movimientos registrados sin conexión y enviados después.
 *
 * El dispositivo manda `capturadoEn` (la hora real del cobro). El servidor la
 * respeta salvo que caiga en un cierre que ya se aprobó: ese reporte no se
 * puede reescribir, así que el movimiento entra con la fecha de envío y conserva
 * la hora original en `capturadoEn` y en la nota.
 */

import type { Firestore } from "firebase-admin/firestore";
import {
  EMPRESAS_COLLECTION,
  PERIODOS_ADMIN_SUBCOLLECTION,
  REPORTES_DIA_SUBCOLLECTION,
} from "@/lib/empresas-db";

/** Más viejo que esto se trata como reloj mal puesto: entra con la fecha de envío. */
export const MAX_ANTIGUEDAD_CAPTURA_MS = 45 * 24 * 60 * 60 * 1000;

export type FechaMovimiento = {
  fecha: Date;
  /** La hora real no se pudo usar (cierre aprobado, o reloj fuera de rango). */
  reubicada: boolean;
};

/** Hora de captura enviada por la cola offline; `null` si es un registro en línea. */
export function leerCapturadoEn(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

export function elegirFechaMovimiento(params: {
  capturadoEn: Date | null;
  ahora: Date;
  /** Fin del último cierre aprobado que cubre este movimiento. */
  cerradoHasta: Date | null;
}): FechaMovimiento {
  const { capturadoEn, ahora, cerradoHasta } = params;
  if (!capturadoEn) return { fecha: ahora, reubicada: false };
  const t = capturadoEn.getTime();
  // Reloj adelantado: no se aceptan movimientos en el futuro.
  if (t > ahora.getTime()) return { fecha: ahora, reubicada: false };
  if (ahora.getTime() - t > MAX_ANTIGUEDAD_CAPTURA_MS) {
    return { fecha: ahora, reubicada: true };
  }
  if (cerradoHasta && t <= cerradoHasta.getTime()) {
    return { fecha: ahora, reubicada: true };
  }
  return { fecha: capturadoEn, reubicada: false };
}

export function notaFechaReubicada(capturadoEn: Date): string {
  const cuando = capturadoEn.toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    dateStyle: "short",
    timeStyle: "short",
  });
  return `Registrado sin conexión el ${cuando}. Ese día ya estaba cerrado.`;
}

function aFecha(value: unknown): Date | null {
  const v = value as { toDate?: () => Date } | null | undefined;
  const d =
    v && typeof v.toDate === "function"
      ? v.toDate()
      : value instanceof Date || typeof value === "string"
        ? new Date(value)
        : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
}

function maxFecha(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * Fin del último cierre que ya no admite movimientos: el reporte aprobado del
 * trabajador y el último periodo contable cerrado del administrador.
 */
export async function obtenerCerradoHasta(
  db: Firestore,
  params: {
    empresaId: string;
    adminId: string;
    rutaId: string;
    /** Solo cuando el movimiento es de un trabajador. */
    empleadoUid: string | null;
  }
): Promise<Date | null> {
  const empresaRef = db.collection(EMPRESAS_COLLECTION).doc(params.empresaId);
  let hasta: Date | null = null;

  if (params.empleadoUid && params.rutaId && params.adminId) {
    const snap = await empresaRef
      .collection(REPORTES_DIA_SUBCOLLECTION)
      .where("empleadoId", "==", params.empleadoUid)
      .where("rutaId", "==", params.rutaId)
      .where("adminId", "==", params.adminId)
      .orderBy("fecha", "desc")
      .limit(1)
      .get();
    const d = snap.docs[0]?.data();
    if (d) hasta = aFecha(d.fechaHasta) ?? aFecha(d.fecha);
  }

  if (params.adminId) {
    const periodos = await empresaRef
      .collection(PERIODOS_ADMIN_SUBCOLLECTION)
      .where("adminId", "==", params.adminId)
      .get();
    for (const doc of periodos.docs) {
      const d = doc.data();
      if (d.estado === "cerrado") hasta = maxFecha(hasta, aFecha(d.fechaCierre));
    }
  }
  return hasta;
}
