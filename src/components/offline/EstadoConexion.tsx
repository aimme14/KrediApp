"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useOnline } from "@/hooks/useOnline";
import { bloqueadaPor } from "@/lib/offline/catalogo-dependencias";
import {
  descartar,
  escucharConfirmadas,
  reintentar,
  sePuedeDescartar,
  sincronizar,
} from "@/lib/offline/cola";
import { copiaEnUso, escucharGuardadoOffline } from "@/lib/offline/red";
import { MSG_GUARDADO_OFFLINE, type Operacion } from "@/lib/offline/tipos";
import { useCola } from "@/lib/offline/usar";

const AVISO_MS = 5_000;
const ENVIADAS_VISIBLES = 15;

function plural(n: number, uno: string, varios: string): string {
  return `${n} ${n === 1 ? uno : varios}`;
}

function hora(ms: number): string {
  return new Date(ms).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" });
}

/** El trabajador no sabe, hasta enviar, si su préstamo quedó creado o pide permiso. */
function resultado(op: Operacion): string | null {
  if (op.tipo !== "solicitar_prestamo") return null;
  return op.respuesta?.tipo === "prestamo_creado"
    ? "Préstamo creado."
    : "Espera la aprobación del administrador. No entregues el dinero todavía.";
}

export function EstadoConexion() {
  const online = useOnline();
  const copia = useSyncExternalStore(copiaEnUso.suscribir, copiaEnUso.leer, () => false);
  const { operaciones, sincronizando, sesionVencida } = useCola();
  const [abierto, setAbierto] = useState(false);
  const [aviso, setAviso] = useState<string | null>(null);

  const pendientes = operaciones.filter((o) => o.estado === "pendiente");
  const revisar = operaciones.filter((o) => o.estado === "revisar");

  useEffect(() => {
    let reloj: ReturnType<typeof setTimeout> | undefined;
    let enviadas = 0;
    const mostrar = (texto: string) => {
      setAviso(texto);
      if (reloj) clearTimeout(reloj);
      reloj = setTimeout(() => {
        setAviso(null);
        enviadas = 0;
      }, AVISO_MS);
    };
    const bajas = [
      escucharGuardadoOffline(() => {
        enviadas = 0;
        mostrar(MSG_GUARDADO_OFFLINE);
      }),
      escucharConfirmadas((ops) => {
        enviadas += ops.length;
        const prestamo = ops.map(resultado).find(Boolean);
        mostrar(
          prestamo
            ? `${ops[0].titulo}: ${prestamo}`
            : plural(enviadas, "movimiento enviado.", "movimientos enviados.")
        );
      }),
    ];
    return () => {
      if (reloj) clearTimeout(reloj);
      bajas.forEach((b) => b());
    };
  }, []);

  let texto: string | null = null;
  if (sesionVencida && pendientes.length > 0) {
    texto = `Tu sesión venció. Vuelve a entrar para enviar ${plural(pendientes.length, "movimiento", "movimientos")}.`;
  } else if (!online) {
    texto =
      pendientes.length > 0
        ? `Sin conexión. ${plural(pendientes.length, "movimiento guardado", "movimientos guardados")} por enviar.`
        : "Sin conexión. Puedes seguir trabajando; todo se enviará al reconectar.";
  } else if (pendientes.length > 0) {
    texto = `${sincronizando ? "Enviando" : "Por enviar"}: ${plural(pendientes.length, "movimiento", "movimientos")}.`;
  } else if (copia) {
    texto = "Conexión inestable. Algunos datos son los últimos guardados.";
  }

  const hayLista = pendientes.length > 0 || revisar.length > 0;

  return (
    <>
      {(texto || revisar.length > 0) && (
        <div
          className={`estado-conexion no-print${revisar.length > 0 ? " estado-conexion--revisar" : ""}`}
          role="status"
          aria-live="polite"
        >
          <span>
            {texto}
            {revisar.length > 0 && (
              <strong>
                {texto ? " " : ""}
                {plural(revisar.length, "movimiento", "movimientos")} por revisar.
              </strong>
            )}
          </span>
          {hayLista && (
            <button type="button" className="estado-conexion-ver" onClick={() => setAbierto(true)}>
              Ver
            </button>
          )}
        </div>
      )}
      {aviso && (
        <div className="estado-conexion-aviso no-print" role="status">
          {aviso}
        </div>
      )}
      {abierto && (
        <PanelMovimientos
          operaciones={operaciones}
          online={online}
          sincronizando={sincronizando}
          onCerrar={() => setAbierto(false)}
        />
      )}
    </>
  );
}

