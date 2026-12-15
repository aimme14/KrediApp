/**
 * Suma a los datos del servidor lo que este dispositivo registró y el servidor
 * todavía no refleja. Funciones puras: no leen ni escriben la cola.
 */

import type { ClienteItem, GastoItem, PagoItem, PrestamoItem } from "@/lib/empresa-api";
import { bloqueadaPor } from "@/lib/offline/catalogo-dependencias";
import { datosConocidos } from "@/lib/offline/referencia";
import type { Operacion } from "@/lib/offline/tipos";

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const iso = (ms: number) => new Date(ms).toISOString();

/** Día calendario en Colombia (UTC−5, sin horario de verano). */
export const diaColombia = (ms: number) => iso(ms - 5 * 60 * 60 * 1000).slice(0, 10);

/**
 * Operaciones que faltan en un dato leído en `leidaEn`: las pendientes que se
 * podrán enviar y las confirmadas después de esa lectura.
 */
export function vigentes(ops: Operacion[], leidaEn: number): Operacion[] {
  return ops
    .filter((o) =>
      o.estado === "pendiente"
        ? !bloqueadaPor(o, ops)
        : o.estado === "hecha" && (o.confirmadaEn ?? 0) > leidaEn
    )
    .sort((a, b) => a.seq - b.seq);
}

function prestamoDesde(op: Operacion): PrestamoItem {
  const c = op.cuerpo;
  const { clientes, adminId } = datosConocidos();
  const cliente = clientes.find((x) => x.id === c.clienteId);
  const monto = num(c.monto);
  const total = round2(monto * (1 + num(c.interes) / 100));
  const fechaFinal = str(c.fechaFinal) || null;
  return {
    id: op.id,
    clienteId: str(c.clienteId),
    rutaId: str(c.rutaId) || cliente?.rutaId || "",
    adminId: cliente?.adminId || adminId || op.uid,
    empleadoId: str(c.empleadoId),
    monto,
    interes: num(c.interes),
    modalidad: str(c.modalidad) || "mensual",
    numeroCuotas: num(c.numeroCuotas),
    totalAPagar: total,
    saldoPendiente: total,
    estado: "activo",
    fechaInicio: str(c.fechaInicio) || iso(op.creadaEn),
    fechaFinal,
    diasCobroModo: c.diasCobroModo === "5" ? "5" : "6",
    fechaVencimiento: fechaFinal,
    creadoEn: iso(op.creadaEn),
    adelantoCuota: 0,
    ultimoPagoFecha: null,
    intentosFallidos: 0,
    moroso: false,
  };
}

function aplicarPago(p: PrestamoItem, op: Operacion): PrestamoItem {
  const monto = Math.min(num(op.cuerpo.monto), p.saldoPendiente);
  const fecha = iso(op.creadaEn);
  const ultimoPagoFecha = p.ultimoPagoFecha && p.ultimoPagoFecha > fecha ? p.ultimoPagoFecha : fecha;
  let saldo = round2(p.saldoPendiente - monto);
  let adelanto = 0;
  if (op.estado === "hecha" && typeof op.respuesta?.saldoPendiente === "number") {
    // El dato puede incluir ya este cobro: manda el saldo que confirmó el servidor.
    if (p.saldoPendiente <= op.respuesta.saldoPendiente) return p;
    saldo = op.respuesta.saldoPendiente;
    adelanto = num(op.respuesta.adelantoCuota);
  } else {
    const cuota = p.numeroCuotas > 0 ? p.totalAPagar / p.numeroCuotas : 0;
    const disponible = monto + (p.adelantoCuota ?? 0);
    adelanto = cuota > 0 && saldo > 0 ? round2(disponible - Math.floor(disponible / cuota) * cuota) : 0;
  }
  return {
    ...p,
    saldoPendiente: saldo,
    adelantoCuota: adelanto,
    ultimoPagoFecha,
    intentosFallidos: 0,
    ...(saldo <= 0
      ? { estado: "pagado", fechaCierre: fecha, cerradoPor: "cobro" as const }
      : {}),
  };
}

