"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  escucharConfirmadas,
  estadoServidor,
  leerEstado,
  suscribir,
  type EstadoCola,
} from "@/lib/offline/cola";
import { deltasCaja, vigentes, type DeltasCaja } from "@/lib/offline/overlay";
import { escucharGuardadoOffline } from "@/lib/offline/red";
import type { Operacion } from "@/lib/offline/tipos";

export function useCola(): EstadoCola {
  return useSyncExternalStore(suscribir, leerEstado, estadoServidor);
}

/** Margen para que los datos en vivo alcancen lo que el servidor ya confirmó. */
const GRACIA_MS = 60_000;

/**
 * Operaciones a sumar sobre listas en vivo de Firestore: las pendientes y las
 * confirmadas hace poco. Sin red, «hace poco» cuenta desde que se perdió.
 */
export function useOperacionesEnVivo(): Operacion[] {
  const { operaciones } = useCola();
  const [corte, setCorte] = useState(0);

  useEffect(() => {
    let reloj: ReturnType<typeof setTimeout> | undefined;
    const recalcular = () => {
      if (reloj) clearTimeout(reloj);
      const ahora = Date.now();
      setCorte(ahora - GRACIA_MS);
      if (!navigator.onLine) return;
      const ultima = operaciones.reduce((m, o) => Math.max(m, o.confirmadaEn ?? 0), 0);
      const falta = ultima + GRACIA_MS - ahora;
      if (falta > 0) reloj = setTimeout(recalcular, falta + 50);
    };
    recalcular();
    window.addEventListener("online", recalcular);
    window.addEventListener("offline", recalcular);
    return () => {
      if (reloj) clearTimeout(reloj);
      window.removeEventListener("online", recalcular);
      window.removeEventListener("offline", recalcular);
    };
  }, [operaciones]);

  return useMemo(() => vigentes(operaciones, corte), [operaciones, corte]);
}

/** Dinero registrado aquí que el servidor aún no ha contado. */
export function useDeltasCaja(): DeltasCaja {
  const { operaciones } = useCola();
  return useMemo(() => deltasCaja(vigentes(operaciones, Infinity)), [operaciones]);
}

/** Vuelve a pedir datos cuando algo se guarda sin conexión o el servidor lo confirma. */
export function useAlCambiarCola(recargar: () => unknown): void {
  const ref = useRef(recargar);
  useEffect(() => {
    ref.current = recargar;
  });
  useEffect(() => {
    let reloj: ReturnType<typeof setTimeout> | undefined;
    const pronto = () => {
      if (reloj) clearTimeout(reloj);
      reloj = setTimeout(() => void ref.current(), 400);
    };
    const bajas = [escucharConfirmadas(pronto), escucharGuardadoOffline(pronto)];
    return () => {
      if (reloj) clearTimeout(reloj);
      bajas.forEach((baja) => baja());
    };
  }, []);
}
