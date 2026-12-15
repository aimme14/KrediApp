/**
 * Sincronización de movimientos registrados sin conexión.
 *
 * Cubre lo que hace peligroso reenviar una cola: que un reintento mueva el
 * dinero dos veces, que el cobro pierda su hora real y que un préstamo que
 * cambió mientras tanto reciba un cobro que ya no le corresponde.
 */

import { randomUUID } from "crypto";
import type { NextRequest } from "next/server";
import type { ApiUser } from "@/lib/api-auth";
import { PROCESSING_TTL_MS, crearMarcaCommit, runIdempotent, startIdempotentOperation } from "@/lib/financial-idempotency";
import {
  assertInvarianteRuta,
  CLIENTES,
  db,
  empresaRef,
  FINANCIAL_OPERATIONS,
  GASTOS_EMPLEADO,
  leerUsuario,
  limpiarEmpresa,
  nuevaEmpresaId,
  PRESTAMOS,
  seedAdmin,
  seedCliente,
  seedEmpleado,
  seedRuta,
  SOLICITUDES_PRESTAMO,
} from "./helpers";

const empresaId = nuevaEmpresaId("offline");
const adminUid = "admin-1";
const empleadoUid = "emp-1";
const rutaId = "ruta-1";
const HORA = 60 * 60 * 1000;

const trabajador: ApiUser = {
  uid: empleadoUid,
  empresaId,
  role: "empleado",
  rutaId,
  adminId: adminUid,
} as ApiUser;
let usuarioActual: ApiUser = trabajador;
let fallarSnapshot = false;

