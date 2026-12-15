"use client";

import { useTrabajadorLista } from "@/context/TrabajadorListaContext";
import { useOnline } from "@/hooks/useOnline";

export function TrabajadorSyncBanner() {
  const { datosSyncEstado } = useTrabajadorLista();
  const online = useOnline();

  // Sin conexión avisa EstadoConexion.
  if (!online || datosSyncEstado === "synced") return null;

  return (
    <div
      className="trabajador-sync-banner"
      role="status"
      aria-live="polite"
    >
      Actualizando datos…
    </div>
  );
}
