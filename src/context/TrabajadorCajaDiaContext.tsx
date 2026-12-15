"use client";

import { obtenerToken } from "@/lib/offline/token";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  doc,
  onSnapshot,
  collection,
  query,
  where,
  collectionGroup,
  Timestamp,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/context/AuthContext";
import { fechaDiaColombiaHoy } from "@/lib/colombia-day-bounds";
import {
  EMPRESAS_COLLECTION,
  USUARIOS_SUBCOLLECTION,
  GASTOS_EMPLEADO_SUBCOLLECTION,
  PRESTAMOS_SUBCOLLECTION,
} from "@/lib/empresas-db";
import {
  getCobrosDelDiaEmpleado,
  type CobrosDelDiaEmpleadoResponse,
} from "@/lib/empresa-api";
import { useDeferredMount } from "@/hooks/useDeferredMount";
import { useAlCambiarCola, useCola } from "@/lib/offline/usar";
import { deltasCaja, vigentes } from "@/lib/offline/overlay";

export type TrabajadorCajaDiaContextValue = {
  fechaDia: string;
  data: CobrosDelDiaEmpleadoResponse | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Saldo en `usuarios/{uid}.cajaEmpleado` (efectivo acumulado; va a 0 al aprobar entrega de reporte). */
  cajaEmpleadoRT: number | null;
  /** Alias de `cajaEmpleadoRT` para la tarjeta «Tu caja actual». */
  tuCajaActual: number | null;
  totalGastosRT: number | null;
  totalPrestamosRT: number | null;
  totalCobrosEfectivoRT: number | null;
};

const TrabajadorCajaDiaContext = createContext<TrabajadorCajaDiaContextValue | null>(null);