export function aplicarAPrestamos(lista: PrestamoItem[], ops: Operacion[]): PrestamoItem[] {
  if (ops.length === 0) return lista;
  let out = lista;
  const cambiar = (id: string | undefined, fn: (p: PrestamoItem) => PrestamoItem) => {
    if (id) out = out.map((p) => (p.id === id ? fn(p) : p));
  };
  for (const op of ops) {
    const pid = op.contexto.prestamoId;
    switch (op.tipo) {
      case "pago":
        cambiar(pid, (p) => aplicarPago(p, op));
        break;
      case "no_pago":
        if (op.estado === "pendiente") {
          cambiar(pid, (p) => ({ ...p, intentosFallidos: (p.intentosFallidos ?? 0) + 1 }));
        }
        break;
      case "perdida":
        cambiar(pid, (p) => ({
          ...p,
          saldoPendiente: 0,
          estado: "castigado",
          cobradoAcumulado: round2(p.totalAPagar - p.saldoPendiente),
          fechaCierre: iso(op.creadaEn),
          cerradoPor: "castigo",
        }));
        break;
      case "anular_pago": {
        const confirmado = op.respuesta?.nuevoSaldoPendiente;
        cambiar(pid, (p) => {
          const saldo =
            op.estado === "hecha"
              ? typeof confirmado === "number"
                ? confirmado
                : p.saldoPendiente
              : Math.min(p.totalAPagar, round2(p.saldoPendiente + num(op.cuerpo.monto)));
          return {
            ...p,
            saldoPendiente: saldo,
            ...(saldo > 0 ? { estado: "activo", fechaCierre: null, cerradoPor: null } : {}),
          };
        });
        break;
      }
      case "crear_prestamo":
        if (!out.some((p) => p.id === op.id)) out = [prestamoDesde(op), ...out];
        break;
      case "eliminar_prestamo":
        out = out.filter((p) => p.id !== op.objetivoId);
        break;
    }
  }
  return out;
}

export function aplicarAClientes(lista: ClienteItem[], ops: Operacion[]): ClienteItem[] {
  if (ops.length === 0) return lista;
  const { adminId, rutaId, esTrabajador } = datosConocidos();
  let out = lista;
  const cambiar = (id: string | null | undefined, parcial: Partial<ClienteItem>) => {
    if (id) out = out.map((c) => (c.id === id ? { ...c, ...parcial } : c));
  };
  for (const op of ops) {
    const c = op.cuerpo;
    const datos = {
      nombre: str(c.nombre).trim(),
      ubicacion: str(c.ubicacion).trim(),
      direccion: str(c.direccion).trim(),
      telefono: str(c.telefono).trim(),
      cedula: str(c.cedula).trim(),
    };
    switch (op.tipo) {
      case "crear_cliente":
        if (!out.some((x) => x.id === op.id)) {
          out = [
            {
              id: op.id,
              ...datos,
              rutaId: str(c.rutaId) || rutaId,
              adminId: esTrabajador ? adminId : op.uid,
              prestamo_activo: false,
              moroso: false,
              fechaCreacion: iso(op.creadaEn),
              creadoPorUid: op.uid,
              creadoPorRol: esTrabajador ? "empleado" : "admin",
            },
            ...out,
          ];
        }
        break;
      case "editar_cliente":
        cambiar(op.objetivoId, datos);
        break;
      case "moroso_cliente":
        cambiar(op.objetivoId, { moroso: c.moroso === true });
        break;
      case "eliminar_cliente":
        out = out.filter((x) => x.id !== op.objetivoId);
        break;
      case "crear_prestamo":
        cambiar(str(c.clienteId), { prestamo_activo: true });
        break;
      case "eliminar_prestamo":
      case "perdida":
        cambiar(op.contexto.clienteId, { prestamo_activo: false });
        break;
      case "pago":
        if (op.contexto.saldoAntes !== undefined && num(c.monto) >= op.contexto.saldoAntes) {
          cambiar(op.contexto.clienteId, { prestamo_activo: false });
        }
        break;
    }
  }
  return out;
}

export function gastoDesde(op: Operacion): GastoItem {
  const c = op.cuerpo;
  return {
    id: op.id,
    descripcion: str(c.descripcion),
    monto: num(c.monto),
    fecha: str(c.fecha) || iso(op.creadaEn),
    tipo: str(c.tipo) || "otro",
    creadoPor: op.uid,
    creadoPorNombre: str(c.creadoPorNombre),
    rol: op.contexto.esTrabajador ? "empleado" : c.alcance ? "admin" : "jefe",
    rutaId: str(c.rutaId),
    adminId: "",
    empleadoId: op.contexto.esTrabajador ? op.uid : "",
    evidencia: str(c.evidencia).startsWith("http") ? str(c.evidencia) : "",
    alcance: op.contexto.esTrabajador ? "empleado" : str(c.alcance) || "empresa",
  };
}

/** Antepone lo creado sin conexión que todavía no está en la lista. */
export function agregarFaltantes<T extends { id: string }>(lista: T[], nuevos: T[]): T[] {
  const ids = new Set(lista.map((x) => x.id));
  const faltan = nuevos.filter((x) => !ids.has(x.id));
  return faltan.length ? [...faltan.reverse(), ...lista] : lista;
}

