import { NextRequest, NextResponse } from "next/server";
import type { Firestore } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { getAdminFirestore, getAdminMessaging } from "@/lib/firebase-admin";
import { notifyAdminCuotaPrestamo } from "@/lib/fcm-notify-admin";
import { getApiUser } from "@/lib/api-auth";
import {
  EMPRESAS_COLLECTION,
  PRESTAMOS_SUBCOLLECTION,
  PAGOS_SUBCOLLECTION,
  CLIENTES_SUBCOLLECTION,
  RUTAS_SUBCOLLECTION,
  USUARIOS_SUBCOLLECTION,
} from "@/lib/empresas-db";
import {
  computeRutaCamposTrasCobroPrestamo,
  computeRutaCamposTrasCobroPrestamoCobroEnEmpleado,
  computeRutaCamposTrasPerdidaPrestamo,
  splitMontoPagoEnCapitalYGanancia,
  round2,
  type RutaUpdateCobro,
  type RutaUpdateCobroEnEmpleado,
} from "@/lib/ruta-financiera-admin";
import { upsertCapitalRutaSnapshot } from "@/lib/capital-ruta-snapshot";
import {
  buildPagoLedgerCredits,
  drainLedgerOutbox,
  enqueueLedgerOutboxInTx,
  isFinancialLedgerEnabled,
  markPagoLedgerStatus,
} from "@/lib/financial-ledger";
import {
  crearMarcaCommit,
  finishIdempotentOperation,
  idDocumentoDesdeClave,
  startIdempotentOperation,
} from "@/lib/financial-idempotency";
import {
  elegirFechaMovimiento,
  leerCapturadoEn,
  notaFechaReubicada,
  obtenerCerradoHasta,
} from "@/lib/captura-offline";
import {
  estadoTrasNoPago,
  normalizeEstadoPrestamo,
  resolverEstadoTrasMovimiento,
} from "@/lib/prestamo-estado";
import { deltaTotalPrestamosActivosPorCambioEstado } from "@/lib/total-prestamos-activos";
import type { EstadoPrestamo } from "@/types/firestore";
import { isAdminPanelApiUser } from "@/lib/admin-panel-role";
import { withRateLimit } from "@/lib/with-rate-limit";
import { pagosLimiterUser } from "@/lib/rate-limit";
import {
  anularPasaMasTardeHoyEnTx,
  boundsDiaColombiaTimestamps,
} from "@/lib/pasa-mas-tarde-server";
import { TIPO_PAGO_PASA_MAS_TARDE } from "@/lib/pasa-mas-tarde-constants";
import {
  fechaDiaCalendarioDesdeISO,
  fechaDiaColombiaHoy,
} from "@/lib/colombia-day-bounds";
import {
  aplicarDeltaJornadaEnTx,
  asegurarJornadaDiaRuta,
  jornadaDiaDocRef,
} from "@/lib/jornada-dia-cache";


const MOTIVOS_NO_PAGO = ["sin_fondos", "no_estaba", "promesa_pago", "otro"] as const;
const MOTIVOS_PERDIDA = [
  "imposible_cobrar",
  "cliente_perdido",
  "acuerdo_quita",
  "otro",
] as const;
const MAX_PAGOS_LIST = 50;

/** El préstamo cambió mientras el dispositivo estaba sin conexión: lo resuelve una persona. */
const PREFIJO_CONFLICTO = "CONFLICTO_OFFLINE:";

function conflictoOffline(mensaje: string): Error {
  return new Error(PREFIJO_CONFLICTO + mensaje);
}

/** Texto del conflicto, o `null` si el error es de otro tipo. */
function textoConflicto(msg: string): string | null {
  return msg.startsWith(PREFIJO_CONFLICTO) ? msg.slice(PREFIJO_CONFLICTO.length) : null;
}

/** Deja al día el capital agregado de la ruta. El dinero ya se movió: un fallo aquí no lo invalida. */
async function actualizarCapitalRuta(
  db: Firestore,
  empresaId: string,
  rutaId: string
): Promise<void> {
  try {
    const rutaAfter = await db
      .collection(EMPRESAS_COLLECTION)
      .doc(empresaId)
      .collection(RUTAS_SUBCOLLECTION)
      .doc(rutaId)
      .get();
    if (rutaAfter.exists) {
      await upsertCapitalRutaSnapshot(db, empresaId, rutaId, rutaAfter.data()!);
    }
  } catch (e) {
    console.warn("[pagos] capital de ruta sin actualizar:", e);
  }
}

/** Campos de auditoría y collectionGroup en todos los pagos, sin importar el rol. */
function buildCamposAuditoria(params: {
  adminId: string;
  empresaId: string;
  prestamoId: string;
  rutaId: string;
  clienteId: string;
  clienteNombre: string;
  rutaNombre: string;
  cobradoPorRol: string;
}): Record<string, unknown> {
  return {
    adminId: params.adminId,
    empresaId: params.empresaId,
    prestamoId: params.prestamoId,
    rutaId: params.rutaId,
    clienteId: params.clienteId,
    clienteNombre: params.clienteNombre,
    rutaNombre: params.rutaNombre,
    cobradoPorRol: params.cobradoPorRol,
    estado: "activo" as const,
  };
}

function rutaNombreDesdeSnap(
  snap: FirebaseFirestore.DocumentSnapshot | null | undefined
): string {
  if (!snap?.exists) return "";
  const nombre = snap.data()?.nombre;
  return typeof nombre === "string" ? nombre.trim() : "";
}

async function resolveClienteNombre(
  db: Firestore,
  empresaId: string,
  clienteId: string
): Promise<string> {
  const cid = clienteId.trim();
  if (!cid) return "—";
  const ref = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(CLIENTES_SUBCOLLECTION)
    .doc(cid);
  const s = await ref.get();
  if (!s.exists) return "—";
  const n = (s.data() as Record<string, unknown>)?.nombre;
  return typeof n === "string" && n.trim() ? n.trim() : "—";
}

