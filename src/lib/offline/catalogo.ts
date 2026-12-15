/**
 * Qué escrituras se pueden guardar sin conexión y cómo se describen.
 * Lo que no está aquí necesita internet.
 */

import { datosConocidos } from "@/lib/offline/referencia";
import type { Cuerpo, Operacion, TipoOperacion } from "@/lib/offline/tipos";
import { MSG_GUARDADO_OFFLINE } from "@/lib/offline/tipos";

type Regla = {
  metodo: string;
  ruta: RegExp;
  tipo: TipoOperacion | ((cuerpo: Cuerpo) => TipoOperacion);
};

const ID = "([^/]+)";
const r = (patron: string) => new RegExp(`^${patron}$`);

const REGLAS: Regla[] = [
  {
    metodo: "POST",
    ruta: r(`/api/empresa/prestamos/${ID}/pagos`),
    tipo: (c) =>
      c.tipo === "no_pago" || c.tipo === "pasa_mas_tarde" || c.tipo === "perdida"
        ? c.tipo
        : "pago",
  },
  { metodo: "POST", ruta: r(`/api/empresa/prestamos/${ID}/pagos/${ID}/anular`), tipo: "anular_pago" },
  { metodo: "POST", ruta: r("/api/empresa/prestamos"), tipo: "crear_prestamo" },
  { metodo: "DELETE", ruta: r(`/api/empresa/prestamos/${ID}`), tipo: "eliminar_prestamo" },
  { metodo: "POST", ruta: r("/api/empresa/clientes"), tipo: "crear_cliente" },
  {
    metodo: "PATCH",
    ruta: r(`/api/empresa/clientes/${ID}`),
    tipo: (c) => (typeof c.moroso === "boolean" ? "moroso_cliente" : "editar_cliente"),
  },
  { metodo: "DELETE", ruta: r(`/api/empresa/clientes/${ID}`), tipo: "eliminar_cliente" },
  { metodo: "POST", ruta: r("/api/empresa/solicitudes-prestamo"), tipo: "solicitar_prestamo" },
  { metodo: "POST", ruta: r(`/api/empresa/solicitudes-prestamo/${ID}/aprobar`), tipo: "aprobar_solicitud" },
  { metodo: "POST", ruta: r(`/api/empresa/solicitudes-prestamo/${ID}/rechazar`), tipo: "rechazar_solicitud" },
  { metodo: "POST", ruta: r("/api/empresa/gastos"), tipo: "crear_gasto" },
  { metodo: "POST", ruta: r("/api/empresa/rutas"), tipo: "crear_ruta" },
  { metodo: "POST", ruta: r(`/api/empresa/rutas/${ID}/asignar-base-empleado`), tipo: "asignar_base" },
  { metodo: "POST", ruta: r("/api/empresa/invertir-caja-ruta"), tipo: "invertir_ruta" },
  { metodo: "POST", ruta: r("/api/empresa/invertir-caja-admin"), tipo: "invertir_admin" },
  { metodo: "POST", ruta: r("/api/admin-empresa/ingresar-base"), tipo: "ingresar_base" },
  { metodo: "POST", ruta: r("/api/jefe/invertir"), tipo: "invertir_empresa" },
  { metodo: "POST", ruta: r("/api/jefe/transferir-base-admin"), tipo: "transferir_admin" },
  { metodo: "POST", ruta: r("/api/empresa/empleado/entregar-reporte"), tipo: "entregar_reporte" },
];

export type Clasificacion = { tipo: TipoOperacion; objetivoId: string | null; pagoId?: string };

export function clasificar(metodo: string, url: string, cuerpo: Cuerpo): Clasificacion | null {
  const path = url.split("?")[0];
  for (const regla of REGLAS) {
    if (regla.metodo !== metodo) continue;
    const m = regla.ruta.exec(path);
    if (!m) continue;
    const ids = m.slice(1).map(decodeURIComponent);
    return {
      tipo: typeof regla.tipo === "function" ? regla.tipo(cuerpo) : regla.tipo,
      objetivoId: ids[0] ?? null,
      pagoId: ids[1],
    };
  }
  return null;
}

const CREACIONES: TipoOperacion[] = [
  "crear_cliente",
  "crear_prestamo",
  "crear_ruta",
  "crear_gasto",
  "solicitar_prestamo",
  "pago",
  "no_pago",
  "pasa_mas_tarde",
  "perdida",
];