export function TrabajadorCajaDiaProvider({ children }: { children: ReactNode }) {
  const { user, profile } = useAuth();
  const subscriptionsReady = useDeferredMount(50);
  const [fechaDia] = useState(() => fechaDiaColombiaHoy());
  const [data, setData] = useState<CobrosDelDiaEmpleadoResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [periodoStart, setPeriodoStart] = useState<Date | null>(null);
  const [periodoEnd, setPeriodoEnd] = useState<Date | null>(null);
  const [cajaServidor, setCajaEmpleadoRT] = useState<number | null>(null);
  const [cobrosServidor, setCobrosEfectivoRT] = useState<number | null>(null);
  const [gastosServidor, setGastosRT] = useState<number | null>(null);
  const [prestamosRT, setPrestamosRT] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    if (!user || profile?.role !== "trabajador") {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const token = await obtenerToken(user);
      const res = await getCobrosDelDiaEmpleado(token);
      setData(res);
      if (res.fechaDesdeISO) setPeriodoStart(new Date(res.fechaDesdeISO));
      if (res.fechaHastaISO) setPeriodoEnd(new Date(res.fechaHastaISO));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al cargar");
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [user, profile?.role]);

  useEffect(() => {
    if (!subscriptionsReady) return;
    void refresh();
  }, [refresh, subscriptionsReady]);

  useEffect(() => {
    if (!subscriptionsReady || !db || !user || profile?.role !== "trabajador") {
      setCajaEmpleadoRT(null);
      setCobrosEfectivoRT(null);
      setGastosRT(null);
      setPrestamosRT(null);
      return;
    }

    const empresaId = profile?.empresaId?.trim();
    if (!empresaId || !periodoStart) return;

    const start = periodoStart;
    const end = periodoEnd ?? new Date();
    const rutaId = profile?.rutaId?.trim();
    const startTs = Timestamp.fromDate(start);
    const endTs = Timestamp.fromDate(end);

    // 1 — caja del empleado
    const unsub1 = onSnapshot(
      doc(db, EMPRESAS_COLLECTION, empresaId, USUARIOS_SUBCOLLECTION, user.uid),
      (snap) => {
        if (!snap.exists()) return;
        const caja = snap.data()?.cajaEmpleado;
        setCajaEmpleadoRT(typeof caja === "number" ? caja : null);
      },
      (err) => console.warn("[TrabajadorCajaDia] onSnapshot cajaEmpleado:", err)
    );

    // 2 — cobros en efectivo del período
    let initialLoad = true;
    const unsub2 = onSnapshot(
      query(
        collectionGroup(db, "pagos"),
        where("empleadoId", "==", user.uid),
        where("fecha", ">=", startTs),
        where("fecha", "<=", endTs)
      ),
      (snap) => {
        let efectivo = 0;
        for (const d of snap.docs) {
          const x = d.data();
          if (x.tipo !== "pago") continue;
          if ((x.estado ?? "activo") === "anulado") continue;
          const monto = typeof x.monto === "number" ? x.monto : 0;
          if (monto <= 0) continue;
          const metodo = (x.metodoPago ?? "").toLowerCase();
          if (metodo === "efectivo" || metodo.includes("efect")) efectivo += monto;
        }
        setCobrosEfectivoRT(Math.round(efectivo * 100) / 100);
        if (!initialLoad) {
          const tieneModificaciones = snap
            .docChanges()
            .some((c) => c.type === "modified" || c.type === "removed");
          if (tieneModificaciones) void refresh();
        }
        initialLoad = false;
      },
      (err) => console.warn("[TrabajadorCajaDia] onSnapshot pagos:", err)
    );

    // 3 — gastos del período
    const unsub3 = onSnapshot(
      query(
        collection(db, EMPRESAS_COLLECTION, empresaId, GASTOS_EMPLEADO_SUBCOLLECTION),
        where("empleadoId", "==", user.uid),
        where("fecha", ">=", startTs),
        where("fecha", "<=", endTs)
      ),
      (snap) => {
        let total = 0;
        for (const d of snap.docs) {
          const m = typeof d.data().monto === "number" ? d.data().monto : 0;
          if (m > 0) total += m;
        }
        setGastosRT(Math.round(total * 100) / 100);
      },
      (err) => console.warn("[TrabajadorCajaDia] onSnapshot gastos:", err)
    );

    // 4 — préstamos desde caja empleado del período (requiere rutaId)
    const unsub4 = rutaId
      ? onSnapshot(
          query(
            collection(db, EMPRESAS_COLLECTION, empresaId, PRESTAMOS_SUBCOLLECTION),
            where("rutaId", "==", rutaId),
            where("empleadoId", "==", user.uid),
            where("desembolsoDesde", "==", "caja_empleado"),
            where("creadoEn", ">=", startTs),
            where("creadoEn", "<=", endTs)
          ),
          (snap) => {
            let total = 0;
            for (const d of snap.docs) {
              const m = d.data().monto;
              if (typeof m === "number" && m > 0) total += m;
            }
            setPrestamosRT(Math.round(total * 100) / 100);
          },
          (err) => console.warn("[TrabajadorCajaDia] onSnapshot prestamos:", err)
        )
      : null;

    return () => {
      unsub1();
      unsub2();
      unsub3();
      if (unsub4) unsub4();
    };
  }, [
    user?.uid,
    profile?.role,
    profile?.empresaId,
    profile?.rutaId,
    periodoStart,
    periodoEnd,
    refresh,
    subscriptionsReady,
  ]);

  useAlCambiarCola(refresh);

  const { operaciones } = useCola();
  const local = useMemo(() => {
    const ops = vigentes(operaciones, Infinity);
    const total = (tipo: "pago" | "crear_gasto") =>
      Math.abs(deltasCaja(ops.filter((o) => o.tipo === tipo)).empleado);
    return { caja: deltasCaja(ops).empleado, cobros: total("pago"), gastos: total("crear_gasto") };
  }, [operaciones]);
  const sumar = (valor: number | null, delta: number) =>
    valor === null ? null : Math.round((valor + delta) * 100) / 100;
  const cajaEmpleadoRT = sumar(cajaServidor, local.caja);
  const cobrosEfectivoRT = sumar(cobrosServidor, local.cobros);
  const gastosRT = sumar(gastosServidor, local.gastos);

  const value = useMemo(
    (): TrabajadorCajaDiaContextValue => ({
      fechaDia,
      data,
      loading,
      error,
      refresh,
      cajaEmpleadoRT,
      tuCajaActual: cajaEmpleadoRT,
      totalGastosRT: gastosRT,
      totalPrestamosRT: prestamosRT,
      totalCobrosEfectivoRT: cobrosEfectivoRT,
    }),
    [
      fechaDia,
      data,
      loading,
      error,
      refresh,
      cajaEmpleadoRT,
      gastosRT,
      prestamosRT,
      cobrosEfectivoRT,
    ]
  );

  return (
    <TrabajadorCajaDiaContext.Provider value={value}>
      {children}
    </TrabajadorCajaDiaContext.Provider>
  );
}

export function useTrabajadorCajaDia(): TrabajadorCajaDiaContextValue {
  const ctx = useContext(TrabajadorCajaDiaContext);
  if (!ctx) {
    throw new Error("useTrabajadorCajaDia debe usarse dentro de TrabajadorCajaDiaProvider");
  }
  return ctx;
}