export function aplicarAGastos<T extends { id: string }>(
  lista: T[],
  ops: Operacion[],
  convertir: (g: GastoItem, op: Operacion) => T
): T[] {
  return agregarFaltantes(
    lista,
    ops.filter((o) => o.tipo === "crear_gasto").map((o) => convertir(gastoDesde(o), o))
  );
}

export type DeltasCaja = {
  empresa: number;
  admin: number;
  empleado: number;
  rutas: Record<string, { cajaRuta: number; cajasEmpleados: number; capital: number }>;
};

/** Movimientos de caja que el servidor aún no ha contado. */
export function deltasCaja(ops: Operacion[]): DeltasCaja {
  const d: DeltasCaja = { empresa: 0, admin: 0, empleado: 0, rutas: {} };
  const ruta = (id: string | null | undefined, caja: number, empleados = 0, capital = 0) => {
    if (!id) return;
    const r = (d.rutas[id] ??= { cajaRuta: 0, cajasEmpleados: 0, capital: 0 });
    r.cajaRuta = round2(r.cajaRuta + caja);
    r.cajasEmpleados = round2(r.cajasEmpleados + empleados);
    r.capital = round2(r.capital + capital);
  };
  for (const op of ops) {
    const m = num(op.contexto.monto);
    const rid = op.contexto.rutaId;
    switch (op.tipo) {
      case "pago":
        if (op.contexto.esTrabajador && op.cuerpo.metodoPago !== "transferencia") {
          d.empleado += m;
          ruta(rid, 0, m);
        } else ruta(rid, m);
        break;
      case "crear_gasto":
        if (op.contexto.esTrabajador) {
          d.empleado -= m;
          ruta(rid, 0, -m, -m);
        } else if (op.cuerpo.alcance === "ruta") ruta(rid, -m, 0, -m);
        else if (op.cuerpo.alcance === "admin") d.admin -= m;
        else d.empresa -= m;
        break;
      case "crear_prestamo":
        ruta(rid, -m);
        break;
      case "eliminar_prestamo":
        ruta(rid, m);
        break;
      case "asignar_base":
        ruta(op.objetivoId, -m, m);
        break;
      case "invertir_ruta":
        d.admin -= m;
        ruta(rid, m, 0, m);
        break;
      case "invertir_admin":
        d.admin += m;
        ruta(rid, -m, 0, -m);
        break;
      case "crear_ruta":
        d.admin -= m;
        break;
      case "ingresar_base":
        d.admin += m;
        break;
      case "invertir_empresa":
        d.empresa += m;
        break;
      case "transferir_admin":
        d.empresa -= m;
        break;
    }
  }
  return { ...d, empresa: round2(d.empresa), admin: round2(d.admin), empleado: round2(d.empleado) };
}

function tipoPago(op: Operacion): PagoItem["tipo"] | null {
  return op.tipo === "pago" ||
    op.tipo === "no_pago" ||
    op.tipo === "perdida" ||
    op.tipo === "pasa_mas_tarde"
    ? op.tipo
    : null;
}

export function pagoDesde(op: Operacion): PagoItem {
  const c = op.cuerpo;
  return {
    id: op.id,
    monto: op.tipo === "pago" || op.tipo === "perdida" ? num(c.monto) : 0,
    fecha: iso(op.creadaEn),
    tipo: tipoPago(op) ?? "pago",
    metodoPago: str(c.metodoPago) || null,
    motivoNoPago: str(c.motivoNoPago) || null,
    motivoPerdida: str(c.motivoPerdida) || null,
    registradoPorUid: op.uid,
    registradoPorNombre: str(c.registradoPorNombre) || null,
  };
}

/** Cobros, «no pagó» y demás marcas registradas aquí, en orden. */
export function marcasDe(ops: Operacion[]): Operacion[] {
  return ops.filter((o) => tipoPago(o) !== null);
}

type Json = Record<string, unknown>;
const lista = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