jest.mock("@/lib/api-auth", () => ({
  getApiUser: jest.fn(async () => usuarioActual),
}));
jest.mock("@/lib/firebase-admin", () => ({
  getAdminFirestore: () => require("./helpers").db,
  getAdminMessaging: () => ({ send: async () => undefined }),
}));
jest.mock("@/lib/rate-limit", () => ({ rateLimitEnabled: false, pagosLimiterUser: {} }));
jest.mock("@/lib/financial-ledger", () => {
  const real = jest.requireActual("@/lib/financial-ledger");
  return {
    ...real,
    drainLedgerOutbox: (...args: unknown[]) => {
      if (fallarSnapshot) throw new Error("fallo posterior al commit");
      return real.drainLedgerOutbox(...args);
    },
  };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const pagos = require("@/app/api/empresa/prestamos/[id]/pagos/route");
const clientes = require("@/app/api/empresa/clientes/route");
const gastos = require("@/app/api/empresa/gastos/route");
const solicitudes = require("@/app/api/empresa/solicitudes-prestamo/route");
/* eslint-enable @typescript-eslint/no-var-requires */

type Ruta = { POST: (req: NextRequest, ctx?: unknown) => Promise<Response> };

async function post(ruta: Ruta, body: Record<string, unknown>, id?: string) {
  const res = await ruta.POST(
    { json: async () => body, headers: new Headers() } as unknown as NextRequest,
    { params: Promise.resolve({ id }) }
  );
  const json = (await res.json()) as Record<string, any>;
  return { status: res.status, body: json };
}

let prestamoId = "";

async function leerPrestamo(id = prestamoId) {
  return (await empresaRef(empresaId).collection(PRESTAMOS).doc(id).get()).data()!;
}
async function leerPagos(id = prestamoId) {
  const s = await empresaRef(empresaId).collection(PRESTAMOS).doc(id).collection("pagos").get();
  return s.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);
}
/** Simula que el proceso murió antes de guardar la respuesta, y que el lock venció. */
async function envejecerLock(key: string) {
  await empresaRef(empresaId).collection(FINANCIAL_OPERATIONS).doc(key).set(
    { status: "processing", lockedAtMs: Date.now() - PROCESSING_TTL_MS - 5_000 },
    { merge: true }
  );
}

describe("Sincronización sin conexión", () => {
  beforeEach(async () => {
    usuarioActual = trabajador;
    fallarSnapshot = false;
    prestamoId = `pr-${randomUUID()}`;
    await limpiarEmpresa(empresaId);
    await seedAdmin({ empresaId, adminUid, cajaAdmin: 0 });
    await seedEmpleado({ empresaId, empleadoUid, rutaId, adminId: adminUid, cajaEmpleado: 100_000 });
    await seedRuta({
      empresaId, rutaId, adminId: adminUid,
      cajaRuta: 0, cajasEmpleados: 100_000, inversiones: 100_000,
    });
    await seedCliente({ empresaId, clienteId: "cli-1", rutaId, prestamoActivo: true });
    await empresaRef(empresaId).collection(PRESTAMOS).doc(prestamoId).set({
      clienteId: "cli-1", clienteNombre: "Cliente", rutaId, adminId: adminUid,
      monto: 100_000, totalAPagar: 120_000, saldoPendiente: 120_000,
      numeroCuotas: 12, estado: "activo", adelantoCuota: 0, intentosFallidos: 0,
      fechaInicio: "2026-01-01",
    });
  });

  afterAll(async () => {
    await limpiarEmpresa(empresaId);
  });

  const cobro = (extra: Record<string, unknown> = {}) => ({
    tipo: "pago", monto: 10_000, metodoPago: "efectivo", idempotencyKey: randomUUID(), ...extra,
  });

  it("no cobra dos veces si el proceso murió tras mover el dinero y el reintento llega tarde", async () => {
    const body = cobro({ capturadoEn: new Date(Date.now() - HORA).toISOString() });
    expect((await post(pagos, body, prestamoId)).status).toBe(200);

    const op = empresaRef(empresaId).collection(FINANCIAL_OPERATIONS).doc(body.idempotencyKey as string);
    const { response: _r, ...sinRespuesta } = (await op.get()).data()!;
    await op.set(sinRespuesta);
    await envejecerLock(body.idempotencyKey as string);

    const reintento = await post(pagos, body, prestamoId);
    expect(reintento.status).toBe(200);
    expect(reintento.body.saldoPendiente).toBe(110_000);
    expect(await leerPagos()).toHaveLength(1);
    expect((await leerPrestamo()).saldoPendiente).toBe(110_000);
    expect((await leerUsuario(empresaId, empleadoUid)).cajaEmpleado).toBe(110_000);
    await assertInvarianteRuta(empresaId, rutaId);
  });

  it("responde éxito y no repite si falla un paso posterior al cobro", async () => {
    const body = cobro();
    fallarSnapshot = true;
    const primera = await post(pagos, body, prestamoId);
    expect(primera.status).toBe(200);
    fallarSnapshot = false;
    const segunda = await post(pagos, body, prestamoId);
    expect(segunda.status).toBe(200);
    expect(await leerPagos()).toHaveLength(1);
    expect((await leerPrestamo()).saldoPendiente).toBe(110_000);
  });

  it("cinco envíos simultáneos del mismo cobro se aplican una vez", async () => {
    const body = cobro();
    await Promise.all(Array.from({ length: 5 }, () => post(pagos, body, prestamoId)));
    expect(await leerPagos()).toHaveLength(1);
    expect((await leerPrestamo()).saldoPendiente).toBe(110_000);
  });

  it("conserva la hora real del cobro", async () => {
    const capturadoEn = new Date(Date.now() - 26 * HORA);
    await post(pagos, cobro({ capturadoEn: capturadoEn.toISOString() }), prestamoId);
    const [pago] = await leerPagos();
    expect(pago.fecha.toDate().getTime()).toBe(capturadoEn.getTime());
    expect(pago).toMatchObject({ origen: "offline", fechaReubicada: false });
    expect((await leerPrestamo()).ultimoPagoFecha.toDate().getTime()).toBe(capturadoEn.getTime());
  });

  it("usa la fecha de envío y deja nota si ese día ya estaba cerrado", async () => {
    await empresaRef(empresaId).collection("reportesDia").add({
      empleadoId: empleadoUid, rutaId, adminId: adminUid,
      fecha: new Date(Date.now() - HORA), fechaHasta: new Date(Date.now() - HORA),
    });
    const antes = Date.now();
    await post(
      pagos,
      cobro({ capturadoEn: new Date(Date.now() - 5 * HORA).toISOString() }),
      prestamoId
    );
    const [pago] = await leerPagos();
    expect(pago.fecha.toDate().getTime()).toBeGreaterThanOrEqual(antes);
    expect(pago.fechaReubicada).toBe(true);
    expect(pago.nota).toContain("sin conexión");
  });

  it("no aplica un cobro mayor a lo que se debe ahora", async () => {
    await empresaRef(empresaId).collection(PRESTAMOS).doc(prestamoId).update({ saldoPendiente: 4_000 });
    const r = await post(pagos, cobro({ capturadoEn: new Date().toISOString() }), prestamoId);
    expect(r.status).toBe(409);
    expect(r.body.codigo).toBeUndefined();
    expect(await leerPagos()).toHaveLength(0);
    expect((await leerPrestamo()).saldoPendiente).toBe(4_000);

    // En línea se mantiene el recorte de siempre.
    const enLinea = await post(pagos, cobro(), prestamoId);
    expect(enLinea.body.montoAplicado).toBe(4_000);
  });

  it("un cliente creado sin conexión conserva su id y no se duplica", async () => {
    const id = randomUUID();
    const body = { nombre: "Nuevo", rutaId, idempotencyKey: id };
    expect((await post(clientes, body)).body.id).toBe(id);
    expect((await post(clientes, body)).body.id).toBe(id);
    expect((await empresaRef(empresaId).collection(CLIENTES).get()).size).toBe(2);
    expect((await leerUsuario(empresaId, adminUid)).totalClientes).toBe(1);
  });

  it("la solicitud de préstamo de ese cliente se envía una sola vez", async () => {
    const clienteId = randomUUID();
    await post(clientes, { nombre: "Nuevo", rutaId, idempotencyKey: clienteId });
    const body = {
      clienteId, monto: 50_000, interes: 20, numeroCuotas: 10, modalidad: "diario",
      fechaInicio: "2026-12-01", fechaFinal: "2026-12-20", diasCobroModo: "6",
      idempotencyKey: randomUUID(),
    };
    const primera = await post(solicitudes, body);
    expect(primera.body).toMatchObject({ tipo: "solicitud", solicitudId: body.idempotencyKey });
    expect((await post(solicitudes, body)).body.solicitudId).toBe(body.idempotencyKey);
    expect((await empresaRef(empresaId).collection(SOLICITUDES_PRESTAMO).get()).size).toBe(1);
  });

  it("un gasto reenviado descuenta la caja una vez", async () => {
    const body = {
      descripcion: "Gasolina", monto: 5_000, tipo: "transporte",
      idempotencyKey: randomUUID(), capturadoEn: new Date(Date.now() - HORA).toISOString(),
    };
    await post(gastos, body);
    await envejecerLock(body.idempotencyKey);
    expect((await post(gastos, body)).status).toBe(200);
    expect((await empresaRef(empresaId).collection(GASTOS_EMPLEADO).get()).size).toBe(1);
    expect((await leerUsuario(empresaId, empleadoUid)).cajaEmpleado).toBe(95_000);
  });

  it("rechaza una clave reutilizada por otro usuario u operación", async () => {
    const key = randomUUID();
    const base = { db, empresaId, key, endpoint: "a", uid: "u1" };
    await runIdempotent({ ...base, handler: async () => ({ status: 200, payload: { secreto: 1 } }) });
    for (const otra of [{ ...base, uid: "u2" }, { ...base, endpoint: "b" }]) {
      const r = await startIdempotentOperation(otra);
      expect(r).toMatchObject({ replay: true, status: 409 });
      expect(JSON.stringify(r)).not.toContain("secreto");
    }
  });

  it("una excepción posterior al commit devuelve el resultado confirmado", async () => {
    const key = randomUUID();
    const r = await runIdempotent({
      db, empresaId, key, endpoint: "a", uid: "u1",
      handler: async (marca) => {
        await db.runTransaction(async (tx) => marca(tx, { id: "x" }));
        throw new Error("después del commit");
      },
    });
    expect(r).toEqual({ status: 200, payload: { id: "x" } });
    expect(crearMarcaCommit({ db, empresaId, key: "" })).toBeInstanceOf(Function);
  });
});