/** Solo cuando el registro lo hace un empleado; no bloquea la respuesta HTTP. */
function scheduleFcmCuotaToAdminIfEmpleado(params: {
  db: Firestore;
  apiUser: { uid: string; empresaId: string; role: string; adminId?: string };
  prestamoFlat: Record<string, unknown>;
  prestamoId: string;
  tipoRegistro: "pago" | "no_pago" | "perdida";
  pagoId: string;
  monto?: number;
  motivoCodigo?: string;
  metodoPago?: "efectivo" | "transferencia";
}): void {
  if (params.apiUser.role !== "empleado") return;
  const adminUid =
    (typeof params.prestamoFlat.adminId === "string"
      ? params.prestamoFlat.adminId.trim()
      : "") ||
    (typeof params.apiUser.adminId === "string" ? params.apiUser.adminId.trim() : "");
  if (!adminUid) {
    console.warn(
      "[pagos] Préstamo sin adminId; no se envía FCM de cuota al administrador."
    );
    return;
  }
  const clienteId =
    typeof params.prestamoFlat.clienteId === "string"
      ? params.prestamoFlat.clienteId.trim()
      : "";
  const clienteNombreDirecto =
    typeof params.prestamoFlat.clienteNombre === "string" &&
    params.prestamoFlat.clienteNombre.trim()
      ? params.prestamoFlat.clienteNombre.trim()
      : null;
  void (async () => {
    try {
      const clienteNombre =
        clienteNombreDirecto ??
        (await resolveClienteNombre(
          params.db,
          params.apiUser.empresaId,
          clienteId
        ));
      await notifyAdminCuotaPrestamo(getAdminMessaging(), {
        adminUid,
        empresaId: params.apiUser.empresaId,
        prestamoId: params.prestamoId,
        pagoId: params.pagoId,
        clienteNombre,
        clienteId,
        tipoRegistro: params.tipoRegistro,
        monto: params.monto,
        motivoCodigo: params.motivoCodigo,
        metodoPago: params.metodoPago,
      });
    } catch (e) {
      console.warn("[pagos] FCM cuota admin:", e);
    }
  })();
}

/** GET: listar últimos pagos del préstamo (para historial). Empleado o admin de la ruta/empresa. */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const { id: prestamoId } = await params;
  const db = getAdminFirestore();
  const prestamoRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(PRESTAMOS_SUBCOLLECTION)
    .doc(prestamoId);

  const prestamoSnap = await prestamoRef.get();
  if (!prestamoSnap.exists) {
    return NextResponse.json({ error: "Préstamo no encontrado" }, { status: 404 });
  }

  const data = prestamoSnap.data()!;
  if (apiUser.role === "empleado" && apiUser.rutaId && data.rutaId !== apiUser.rutaId) {
    return NextResponse.json({ error: "No puedes ver pagos de préstamos de otra ruta" }, { status: 403 });
  }
  if (apiUser.role !== "empleado" && data.adminId !== apiUser.uid) {
    return NextResponse.json({ error: "No puedes ver este préstamo" }, { status: 403 });
  }

  const pagosSnap = await prestamoRef
    .collection(PAGOS_SUBCOLLECTION)
    .orderBy("fecha", "desc")
    .limit(MAX_PAGOS_LIST)
    .get();

  const pagos = pagosSnap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      monto: d.monto ?? 0,
      fecha: d.fecha?.toDate?.()?.toISOString() ?? null,
      tipo: d.tipo ?? "pago",
      metodoPago: d.metodoPago ?? null,
      motivoNoPago: typeof d.motivoNoPago === "string" ? d.motivoNoPago : null,
      motivoPerdida: typeof d.motivoPerdida === "string" ? d.motivoPerdida : null,
      registradoPorUid: d.registradoPorUid ?? d.empleadoId ?? null,
      registradoPorNombre: d.registradoPorNombre ?? null,
      estado: d.estado ?? "activo",
    };
  });

  return NextResponse.json({ pagos });
}