function texto(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
function numero(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
export function pesos(n: number | undefined): string {
  return n === undefined ? "" : `$${Math.round(n).toLocaleString("es-CO")}`;
}

/** Título, detalle y contexto para la lista de pendientes. */
export function describir(
  clas: Clasificacion,
  cuerpo: Cuerpo
): Pick<Operacion, "titulo" | "detalle" | "contexto"> {
  const { clientes, prestamos, rutas, esTrabajador, rutaId: rutaPropia } = datosConocidos();
  const prestamo = prestamos.find((p) => p.id === clas.objetivoId);
  const clienteId =
    prestamo?.clienteId ||
    texto(cuerpo.clienteId) ||
    (clas.tipo.endsWith("_cliente") ? clas.objetivoId ?? "" : "");
  const nombre =
    clientes.find((c) => c.id === clienteId)?.nombre || texto(cuerpo.nombre) || "cliente";
  const rutaId =
    prestamo?.rutaId || texto(cuerpo.rutaId) || (clas.tipo === "asignar_base" ? clas.objetivoId ?? "" : "");
  const ruta = rutas.find((x) => x.id === rutaId)?.nombre ?? "la ruta";
  const monto = numero(cuerpo.monto);
  const contexto: Operacion["contexto"] = {
    clienteId: clienteId || undefined,
    clienteNombre: clienteId ? nombre : undefined,
    rutaId: rutaId || rutaPropia || undefined,
    saldoAntes: prestamo?.saldoPendiente,
    prestamoId: prestamo?.id,
    monto,
    esTrabajador,
  };
  const t = (titulo: string, detalle = "") => ({ titulo, detalle, contexto });

  switch (clas.tipo) {
    case "pago":
      return t(`Cobro a ${nombre}`, `${pesos(monto)} en ${texto(cuerpo.metodoPago) || "efectivo"}`);
    case "no_pago":
      return t(`No pagó ${nombre}`, texto(cuerpo.nota));
    case "pasa_mas_tarde":
      return t(`Pasar más tarde: ${nombre}`);
    case "perdida":
      return t(`Pérdida de ${nombre}`, pesos(monto));
    case "anular_pago":
      return { ...t("Anular cobro", texto(cuerpo.motivo)), contexto: { ...contexto, prestamoId: clas.objetivoId ?? undefined } };
    case "crear_cliente":
      return t(`Cliente nuevo: ${texto(cuerpo.nombre)}`);
    case "editar_cliente":
      return t(`Datos de ${texto(cuerpo.nombre) || nombre}`);
    case "moroso_cliente":
      return t(cuerpo.moroso ? `Marcar moroso a ${nombre}` : `Quitar moroso a ${nombre}`);
    case "eliminar_cliente":
      return t(`Eliminar a ${nombre}`);
    case "crear_prestamo":
      return t(`Préstamo a ${nombre}`, pesos(monto));
    case "solicitar_prestamo":
      return t(`Préstamo a ${nombre}`, `${pesos(monto)}. Puede necesitar aprobación.`);
    case "eliminar_prestamo":
      return {
        ...t(`Eliminar préstamo de ${nombre}`, pesos(prestamo?.monto)),
        contexto: { ...contexto, monto: prestamo?.monto },
      };
    case "aprobar_solicitud":
      return t("Aprobar solicitud de préstamo");
    case "rechazar_solicitud":
      return t("Rechazar solicitud de préstamo", texto(cuerpo.motivo));
    case "crear_gasto":
      return t(`Gasto: ${texto(cuerpo.descripcion)}`, pesos(monto));
    case "crear_ruta":
      return { ...t(`Ruta nueva: ${texto(cuerpo.nombre)}`, pesos(numero(cuerpo.capitalInicial))), contexto: { monto: numero(cuerpo.capitalInicial) } };
    case "asignar_base":
      return t(`Base para trabajador de ${ruta}`, pesos(monto));
    case "invertir_ruta":
      return t(`Inversión en ${ruta}`, pesos(monto));
    case "invertir_admin":
      return t(`De ${ruta} a tu base`, pesos(monto));
    case "ingresar_base":
      return t("Ingreso a tu base", pesos(monto));
    case "invertir_empresa":
      return t("Inversión en la empresa", pesos(monto));
    case "transferir_admin":
      return t("Base para administrador", pesos(monto));
    case "entregar_reporte":
      return t("Entrega de reporte", texto(cuerpo.comentario));
  }
}

/** Lo que la pantalla espera recibir, calculado con lo que sabe el dispositivo. */
export function respuestaOptimista(op: Operacion): Cuerpo {
  const base: Cuerpo = { ok: true, pendienteDeEnvio: true, mensaje: MSG_GUARDADO_OFFLINE };
  if (CREACIONES.includes(op.tipo)) base.id = op.id;
  const monto = op.contexto.monto ?? 0;
  const saldoAntes = op.contexto.saldoAntes ?? monto;
  switch (op.tipo) {
    case "pago": {
      const saldo = Math.max(0, Math.round((saldoAntes - monto) * 100) / 100);
      return {
        ...base,
        pagoId: op.id,
        saldoPendiente: saldo,
        estado: saldo <= 0 ? "pagado" : "activo",
        montoAplicado: Math.min(monto, saldoAntes),
      };
    }
    case "no_pago":
    case "pasa_mas_tarde":
      return { ...base, pagoId: op.id };
    case "perdida":
      return { ...base, saldoPendiente: 0, adelantoCuota: 0, estado: "castigado" };
    case "solicitar_prestamo":
      return {
        ...base,
        tipo: "solicitud",
        solicitudId: op.id,
        requiereAprobacionAdmin: true,
        mensaje:
          "Guardado en el dispositivo. No entregues el dinero todavía: al recuperar la conexión sabrás si el préstamo quedó creado o si el administrador debe aprobarlo.",
      };
    case "entregar_reporte":
      return { ...base, solicitudId: op.id };
    default:
      return base;
  }
}
