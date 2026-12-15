"use client";

import { useEffect } from "react";
import { useAuth } from "@/context/AuthContext";
import { auth } from "@/lib/firebase";
import { isAdminPanelRole } from "@/lib/admin-panel-role";
import { hayAlmacen, obtenerAlmacen } from "@/lib/offline/almacen";
import {
  cargar,
  configurarCola,
  limpiarHechas,
  pendientes,
  sincronizar,
} from "@/lib/offline/cola";
import { fetchConAuth } from "@/lib/offline/red";
import { obtenerToken } from "@/lib/offline/token";
import { subirFotoGuardada } from "@/lib/storage";
import type { Role } from "@/types/roles";

const REVISION_MS = 30_000;
const CONSERVAR_LECTURAS_MS = 30 * 24 * 60 * 60 * 1000;
const PRECARGA_VIGENTE_MS = 4 * 60 * 60 * 1000;
const PRECARGA_ESPERA_MS = 6_000;

/** Lecturas que conviene tener guardadas aunque ese día no se haya abierto su pantalla. */
function lecturasClave(role: Role): string[] {
  if (role === "trabajador") {
    return ["/api/empresa/empleado/cobros-del-dia", "/api/empresa/clientes?moroso=true"];
  }
  if (isAdminPanelRole(role)) {
    return [
      "/api/empresa/admin-caja",
      "/api/empresa/resumen",
      "/api/empresa/rutas",
      "/api/empresa/jornada-dia",
      "/api/empresa/periodos-admin",
      "/api/empresa/clientes",
    ];
  }
  return role === "jefe" ? ["/api/jefe/capital", "/api/empresa/gastos"] : [];
}

/** Pone en marcha la cola, el envío al reconectar y la copia local de la app. */
export function OfflineRuntime() {
  const { user, profile } = useAuth();
  const uid = user?.uid ?? null;
  const role = profile?.role;

  useEffect(() => {
    if (!uid || !hayAlmacen()) return;
    configurarCola({
      uidActual: () => auth?.currentUser?.uid ?? null,
      token: async (forzar) => (auth?.currentUser ? obtenerToken(auth.currentUser, forzar) : ""),
      enviar: (url, init) => fetch(url, init),
      subirFoto: subirFotoGuardada,
      ahora: () => Date.now(),
    });
    void cargar()
      .then(limpiarHechas)
      .then(() => obtenerAlmacen().limpiarLecturas({ antesDe: Date.now() - CONSERVAR_LECTURAS_MS }))
      .catch((e) => console.warn("[offline] no se pudo leer lo guardado:", e))
      .then(sincronizar);
    // Pide al navegador que no borre lo guardado si falta espacio.
    void navigator.storage?.persist?.().catch(() => false);

    const enviar = () => {
      if (navigator.onLine && pendientes().length > 0) void sincronizar();
    };
    const alVolver = () => {
      if (document.visibilityState === "visible") enviar();
    };
    window.addEventListener("online", enviar);
    document.addEventListener("visibilitychange", alVolver);
    const reloj = window.setInterval(enviar, REVISION_MS);
    return () => {
      window.removeEventListener("online", enviar);
      document.removeEventListener("visibilitychange", alVolver);
      window.clearInterval(reloj);
    };
  }, [uid]);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    const pedir = () => {
      if (!navigator.onLine) return;
      void navigator.serviceWorker
        .register("/firebase-messaging-sw.js", { scope: "/" })
        .then(() => navigator.serviceWorker.ready)
        .then((reg) => reg.active?.postMessage({ tipo: "kredi-precargar" }))
        .catch((e) => console.warn("[offline] service worker:", e));
    };
    pedir();
    window.addEventListener("online", pedir);
    return () => window.removeEventListener("online", pedir);
  }, []);

  useEffect(() => {
    if (!user || !role || !hayAlmacen()) return;
    let cancelado = false;
    const reloj = window.setTimeout(async () => {
      for (const url of lecturasClave(role)) {
        if (cancelado || !navigator.onLine) return;
        try {
          const previa = await obtenerAlmacen().lectura(`${user.uid}|${url}`);
          if (previa && Date.now() - previa.leidaEn < PRECARGA_VIGENTE_MS) continue;
          await fetchConAuth(url, await obtenerToken(user));
        } catch {
          /* se intentará en la próxima apertura */
        }
      }
    }, PRECARGA_ESPERA_MS);
    return () => {
      cancelado = true;
      window.clearTimeout(reloj);
    };
  }, [user, role]);

  return null;
}