function cobrosDelDia(c: Json, ops: Operacion[]): Json {
  const desde = str(c.fechaDesdeISO);
  const delPeriodo = ops.filter((o) => !desde || iso(o.creadaEn) >= desde);
  const { prestamos } = datosConocidos();
  const yaEsta = new Set([
    ...lista<Json>(c.cobros).map((x) => x.pagoId),
    ...lista<Json>(c.noPagos).map((x) => x.pagoId),
    ...lista<Json>(c.gastosDelDia).map((x) => x.id),
  ]);
  const cobros: Json[] = [];
  const noPagos: Json[] = [];
  const gastos: Json[] = [];
  let efectivo = 0;
  let cobrado = 0;
  let gastado = 0;
  for (const op of delPeriodo) {
    if (yaEsta.has(op.id)) continue;
    const pr = prestamos.find((p) => p.id === op.contexto.prestamoId);
    const monto = num(op.contexto.monto);
    const comun = {
      pagoId: op.id,
      prestamoId: op.contexto.prestamoId ?? "",
      clienteId: op.contexto.clienteId ?? "",
      clienteNombre: op.contexto.clienteNombre ?? "",
      fecha: iso(op.creadaEn),
      saldoPendientePrestamoActual: pr?.saldoPendiente ?? 0,
      totalAPagar: pr?.totalAPagar ?? 0,
      numeroCuotas: pr?.numeroCuotas ?? 0,
    };
    if (op.tipo === "pago") {
      const saldo = Math.max(0, round2(num(op.contexto.saldoAntes) - monto));
      const cuota = pr && pr.numeroCuotas > 0 ? pr.totalAPagar / pr.numeroCuotas : 0;
      cobros.push({
        ...comun,
        monto,
        metodoPago: str(op.cuerpo.metodoPago),
        saldoPendienteTrasPago: saldo,
        cuotasFaltantes: cuota > 0 ? Math.ceil(saldo / cuota) : 0,
        evidencia: null,
      });
      cobrado += monto;
      if (op.cuerpo.metodoPago !== "transferencia") efectivo += monto;
    } else if (op.tipo === "no_pago") {
      noPagos.push({
        ...comun,
        motivoNoPago: str(op.cuerpo.motivoNoPago),
        nota: str(op.cuerpo.nota) || null,
        cuotasPendientes: 0,
      });
    } else if (op.tipo === "crear_gasto") {
      gastos.push({
        id: op.id,
        monto,
        descripcion: str(op.cuerpo.descripcion),
        motivo: str(op.cuerpo.tipo) || "—",
        fecha: iso(op.creadaEn),
      });
      gastado += monto;
    }
  }
  return {
    ...c,
    cobros: [...cobros.reverse(), ...lista<Json>(c.cobros)],
    noPagos: [...noPagos.reverse(), ...lista<Json>(c.noPagos)],
    gastosDelDia: [...gastos.reverse(), ...lista<Json>(c.gastosDelDia)],
    totalCobrosLista: round2(num(c.totalCobrosLista) + cobrado),
    totalCobrosEfectivoDia: round2(num(c.totalCobrosEfectivoDia) + efectivo),
    totalCobrosAcreditanTuCaja: round2(num(c.totalCobrosAcreditanTuCaja) + efectivo),
    totalGastosDia: round2(num(c.totalGastosDia) + gastado),
    tuCajaDelDia: round2(num(c.tuCajaDelDia) + efectivo - gastado),
  };
}

export function conCajas<T extends Json>(rutas: T[], ops: Operacion[]): T[] {
  const d = deltasCaja(ops);
  return rutas.map((r) => {
    const x = d.rutas[str(r.id) || str(r.rutaId)];
    if (!x) return r;
    return {
      ...r,
      cajaRuta: round2(num(r.cajaRuta) + x.cajaRuta),
      ...(typeof r.cajasEmpleados === "number"
        ? { cajasEmpleados: round2(r.cajasEmpleados + x.cajasEmpleados) }
        : {}),
      ...(typeof r.capitalTotal === "number" ? { capitalTotal: round2(r.capitalTotal + x.capital) } : {}),
      ...(typeof r.capitalRuta === "number" ? { capitalRuta: round2(r.capitalRuta + x.capital) } : {}),
    };
  });
}

export function rutaDesde(op: Operacion): Json {
  const inicial = num(op.cuerpo.capitalInicial);
  return {
    id: op.id,
    nombre: str(op.cuerpo.nombre),
    ubicacion: str(op.cuerpo.ubicacion),
    base: "",
    descripcion: "",
    adminId: op.uid,
    empleadoId: "",
    fechaCreacion: iso(op.creadaEn),
    cajaRuta: inicial,
    cajasEmpleados: 0,
    inversiones: 0,
    ganancias: 0,
    gastos: 0,
    perdidas: 0,
    capitalTotal: inicial,
    empleados: [],
  };
}

const PAGOS_DE = /^\/api\/empresa\/prestamos\/([^/]+)\/pagos$/;

