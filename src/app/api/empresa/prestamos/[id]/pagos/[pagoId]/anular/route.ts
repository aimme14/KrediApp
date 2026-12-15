import { NextRequest, NextResponse } from "next/server";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getAdminFirestore } from "@/lib/firebase-admin";
import { getApiUser } from "@/lib/api-auth";
import {
  EMPRESAS_COLLECTION,
  PRESTAMOS_SUBCOLLECTION,
  PAGOS_SUBCOLLECTION,
  RUTAS_SUBCOLLECTION,
  USUARIOS_SUBCOLLECTION,
  CLIENTES_SUBCOLLECTION,
  REPORTES_DIA_SUBCOLLECTION,
  PERIODOS_ADMIN_SUBCOLLECTION,
} from "@/lib/empresas-db";
import {
  crearMarcaCommit,
  startIdempotentOperation,
  finishIdempotentOperation,
} from "@/lib/financial-idempotency";
import {
  buildAnulacionLedgerDebits,
  drainLedgerOutbox,
  enqueueLedgerOutboxInTx,
  isFinancialLedgerEnabled,
  markPagoLedgerStatus,
} from "@/lib/financial-ledger";
import { upsertCapitalRutaSnapshot } from "@/lib/capital-ruta-snapshot";
import {
  fechaDiaColombiaHoy,
  fechaDiaCalendarioDesdeISO,
  inicioDiaColombiaUtc,
} from "@/lib/colombia-day-bounds";
import { pagoCaeEnPeriodoCerrado } from "@/lib/gastos-periodo-filter";
import type { PeriodoAdminListaItem } from "@/lib/empresa-api";
import { isAdminPanelApiUser } from "@/lib/admin-panel-role";
import {
  validarElegibilidadAnulacion,
  validarCoherenciaPrestamoConPago,
  determinarModoReversion,
  calcularReversion,
  saldoPendienteTrasAnulacion,
  mensajeElegibilidad,
  inferirAcreditaCajaRuta,
  cobroBloqueadoPorReporteAceptado,
  esCobroDeTrabajador,
  mapRangoReporteAceptado,
  VENTANA_MS_REPORTES_ANULACION,
  type DatosPago,
  type DatosPrestamo,
  type DatosRuta,
  type DatosEmpleado,
  type AnulacionElegibilidadError,
} from "@/lib/anular-pago-prestamo";
import { deltaTotalPrestamosActivosPorCambioEstado } from "@/lib/total-prestamos-activos";
import { withRateLimit } from "@/lib/with-rate-limit";
import { anularLimiterUser } from "@/lib/rate-limit";
import { aplicarDeltaJornadaEnTx, jornadaDiaDocRef } from "@/lib/jornada-dia-cache";

const ELEGIBILIDAD_CODES = [
  "PAGO_NO_ACTIVO",
  "PAGO_TIPO_INVALIDO",
  "PAGO_FUERA_DE_PERIODO_ABIERTO",
  "PAGO_EN_PERIODO_CERRADO",
  "PAGO_NO_ES_ULTIMO",
  "SIN_SNAPSHOTS_NI_FALLBACK",
  "REPORTE_APROBADO",
  "PRESTAMO_DESCUADRADO",
] as const;

function fechaDesdeFirestore(value: unknown): Date {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  return new Date(value as string | number);
}

