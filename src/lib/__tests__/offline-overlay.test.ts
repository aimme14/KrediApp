import type { PrestamoItem } from "@/lib/empresa-api";
import { clasificar, describir, respuestaOptimista } from "@/lib/offline/catalogo";
import {
  aplicarAClientes,
  aplicarALectura,
  aplicarAPrestamos,
  deltasCaja,
  vigentes,
} from "@/lib/offline/overlay";
import { olvidarDatos, recordarDatos } from "@/lib/offline/referencia";
import type { Cuerpo, Operacion } from "@/lib/offline/tipos";

const prestamo = (extra: Partial<PrestamoItem> = {}): PrestamoItem =>
  ({
    id: "p1",
    clienteId: "c1",
    rutaId: "r1",
    adminId: "adm",
    empleadoId: "",
    monto: 100,
    interes: 20,
    modalidad: "diario",
    numeroCuotas: 12,
    totalAPagar: 120,
    saldoPendiente: 120,
    estado: "activo",
    fechaInicio: null,
    fechaFinal: null,
    diasCobroModo: "6",
    fechaVencimiento: null,
    creadoEn: null,
    adelantoCuota: 0,
    ultimoPagoFecha: null,
    ...extra,
  }) as PrestamoItem;

let seq = 0;
function op(metodo: string, url: string, cuerpo: Cuerpo, extra: Partial<Operacion> = {}): Operacion {
  const clas = clasificar(metodo, url, cuerpo)!;
  const d = describir(clas, cuerpo);
  seq += 1;
  return {
    id: `op${seq}`,
    seq,
    uid: "u",
    tipo: clas.tipo,
    metodo,
    url,
    cuerpo,
    objetivoId: clas.pagoId ?? clas.objetivoId,
    ...d,
    creadaEn: 10_000,
    estado: "pendiente",
    intentos: 0,
    fallosServidor: 0,
    ...extra,
  };
}
const pago = (monto: number, extra: Partial<Operacion> = {}) =>
  op("POST", "/api/empresa/prestamos/p1/pagos", { monto, metodoPago: "efectivo" }, extra);

beforeEach(() => {
  recordarDatos({
    prestamos: [prestamo()],
    clientes: [{ id: "c1", nombre: "Marta", rutaId: "r1", adminId: "adm", prestamo_activo: true } as never],
    rutas: [{ id: "r1", nombre: "Norte" }],
    esTrabajador: true,
    rutaId: "r1",
  });
});
afterEach(olvidarDatos);

test("describe el cobro y responde con el saldo calculado", () => {
  const o = pago(30);
  expect(o.titulo).toBe("Cobro a Marta");
  expect(respuestaOptimista(o)).toMatchObject({ pagoId: o.id, saldoPendiente: 90, estado: "activo" });
});

test("dos cobros sin conexión se descuentan ambos; el último cierra", () => {
  const [p] = aplicarAPrestamos([prestamo()], [pago(30), pago(90)]);
  expect(p).toMatchObject({ saldoPendiente: 0, estado: "pagado" });
});

test("un cobro ya reflejado por el servidor no se descuenta dos veces", () => {
  const hecha = pago(30, { estado: "hecha", confirmadaEn: 20_000, respuesta: { saldoPendiente: 90 } });
  expect(aplicarAPrestamos([prestamo({ saldoPendiente: 90 })], [hecha])[0].saldoPendiente).toBe(90);
  expect(aplicarAPrestamos([prestamo()], [hecha])[0].saldoPendiente).toBe(90);
});

test("lo confirmado antes de la lectura o en revisión no se aplica", () => {
  const vieja = pago(1, { estado: "hecha", confirmadaEn: 5 });
  const rechazada = pago(1, { estado: "revisar" });
  expect(vigentes([vieja, rechazada], 10)).toEqual([]);
});

test("cliente y préstamo nuevos aparecen enseguida y se puede cobrar encima", () => {
  const cli = op("POST", "/api/empresa/clientes", { nombre: "Luis", rutaId: "r1" });
  const pre = op("POST", "/api/empresa/prestamos", {
    clienteId: cli.id, rutaId: "r1", monto: 200, interes: 10, modalidad: "diario", numeroCuotas: 10,
  });
  const clientes = aplicarAClientes([], [cli, pre]);
  expect(clientes).toMatchObject([{ id: cli.id, nombre: "Luis", prestamo_activo: true }]);
  const prestamos = aplicarAPrestamos([], [cli, pre]);
  expect(prestamos).toMatchObject([{ id: pre.id, totalAPagar: 220, saldoPendiente: 220 }]);
  recordarDatos({ prestamos });
  const cobro = op("POST", `/api/empresa/prestamos/${pre.id}/pagos`, { monto: 20 });
  expect(aplicarAPrestamos([], [cli, pre, cobro])[0].saldoPendiente).toBe(200);
});

test("caja: efectivo suma al trabajador, transferencia no, gasto resta", () => {
  const transferencia = op("POST", "/api/empresa/prestamos/p1/pagos", { monto: 50, metodoPago: "transferencia" });
  const gasto = op("POST", "/api/empresa/gastos", { monto: 10, descripcion: "gasolina" });
  expect(deltasCaja([pago(30), transferencia, gasto]).empleado).toBe(20);
});

test("lista de pagos guardada: incluye el cobro local y marca el anulado", () => {
  const nuevo = pago(30);
  const anular = op("POST", "/api/empresa/prestamos/p1/pagos/viejo/anular", { motivo: "x" }, {});
  anular.contexto.prestamoId = "p1";
  const r = aplicarALectura("/api/empresa/prestamos/p1/pagos", { pagos: [{ id: "viejo", monto: 5 }] }, [nuevo, anular], 0);
  expect(r).toMatchObject({ pagos: [{ id: nuevo.id, monto: 30 }, { id: "viejo", estado: "anulado" }] });
});

test("cobros del día guardados suman lo registrado sin conexión", () => {
  const r = aplicarALectura(
    "/api/empresa/empleado/cobros-del-dia",
    { cobros: [], noPagos: [], gastosDelDia: [], tuCajaDelDia: 100, totalCobrosLista: 0 },
    [pago(30)],
    0
  );
  expect(r).toMatchObject({ tuCajaDelDia: 130, totalCobrosLista: 30, cobros: [{ clienteNombre: "Marta" }] });
});

test("todas las escrituras de dinero y clientes se pueden guardar; lo demás no", () => {
  expect(clasificar("POST", "/api/empresa/crear-empleado", {})).toBeNull();
  for (const [m, u] of [
    ["POST", "/api/empresa/clientes"],
    ["POST", "/api/empresa/prestamos"],
    ["POST", "/api/empresa/solicitudes-prestamo"],
    ["POST", "/api/empresa/gastos"],
    ["POST", "/api/empresa/rutas"],
    ["PATCH", "/api/empresa/clientes/x"],
    ["DELETE", "/api/empresa/prestamos/x"],
    ["POST", "/api/jefe/invertir"],
  ]) expect(clasificar(m, u, {})).not.toBeNull();
});