function PanelMovimientos({
  operaciones,
  online,
  sincronizando,
  onCerrar,
}: {
  operaciones: Operacion[];
  online: boolean;
  sincronizando: boolean;
  onCerrar: () => void;
}) {
  const cerrarRef = useRef<HTMLButtonElement>(null);
  const [ocupada, setOcupada] = useState<string | null>(null);

  useEffect(() => {
    cerrarRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCerrar();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCerrar]);

  const revisar = operaciones.filter((o) => o.estado === "revisar");
  const pendientes = operaciones.filter((o) => o.estado === "pendiente");
  const enviadas = operaciones
    .filter((o) => o.estado === "hecha")
    .sort((a, b) => (b.confirmadaEn ?? 0) - (a.confirmadaEn ?? 0))
    .slice(0, ENVIADAS_VISIBLES);

  const hacer = async (op: Operacion, accion: (id: string) => Promise<void>) => {
    setOcupada(op.id);
    try {
      await accion(op.id);
    } finally {
      setOcupada(null);
    }
  };
  const confirmarDescarte = (op: Operacion) => {
    const detalle = op.detalle ? ` (${op.detalle})` : "";
    if (
      window.confirm(
        `¿Descartar «${op.titulo}»${detalle}?\nNo quedará registrado y no se puede deshacer.`
      )
    ) {
      void hacer(op, descartar);
    }
  };

  const fila = (op: Operacion) => {
    const causa = op.estado === "pendiente" ? bloqueadaPor(op, operaciones) : null;
    const nota = causa
      ? `Espera a que se resuelva «${causa.titulo}».`
      : op.estado === "revisar"
        ? op.motivo
        : op.estado === "hecha"
          ? resultado(op)
          : null;
    return (
      <li key={op.id} className="estado-conexion-fila">
        <div>
          <strong>{op.titulo}</strong>
          {op.detalle && <span> · {op.detalle}</span>}
          <div className="estado-conexion-meta">{hora(op.creadaEn)}</div>
          {nota && <div className="estado-conexion-nota">{nota}</div>}
        </div>
        {op.estado !== "hecha" && (
          <div className="estado-conexion-acciones">
            {op.estado === "revisar" && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!online || ocupada !== null}
                onClick={() => void hacer(op, reintentar)}
              >
                Reintentar
              </button>
            )}
            {sePuedeDescartar(op) && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={ocupada !== null}
                onClick={() => confirmarDescarte(op)}
              >
                Descartar
              </button>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="estado-conexion-panel" role="dialog" aria-modal="true" aria-label="Movimientos del dispositivo">
      <button type="button" className="estado-conexion-fondo" onClick={onCerrar} aria-label="Cerrar" />
      <div className="estado-conexion-caja">
        <div className="estado-conexion-cabecera">
          <h3>Movimientos del dispositivo</h3>
          <button ref={cerrarRef} type="button" className="btn btn-secondary" onClick={onCerrar}>
            Cerrar
          </button>
        </div>
        {revisar.length > 0 && (
          <section>
            <h4>Por revisar</h4>
            <p className="estado-conexion-meta">
              No se pudieron registrar. Corrige la causa y reinténtalos, o descártalos.
            </p>
            <ul>{revisar.map(fila)}</ul>
          </section>
        )}
        {pendientes.length > 0 && (
          <section>
            <h4>Por enviar</h4>
            <ul>{pendientes.map(fila)}</ul>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!online || sincronizando}
              onClick={() => void sincronizar()}
            >
              {sincronizando ? "Enviando…" : "Enviar ahora"}
            </button>
          </section>
        )}
        {enviadas.length > 0 && (
          <section>
            <h4>Enviados</h4>
            <ul>{enviadas.map(fila)}</ul>
          </section>
        )}
      </div>
    </div>
  );
}