function mapDatosPago(pd: Record<string, unknown>): DatosPago {
  return {
    estado: typeof pd.estado === "string" ? pd.estado : "activo",
    tipo: typeof pd.tipo === "string" ? pd.tipo : "pago",
    monto: typeof pd.monto === "number" ? pd.monto : 0,
    cuotaCapital: typeof pd.cuotaCapital === "number" ? pd.cuotaCapital : 0,
    cuotaGanancia: typeof pd.cuotaGanancia === "number" ? pd.cuotaGanancia : 0,
    inversionesDescontadas:
      typeof pd.inversionesDescontadas === "number"
        ? pd.inversionesDescontadas
        : undefined,
    gananciaAplicada:
      typeof pd.gananciaAplicada === "number" ? pd.gananciaAplicada : undefined,
    acreditaCajaRuta: inferirAcreditaCajaRuta(pd),
    tieneSnapshotsCompletos: pd.tieneSnapshotsCompletos === true,
    saldoPendienteAntes:
      typeof pd.saldoPendienteAntes === "number" ? pd.saldoPendienteAntes : undefined,
    saldoPendienteDespues:
      typeof pd.saldoPendienteDespues === "number" ? pd.saldoPendienteDespues : undefined,
    adelantoCuotaAntes:
      typeof pd.adelantoCuotaAntes === "number" ? pd.adelantoCuotaAntes : undefined,
    adelantoCuotaDespues:
      typeof pd.adelantoCuotaDespues === "number" ? pd.adelantoCuotaDespues : undefined,
    estadoPrestamoAntes:
      typeof pd.estadoPrestamoAntes === "string" ? pd.estadoPrestamoAntes : undefined,
    estadoPrestamoDespues:
      typeof pd.estadoPrestamoDespues === "string" ? pd.estadoPrestamoDespues : undefined,
    fecha: fechaDesdeFirestore(pd.fecha),
    empleadoId: typeof pd.empleadoId === "string" ? pd.empleadoId : "",
    intentosFallidosAntes:
      typeof pd.intentosFallidosAntes === "number" ? pd.intentosFallidosAntes : 0,
    ultimoPagoIdAnterior:
      typeof pd.ultimoPagoIdAnterior === "string" ? pd.ultimoPagoIdAnterior : null,
  };
}

function isoDesdeFirestore(value: unknown): string | null {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === "string" && value.trim()) return value;
  return null;
}

function periodosDesdeSnap(snap: FirebaseFirestore.QuerySnapshot): PeriodoAdminListaItem[] {
  return snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      estado: data.estado === "cerrado" ? "cerrado" : "abierto",
      fechaApertura: isoDesdeFirestore(data.fechaApertura),
      fechaCierre: isoDesdeFirestore(data.fechaCierre),
      abiertoPorUid: typeof data.abiertoPorUid === "string" ? data.abiertoPorUid : "",
      cerradoPorUid: typeof data.cerradoPorUid === "string" ? data.cerradoPorUid : null,
    };
  });
}

function queryPeriodosAdmin(
  db: FirebaseFirestore.Firestore,
  empresaId: string,
  adminUid: string
): FirebaseFirestore.Query {
  return db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(PERIODOS_ADMIN_SUBCOLLECTION)
    .where("adminId", "==", adminUid);
}

function rutaIdDePagoYPrestamo(
  pago: Record<string, unknown>,
  prestamo: Record<string, unknown>
): string {
  const desdePago = typeof pago.rutaId === "string" ? pago.rutaId.trim() : "";
  if (desdePago) return desdePago;
  return typeof prestamo.rutaId === "string" ? prestamo.rutaId.trim() : "";
}

/**
 * Cobro del trabajador cuyo instante cae en un reporte ya aceptado.
 * La ventana usa el índice empleadoId + rutaId + adminId + fecha.
 */
async function cobroCubiertoPorReporteAceptado(params: {
  db: FirebaseFirestore.Firestore;
  tx?: FirebaseFirestore.Transaction;
  empresaId: string;
  adminUid: string;
  pagoRaw: Record<string, unknown>;
  prestamoRaw: Record<string, unknown>;
  fechaPago: Date;
  fechaDia: string;
}): Promise<boolean> {
  const empleadoId =
    typeof params.pagoRaw.empleadoId === "string" ? params.pagoRaw.empleadoId.trim() : "";
  const cobradoPorRol =
    typeof params.pagoRaw.cobradoPorRol === "string" ? params.pagoRaw.cobradoPorRol : null;
  const rutaId = rutaIdDePagoYPrestamo(params.pagoRaw, params.prestamoRaw);

  if (
    !esCobroDeTrabajador({
      cobradoPorRol,
      empleadoId,
      adminUid: params.adminUid,
    }) ||
    !empleadoId
  ) {
    return false;
  }

  const inicio = inicioDiaColombiaUtc(params.fechaDia) ?? params.fechaPago;
  const fin = new Date(inicio.getTime() + VENTANA_MS_REPORTES_ANULACION);
  const col = params.db
    .collection(EMPRESAS_COLLECTION)
    .doc(params.empresaId)
    .collection(REPORTES_DIA_SUBCOLLECTION);

  const q = rutaId
    ? col
        .where("empleadoId", "==", empleadoId)
        .where("rutaId", "==", rutaId)
        .where("adminId", "==", params.adminUid)
        .where("fecha", ">=", Timestamp.fromDate(inicio))
        .where("fecha", "<=", Timestamp.fromDate(fin))
        .orderBy("fecha", "desc")
    : col
        .where("adminId", "==", params.adminUid)
        .where("fecha", ">=", Timestamp.fromDate(inicio))
        .where("fecha", "<=", Timestamp.fromDate(fin))
        .orderBy("fecha", "asc")
        .limit(200);

  const snap = params.tx ? await params.tx.get(q) : await q.get();
  const reportes = snap.docs.map((d) =>
    mapRangoReporteAceptado(d.data() as Record<string, unknown>)
  );

  return cobroBloqueadoPorReporteAceptado({
    cobradoPorRol,
    empleadoId,
    rutaId,
    adminUid: params.adminUid,
    fechaPago: params.fechaPago,
    reportes,
  });
}