/** Corrige la respuesta de una lectura de la API según su dirección. */
export function aplicarALectura(
  url: string,
  cuerpo: unknown,
  operaciones: Operacion[],
  leidaEn: number
): unknown {
  if (!cuerpo || typeof cuerpo !== "object") return cuerpo;
  const ops = vigentes(operaciones, leidaEn);
  if (ops.length === 0) return cuerpo;
  const c = cuerpo as Json;
  const [path, qs = ""] = url.split("?");
  const filtro = new URLSearchParams(qs);

  switch (path) {
    case "/api/empresa/clientes": {
      const previos = new Set(lista<ClienteItem>(c.clientes).map((x) => x.id));
      const q = (filtro.get("q") ?? "").trim();
      const rutaId = filtro.get("rutaId");
      const clientes = aplicarAClientes(lista<ClienteItem>(c.clientes), ops).filter((x) => {
        if (filtro.get("moroso") === "true" && !x.moroso) return false;
        if (previos.has(x.id)) return true;
        return (!rutaId || x.rutaId === rutaId) && (!q || x.cedula === q);
      });
      return { ...c, clientes };
    }
    case "/api/empresa/prestamos":
      return { ...c, prestamos: aplicarAPrestamos(lista<PrestamoItem>(c.prestamos), ops) };
    case "/api/empresa/gastos":
      return { ...c, gastos: aplicarAGastos(lista<GastoItem>(c.gastos), ops, (g) => g) };
    case "/api/empresa/rutas":
    case "/api/empresa/ruta-del-dia":
      return {
        ...c,
        rutas: conCajas(
          agregarFaltantes(
            lista<{ id: string } & Json>(c.rutas),
            ops.filter((o) => o.tipo === "crear_ruta").map(rutaDesde) as ({ id: string } & Json)[]
          ),
          ops
        ),
      };
    case "/api/empresa/resumen":
      return { ...c, rutas: conCajas(lista<Json>(c.rutas), ops) };
    case "/api/jefe/capital": {
      const dCaja = deltasCaja(ops).empresa;
      const dAdmins = ops
        .filter((o) => o.tipo === "transferir_admin")
        .reduce((s, o) => s + num(o.contexto.monto), 0);
      const sumar = (campo: string, n: number) =>
        typeof c[campo] === "number" ? { [campo]: round2(num(c[campo]) + n) } : {};
      return {
        ...c,
        ...sumar("cajaEmpresa", dCaja),
        ...sumar("sumaCapitalAdmins", dAdmins),
        ...sumar("capitalAsignadoAdmins", dAdmins),
        ...sumar("capitalEmpresa", dCaja + dAdmins),
        ...sumar("capitalTotal", dCaja + dAdmins),
        ...sumar("monto", dCaja + dAdmins),
      };
    }
    case "/api/empresa/admin-caja":
      return { ...c, cajaAdmin: round2(num(c.cajaAdmin) + deltasCaja(ops).admin) };
    case "/api/empresa/empleado/cobros-del-dia":
      return cobrosDelDia(c, ops);
    case "/api/empresa/empleado/mi-solicitud-reporte": {
      const op = ops.filter((o) => o.tipo === "entregar_reporte").pop();
      if (!op || op.estado === "hecha") return c;
      const pendiente = {
        id: op.id,
        estado: "pendiente",
        empleadoUid: op.uid,
        comentarioTrabajador: str(op.cuerpo.comentario) || null,
        montoAlSolicitar: num(op.contexto.monto),
        creadaEn: iso(op.creadaEn),
      };
      return { ...c, pendiente, masReciente: pendiente };
    }
    case "/api/empresa/solicitudes-prestamo": {
      if (Array.isArray(c.solicitudes)) {
        const resueltas = new Set(
          ops
            .filter((o) => o.tipo === "aprobar_solicitud" || o.tipo === "rechazar_solicitud")
            .map((o) => o.objetivoId)
        );
        return { ...c, solicitudes: lista<Json>(c.solicitudes).filter((s) => !resueltas.has(str(s.id))) };
      }
      return c;
    }
  }
  const pagosDe = PAGOS_DE.exec(path);
  if (pagosDe) {
    const id = decodeURIComponent(pagosDe[1]);
    const nuevos = marcasDe(ops).filter((o) => o.contexto.prestamoId === id).map(pagoDesde);
    const anulados = new Set(ops.filter((o) => o.tipo === "anular_pago").map((o) => o.objetivoId));
    const pagos = agregarFaltantes(lista<PagoItem>(c.pagos), nuevos).map((p) =>
      anulados.has(p.id) ? { ...p, estado: "anulado" } : p
    );
    return { ...c, pagos };
  }
  return cuerpo;
}
