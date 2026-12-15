import { AlmacenMemoria, usarAlmacen } from "@/lib/offline/almacen";
import {
  anotarHecha,
  buscarOperacion,
  cargar,
  configurarCola,
  descartar,
  encolar,
  leerEstado,
  reintentar,
  reiniciarCola,
  sincronizar,
  type Entorno,
} from "@/lib/offline/cola";
import type { Operacion } from "@/lib/offline/tipos";

const UID = "trab1";
type Envio = { url: string; cuerpo: Record<string, unknown> };
type Respuesta = { status: number; body?: unknown; html?: boolean } | "sin-red";

let almacen: AlmacenMemoria;
let envios: Envio[];
let responder: (e: Envio) => Respuesta;
let uid: string | null;
let ent: Entorno;

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick"] });
  almacen = new AlmacenMemoria();
  usarAlmacen(almacen);
  envios = [];
  uid = UID;
  responder = () => ({ status: 200, body: { ok: true } });
  ent = {
    uidActual: () => uid,
    token: async () => "t",
    ahora: () => 5_000,
    subirFoto: async (id) => `https://fotos/${id}`,
    enviar: async (url, init) => {
      const envio = { url, cuerpo: JSON.parse(String(init.body)) };
      envios.push(envio);
      const r = responder(envio);
      if (r === "sin-red") throw new TypeError("fetch failed");
      return new Response(r.html ? "<html>" : JSON.stringify(r.body ?? {}), {
        status: r.status,
        headers: { "content-type": r.html ? "text/html" : "application/json" },
      });
    },
  };
  reiniciarCola();
  configurarCola(ent);
  await cargar();
});

afterEach(() => {
  reiniciarCola();
  configurarCola(null);
  usarAlmacen(null);
  jest.useRealTimers();
});

function op(id: string, extra: Partial<Operacion> = {}) {
  return {
    id,
    uid: UID,
    tipo: "pago" as const,
    metodo: "POST",
    url: `/api/${id}`,
    cuerpo: { idempotencyKey: id, monto: 100 } as Record<string, unknown>,
    objetivoId: "p1",
    titulo: id,
    detalle: "",
    contexto: {},
    creadaEn: 1_000,
    ...extra,
  };
}
const estadoDe = (id: string) => buscarOperacion(id)?.estado;

test("envía en el orden de registro, con su clave y la hora real", async () => {
  await encolar(op("a"));
  await encolar(op("b"));
  await encolar(op("c"));
  await sincronizar();
  expect(envios.map((e) => e.url)).toEqual(["/api/a", "/api/b", "/api/c"]);
  expect(envios[0].cuerpo).toMatchObject({
    idempotencyKey: "a",
    capturadoEn: new Date(1_000).toISOString(),
  });
  expect(estadoDe("c")).toBe("hecha");
});

test("lo pendiente sobrevive a cerrar la app", async () => {
  await encolar(op("a"));
  reiniciarCola();
  expect(leerEstado().operaciones).toHaveLength(0);
  await cargar();
  expect(estadoDe("a")).toBe("pendiente");
  await encolar(op("b"));
  await sincronizar();
  expect(envios.map((e) => e.url)).toEqual(["/api/a", "/api/b"]);
});

test("sin red no se adelanta a la siguiente y reintenta con la misma clave", async () => {
  await encolar(op("a"));
  await encolar(op("b"));
  responder = () => "sin-red";
  await sincronizar();
  expect(envios).toHaveLength(1);
  responder = () => ({ status: 200 });
  await sincronizar();
  expect(envios.map((e) => e.cuerpo.idempotencyKey)).toEqual(["a", "a", "b"]);
});

test.each([
  ["portal cautivo con 200 HTML", { status: 200, html: true }],
  ["429", { status: 429, body: {} }],
  ["503", { status: 503, body: {} }],
  ["409 en proceso", { status: 409, body: { codigo: "EN_PROCESO" } }],
] as [string, Respuesta][])("%s no cuenta como enviada ni como rechazo", async (_n, r) => {
  await encolar(op("a"));
  responder = () => r;
  await sincronizar();
  expect(estadoDe("a")).toBe("pendiente");
});