async function postHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; pagoId: string }> }
) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  if (!isAdminPanelApiUser(apiUser)) {
    return NextResponse.json(
      { error: "Solo el administrador puede anular pagos." },
      { status: 403 }
    );
  }

  const { id: prestamoId, pagoId } = await params;
  const body = await request.json().catch(() => ({}));
  const { motivo, idempotencyKey } = body as {
    motivo?: string;
    idempotencyKey?: string;
  };

  const motivoAnulacion = (motivo ?? "").trim();

  const db = getAdminFirestore();
  const empresaId = apiUser.empresaId;

  const prestamoRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(PRESTAMOS_SUBCOLLECTION)
    .doc(prestamoId);

  const pagoRef = prestamoRef.collection(PAGOS_SUBCOLLECTION).doc(pagoId);

  const prestamoPreSnap = await prestamoRef.get();
  if (!prestamoPreSnap.exists) {
    return NextResponse.json({ error: "Préstamo no encontrado." }, { status: 404 });
  }
  const prestamoPre = prestamoPreSnap.data()!;
  if (prestamoPre.adminId !== apiUser.uid) {
    return NextResponse.json(
      { error: "No tienes permisos sobre este préstamo." },
      { status: 403 }
    );
  }

  const idem = await startIdempotentOperation({
    db,
    empresaId,
    key: idempotencyKey,
    endpoint: `prestamos:${prestamoId}:pagos:${pagoId}:anular`,
    uid: apiUser.uid,
  });
  if (idem.replay) {
    return NextResponse.json(idem.payload, { status: idem.status });
  }

  const finalize = async (status: number, payload: Record<string, unknown>) => {
    const final = await finishIdempotentOperation({
      db,
      empresaId,
      key: idempotencyKey,
      result: { ok: status < 400, status, payload },
    });
    return NextResponse.json(final.payload, { status: final.status });
  };

  const hoy = fechaDiaColombiaHoy();

  const pagoPreSnap = await pagoRef.get();
  if (!pagoPreSnap.exists) {
    return finalize(404, { error: "Pago no encontrado." });
  }
  const pagoPre = mapDatosPago(pagoPreSnap.data() as Record<string, unknown>);
  const fechaDiaPago = fechaDiaCalendarioDesdeISO(pagoPre.fecha.toISOString());

  const periodosPreSnap = await queryPeriodosAdmin(db, empresaId, apiUser.uid).get();
  if (pagoCaeEnPeriodoCerrado(pagoPre.fecha.toISOString(), periodosDesdeSnap(periodosPreSnap))) {
    return finalize(409, { error: mensajeElegibilidad("PAGO_EN_PERIODO_CERRADO") });
  }

  const pagosActivosSnap = await prestamoRef
    .collection(PAGOS_SUBCOLLECTION)
    .where("tipo", "==", "pago")
    .orderBy("fecha", "desc")
    .limit(5)
    .get();

  const pagosActivos = pagosActivosSnap.docs.filter(
    (d) => (d.data().estado ?? "activo") !== "anulado"
  );
  const indiceEstePago = pagosActivos.findIndex((d) => d.id === pagoId);
  const ultimoPagoFechaRestaurar =
    indiceEstePago === 0 && pagosActivos.length > 1
      ? (pagosActivos[1].data().fecha ?? null)
      : null;

  const cubiertoPorReporte = await cobroCubiertoPorReporteAceptado({
    db,
    empresaId,
    adminUid: apiUser.uid,
    pagoRaw: pagoPreSnap.data() as Record<string, unknown>,
    prestamoRaw: prestamoPre as Record<string, unknown>,
    fechaPago: pagoPre.fecha,
    fechaDia: fechaDiaPago ?? hoy,
  });
  if (cubiertoPorReporte) {
    return finalize(409, { error: mensajeElegibilidad("REPORTE_APROBADO") });
  }

  try {
    const result = await db.runTransaction(async (tx) => {
      const pagoSnap = await tx.get(pagoRef);
      const prestamoSnap = await tx.get(prestamoRef);

      if (!pagoSnap.exists) throw new Error("PAGO_NOT_FOUND");
      if (!prestamoSnap.exists) throw new Error("PRESTAMO_NOT_FOUND");

      const pd = pagoSnap.data()!;
      const pr = prestamoSnap.data()!;

      const pago = mapDatosPago(pd as Record<string, unknown>);
      const prestamo: DatosPrestamo = {
        saldoPendiente: (pr.saldoPendiente as number) ?? 0,
        adelantoCuota: (pr.adelantoCuota as number) ?? 0,
        estado: (pr.estado as string) ?? "activo",
        fechaCierre: pr.fechaCierre ?? null,
      };

      const periodosSnapTx = await tx.get(queryPeriodosAdmin(db, empresaId, apiUser.uid));
      const enPeriodoCerradoTx = pagoCaeEnPeriodoCerrado(
        pago.fecha.toISOString(),
        periodosDesdeSnap(periodosSnapTx)
      );

      const reporteAprobadoTx = await cobroCubiertoPorReporteAceptado({
        db,
        tx,
        empresaId,
        adminUid: apiUser.uid,
        pagoRaw: pd as Record<string, unknown>,
        prestamoRaw: pr as Record<string, unknown>,
        fechaPago: pago.fecha,
        fechaDia: fechaDiaPago ?? hoy,
      });

      const elegibilidadError = validarElegibilidadAnulacion({
        pago,
        enPeriodoCerrado: enPeriodoCerradoTx,
        reporteAprobado: reporteAprobadoTx,
      });
      if (elegibilidadError) {
        throw new Error(elegibilidadError);
      }

      let modo: ReturnType<typeof determinarModoReversion>;
      try {
        modo = determinarModoReversion(pago);
      } catch {
        throw new Error("SIN_SNAPSHOTS_NI_FALLBACK");
      }

      const ultimoPagoIdEnPrestamo =
        typeof pr.ultimoPagoId === "string" ? pr.ultimoPagoId : null;
      const coherenciaError = validarCoherenciaPrestamoConPago(prestamo, pago, modo);
      const esUltimoPagoTx =
        ultimoPagoIdEnPrestamo !== null
          ? ultimoPagoIdEnPrestamo === pagoId
          : coherenciaError === null;

      if (esUltimoPagoTx && coherenciaError) {
        throw new Error(coherenciaError);
      }

      const rutaId =
        (typeof pd.rutaId === "string" ? pd.rutaId.trim() : "") ||
        (typeof pr.rutaId === "string" ? pr.rutaId.trim() : "");

      const rutaRef = rutaId
        ? db
            .collection(EMPRESAS_COLLECTION)
            .doc(empresaId)
            .collection(RUTAS_SUBCOLLECTION)
            .doc(rutaId)
        : null;

      let rutaSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      if (rutaRef) {
        rutaSnap = await tx.get(rutaRef);
        if (!rutaSnap.exists) throw new Error("RUTA_NOT_FOUND");
      }

      const empleadoCobrador = !pago.acreditaCajaRuta ? pago.empleadoId : null;
      const usuarioEmpRef = empleadoCobrador
        ? db
            .collection(EMPRESAS_COLLECTION)
            .doc(empresaId)
            .collection(USUARIOS_SUBCOLLECTION)
            .doc(empleadoCobrador)
        : null;

      let uSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      if (usuarioEmpRef) {
        uSnap = await tx.get(usuarioEmpRef);
      }

      const rutaData = rutaSnap?.data() ?? {};
      const ruta: DatosRuta = {
        cajaRuta: typeof rutaData.cajaRuta === "number" ? rutaData.cajaRuta : 0,
        cajasEmpleados:
          typeof rutaData.cajasEmpleados === "number" ? rutaData.cajasEmpleados : 0,
        inversiones:
          typeof rutaData.inversiones === "number" ? rutaData.inversiones : 0,
        ganancias: typeof rutaData.ganancias === "number" ? rutaData.ganancias : 0,
        perdidas: typeof rutaData.perdidas === "number" ? rutaData.perdidas : 0,
      };

      const empleadoData = uSnap?.exists ? uSnap.data()! : null;
      const empleado: DatosEmpleado = empleadoData
        ? {
            cajaEmpleado:
              typeof empleadoData.cajaEmpleado === "number"
                ? empleadoData.cajaEmpleado
                : 0,
          }
        : pago.acreditaCajaRuta
          ? null
          : { cajaEmpleado: 0 };

      const rev = calcularReversion({ pago, prestamo, ruta, empleado, modo });
      const nowTx = new Date();

      const fechaPagoTx = fechaDiaCalendarioDesdeISO(pago.fecha.toISOString());
      const ajustaJornada =
        pago.tipo === "pago" && rutaId.length > 0 && fechaPagoTx === fechaDiaColombiaHoy();
      const jornadaSnap =
        ajustaJornada && fechaPagoTx
          ? await tx.get(jornadaDiaDocRef(db, empresaId, fechaPagoTx, rutaId))
          : null;

      // ultimoPagoFecha: usa el snapshot guardado en el pago (nuevo), con fallback al query pre-tx (legacy)
      const ultimoPagoFechaAnteriorTx = pd.ultimoPagoFechaAnterior ?? ultimoPagoFechaRestaurar;

      tx.update(pagoRef, {
        estado: "anulado",
        anuladoEn: nowTx,
        anuladoPorUid: apiUser.uid,
        motivoAnulacion,
        reversionModo: modo,
      });

      const saldoPendienteAnulado = saldoPendienteTrasAnulacion({
        saldoActual: prestamo.saldoPendiente,
        pago,
        esUltimoPago: esUltimoPagoTx,
        modo,
      });
      const reabrePrestamo = esUltimoPagoTx && rev.reabrePrestamo;
      const prestamoUpdate: Record<string, unknown> = {
        saldoPendiente: saldoPendienteAnulado,
        updatedAt: nowTx,
      };
      if (esUltimoPagoTx) {
        prestamoUpdate.adelantoCuota = rev.nuevoAdelantoCuota;
        prestamoUpdate.estado = rev.nuevoEstadoPrestamo;
        prestamoUpdate.intentosFallidos = rev.intentosFallidosRestaurados;
        prestamoUpdate.ultimoPagoFecha = ultimoPagoFechaAnteriorTx ?? FieldValue.delete();
        prestamoUpdate.ultimoPagoId = pago.ultimoPagoIdAnterior ?? FieldValue.delete();
        if (reabrePrestamo) {
          prestamoUpdate.fechaCierre = FieldValue.delete();
          prestamoUpdate.cerradoPor = FieldValue.delete();
        }
      }
      tx.update(prestamoRef, prestamoUpdate);

      if (rutaRef) {
        tx.update(rutaRef, {
          cajaRuta: rev.nuevaCajaRuta,
          cajasEmpleados: rev.nuevosCajasEmpleados,
          inversiones: rev.nuevasInversiones,
          ganancias: rev.nuevasGanancias,
          capitalTotal: rev.nuevoCapitalTotal,
          cobradoAcumulado: FieldValue.increment(-pago.monto),
          ultimaActualizacion: nowTx,
        });
      }

      if (usuarioEmpRef && rev.nuevaCajaEmpleado !== null) {
        tx.update(usuarioEmpRef, {
          cajaEmpleado: rev.nuevaCajaEmpleado,
          ultimaActualizacionCapital: nowTx,
        });
      }

      if (jornadaSnap) {
        aplicarDeltaJornadaEnTx(tx, jornadaSnap, -pago.monto);
      }

      if (reabrePrestamo) {
        const clienteId = typeof pr.clienteId === "string" ? pr.clienteId.trim() : "";
        if (clienteId) {
          const clienteRef = db
            .collection(EMPRESAS_COLLECTION)
            .doc(empresaId)
            .collection(CLIENTES_SUBCOLLECTION)
            .doc(clienteId);
          tx.update(clienteRef, { prestamo_activo: true });
        }
      }

      const adminIdPrestamo =
        typeof pr.adminId === "string" && pr.adminId.trim()
          ? pr.adminId.trim()
          : apiUser.uid;
      const deltaContador = deltaTotalPrestamosActivosPorCambioEstado({
        estadoAntes: prestamo.estado,
        estadoDespues: esUltimoPagoTx ? rev.nuevoEstadoPrestamo : prestamo.estado,
      });
      if (deltaContador !== 0) {
        tx.set(
          db
            .collection(EMPRESAS_COLLECTION)
            .doc(empresaId)
            .collection(USUARIOS_SUBCOLLECTION)
            .doc(adminIdPrestamo),
          { totalPrestamosActivos: FieldValue.increment(deltaContador) },
          { merge: true }
        );
      }

      const walletBalanceAfterAnul = pago.acreditaCajaRuta
        ? rev.nuevaCajaRuta
        : rev.nuevaCajaEmpleado;
      const ledgerSpecs = buildAnulacionLedgerDebits({
        acreditaCajaRuta: pago.acreditaCajaRuta,
        rutaId,
        empleadoId: empleadoCobrador,
        pagoId,
        cuotaCapital: pago.cuotaCapital,
        cuotaGanancia: pago.cuotaGanancia,
        walletBalanceAfter: walletBalanceAfterAnul,
        createdBy: apiUser.uid,
        prestamoId,
        modo,
      });
      const ledgerOperationIds = enqueueLedgerOutboxInTx(
        tx,
        db,
        empresaId,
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

      crearMarcaCommit({ db, empresaId, key: idempotencyKey })(tx, {
        ok: true,
        nuevoSaldoPendiente: saldoPendienteAnulado,
        modo,
      });

      return {
        rutaId,
        reabrePrestamo,
        adminId: adminIdPrestamo,
        modo,
        nuevoSaldoPendiente: saldoPendienteAnulado,
        cuotaCapital: pago.cuotaCapital,
        cuotaGanancia: pago.cuotaGanancia,
        acreditaCajaRuta: pago.acreditaCajaRuta,
        empleadoId: empleadoCobrador,
        nuevaCajaEmpleado: rev.nuevaCajaEmpleado,
        ledgerOperationIds,
      };
    });

    if (result.rutaId) {
      const rutaRef = db
        .collection(EMPRESAS_COLLECTION)
        .doc(empresaId)
        .collection(RUTAS_SUBCOLLECTION)
        .doc(result.rutaId);
      const rutaAfter = await rutaRef.get();
      if (rutaAfter.exists) {
        await upsertCapitalRutaSnapshot(db, empresaId, result.rutaId, rutaAfter.data()!);
      }
    }

    if (result.ledgerOperationIds.length > 0) {
      const drain = await drainLedgerOutbox(db, empresaId, result.ledgerOperationIds);
      await markPagoLedgerStatus({
        db,
        empresaId,
        prestamoId,
        pagoId,
        status: drain.failed > 0 ? "pending" : "committed",
      });
    }

    return finalize(200, {
      ok: true,
      nuevoSaldoPendiente: result.nuevoSaldoPendiente,
      modo: result.modo,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";

    if (ELEGIBILIDAD_CODES.includes(msg as AnulacionElegibilidadError)) {
      return finalize(409, {
        error: mensajeElegibilidad(msg as AnulacionElegibilidadError),
      });
    }
    if (msg === "PAGO_NOT_FOUND") return finalize(404, { error: "Pago no encontrado." });
    if (msg === "PRESTAMO_NOT_FOUND")
      return finalize(404, { error: "Préstamo no encontrado." });
    if (msg === "RUTA_NOT_FOUND")
      return finalize(400, { error: "Ruta del préstamo no encontrada." });

    console.error("[anular-pago] Error inesperado:", e);
    return finalize(500, { error: "Error interno al anular el pago." });
  }
}

export const POST = withRateLimit(anularLimiterUser, postHandler);
