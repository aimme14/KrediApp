"use client";

import { obtenerToken } from "@/lib/offline/token";
import { useCola } from "@/lib/offline/usar";
import { useState, useMemo, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { collection, doc, query, where, onSnapshot, limit } from "firebase/firestore";
import { useAuth } from "@/context/AuthContext";
import { useTrabajadorCajaDia } from "@/context/TrabajadorCajaDiaContext";
import { useTrabajadorLista } from "@/context/TrabajadorListaContext";
import { db } from "@/lib/firebase";
import {
  EMPRESAS_COLLECTION,
  SOLICITUDES_PRESTAMO_SUBCOLLECTION,
} from "@/lib/empresas-db";
import {
  solicitarPrestamoEmpleado,
  evaluarAprobacionPrestamoEmpleado,
  listUltimosPrestamosCliente,
  clienteNumFromCodigo,
  esPrestamoMorosoPendiente,
  formatClienteCodigoCorto,
  type ClienteItem,
  type PrestamoItem,
  type PrestamoHistorialClienteItem,
  type EvaluacionAprobacionPrestamoApi,
} from "@/lib/empresa-api";
import { formatInteresResumenPct, parseInteresPct } from "@/lib/interes-pct";
import {
  sanitizeMontoDecimalCOP,
  formatMontoDecimalCOPDisplay,
  interiorDecimalCOPToNumber,
  parseMontoEnteroFormatted,
} from "@/lib/monto-input-es";
import SelectConBusqueda from "@/components/SelectConBusqueda";
import { ModalConfirmar } from "@/components/trabajador/ModalConfirmar";
import {
  esPrestamoCreadoHoy,
  formatDebeSlashTotalCredito,
  formatFechaCreacionPrestamo,
} from "@/lib/prestamo-display";
import { labelEstadoPrestamo } from "@/lib/prestamo-estado";
import { sugerirFechaFinalYmd, formatFechaFinalDisplay, DIAS_COBRO_MODO_DEFAULT, DIAS_COBRO_MODO_OPTIONS, labelDiasCobroModo } from "@/lib/prestamo-fecha-final";
import { fechaDiaColombiaHoy } from "@/lib/colombia-day-bounds";
import type { DiasCobroModo } from "@/types/firestore";

const MODALIDADES = [
  { value: "diario", label: "Diario" },
  { value: "semanal", label: "Semanal" },
  { value: "mensual", label: "Mensual" },
] as const;

/** Límites de validación para creación de préstamos */
const MONTO_MIN = 1;
const CUOTAS_MAX = 999;
const INTERES_MAX = 50;

/** Formato moneda: miles con punto; decimales con coma solo si son distintos de cero (ej: 1.234 o 1.234,56) */
function formatMoneda(n: number): string {
  if (typeof n !== "number" || isNaN(n)) return "";
  const [entero, dec = ""] = n.toFixed(2).split(".");
  const conPuntos = entero.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const decTrim = dec.replace(/0+$/, "");
  return decTrim ? `${conPuntos},${decTrim}` : conPuntos;
}

const ESTADO_ORDEN: Record<string, number> = { activo: 0, pagado: 1 };

function ordenarPrestamosParaPrincipal(prestamos: PrestamoItem[]): PrestamoItem[] {
  return [...prestamos].sort((a, b) => {
    const oa = ESTADO_ORDEN[a.estado] ?? 2;
    const ob = ESTADO_ORDEN[b.estado] ?? 2;
    if (oa !== ob) return oa - ob;
    const ta = new Date(a.fechaInicio || 0).getTime();
    const tb = new Date(b.fechaInicio || 0).getTime();
    return tb - ta;
  });
}

export default function PrestamoTrabajadorPageContent() {
  const { user, profile } = useAuth();
  const searchParams = useSearchParams();
  const {
    clientes,
    prestamos,
    prestamosPagados,
    loadingPagados,
    hayMasPagados,
    cargarMasPagados,
    loading,
    error: listaError,
  } = useTrabajadorLista();
  const { cajaEmpleadoRT, data: cajaDia } = useTrabajadorCajaDia();
  const { operaciones } = useCola();
  /** Préstamos guardados sin enviar: esa plata ya está comprometida. */
  const comprometido = useMemo(
    () =>
      operaciones
        .filter((o) => o.tipo === "solicitar_prestamo" && o.estado === "pendiente")
        .reduce((s, o) => s + (o.contexto.monto ?? 0), 0),
    [operaciones]
  );
  const cajaEmpleado = (cajaEmpleadoRT ?? cajaDia?.cajaEmpleado ?? 0) - comprometido;
  const MONTO_MAX = cajaEmpleado > 0 ? cajaEmpleado : 50_000_000;
  const [error, setError] = useState<string | null>(null);
  const [clienteId, setClienteId] = useState("");
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [modalidad, setModalidad] = useState<"diario" | "semanal" | "mensual">("mensual");
  const [numeroCuotas, setNumeroCuotas] = useState("");
  const [interes, setInteres] = useState("");
  const [fechaFinal, setFechaFinal] = useState("");
  const [fechaFinalTouched, setFechaFinalTouched] = useState(false);
  const [diasCobroModo, setDiasCobroModo] = useState<DiasCobroModo>(DIAS_COBRO_MODO_DEFAULT);
  const [monto, setMonto] = useState("");
  const [creating, setCreating] = useState(false);
  const [showModalPrestamo, setShowModalPrestamo] = useState(false);
  const [confirmarPrestamoMarcado, setConfirmarPrestamoMarcado] = useState(false);
  const [montoConfirmacionModal, setMontoConfirmacionModal] = useState("");
  const [solicitudPendiente, setSolicitudPendiente] = useState<{
    id: string;
    estado: string;
    clienteNombre: string;
    monto: number;
    motivoRechazo: string | null;
  } | null>(null);
  const [ultimaResolucion, setUltimaResolucion] = useState<{
    estado: "aprobada" | "rechazada";
    clienteNombre: string;
    monto: number;
    motivoRechazo: string | null;
  } | null>(null);
  const [evaluacionAprobacion, setEvaluacionAprobacion] =
    useState<EvaluacionAprobacionPrestamoApi | null>(null);
  const [evaluandoAprobacion, setEvaluandoAprobacion] = useState(false);
  /** Últimos 3 préstamos del cliente seleccionado — consulta puntual (3 lecturas). */
  const [historialCliente, setHistorialCliente] = useState<PrestamoHistorialClienteItem[]>([]);
  const [historialClienteLoading, setHistorialClienteLoading] = useState(false);
  const [exitoCreacion, setExitoCreacion] = useState<string | null>(null);
  const [filtroEstado, setFiltroEstado] = useState<"hoy" | "activos" | "noActivos" | "morosos">("hoy");
  const [busquedaNombre, setBusquedaNombre] = useState("");

  useEffect(() => {
    const id = searchParams.get("clienteId")?.trim();
    if (!id || loading) return;
    if (!clientes.some((c) => c.id === id)) return;
    setClienteId(id);
    setShowCreateForm(true);
  }, [searchParams, clientes, loading]);

  useEffect(() => {
    if (fechaFinalTouched) return;
    const nCuotas = parseInt(numeroCuotas, 10);
    if (!nCuotas || nCuotas < 1) {
      setFechaFinal("");
      return;
    }
    const sugerida = sugerirFechaFinalYmd(
      modalidad,
      fechaDiaColombiaHoy(),
      nCuotas,
      diasCobroModo
    );
    setFechaFinal(sugerida ?? "");
  }, [modalidad, numeroCuotas, fechaFinalTouched, diasCobroModo]);

  useEffect(() => {
    if (!db || !user || profile?.role !== "trabajador" || !profile?.empresaId) return;
    const empresaId = profile.empresaId.trim();

    const q = query(
      collection(db, EMPRESAS_COLLECTION, empresaId, SOLICITUDES_PRESTAMO_SUBCOLLECTION),
      where("empleadoUid", "==", user.uid),
      where("estado", "==", "pendiente"),
      limit(1)
    );

    const unsub = onSnapshot(
      q,
      (snap) => {
        const d = snap.docs[0];
        if (!d) {
          setSolicitudPendiente(null);
          return;
        }
        const x = d.data();
        setSolicitudPendiente({
          id: d.id,
          estado: x.estado ?? "pendiente",
          clienteNombre: x.clienteNombre ?? "",
          monto: typeof x.monto === "number" ? x.monto : 0,
          motivoRechazo: x.motivoRechazo ?? null,
        });
      },
      (err) => console.warn("[TrabajadorPrestamo] onSnapshot solicitud:", err)
    );

    return unsub;
  }, [user?.uid, profile?.role, profile?.empresaId]);

  useEffect(() => {
    if (!db || !solicitudPendiente?.id || !profile?.empresaId) return;
    const empresaId = profile.empresaId.trim();

    const docRef = doc(
      db,
      EMPRESAS_COLLECTION,
      empresaId,
      SOLICITUDES_PRESTAMO_SUBCOLLECTION,
      solicitudPendiente.id
    );

    const unsub = onSnapshot(
      docRef,
      (snap) => {
        if (!snap.exists()) return;
        const x = snap.data();
        const estado = x.estado as string;
        if (estado === "aprobada" || estado === "rechazada") {
          setUltimaResolucion({
            estado: estado as "aprobada" | "rechazada",
            clienteNombre: x.clienteNombre ?? "",
            monto: typeof x.monto === "number" ? x.monto : 0,
            motivoRechazo: x.motivoRechazo ?? null,
          });
          setTimeout(() => setUltimaResolucion(null), 10 * 60 * 1000);
        }
      },
      (err) => console.warn("[TrabajadorPrestamo] onSnapshot doc:", err)
    );

    return unsub;
  }, [solicitudPendiente?.id, profile?.empresaId]);

  useEffect(() => {
    if (filtroEstado !== "noActivos" && filtroEstado !== "hoy") return;
    if (loadingPagados || !hayMasPagados) return;
    if (prestamosPagados.length > 0) return;
    void cargarMasPagados();
  }, [
    filtroEstado,
    loadingPagados,
    hayMasPagados,
    prestamosPagados.length,
    cargarMasPagados,
  ]);

  useEffect(() => {
    if (!user || !clienteId.trim()) {
      setHistorialCliente([]);
      setHistorialClienteLoading(false);
      return;
    }
    let cancelled = false;
    setHistorialClienteLoading(true);
    void (async () => {
      try {
        const token = await obtenerToken(user);
        const rows = await listUltimosPrestamosCliente(token, clienteId.trim());
        if (!cancelled) setHistorialCliente(rows);
      } catch {
        if (!cancelled) setHistorialCliente([]);
      } finally {
        if (!cancelled) setHistorialClienteLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, clienteId]);

  const montoNumPreview = interiorDecimalCOPToNumber(monto);

  useEffect(() => {
    if (!user || !clienteId.trim()) {
      setEvaluacionAprobacion(null);
      return;
    }
    if (isNaN(montoNumPreview) || montoNumPreview < MONTO_MIN) {
      setEvaluacionAprobacion(null);
      return;
    }

    let cancelled = false;
    setEvaluandoAprobacion(true);

    void (async () => {
      try {
        const token = await obtenerToken(user);
        const ev = await evaluarAprobacionPrestamoEmpleado(
          token,
          clienteId.trim(),
          montoNumPreview
        );
        if (!cancelled) setEvaluacionAprobacion(ev);
      } catch {
        if (!cancelled) setEvaluacionAprobacion(null);
      } finally {
        if (!cancelled) setEvaluandoAprobacion(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user, clienteId, montoNumPreview]);

  const handleRevisarPrestamo = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const montoNum = interiorDecimalCOPToNumber(monto);
    const nCuotas = Math.max(1, parseInt(numeroCuotas, 10) || 1);
    const iVal = parseInteresPct(interes);

    if (isNaN(montoNum) || montoNum < MONTO_MIN) {
      setError(`El monto debe ser al menos ${formatMoneda(MONTO_MIN)}`);
      return;
    }
    if (montoNum > cajaEmpleado) {
      setError("El monto supera la base disponible");
      return;
    }
    if (montoNum > MONTO_MAX) {
      setError(`El monto no puede superar ${formatMoneda(MONTO_MAX)}`);
      return;
    }
    if (nCuotas > CUOTAS_MAX) {
      setError(`El número de cuotas no puede superar ${CUOTAS_MAX}`);
      return;
    }
    if (iVal < 0 || iVal > INTERES_MAX) {
      setError(`El interés debe estar entre 0 y ${INTERES_MAX}%`);
      return;
    }
    if (!clienteId.trim()) {
      setError("Selecciona un cliente");
      return;
    }
    if (!fechaFinal.trim()) {
      setError("Selecciona la fecha final del préstamo");
      return;
    }
    if (solicitudPendiente) {
      setError("Ya tienes una solicitud pendiente. Espera la respuesta del administrador.");
      return;
    }
    setError(null);
    setConfirmarPrestamoMarcado(false);
    setMontoConfirmacionModal("");
    setShowModalPrestamo(true);
  };

  const handleEjecutarPrestamo = async () => {
    if (!user) return;
    const montoNum = interiorDecimalCOPToNumber(monto);
    if (
      !confirmarPrestamoMarcado ||
      parseMontoEnteroFormatted(montoConfirmacionModal) !== montoNum
    ) {
      return;
    }
    const nCuotas = Math.max(1, parseInt(numeroCuotas, 10) || 1);
    const iVal = parseInteresPct(interes);

    setError(null);
    setExitoCreacion(null);
    setCreating(true);
    try {
      const token = await obtenerToken(user);
      const resultado = await solicitarPrestamoEmpleado(token, {
        clienteId: clienteId.trim(),
        monto: montoNum,
        interes: iVal,
        modalidad,
        numeroCuotas: nCuotas,
        fechaInicio: fechaDiaColombiaHoy(),
        fechaFinal: fechaFinal.trim(),
        diasCobroModo,
      });
      setClienteId("");
      setMonto("");
      setNumeroCuotas("");
      setInteres("");
      setModalidad("mensual");
      setFechaFinal("");
      setFechaFinalTouched(false);
      setDiasCobroModo(DIAS_COBRO_MODO_DEFAULT);
      setEvaluacionAprobacion(null);
      setShowModalPrestamo(false);
      setConfirmarPrestamoMarcado(false);
      setMontoConfirmacionModal("");
      setShowCreateForm(false);
      if (resultado.tipo === "prestamo_creado" || resultado.pendienteDeEnvio) {
        setExitoCreacion(resultado.mensaje || "Préstamo creado correctamente.");
        setTimeout(() => setExitoCreacion(null), 10 * 60 * 1000);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al procesar préstamo");
    } finally {
      setCreating(false);
    }
  };

  const conSolicitudGuardada = new Set(
    operaciones
      .filter((o) => o.tipo === "solicitar_prestamo" && o.estado === "pendiente")
      .map((o) => o.contexto.clienteId)
  );
  const clientesSinPrestamo = clientes.filter(
    (c) => !c.prestamo_activo && !c.moroso && !conSolicitudGuardada.has(c.id)
  );

  const opcionesClientePrestamo = useMemo(
    () =>
      clientesSinPrestamo.map((c) => {
        const num = clienteNumFromCodigo(c.codigo);
        const codigoPart = num ? `#${num} · ` : "";
        return {
          value: c.id,
          label: `${codigoPart}${c.nombre}`,
          searchText: [
            c.nombre,
            c.codigo,
            num ? `#${num}` : "",
            num,
            formatClienteCodigoCorto(c.codigo),
            c.cedula,
          ]
            .filter(Boolean)
            .join(" "),
        };
      }),
    [clientesSinPrestamo]
  );

  const hintClientePrestamo = useMemo(() => {
    if (clientesSinPrestamo.length === 0 && clientes.length > 0) {
      return "Todos los clientes tienen préstamo activo o son morosos";
    }
    return undefined;
  }, [clientesSinPrestamo.length, clientes.length]);
  const clientePorId = useMemo(() => {
    const m: Record<string, ClienteItem> = {};
    clientes.forEach((c) => { m[c.id] = c; });
    return m;
  }, [clientes]);
  const clienteSeleccionado = clienteId ? clientePorId[clienteId] : null;
  const montoNum = interiorDecimalCOPToNumber(monto);
  const nCuotasVal = parseInt(numeroCuotas, 10) || 0;
  const iVal = parseInteresPct(interes);
  const totalAPagar = !isNaN(montoNum) && montoNum > 0 && nCuotasVal >= 1
    ? montoNum * (1 + iVal / 100)
    : 0;
  const cuotaPorPago = totalAPagar > 0 && nCuotasVal >= 1 ? totalAPagar / nCuotasVal : 0;
  const requiereAprobacionAdmin =
    evaluacionAprobacion?.requiereAprobacionAdmin ?? true;
  const modalidadLabel =
    MODALIDADES.find((m) => m.value === modalidad)?.label ?? modalidad;

  const busquedaTrim = busquedaNombre.trim();
  const busquedaLower = busquedaTrim.toLowerCase();

  const prestamosBase = useMemo(() => {
    if (filtroEstado === "noActivos") return prestamosPagados;
    if (filtroEstado === "morosos") {
      return prestamos.filter((p) =>
        esPrestamoMorosoPendiente(p, clientePorId[p.clienteId]?.moroso)
      );
    }
    if (filtroEstado === "hoy") {
      const merged = [...prestamos, ...prestamosPagados];
      const seen = new Set<string>();
      return merged.filter((p) => {
        if (seen.has(p.id)) return false;
        seen.add(p.id);
        return esPrestamoCreadoHoy(p);
      });
    }
    return prestamos;
  }, [prestamos, prestamosPagados, filtroEstado, clientePorId]);

  const prestamosFiltrados = useMemo(() => {
    let lista = prestamosBase;
    if (busquedaLower) {
      lista = lista.filter((p) => {
        const cl = clientePorId[p.clienteId];
        if (!cl) return false;
        const nombre = (cl.nombre ?? "").toLowerCase();
        const codigo = cl.codigo
          ? formatClienteCodigoCorto(cl.codigo).toLowerCase()
          : "";
        const numCodigo = clienteNumFromCodigo(cl.codigo);
        const numStr = numCodigo ? `#${numCodigo}` : "";
        const cedula = (cl.cedula ?? "").toLowerCase();
        return (
          nombre.includes(busquedaLower) ||
          codigo.includes(busquedaLower) ||
          numStr.includes(busquedaLower) ||
          cedula.includes(busquedaLower)
        );
      });
    }
    return lista;
  }, [prestamosBase, busquedaLower, clientePorId]);

  const prestamosHistorialOrdenados = useMemo(
    () => ordenarPrestamosParaPrincipal([...prestamosFiltrados]),
    [prestamosFiltrados]
  );

  if (!profile || profile.role !== "trabajador") return null;

  return (
    <div className="card prestamo-trabajador-page">
      {exitoCreacion && (
        <div
          style={{
            padding: "1rem",
            marginBottom: "1rem",
            borderRadius: "var(--radius)",
            background: "var(--card-bg)",
            border: "1px solid #16a34a",
          }}
        >
          <p style={{ margin: 0, fontWeight: 600, color: "#16a34a" }}>{exitoCreacion}</p>
        </div>
      )}

      {solicitudPendiente && (
        <div
          style={{
            padding: "1rem",
            marginBottom: "1rem",
            borderRadius: "var(--radius)",
            background: "var(--card-bg)",
            border: "1px solid var(--card-border)",
          }}
        >
          <p style={{ margin: "0 0 0.25rem", fontWeight: 600 }}>
            Solicitud pendiente de aprobación
          </p>
          <p style={{ margin: 0, fontSize: "0.875rem", color: "var(--text-muted)" }}>
            Préstamo de $ {solicitudPendiente.monto.toLocaleString("es-CO")} para{" "}
            {solicitudPendiente.clienteNombre} — esperando respuesta del administrador...
          </p>
          <div style={{ marginTop: "0.5rem", display: "flex", alignItems: "center", gap: "0.5rem" }}>
            <span
              style={{
                display: "inline-block",
                width: "8px",
                height: "8px",
                borderRadius: "50%",
                background: "#eab308",
                animation: "gf-pulse-dot 1.5s ease-in-out infinite",
              }}
            />
            <span style={{ fontSize: "0.8125rem", color: "var(--text-muted)" }}>En espera...</span>
          </div>
        </div>
      )}

      {ultimaResolucion && (
        <div
          style={{
            padding: "1rem",
            marginBottom: "1rem",
            borderRadius: "var(--radius)",
            background: "var(--card-bg)",
            border: `1px solid ${ultimaResolucion.estado === "aprobada" ? "#16a34a" : "#dc2626"}`,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.25rem" }}>
            <span
              style={{
                display: "inline-block",
                width: "10px",
                height: "10px",
                borderRadius: "50%",
                background: ultimaResolucion.estado === "aprobada" ? "#16a34a" : "#dc2626",
                flexShrink: 0,
              }}
            />
            <p
              style={{
                margin: 0,
                fontWeight: 600,
                color: ultimaResolucion.estado === "aprobada" ? "#16a34a" : "#dc2626",
              }}
            >
              {ultimaResolucion.estado === "aprobada" ? "✅ Préstamo aprobado" : "❌ Préstamo rechazado"}
            </p>
          </div>
          <p style={{ margin: 0, fontSize: "0.875rem", color: "var(--text-muted)" }}>
            {ultimaResolucion.estado === "aprobada"
              ? `El préstamo de $ ${ultimaResolucion.monto.toLocaleString("es-CO")} para ${ultimaResolucion.clienteNombre} fue aprobado.`
              : `El préstamo para ${ultimaResolucion.clienteNombre} fue rechazado${ultimaResolucion.motivoRechazo ? `: ${ultimaResolucion.motivoRechazo}` : "."}`}
          </p>
        </div>
      )}

      {showCreateForm && (
      <form onSubmit={handleRevisarPrestamo} className="card" style={{ marginBottom: "1.25rem" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "0.75rem", marginBottom: "0.5rem" }}>
          <h3 style={{ margin: 0 }}>Solicitar préstamo</h3>
          <button
            type="button"
            onClick={() => setShowCreateForm(false)}
            aria-label="Cerrar formulario y volver al listado"
            title="Cerrar"
            style={{ padding: "0.35rem 0.6rem", minWidth: "auto", lineHeight: 1, flexShrink: 0 }}
            className="btn btn-primary"
          >
            ×
          </button>
        </div>
        <div className="prestamo-create-top-row">
          <div className="form-group prestamo-create-cliente">
            <label>Cliente</label>
            <SelectConBusqueda
              value={clienteId}
              onChange={setClienteId}
              options={opcionesClientePrestamo}
              placeholder="Buscar cliente…"
              required
              aria-label="Seleccionar cliente"
              hint={hintClientePrestamo}
            />
          </div>
          <div className="form-group prestamo-create-freq">
            <label>Frecuencia de pago</label>
            <select
              value={modalidad}
              onChange={(e) => setModalidad(e.target.value as "diario" | "semanal" | "mensual")}
              style={{ width: "100%", padding: "0.5rem" }}
              aria-label="Frecuencia de pago"
            >
              {MODALIDADES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        {clienteSeleccionado && (
          <p
            style={{
              fontSize: "0.875rem",
              color: "var(--text-muted)",
              marginTop: "0.5rem",
              marginBottom: "1rem",
              display: "flex",
              flexDirection: "row",
              flexWrap: "nowrap",
              alignItems: "center",
              gap: "0.35rem",
              minWidth: 0,
              lineHeight: 1.35,
            }}
          >
            <span style={{ flexShrink: 0 }}>Cliente:</span>
            {clienteNumFromCodigo(clienteSeleccionado.codigo) && (
              <span className="cliente-code" style={{ flexShrink: 0 }}>
                #{clienteNumFromCodigo(clienteSeleccionado.codigo)}
              </span>
            )}
            {clienteNumFromCodigo(clienteSeleccionado.codigo) && (
              <span style={{ flexShrink: 0 }} aria-hidden>
                ·
              </span>
            )}
            <strong
              style={{
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={clienteSeleccionado.nombre}
            >
              {clienteSeleccionado.nombre}
            </strong>
          </p>
        )}

        {clienteSeleccionado && (
          <div
            className="form-group"
            style={{
              marginBottom: "1rem",
              border: "1px solid var(--card-border)",
              borderRadius: "var(--radius)",
              padding: "0.6rem 0.75rem",
            }}
          >
            <p style={{ margin: "0 0 0.35rem", fontWeight: 600, fontSize: "0.875rem" }}>
              Préstamos anteriores
            </p>
            {historialClienteLoading ? (
              <p style={{ color: "var(--text-muted)", fontSize: "0.875rem", margin: 0 }}>
                Cargando...
              </p>
            ) : historialCliente.length === 0 ? (
              <p style={{ color: "var(--text-muted)", fontSize: "0.875rem", margin: 0 }}>
                Este cliente no tiene préstamos anteriores.
              </p>
            ) : (
              <ul style={{ margin: 0, paddingLeft: "1.1rem", fontSize: "0.875rem", lineHeight: 1.7 }}>
                {historialCliente.map((p) => (
                  <li key={p.id}>
                    <strong>$ {formatMoneda(p.monto)}</strong>
                    {" · "}
                    {formatInteresResumenPct(p.interes)}%
                    {" · "}
                    {p.numeroCuotas} {p.modalidad}
                    {" · "}
                    {labelEstadoPrestamo(p)}
                    {" · "}
                    {formatFechaCreacionPrestamo(p)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div
          style={{
            display: "flex",
            flexDirection: "row",
            flexWrap: "nowrap",
            gap: "1rem",
            alignItems: "flex-start",
            marginBottom: "1rem",
          }}
        >
          <div className="form-group" style={{ flex: "1 1 0", minWidth: 0, marginBottom: 0 }}>
            <label>Número de cuotas</label>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={CUOTAS_MAX}
              value={numeroCuotas}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, "");
                if (v === "" || /^\d+$/.test(v)) setNumeroCuotas(v);
              }}
              onKeyDown={(e) => {
                const k = e.key;
                if (k === "e" || k === "E" || k === "+" || k === "-" || k === "." || k === ",") e.preventDefault();
              }}
              placeholder="Ej: 12"
              required
              aria-label="Número de cuotas"
              style={{ width: "100%" }}
            />
            <p style={{ color: "var(--text-muted)", fontSize: "0.75rem", marginTop: "0.25rem", marginBottom: 0 }}>
            </p>
          </div>
          <div className="form-group" style={{ flex: "1 1 0", minWidth: 0, marginBottom: 0 }}>
            <label>Interés (%)</label>
            <input
              type="text"
              inputMode="decimal"
              value={interes}
              onChange={(e) => {
                const v = e.target.value.replace(",", ".");
                if (v === "" || /^\d*\.?\d*$/.test(v)) setInteres(v);
              }}
              onKeyDown={(e) => {
                const k = e.key;
                if (k === "e" || k === "E" || k === "+" || k === "-") e.preventDefault();
              }}
              placeholder="Ej: 10"
              aria-label="Interés en porcentaje"
              style={{ width: "100%" }}
            />
            <p style={{ color: "var(--text-muted)", fontSize: "0.75rem", marginTop: "0.25rem", marginBottom: 0 }}>
            </p>
          </div>
        </div>
        <div className="form-group" style={{ marginBottom: "1rem" }}>
          <label htmlFor="prestamo-trab-dias-cobro">Días de cobro</label>
          <select
            id="prestamo-trab-dias-cobro"
            value={diasCobroModo}
            onChange={(e) => {
              const modo = e.target.value as DiasCobroModo;
              setDiasCobroModo(modo);
              setFechaFinalTouched(false);
            }}
            aria-label="Días de cobro"
            style={{ width: "100%", maxWidth: "20rem" }}
          >
            {DIAS_COBRO_MODO_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <p style={{ margin: "0.25rem 0 0", fontSize: "0.75rem", color: "var(--text-muted)" }}>
            {DIAS_COBRO_MODO_OPTIONS.find((o) => o.value === diasCobroModo)?.hint}
          </p>
        </div>
        <div className="form-group" style={{ marginBottom: "1rem" }}>
          <label htmlFor="prestamo-trab-fecha-final">Fecha final del préstamo</label>
          <input
            id="prestamo-trab-fecha-final"
            type="date"
            value={fechaFinal}
            onChange={(e) => {
              setFechaFinalTouched(true);
              setFechaFinal(e.target.value);
            }}
            required
            aria-label="Fecha final del préstamo"
            style={{ width: "100%", maxWidth: "16rem" }}
          />
          <p style={{ margin: "0.25rem 0 0", fontSize: "0.75rem", color: "var(--text-muted)" }}>
            Se sugiere según cuotas, frecuencia y días de cobro. Puedes ajustarla.
          </p>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            flexWrap: "nowrap",
            gap: "1rem",
            alignItems: "flex-start",
            marginBottom: "1rem",
          }}
        >
          <div className="form-group" style={{ flex: "1 1 0", minWidth: 0, marginBottom: 0 }}>
            <label>Cantidad a prestar</label>
            <input
              type="text"
              inputMode="decimal"
              value={monto ? formatMontoDecimalCOPDisplay(monto) : ""}
              onChange={(e) => setMonto(sanitizeMontoDecimalCOP(e.target.value))}
              required
              placeholder="0,00"
              style={{ width: "100%" }}
            />
            <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
              Base disponible: <strong>$ {formatMoneda(cajaEmpleado)}</strong>
            </p>
          </div>
          <div className="form-group" style={{ flex: "1 1 0", minWidth: 0, marginBottom: 0 }}>
            <label>Cuota</label>
            <input
              type="text"
              readOnly
              value={
                (() => {
                  const montoNum = interiorDecimalCOPToNumber(monto);
                  const nCuotas = parseInt(numeroCuotas, 10);
                  const iVal = parseInteresPct(interes);
                  if (isNaN(montoNum) || montoNum <= 0 || !nCuotas || nCuotas < 1) return "—";
                  const total = montoNum * (1 + iVal / 100);
                  return formatMoneda(total / nCuotas);
                })()
              }
              aria-label="Cuota (calculada)"
              style={{ width: "100%", backgroundColor: "var(--bg)", cursor: "default" }}
            />
            <p style={{ color: "var(--text-muted)", fontSize: "0.75rem", marginTop: "0.25rem", marginBottom: 0 }}>
            </p>
          </div>
        </div>

        {totalAPagar > 0 && (
          <div
            className="form-group"
            style={{
              padding: "1rem",
              backgroundColor: "var(--bg)",
              borderRadius: "var(--radius)",
              border: "1px solid var(--border)",
            }}
          >
            <h4 style={{ marginTop: 0, marginBottom: "0.75rem", fontSize: "0.95rem" }}>Resumen del préstamo</h4>
            <ul style={{ margin: 0, paddingLeft: "1.25rem", fontSize: "0.875rem", lineHeight: 1.6 }}>
              <li>Monto a prestar: <strong>{formatMoneda(montoNum)}</strong></li>
              <li>Interés: <strong>{formatInteresResumenPct(iVal)}%</strong></li>
              <li>Total a pagar: <strong>{formatMoneda(totalAPagar)}</strong></li>
              <li>Número de cuotas: <strong>{nCuotasVal}</strong> ({modalidad})</li>
              {fechaFinal ? (
                <li>Fecha final: <strong>{formatFechaFinalDisplay(fechaFinal)}</strong></li>
              ) : null}
              <li>Días de cobro: <strong>{labelDiasCobroModo(diasCobroModo)}</strong></li>
              <li>Cuota por pago: <strong>{formatMoneda(cuotaPorPago)}</strong></li>
            </ul>
          </div>
        )}

        {(error || listaError) && (
          <p className="error-msg">{error ?? listaError}</p>
        )}
        <div
          className="prestamo-nuevo-actions"
          style={{
            display: "flex",
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "1rem",
            justifyContent: "flex-start",
            width: "100%",
          }}
        >
          <button
            type="submit"
            className="btn btn-primary"
            disabled={creating || showModalPrestamo}
            style={{ flexShrink: 0 }}
          >
            {requiereAprobacionAdmin ? "Solicitar aprobación" : "Crear préstamo"}
          </button>
        </div>
      </form>
      )}

      {!showCreateForm && (
      <>
        <div className="card prestamo-trabajador-historial-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.75rem", marginBottom: "0.75rem" }}>
          <h3 style={{ margin: 0 }}>Historial de préstamos</h3>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setShowCreateForm(true)}
            disabled={!!solicitudPendiente}
            title={solicitudPendiente ? "Tienes una solicitud pendiente" : "Crear nuevo préstamo"}
            aria-label="Solicitar nuevo préstamo"
            style={{ padding: "0.4rem 0.65rem", minWidth: "auto", lineHeight: 1, flexShrink: 0 }}
          >
            +
          </button>
        </div>
        {loading ? (
          <p>Cargando...</p>
        ) : prestamos.length === 0 &&
          prestamosPagados.length === 0 &&
          !loadingPagados &&
          filtroEstado === "activos" ? (
          <p style={{ color: "var(--text-muted)" }}>No hay préstamos activos.</p>
        ) : (
          <>
            <div className="ruta-dia-search-toolbar" style={{ marginBottom: "0.85rem" }}>
              <div className="ruta-dia-search-field">
                <span className="ruta-dia-search-icon" aria-hidden>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="8" />
                    <path d="m21 21-4.3-4.3" />
                  </svg>
                </span>
                <input
                  id="trabajador-prestamos-buscador"
                  className="ruta-dia-search-input"
                  type="search"
                  value={busquedaNombre}
                  onChange={(e) => setBusquedaNombre(e.target.value)}
                  placeholder="Buscar por nombre, código o cédula..."
                  aria-label="Buscar préstamos por nombre de cliente"
                  autoComplete="off"
                />
                {busquedaTrim ? (
                  <button
                    type="button"
                    className="ruta-dia-search-clear"
                    onClick={() => setBusquedaNombre("")}
                    aria-label="Limpiar búsqueda"
                  >
                    ×
                  </button>
                ) : null}
              </div>
              {busquedaTrim ? (
                <p className="ruta-dia-search-hint">
                  {prestamosFiltrados.length} préstamo
                  {prestamosFiltrados.length !== 1 ? "s" : ""} encontrado
                  {prestamosFiltrados.length !== 1 ? "s" : ""}
                </p>
              ) : null}
            </div>
            <div className="prestamo-trabajador-historial-filtros" role="tablist" aria-label="Filtrar préstamos">
              {(
                [
                  { value: "hoy", label: "Hoy" },
                  { value: "activos", label: "Activos" },
                  { value: "morosos", label: "Morosos" },
                  { value: "noActivos", label: "Historial" },
                ] as const
              ).map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={filtroEstado === value}
                  onClick={() => setFiltroEstado(value)}
                  style={{
                    padding: "0.35rem 0.65rem",
                    fontSize: "0.8125rem",
                    border: "1px solid var(--card-border)",
                    borderRadius: "var(--radius)",
                    background: filtroEstado === value ? "var(--link)" : "var(--card-bg)",
                    color: filtroEstado === value ? "#fff" : "var(--text)",
                    cursor: "pointer",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="table-wrap table-historial-wrap prestamo-historial-scroll">
              <table className="table-historial prestamo-historial-simple">
                <thead>
                  <tr>
                    <th>Código</th>
                    <th>Cliente</th>
                    <th>Fecha</th>
                    <th className="col-num" title="Saldo pendiente / total del crédito (con interés)">
                      Debe/Monto
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {prestamosHistorialOrdenados.map((p) => {
                    const cl = clientePorId[p.clienteId];
                    const num = cl ? clienteNumFromCodigo(cl.codigo) : null;
                    const codigoDisplay = num ? `#${num}` : "—";
                    const nombre = cl?.nombre ?? p.clienteId;
                    return (
                      <tr key={p.id}>
                        <td>{codigoDisplay}</td>
                        <td className="prestamo-histo-simple-nombre">{nombre}</td>
                        <td className="prestamo-histo-col-fecha" title="Fecha de creación">
                          {formatFechaCreacionPrestamo(p)}
                        </td>
                        <td className="col-num prestamo-histo-col-debe-total">
                          {formatDebeSlashTotalCredito(p.saldoPendiente, p)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          {loadingPagados && filtroEstado === "noActivos" && prestamosHistorialOrdenados.length === 0 ? (
            <p style={{ color: "var(--text-muted)", fontSize: "0.875rem", marginTop: "0.5rem" }}>
              Cargando préstamos no activos...
            </p>
          ) : null}
          {prestamosFiltrados.length === 0 && !loadingPagados ? (
            <p style={{ color: "var(--text-muted)", fontSize: "0.875rem", marginTop: "0.5rem" }}>
              {busquedaTrim
                ? `No hay préstamos que coincidan con «${busquedaTrim}».`
                : filtroEstado === "hoy"
                  ? "No hay préstamos creados hoy."
                  : filtroEstado === "activos"
                    ? "No hay préstamos activos."
                    : filtroEstado === "morosos"
                      ? "No hay préstamos activos pendientes de clientes morosos."
                      : "No hay préstamos no activos."}
            </p>
          ) : null}
          {filtroEstado === "noActivos" && hayMasPagados ? (
            <div style={{ marginTop: "0.75rem", textAlign: "center" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void cargarMasPagados()}
                disabled={loadingPagados}
              >
                {loadingPagados ? "Cargando..." : "Ver más"}
              </button>
            </div>
          ) : null}
          </>
        )}
        </div>
      </>
      )}

      {showModalPrestamo && (
        <ModalConfirmar
          titulo={requiereAprobacionAdmin ? "Solicitar aprobación" : "Confirmar préstamo"}
          labelConfirmar={requiereAprobacionAdmin ? "Sí, solicitar" : "Sí, crear préstamo"}
          confirmando={creating}
          confirmacionMarcada={confirmarPrestamoMarcado}
          onConfirmacionMarcadaChange={setConfirmarPrestamoMarcado}
          montoEsperadoConfirmacion={montoNum}
          montoConfirmacionEscrito={montoConfirmacionModal}
          onMontoConfirmacionEscritoChange={setMontoConfirmacionModal}
          labelMontoConfirmacion={`Escribe el monto a desembolsar a ${clienteSeleccionado?.nombre ?? "—"}`}
          labelConfirmacion={
            requiereAprobacionAdmin ? (
              <>
                Confirmo la solicitud de préstamo de <strong>$ {formatMoneda(montoNum)}</strong> para{" "}
                <strong>{clienteSeleccionado?.nombre ?? "—"}</strong>
              </>
            ) : (
              <>
                Confirmo la creación del préstamo de <strong>$ {formatMoneda(montoNum)}</strong> para{" "}
                <strong>{clienteSeleccionado?.nombre ?? "—"}</strong>
              </>
            )
          }
          onCancelar={() => {
            if (creating) return;
            setShowModalPrestamo(false);
            setConfirmarPrestamoMarcado(false);
            setMontoConfirmacionModal("");
          }}
          onConfirmar={() => { void handleEjecutarPrestamo(); }}
        >
          <p>Revisa los datos antes de registrar:</p>
          <p>
            Cliente: <strong>{clienteSeleccionado?.nombre ?? "—"}</strong>
          </p>
          <p>
            Monto: <strong>$ {formatMoneda(montoNum)}</strong>
          </p>
          <p>
            Interés: <strong>{formatInteresResumenPct(iVal)}%</strong>
          </p>
          <p>
            Cuotas: <strong>{nCuotasVal} ({modalidadLabel})</strong>
          </p>
          <p>
            Días de cobro: <strong>{labelDiasCobroModo(diasCobroModo)}</strong>
          </p>
          <p>
            Fecha final:{" "}
            <strong>{fechaFinal ? formatFechaFinalDisplay(fechaFinal) : "—"}</strong>
          </p>
          <p>
            Total a pagar: <strong>$ {formatMoneda(totalAPagar)}</strong>
          </p>
          <p>
            Cuota: <strong>$ {formatMoneda(cuotaPorPago)}</strong>
          </p>
          <p>
            Se descontará de tu base: <strong>$ {formatMoneda(montoNum)}</strong>
          </p>
          {requiereAprobacionAdmin && (
            <p style={{ color: "var(--warning, #eab308)" }}>
              Este préstamo requiere aprobación del administrador.
            </p>
          )}
        </ModalConfirmar>
      )}
    </div>
  );
}