test("un rechazo pasa a revisar y lo que no depende de él sigue", async () => {
  await encolar(op("a"));
  await encolar(op("b", { objetivoId: "p2" }));
  responder = (e) =>
    e.url === "/api/a" ? { status: 409, body: { error: "El préstamo ya está pagado" } } : { status: 200 };
  await sincronizar();
  expect(buscarOperacion("a")).toMatchObject({ estado: "revisar", motivo: "El préstamo ya está pagado" });
  expect(estadoDe("b")).toBe("hecha");
});

test("el cobro de un préstamo rechazado espera, también en cadena", async () => {
  await encolar(op("cli", { tipo: "crear_cliente", objetivoId: null }));
  await encolar(op("pre", { tipo: "crear_prestamo", objetivoId: null, cuerpo: { clienteId: "cli" } }));
  await encolar(op("pag", { objetivoId: "pre" }));
  responder = (e) => (e.url === "/api/cli" ? { status: 400, body: { error: "no" } } : { status: 200 });
  await sincronizar();
  expect(envios.map((e) => e.url)).toEqual(["/api/cli"]);
  expect(estadoDe("pag")).toBe("pendiente");

  responder = () => ({ status: 200 });
  await reintentar("cli");
  expect(["cli", "pre", "pag"].map(estadoDe)).toEqual(["hecha", "hecha", "hecha"]);
});

test("descartar lo rechazado manda a revisar lo que dependía", async () => {
  await encolar(op("pre", { tipo: "crear_prestamo", objetivoId: null }));
  await encolar(op("pag", { objetivoId: "pre" }));
  responder = () => ({ status: 400, body: { error: "no" } });
  await sincronizar();
  await descartar("pre");
  expect(buscarOperacion("pre")).toBeUndefined();
  expect(estadoDe("pag")).toBe("revisar");
});

test("no deja descartar algo que pudo llegar al servidor", async () => {
  await encolar(op("a"));
  responder = () => "sin-red";
  await sincronizar();
  await descartar("a");
  expect(estadoDe("a")).toBe("pendiente");
});

test("un 500 repetido acaba en revisar y no bloquea para siempre", async () => {
  await encolar(op("a"));
  responder = () => ({ status: 500, body: { error: "boom" } });
  for (let i = 0; i < 5; i++) await sincronizar();
  expect(estadoDe("a")).toBe("revisar");
});

test("eliminar algo que ya no existe cuenta como hecho", async () => {
  await encolar(op("a", { metodo: "DELETE", tipo: "eliminar_cliente" }));
  responder = () => ({ status: 404, body: { error: "no existe" } });
  await sincronizar();
  expect(estadoDe("a")).toBe("hecha");
});

test("sesión vencida: se detiene y no pierde nada", async () => {
  await encolar(op("a"));
  responder = () => ({ status: 401, body: { error: "No autorizado" } });
  await sincronizar();
  expect(envios).toHaveLength(2);
  expect(estadoDe("a")).toBe("pendiente");
  expect(leerEstado().sesionVencida).toBe(true);
});

test("otra persona en el mismo dispositivo no envía ni ve lo ajeno", async () => {
  await encolar(op("a"));
  uid = "otro";
  await sincronizar();
  expect(envios).toHaveLength(0);
  expect(leerEstado().operaciones).toHaveLength(0);
});

test("la foto se sube una vez aunque el envío se repita", async () => {
  await almacen.guardarFoto({ id: "f1", uid: UID, carpeta: "pagos", blob: new Blob(["x"]), extension: "jpg", creadaEn: 0 });
  const subir = jest.spyOn(ent, "subirFoto");
  await encolar(op("a", { cuerpo: { idempotencyKey: "a", evidencia: "offline-foto:f1" } }));
  responder = () => "sin-red";
  await sincronizar();
  responder = () => ({ status: 200 });
  await sincronizar();
  expect(subir).toHaveBeenCalledTimes(1);
  expect(envios[1].cuerpo.evidencia).toBe("https://fotos/f1");
  expect(almacen.fotos.size).toBe(0);
});

test("repetir el mismo registro no crea otro", async () => {
  await encolar(op("a"));
  await encolar(op("a"));
  expect(leerEstado().operaciones).toHaveLength(1);
  await anotarHecha(op("z"), { ok: true }, 2_000);
  expect(estadoDe("z")).toBe("hecha");
});