/** POST: registrar un pago (cobro) o un intento sin pago. Empleado o admin. */
async function postHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const { id: prestamoId } = await params;
  const body = await request.json();
  const {
    tipo,
    monto,
    metodoPago,
    evidencia,
    motivoNoPago,
    motivoPerdida,
    nota,
    registradoPorUid,
    registradoPorNombre,
    idempotencyKey,
    capturadoEn: capturadoEnRaw,
  } = body as {
    tipo?: "pago" | "no_pago" | "perdida" | "pasa_mas_tarde";
    monto?: number;
    metodoPago?: "efectivo" | "transferencia";
    evidencia?: string;
    motivoNoPago?: string;
    motivoPerdida?: string;
    nota?: string;
    registradoPorUid?: string;
    registradoPorNombre?: string;
    idempotencyKey?: string;
    /** Hora real del registro cuando se hizo sin conexión. */
    capturadoEn?: string;
  };
  const uidRegistro = (registradoPorUid ?? apiUser.uid).trim() ? (registradoPorUid ?? apiUser.uid).trim() : apiUser.uid;
  const nombreRegistro = (registradoPorNombre ?? "").trim() || null;

  const db = getAdminFirestore();
  const prestamoRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(PRESTAMOS_SUBCOLLECTION)
    .doc(prestamoId);

  const prestamoSnap = await prestamoRef.get();
  if (!prestamoSnap.exists) {
    return NextResponse.json({ error: "Préstamo no encontrado" }, { status: 404 });
  }

  const data = prestamoSnap.data()!;
  if (apiUser.role === "empleado" && apiUser.rutaId && data.rutaId !== apiUser.rutaId) {
    return NextResponse.json({ error: "No puedes registrar en préstamos de otra ruta" }, { status: 403 });
  }
  if (apiUser.role !== "empleado" && data.adminId !== apiUser.uid) {
    return NextResponse.json({ error: "No puedes registrar en este préstamo" }, { status: 403 });
  }

  const now = new Date();
  const idem = await startIdempotentOperation({
    db,
    empresaId: apiUser.empresaId,
    key: idempotencyKey,
    endpoint: `prestamos:${prestamoId}:pagos`,
    uid: apiUser.uid,
  });
  if (idem.replay) {
    return NextResponse.json(idem.payload, { status: idem.status });
  }

  const finalize = async (status: number, payload: Record<string, unknown>) => {
    const final = await finishIdempotentOperation({
      db,
      empresaId: apiUser.empresaId,
      key: idempotencyKey,
      result: { ok: status < 400, status, payload },
    });
    return NextResponse.json(final.payload, { status: final.status });
  };
  const marca = crearMarcaCommit({
    db,
    empresaId: apiUser.empresaId,
    key: idempotencyKey,
  });
  const pagosCol = prestamoRef.collection(PAGOS_SUBCOLLECTION);
  const pagoIdPropuesto = idDocumentoDesdeClave(idempotencyKey);
  const nuevoPagoRef = () =>
    pagoIdPropuesto ? pagosCol.doc(pagoIdPropuesto) : pagosCol.doc();

  const adminIdPrestamo =
    typeof data.adminId === "string" && data.adminId.trim()
      ? data.adminId.trim()
      : apiUser.uid;
  const clienteIdPrestamo =
    typeof data.clienteId === "string" ? data.clienteId.trim() : "";
  let clienteNombrePrestamo =
    typeof data.clienteNombre === "string" && data.clienteNombre.trim()
      ? data.clienteNombre.trim()
      : "";
  const rutaIdPrestamoData =
    typeof data.rutaId === "string" ? data.rutaId.trim() : "";

  const capturadoEn = leerCapturadoEn(capturadoEnRaw);
  const { fecha: fechaMovimiento, reubicada: fechaReubicada } = elegirFechaMovimiento({
    capturadoEn,
    ahora: now,
    cerradoHasta: capturadoEn
      ? await obtenerCerradoHasta(db, {
          empresaId: apiUser.empresaId,
          adminId: adminIdPrestamo,
          rutaId: rutaIdPrestamoData,
          empleadoUid: apiUser.role === "empleado" ? apiUser.uid : null,
        })
      : null,
  });
  const diaMovimiento =
    (capturadoEn ? fechaDiaCalendarioDesdeISO(fechaMovimiento.toISOString()) : null) ??
    fechaDiaColombiaHoy();
  const notaFinal =
    [
      (nota ?? "").trim(),
      capturadoEn && fechaReubicada ? notaFechaReubicada(capturadoEn) : "",
    ]
      .filter(Boolean)
      .join(" · ") || null;
  const camposOffline = capturadoEn
    ? { origen: "offline" as const, capturadoEn, sincronizadoEn: now, fechaReubicada }
    : {};

  if (!clienteNombrePrestamo && clienteIdPrestamo) {
    clienteNombrePrestamo = await resolveClienteNombre(
      db,
      apiUser.empresaId,
      clienteIdPrestamo
    );
  }

  if (tipo === TIPO_PAGO_PASA_MAS_TARDE) {
    let pagoIdMarcador: string;
    try {
      pagoIdMarcador = await db.runTransaction(async (tx) => {
        const prSnap = await tx.get(prestamoRef);
        if (!prSnap.exists) {
          throw new Error("PRESTAMO_NOT_FOUND");
        }

        const { start, end } = boundsDiaColombiaTimestamps(diaMovimiento);
        const hoySnap = await tx.get(
          prestamoRef
            .collection(PAGOS_SUBCOLLECTION)
            .where("fecha", ">=", start)
            .where("fecha", "<=", end)
        );
        for (const doc of hoySnap.docs) {
          const pd = doc.data();
          if (pd.tipo === TIPO_PAGO_PASA_MAS_TARDE && pd.estado !== "anulado") {
            marca(tx, { ok: true, tipo: TIPO_PAGO_PASA_MAS_TARDE, pagoId: doc.id });
            return doc.id;
          }
        }

        let rutaNombre = "";
        if (rutaIdPrestamoData) {
          const rutaRef = db
            .collection(EMPRESAS_COLLECTION)
            .doc(apiUser.empresaId)
            .collection(RUTAS_SUBCOLLECTION)
            .doc(rutaIdPrestamoData);
          const rSnap = await tx.get(rutaRef);
          rutaNombre = rutaNombreDesdeSnap(rSnap);
        }

        const pagoRef = nuevoPagoRef();
        tx.create(pagoRef, {
          monto: 0,
          fecha: fechaMovimiento,
          ...camposOffline,
          empleadoId: apiUser.uid,
          tipo: TIPO_PAGO_PASA_MAS_TARDE,
          nota: notaFinal,
          registradoPorUid: uidRegistro,
          registradoPorNombre: nombreRegistro,
          ...buildCamposAuditoria({
            adminId: adminIdPrestamo,
            empresaId: apiUser.empresaId,
            prestamoId,
            rutaId: rutaIdPrestamoData,
            clienteId: clienteIdPrestamo,
            clienteNombre: clienteNombrePrestamo,
            rutaNombre,
            cobradoPorRol: apiUser.role,
          }),
        });
        marca(tx, { ok: true, tipo: TIPO_PAGO_PASA_MAS_TARDE, pagoId: pagoRef.id });
        return pagoRef.id;
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (msg === "PRESTAMO_NOT_FOUND") {
        return finalize(404, { error: "Préstamo no encontrado" });
      }
      if (msg === "FECHA_DIA_INVALIDA") {
        return finalize(400, { error: "Fecha del día inválida" });
      }
      return finalize(400, { error: msg || "No se pudo registrar pasa más tarde" });
    }

    return finalize(200, {
      ok: true,
      tipo: TIPO_PAGO_PASA_MAS_TARDE,
      pagoId: pagoIdMarcador,
    });
  }

  if (tipo === "no_pago") {
    const motivo =
      motivoNoPago && MOTIVOS_NO_PAGO.includes(motivoNoPago as (typeof MOTIVOS_NO_PAGO)[number])
        ? (motivoNoPago as (typeof MOTIVOS_NO_PAGO)[number])
        : "otro";

    let pagoIdNoPago: string;
    try {
      pagoIdNoPago = await db.runTransaction(async (tx) => {
        const prSnap = await tx.get(prestamoRef);
        if (!prSnap.exists) {
          throw new Error("PRESTAMO_NOT_FOUND");
        }
        const pr = prSnap.data()!;
        if (capturadoEn && !((pr.saldoPendiente as number) > 0)) {
          throw conflictoOffline("El préstamo ya está cerrado o pagado.");
        }

        let rutaNombreNoPago = "";
        if (rutaIdPrestamoData) {
          const rutaRef = db
            .collection(EMPRESAS_COLLECTION)
            .doc(apiUser.empresaId)
            .collection(RUTAS_SUBCOLLECTION)
            .doc(rutaIdPrestamoData);
          const rSnap = await tx.get(rutaRef);
          rutaNombreNoPago = rutaNombreDesdeSnap(rSnap);
        }

        const pagoRef = nuevoPagoRef();
        tx.create(pagoRef, {
          monto: 0,
          fecha: fechaMovimiento,
          ...camposOffline,
          empleadoId: apiUser.uid,
          tipo: "no_pago",
          motivoNoPago: motivo,
          nota: notaFinal,
          registradoPorUid: uidRegistro,
          registradoPorNombre: nombreRegistro,
          ...buildCamposAuditoria({
            adminId: adminIdPrestamo,
            empresaId: apiUser.empresaId,
            prestamoId,
            rutaId: rutaIdPrestamoData,
            clienteId: clienteIdPrestamo,
            clienteNombre: clienteNombrePrestamo,
            rutaNombre: rutaNombreNoPago,
            cobradoPorRol: apiUser.role,
          }),
        });

        const prevFallos =
          typeof pr.intentosFallidos === "number" ? pr.intentosFallidos : 0;
        const intentosFallidos = prevFallos + 1;
        const estadoPrestamo = estadoTrasNoPago(pr.estado);

        tx.update(prestamoRef, {
          intentosFallidos,
          estado: estadoPrestamo,
          updatedAt: now,
        });
        marca(tx, { ok: true, tipo: "no_pago" });
        return pagoRef.id;
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (msg === "PRESTAMO_NOT_FOUND") {
        return finalize(404, { error: "Préstamo no encontrado" });
      }
      const conflicto = textoConflicto(msg);
      if (conflicto) return finalize(409, { error: conflicto });
      return finalize(400, { error: msg || "No se pudo registrar el no pago" });
    }

    scheduleFcmCuotaToAdminIfEmpleado({
      db,
      apiUser,
      prestamoFlat: data as Record<string, unknown>,
      prestamoId,
      tipoRegistro: "no_pago",
      pagoId: pagoIdNoPago,
      motivoCodigo: motivo,
    });

    return finalize(200, { ok: true, tipo: "no_pago" });
  }

  if (tipo === "perdida") {
    if (apiUser.role === "empleado") {
      return finalize(403, {
        error: "Solo el administrador puede registrar pérdidas",
      });
    }

    const rawMonto =
      typeof monto === "number" ? monto : Number(String(monto ?? "").replace(/,/g, ""));
    if (Number.isNaN(rawMonto) || rawMonto <= 0) {
      return finalize(400, { error: "Monto debe ser un número positivo" });
    }

    const motivoP =
      motivoPerdida && MOTIVOS_PERDIDA.includes(motivoPerdida as (typeof MOTIVOS_PERDIDA)[number])
        ? (motivoPerdida as (typeof MOTIVOS_PERDIDA)[number])
        : "otro";

    try {
      const result = await db.runTransaction(async (tx) => {
        const prestamoSnap = await tx.get(prestamoRef);
        if (!prestamoSnap.exists) {
          throw new Error("PRESTAMO_NOT_FOUND");
        }
        const d = prestamoSnap.data()!;

        const saldoPendiente = round2((d.saldoPendiente as number) ?? 0);
        if (saldoPendiente <= 0) {
          throw new Error("SIN_SALDO_APLICABLE");
        }
        // La pérdida castiga todo el saldo: si cambió desde la captura, no es la que se decidió.
        if (capturadoEn && Math.abs(rawMonto - saldoPendiente) > 0.01) {
          throw conflictoOffline(
            "El saldo del préstamo cambió desde que registraste la pérdida."
          );
        }
        const totalAPagar = (d.totalAPagar as number) ?? 0;
        const montoPrestamo = (d.monto as number) ?? 0;

        const montoAplicar = saldoPendiente;
        const nuevoSaldo = 0;
        const adelantoParaGuardar = 0;
        const cobradoAcumulado = round2(totalAPagar - saldoPendiente);

        const rutaIdPrestamo = typeof d.rutaId === "string" ? d.rutaId.trim() : "";

        const rutaRef =
          rutaIdPrestamo && montoAplicar > 0
            ? db
                .collection(EMPRESAS_COLLECTION)
                .doc(apiUser.empresaId)
                .collection(RUTAS_SUBCOLLECTION)
                .doc(rutaIdPrestamo)
            : null;

        /** Todas las lecturas antes de cualquier escritura (requisito de Firestore). */
        let rutaSnap: FirebaseFirestore.DocumentSnapshot | null = null;
        if (rutaRef) {
          rutaSnap = await tx.get(rutaRef);
          if (!rutaSnap.exists) {
            throw new Error("RUTA_NOT_FOUND");
          }
        }

        const nowTx = new Date();
        const gananciaTotal = round2(totalAPagar - montoPrestamo);
        const gananciaAcumulada = round2(cobradoAcumulado * (gananciaTotal / totalAPagar));
        const capitalNoRecuperado =
          cobradoAcumulado < montoPrestamo
            ? round2(montoPrestamo - cobradoAcumulado)
            : 0;

        const parteCapitalPerdida = Math.min(
          round2(capitalNoRecuperado + gananciaAcumulada),
          typeof rutaSnap?.data()?.inversiones === "number"
            ? (rutaSnap.data()!.inversiones as number)
            : 0
        );
        const parteGananciaPerdida = gananciaAcumulada;

        const rutaNombrePerdida = rutaNombreDesdeSnap(rutaSnap);

        const pagoRef = nuevoPagoRef();
        tx.create(pagoRef, {
          monto: montoAplicar,
          fecha: capturadoEn ? fechaMovimiento : nowTx,
          ...camposOffline,
          empleadoId: apiUser.uid,
          tipo: "perdida",
          motivoPerdida: motivoP,
          nota: notaFinal,
          registradoPorUid: uidRegistro,
          registradoPorNombre: nombreRegistro,
          parteCapitalPerdida,
          parteGananciaPerdida,
          cobradoAcumulado,
          ...buildCamposAuditoria({
            adminId: adminIdPrestamo,
            empresaId: apiUser.empresaId,
            prestamoId,
            rutaId: rutaIdPrestamo,
            clienteId: clienteIdPrestamo,
            clienteNombre: clienteNombrePrestamo,
            rutaNombre: rutaNombrePerdida,
            cobradoPorRol: apiUser.role,
          }),
        });

        const resolucionPerdida = resolverEstadoTrasMovimiento({
          tipo: "perdida",
          nuevoSaldo,
        });

        tx.update(prestamoRef, {
          saldoPendiente: nuevoSaldo,
          estado: resolucionPerdida.estado,
          updatedAt: nowTx,
          adelantoCuota: adelantoParaGuardar,
          totalCastigado: FieldValue.increment(capitalNoRecuperado),
          cobradoAcumulado,
          ...(resolucionPerdida.cierraPrestamo
            ? { fechaCierre: nowTx, cerradoPor: resolucionPerdida.cerradoPor }
            : {}),
        });

        if (rutaRef && rutaSnap?.exists) {
          const rutaUpd = computeRutaCamposTrasPerdidaPrestamo(
            rutaSnap.data() as Record<string, unknown>,
            saldoPendiente,
            montoPrestamo,
            totalAPagar,
            cobradoAcumulado
          );
          tx.update(rutaRef, {
            inversiones: rutaUpd.inversiones,
            ganancias: rutaUpd.ganancias,
            perdidas: rutaUpd.perdidas,
            capitalTotal: rutaUpd.capitalTotal,
            ultimaActualizacion: nowTx,
          });
        }

        const clienteId = d.clienteId as string;
        if (clienteId?.trim()) {
          const clienteRef = db
            .collection(EMPRESAS_COLLECTION)
            .doc(apiUser.empresaId)
            .collection(CLIENTES_SUBCOLLECTION)
            .doc(clienteId.trim());
          tx.update(clienteRef, { prestamo_activo: false });
        }

        const estadoAntesPerdida = normalizeEstadoPrestamo(d.estado);
        const deltaContador = deltaTotalPrestamosActivosPorCambioEstado({
          estadoAntes: estadoAntesPerdida,
          estadoDespues: resolucionPerdida.estado,
        });
        if (deltaContador !== 0) {
          const adminUid =
            typeof d.adminId === "string" && d.adminId.trim()
              ? d.adminId.trim()
              : adminIdPrestamo;
          tx.set(
            db
              .collection(EMPRESAS_COLLECTION)
              .doc(apiUser.empresaId)
              .collection(USUARIOS_SUBCOLLECTION)
              .doc(adminUid),
            { totalPrestamosActivos: FieldValue.increment(deltaContador) },
            { merge: true }
          );
        }

        marca(tx, {
          ok: true,
          tipo: "perdida",
          saldoPendiente: nuevoSaldo,
          adelantoCuota: adelantoParaGuardar,
          estado: resolucionPerdida.estado,
        });

        return {
          saldoPendiente: nuevoSaldo,
          adelantoCuota: adelantoParaGuardar,
          rutaId: rutaIdPrestamo || null,
          pagoId: pagoRef.id,
          montoAplicar,
          estado: resolucionPerdida.estado,
        };
      });

      if (result.rutaId) {
        await actualizarCapitalRuta(db, apiUser.empresaId, result.rutaId);
      }

      scheduleFcmCuotaToAdminIfEmpleado({
        db,
        apiUser,
        prestamoFlat: data as Record<string, unknown>,
        prestamoId,
        tipoRegistro: "perdida",
        pagoId: result.pagoId,
        monto: result.montoAplicar,
        motivoCodigo: motivoP,
      });

      return finalize(200, {
        ok: true,
        tipo: "perdida",
        saldoPendiente: result.saldoPendiente,
        adelantoCuota: result.adelantoCuota,
        estado: result.estado,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (msg === "PRESTAMO_NOT_FOUND") {
        return finalize(404, { error: "Préstamo no encontrado" });
      }
      if (msg === "SIN_SALDO_APLICABLE") {
        return finalize(400, { error: "No hay saldo pendiente para registrar la pérdida" });
      }
      if (msg === "RUTA_NOT_FOUND") {
        return finalize(400, { error: "Ruta del préstamo no encontrada" });
      }
      const conflicto = textoConflicto(msg);
      if (conflicto) return finalize(409, { error: conflicto });
      return finalize(400, { error: msg || "No se pudo registrar la pérdida" });
    }
  }

  if (typeof monto !== "number" || monto <= 0) {
    return finalize(400, { error: "Monto debe ser un número positivo" });
  }
  const metodo = metodoPago === "transferencia" ? "transferencia" : "efectivo";
  const evidenciaTrim = typeof evidencia === "string" ? evidencia.trim() : "";
  if (metodo === "transferencia") {
    if (!evidenciaTrim) {
      return finalize(400, { error: "Transferencia requiere evidencia (1 foto)" });
    }
    if (evidenciaTrim.includes(",")) {
      return finalize(400, { error: "Solo se permite 1 foto de evidencia" });
    }
  }

  const prestamoPreRead = await prestamoRef.get();
  if (!prestamoPreRead.exists) {
    return finalize(404, { error: "Préstamo no encontrado" });
  }
  const rutaIdPre =
    typeof prestamoPreRead.data()?.rutaId === "string"
      ? String(prestamoPreRead.data()?.rutaId).trim()
      : "";
  if (rutaIdPre) {
    try {
      await asegurarJornadaDiaRuta(db, apiUser.empresaId, rutaIdPre);
    } catch (err) {
      console.warn("[jornada-dia] caché no preparada:", err);
    }
  }
  const keyTrimmed = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";

  try {
    const result = await db.runTransaction(async (tx) => {
      const prestamoSnap = await tx.get(prestamoRef);
      if (!prestamoSnap.exists) {
        throw new Error("PRESTAMO_NOT_FOUND");
      }
      const d = prestamoSnap.data()!;

      const saldoPendiente = (d.saldoPendiente as number) ?? 0;
      // En línea el cobrador ve el saldo real; sin conexión pudo cobrar de más.
      // Recortar en silencio escondería dinero ya recibido.
      if (capturadoEn && monto > saldoPendiente + 0.01) {
        throw conflictoOffline(
          saldoPendiente <= 0
            ? "El préstamo ya estaba pagado cuando se envió este cobro."
            : `El préstamo debe ${saldoPendiente.toLocaleString("es-CO")}, menos de lo cobrado.`
        );
      }
      const montoAplicar = Math.min(monto, saldoPendiente);
      if (montoAplicar <= 0) {
        throw new Error("SIN_SALDO_APLICABLE");
      }
      const nuevoSaldo = Math.round((saldoPendiente - montoAplicar) * 100) / 100;

      const totalAPagar = (d.totalAPagar as number) ?? 0;
      const numeroCuotas = (d.numeroCuotas as number) ?? 0;
      const valorCuota = numeroCuotas > 0 ? totalAPagar / numeroCuotas : 0;
      const adelantoActual = (d.adelantoCuota as number) ?? 0;
      const totalDisponible = montoAplicar + adelantoActual;
      const cuotasCubiertas = valorCuota > 0 ? Math.floor(totalDisponible / valorCuota) : 0;
      const adelantoNuevo =
        valorCuota > 0
          ? Math.round((totalDisponible - cuotasCubiertas * valorCuota) * 100) / 100
          : 0;
      const adelantoParaGuardar = nuevoSaldo <= 0 ? 0 : adelantoNuevo;

      const montoPrestamo = (d.monto as number) ?? 0;
      const rutaIdPrestamo = typeof d.rutaId === "string" ? d.rutaId.trim() : "";
      const estadoPrestamoAntes = normalizeEstadoPrestamo(d.estado);

      const nowTx = new Date();
      const cobradoAcumuladoAntes = round2(totalAPagar - saldoPendiente);
      const { capital: parteCapital, ganancia: parteGanancia } =
        splitMontoPagoEnCapitalYGanancia(
          montoAplicar,
          montoPrestamo,
          totalAPagar,
          cobradoAcumuladoAntes
        );

      /**
       * Efectivo: admin → cajaRuta; empleado → cajaEmpleado del cobrador.
       * Transferencia: siempre cajaRuta (no pasa por el bolsillo del empleado).
       */
      const acreditaCajaRuta = isAdminPanelApiUser(apiUser) || metodo === "transferencia";
      const cobradorEmpleadoUid = acreditaCajaRuta ? null : apiUser.uid;
      const usuarioEmpRef = cobradorEmpleadoUid
        ? db
            .collection(EMPRESAS_COLLECTION)
            .doc(apiUser.empresaId)
            .collection(USUARIOS_SUBCOLLECTION)
            .doc(cobradorEmpleadoUid)
        : null;

      const rutaRef =
        rutaIdPrestamo && montoAplicar > 0
          ? db
              .collection(EMPRESAS_COLLECTION)
              .doc(apiUser.empresaId)
              .collection(RUTAS_SUBCOLLECTION)
              .doc(rutaIdPrestamo)
          : null;

      // Firestore: todas las lecturas (tx.get) antes de cualquier escritura
      let rutaSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      let uSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      let walletBalanceAfter: number | undefined;

      if (rutaRef) {
        rutaSnap = await tx.get(rutaRef);
        if (!rutaSnap.exists) {
          throw new Error("RUTA_NOT_FOUND");
        }
        if (!acreditaCajaRuta && usuarioEmpRef) {
          uSnap = await tx.get(usuarioEmpRef);
          if (!uSnap.exists) throw new Error("EMPLEADO_USUARIO_NOT_FOUND");
        }
      }

      const jornadaRef = rutaIdPrestamo
        ? jornadaDiaDocRef(db, apiUser.empresaId, diaMovimiento, rutaIdPrestamo)
        : null;
      const jornadaSnap = jornadaRef ? await tx.get(jornadaRef) : null;

      const resolucionPago = resolverEstadoTrasMovimiento({
        tipo: "pago",
        nuevoSaldo,
      });

      /** Impacto real en ruta (mismo helper admin/empleado). Sin ruta: split teórico. */
      let rutaUpdAdmin: RutaUpdateCobro | null = null;
      let rutaUpdEmp: RutaUpdateCobroEnEmpleado | null = null;
      let inversionesDescontadas = parteCapital;
      let gananciaAplicada = parteGanancia;

      if (rutaRef && rutaSnap?.exists && montoAplicar > 0) {
        const rutaData = rutaSnap.data() as Record<string, unknown>;
        if (acreditaCajaRuta) {
          rutaUpdAdmin = computeRutaCamposTrasCobroPrestamo(
            rutaData,
            montoAplicar,
            montoPrestamo,
            totalAPagar,
            cobradoAcumuladoAntes
          );
          inversionesDescontadas = rutaUpdAdmin.inversionesDescontadas;
          gananciaAplicada = rutaUpdAdmin.gananciaAplicada;
        } else {
          rutaUpdEmp = computeRutaCamposTrasCobroPrestamoCobroEnEmpleado(
            rutaData,
            montoAplicar,
            montoPrestamo,
            totalAPagar,
            cobradoAcumuladoAntes
          );
          inversionesDescontadas = rutaUpdEmp.inversionesDescontadas;
          gananciaAplicada = rutaUpdEmp.gananciaAplicada;
        }
      }

      const ultimoPagoPrevio =
        typeof d.ultimoPagoFecha?.toDate === "function"
          ? (d.ultimoPagoFecha.toDate() as Date)
          : null;
      const pagoRef = nuevoPagoRef();
      const pagoData: Record<string, unknown> = {
        monto: montoAplicar,
        fecha: capturadoEn ? fechaMovimiento : nowTx,
        ...(notaFinal ? { nota: notaFinal } : {}),
        ...camposOffline,
        empleadoId: apiUser.uid,
        tipo: "pago",
        metodoPago: metodo,
        evidencia: evidenciaTrim || null,
        registradoPorUid: uidRegistro,
        registradoPorNombre: nombreRegistro,
        cuotaCapital: parteCapital,
        cuotaGanancia: parteGanancia,
        inversionesDescontadas,
        gananciaAplicada,
        saldoPendienteAntes: saldoPendiente,
        saldoPendienteDespues: nuevoSaldo,
        adelantoCuotaAntes: adelantoActual,
        adelantoCuotaDespues: adelantoParaGuardar,
        estadoPrestamoAntes,
        estadoPrestamoDespues: resolucionPago.estado,
        acreditaCajaRuta,
        tieneSnapshotsCompletos: true,
        // Snapshots para reversión O(1) sin queries externas
        ultimoPagoIdAnterior: typeof d.ultimoPagoId === "string" ? d.ultimoPagoId : null,
        ultimoPagoFechaAnterior: d.ultimoPagoFecha ?? null,
        intentosFallidosAntes: typeof d.intentosFallidos === "number" ? d.intentosFallidos : 0,
        ...buildCamposAuditoria({
          adminId: adminIdPrestamo,
          empresaId: apiUser.empresaId,
          prestamoId,
          rutaId: rutaIdPrestamo,
          clienteId: clienteIdPrestamo,
          clienteNombre: clienteNombrePrestamo,
          rutaNombre: rutaNombreDesdeSnap(rutaSnap),
          cobradoPorRol: apiUser.role,
        }),
      };
      if (keyTrimmed) pagoData.idempotencyKey = keyTrimmed;

      await anularPasaMasTardeHoyEnTx(tx, prestamoRef, nowTx, diaMovimiento);

      tx.create(pagoRef, pagoData);

      tx.update(prestamoRef, {
        saldoPendiente: nuevoSaldo,
        estado: resolucionPago.estado,
        updatedAt: nowTx,
        adelantoCuota: adelantoParaGuardar,
        ultimoPagoFecha: !capturadoEn
          ? FieldValue.serverTimestamp()
          : ultimoPagoPrevio && ultimoPagoPrevio > fechaMovimiento
            ? ultimoPagoPrevio
            : fechaMovimiento,
        ultimoPagoId: pagoRef.id,
        intentosFallidos: 0,
        ...(resolucionPago.cierraPrestamo
          ? { fechaCierre: nowTx, cerradoPor: resolucionPago.cerradoPor }
          : {}),
      });

      if (rutaRef && rutaSnap?.exists) {
        if (acreditaCajaRuta && rutaUpdAdmin) {
          tx.update(rutaRef, {
            cajaRuta: rutaUpdAdmin.cajaRuta,
            inversiones: rutaUpdAdmin.inversiones,
            ganancias: rutaUpdAdmin.ganancias,
            capitalTotal: rutaUpdAdmin.capitalTotal,
            cobradoAcumulado: FieldValue.increment(montoAplicar),
            ultimaActualizacion: nowTx,
          });
          walletBalanceAfter = rutaUpdAdmin.cajaRuta;
        } else if (!acreditaCajaRuta && rutaUpdEmp) {
          const { montoAcreditarCajaEmpleado, ...rutaCampos } = rutaUpdEmp;
          tx.update(rutaRef, {
            cajaRuta: rutaCampos.cajaRuta,
            cajasEmpleados: rutaCampos.cajasEmpleados,
            inversiones: rutaCampos.inversiones,
            ganancias: rutaCampos.ganancias,
            capitalTotal: rutaCampos.capitalTotal,
            cobradoAcumulado: FieldValue.increment(montoAplicar),
            ultimaActualizacion: nowTx,
          });

          if (uSnap?.exists && usuarioEmpRef) {
            const ud = uSnap.data() as Record<string, unknown>;
            const cEmp = typeof ud.cajaEmpleado === "number" ? ud.cajaEmpleado : 0;
            walletBalanceAfter = Math.round((cEmp + montoAcreditarCajaEmpleado) * 100) / 100;
            tx.update(usuarioEmpRef, {
              cajaEmpleado: walletBalanceAfter,
              ultimaActualizacionCapital: nowTx,
            });
          }
        }
      }

      if (jornadaSnap) {
        aplicarDeltaJornadaEnTx(tx, jornadaSnap, montoAplicar);
      }

      if (nuevoSaldo <= 0) {
        const clienteId = d.clienteId as string;
        if (clienteId?.trim()) {
          const clienteRef = db
            .collection(EMPRESAS_COLLECTION)
            .doc(apiUser.empresaId)
            .collection(CLIENTES_SUBCOLLECTION)
            .doc(clienteId.trim());
          tx.update(clienteRef, { prestamo_activo: false });
        }
      }

      const deltaContador = deltaTotalPrestamosActivosPorCambioEstado({
        estadoAntes: estadoPrestamoAntes,
        estadoDespues: resolucionPago.estado,
      });
      if (deltaContador !== 0) {
        const adminUid =
          typeof d.adminId === "string" && d.adminId.trim()
            ? d.adminId.trim()
            : adminIdPrestamo;
        tx.set(
          db
            .collection(EMPRESAS_COLLECTION)
            .doc(apiUser.empresaId)
            .collection(USUARIOS_SUBCOLLECTION)
            .doc(adminUid),
          { totalPrestamosActivos: FieldValue.increment(deltaContador) },
          { merge: true }
        );
      }

      const ledgerSpecs = buildPagoLedgerCredits({
        acreditaCajaRuta,
        rutaId: rutaIdPrestamo || null,
        empleadoId: cobradorEmpleadoUid,
        pagoId: pagoRef.id,
        cuotaCapital: parteCapital,
        cuotaGanancia: parteGanancia,
        walletBalanceAfter,
        createdBy: apiUser.uid,
        prestamoId,
        metodoPago: metodo,
      });
      const ledgerOperationIds = enqueueLedgerOutboxInTx(
        tx,
        db,
        apiUser.empresaId,
        ledgerSpecs
      );
      if (isFinancialLedgerEnabled()) {
        tx.set(
          pagoRef,
          {
            ledgerStatus: ledgerOperationIds.length > 0 ? "pending" : "skipped",
          },
          { merge: true }
        );
      }

      marca(tx, {
        ok: true,
        saldoPendiente: nuevoSaldo,
        adelantoCuota: adelantoParaGuardar,
        pagoId: pagoRef.id,
        estado: resolucionPago.estado,
        montoAplicado: montoAplicar,
      });

      return {
        pagoId: pagoRef.id,
        saldoPendiente: nuevoSaldo,
        adelantoCuota: adelantoParaGuardar,
        rutaId: rutaIdPrestamo || null,
        empleadoId: cobradorEmpleadoUid,
        acreditaCajaRuta,
        cuotaCapital: parteCapital,
        cuotaGanancia: parteGanancia,
        walletBalanceAfter,
        montoAplicado: montoAplicar,
        estado: resolucionPago.estado as EstadoPrestamo,
        ledgerOperationIds,
      };
    });

    if (result.rutaId) {
      await actualizarCapitalRuta(db, apiUser.empresaId, result.rutaId);
    }

    if (result.ledgerOperationIds.length > 0) {
      const drain = await drainLedgerOutbox(
        db,
        apiUser.empresaId,
        result.ledgerOperationIds
      );
      await markPagoLedgerStatus({
        db,
        empresaId: apiUser.empresaId,
        prestamoId,
        pagoId: result.pagoId,
        status: drain.failed > 0 ? "pending" : "committed",
      });
    } else if (isFinancialLedgerEnabled()) {
      await markPagoLedgerStatus({
        db,
        empresaId: apiUser.empresaId,
        prestamoId,
        pagoId: result.pagoId,
        status: "skipped",
      });
    }

    scheduleFcmCuotaToAdminIfEmpleado({
      db,
      apiUser,
      prestamoFlat: prestamoPreRead.data()! as Record<string, unknown>,
      prestamoId,
      tipoRegistro: "pago",
      pagoId: result.pagoId,
      monto: result.montoAplicado,
      metodoPago: metodo,
    });

    return finalize(200, {
      ok: true,
      saldoPendiente: result.saldoPendiente,
      adelantoCuota: result.adelantoCuota,
      pagoId: result.pagoId,
      estado: result.estado,
      montoAplicado: result.montoAplicado,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    if (msg === "PRESTAMO_NOT_FOUND") {
      return finalize(404, { error: "Préstamo no encontrado" });
    }
    if (msg === "SIN_SALDO_APLICABLE") {
      return finalize(400, { error: "No hay saldo pendiente para aplicar este pago" });
    }
    if (msg === "RUTA_NOT_FOUND") {
      return finalize(400, { error: "Ruta del préstamo no encontrada" });
    }
    if (msg === "EMPLEADO_USUARIO_NOT_FOUND") {
      return finalize(400, { error: "Trabajador no encontrado en la empresa" });
    }
    if (msg.includes("Capital de ruta descuadrado")) {
      return finalize(400, { error: msg });
    }
    const conflicto = textoConflicto(msg);
    if (conflicto) return finalize(409, { error: conflicto });
    return finalize(400, { error: msg || "No se pudo registrar el pago" });
  }
}

export const POST = withRateLimit(pagosLimiterUser, postHandler);
