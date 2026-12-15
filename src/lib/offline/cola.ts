/**
 * Cola de escrituras sin conexión.
 *
 * Reglas que protegen el dinero:
 *  - Se envía de una en una, en el orden en que se registró.
 *  - Cada operación lleva siempre la misma clave, así un reintento no duplica.
 *  - Un fallo de red detiene la cola y reintenta; un rechazo del servidor pasa a
 *    «Por revisar» y nunca se descarta solo.
 *  - Lo que depende de algo rechazado (un cobro de un préstamo que no se creó)
 *    espera a que se resuelva.
 */

import { obtenerAlmacen } from "@/lib/offline/almacen";
import { bloqueadaPor, referencias } from "@/lib/offline/catalogo-dependencias";
import { PREFIJO_FOTO, type Cuerpo, type Operacion } from "@/lib/offline/tipos";

const FALLOS_SERVIDOR_MAX = 5;
const CONSERVAR_HECHAS_MS = 30 * 24 * 60 * 60 * 1000;
const ESPERAS_MS = [5_000, 10_000, 30_000, 60_000];
const ENVIO_TIMEOUT_MS = 30_000;
const CLAVE_LOCK = "kredi-sync";
const CANAL = "kredi-offline";

/** Lo que la cola necesita del exterior; las pruebas lo sustituyen. */
export type Entorno = {
  uidActual: () => string | null;
  /** Vacío si no hay red para renovarlo; lanza si la sesión ya no sirve. */
  token: (forzar: boolean) => Promise<string>;
  enviar: (url: string, init: RequestInit) => Promise<Response>;
  subirFoto: (fotoId: string) => Promise<string>;
  ahora: () => number;
};

export type EstadoCola = {
  operaciones: Operacion[];
  sincronizando: boolean;
  /** Hay red pero la sesión venció: hay que volver a entrar. */
  sesionVencida: boolean;
  cargada: boolean;
};

const ESTADO_INICIAL: EstadoCola = {
  operaciones: [],
  sincronizando: false,
  sesionVencida: false,
  cargada: false,
};

let entorno: Entorno | null = null;
let estado: EstadoCola = ESTADO_INICIAL;
let todas: Operacion[] = [];
let ultimoSeq = 0;
let temporizador: ReturnType<typeof setTimeout> | null = null;
let fallosSeguidos = 0;
let enCurso: Promise<void> | null = null;
let otraVuelta = false;
let canal: BroadcastChannel | null = null;
const oyentes = new Set<() => void>();
const alConfirmar = new Set<(ops: Operacion[]) => void>();

export function configurarCola(nuevo: Entorno | null): void {
  entorno = nuevo;
  if (nuevo && !canal && typeof BroadcastChannel !== "undefined" && typeof window !== "undefined") {
    canal = new BroadcastChannel(CANAL);
    canal.onmessage = () => void cargar();
  }
}

/** Solo para pruebas. */
export function reiniciarCola(): void {
  if (temporizador) clearTimeout(temporizador);
  temporizador = null;
  estado = ESTADO_INICIAL;
  todas = [];
  ultimoSeq = 0;
  fallosSeguidos = 0;
  enCurso = null;
  otraVuelta = false;
}

export function suscribir(fn: () => void): () => void {
  oyentes.add(fn);
  return () => oyentes.delete(fn);
}
export function leerEstado(): EstadoCola {
  return estado;
}
export function estadoServidor(): EstadoCola {
  return ESTADO_INICIAL;
}
/** Avisa cuando el servidor confirma operaciones, para refrescar pantallas. */
export function escucharConfirmadas(fn: (ops: Operacion[]) => void): () => void {
  alConfirmar.add(fn);
  return () => alConfirmar.delete(fn);
}

function publicar(parcial: Partial<EstadoCola> = {}, avisarPestanas = false): void {
  const uid = entorno?.uidActual() ?? null;
  estado = {
    ...estado,
    ...parcial,
    operaciones: todas.filter((o) => o.uid === uid).sort((a, b) => a.seq - b.seq),
  };
  oyentes.forEach((fn) => fn());
  if (avisarPestanas) canal?.postMessage("cambio");
}

export async function cargar(): Promise<void> {
  todas = await obtenerAlmacen().operaciones();
  ultimoSeq = todas.reduce((m, o) => Math.max(m, o.seq), ultimoSeq);
  publicar({ cargada: true });
}

export function pendientes(): Operacion[] {
  const uid = entorno?.uidActual();
  return todas.filter((o) => o.uid === uid && o.estado === "pendiente");
}

export function buscarOperacion(id: string): Operacion | undefined {
  return todas.find((o) => o.id === id);
}

async function guardar(op: Operacion): Promise<void> {
  await obtenerAlmacen().guardarOperacion(op);
  const i = todas.findIndex((o) => o.id === op.id);
  if (i >= 0) todas[i] = op;
  else todas.push(op);
  publicar({}, true);
}

type Nueva = Omit<Operacion, "seq" | "estado" | "intentos" | "fallosServidor">;

function completar(nueva: Nueva, est: Operacion["estado"]): Operacion {
  ultimoSeq = Math.max(ultimoSeq + 1, nueva.creadaEn);
  return { ...nueva, seq: ultimoSeq, estado: est, intentos: 0, fallosServidor: 0 };
}

/**
 * Deja la operación escrita en disco antes de devolver. Si ya estaba, no la repite.
 * `intentada`: ya se envió una vez sin saber si llegó.
 */
export async function encolar(nueva: Nueva, intentada = false): Promise<Operacion> {
  const previa = buscarOperacion(nueva.id);
  // Repetir algo rechazado lo vuelve a poner en la fila con los datos nuevos.
  if (previa && previa.estado !== "revisar") return previa;
  const op = { ...completar(nueva, "pendiente"), intentos: intentada ? 1 : 0 };
  await guardar(op);
  return op;
}

/** Una escritura hecha en línea: cuenta para corregir lecturas guardadas antes. */
export async function anotarHecha(nueva: Nueva, respuesta: Cuerpo, confirmadaEn: number): Promise<void> {
  await guardar({ ...completar(nueva, "hecha"), respuesta, confirmadaEn });
}

type Resultado = "hecha" | "revisar" | "esperar" | "sesion";

function segundosRetryAfter(res: Response): number {
  const n = Number(res.headers.get("Retry-After"));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 300) : 0;
}

/** JSON del servidor; `null` si respondió otra cosa (portal cautivo, página de error). */
export async function leerJson(res: Response): Promise<Cuerpo | null> {
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return null;
  try {
    const data = (await res.json()) as unknown;
    return data && typeof data === "object" ? (data as Cuerpo) : null;
  } catch {
    return null;
  }
}

/** Respuestas que no dicen nada sobre la operación: hay que repetirla igual. */
export function esTransitoria(status: number, cuerpo: Cuerpo | null): boolean {
  return (
    cuerpo === null ||
    status === 408 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status === 409 && cuerpo.codigo === "EN_PROCESO")
  );
}

let esperaSugerida = 0;

async function enviarUna(op: Operacion, ent: Entorno): Promise<Resultado> {
  let cuerpo: Cuerpo = { ...op.cuerpo, idempotencyKey: op.id };
  const fotos: string[] = [];
  try {
    for (const [campo, valor] of Object.entries(cuerpo)) {
      if (typeof valor !== "string" || !valor.startsWith(PREFIJO_FOTO)) continue;
      const fotoId = valor.slice(PREFIJO_FOTO.length);
      cuerpo = { ...cuerpo, [campo]: await ent.subirFoto(fotoId) };
      fotos.push(fotoId);
    }
    if (fotos.length) {
      // La URL queda guardada: un reintento no vuelve a subir la foto.
      op = { ...op, cuerpo: { ...cuerpo, idempotencyKey: op.cuerpo.idempotencyKey } };
      await guardar(op);
      for (const f of fotos) await obtenerAlmacen().borrarFoto(f);
    }
  } catch (e) {
    if (e instanceof FotoPerdida) {
      await guardar({ ...op, estado: "revisar", motivo: e.message });
      return "revisar";
    }
    return "esperar";
  }

  cuerpo.capturadoEn = new Date(op.creadaEn).toISOString();

  let res: Response;
  let data: Cuerpo | null;
  for (let vuelta = 0; ; vuelta++) {
    let token: string;
    try {
      token = await ent.token(vuelta > 0);
    } catch {
      return "sesion";
    }
    // La sesión pudo cambiar mientras se renovaba el token.
    if (!token || ent.uidActual() !== op.uid) return "esperar";
    try {
      // Se anota antes de salir: si la respuesta se pierde, ya no es descartable.
      op = { ...op, intentos: op.intentos + 1 };
      await guardar(op);
      res = await ent.enviar(op.url, {
        method: op.metodo,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cuerpo),
        signal: AbortSignal.timeout(ENVIO_TIMEOUT_MS),
      });
      data = await leerJson(res);
    } catch {
      return "esperar";
    }
    if (res.status !== 401) break;
    if (vuelta > 0) return "sesion";
  }

  if (esTransitoria(res.status, data)) {
    esperaSugerida = segundosRetryAfter(res) * 1000;
    return "esperar";
  }
  const yaNoExiste = op.metodo === "DELETE" && res.status === 404;
  if (res.ok || yaNoExiste) {
    const hecha: Operacion = {
      ...op,
      estado: "hecha",
      motivo: undefined,
      respuesta: data ?? {},
      confirmadaEn: ent.ahora(),
    };
    await guardar(hecha);
    alConfirmar.forEach((fn) => fn([hecha]));
    return "hecha";
  }
  const error = typeof data?.error === "string" && data.error ? data.error : `Error ${res.status}`;
  if (res.status >= 500 && op.fallosServidor + 1 < FALLOS_SERVIDOR_MAX) {
    await guardar({ ...op, fallosServidor: op.fallosServidor + 1, motivo: error });
    return "esperar";
  }
  await guardar({ ...op, estado: "revisar", motivo: error });
  return "revisar";
}

export class FotoPerdida extends Error {
  constructor() {
    super("No se encontró la foto guardada en este dispositivo.");
    Object.setPrototypeOf(this, FotoPerdida.prototype);
  }
}

async function recorrer(ent: Entorno): Promise<void> {
  await cargar();
  if (pendientes().length === 0) return;
  publicar({ sincronizando: true, sesionVencida: false });
  try {
    for (;;) {
      const uid = ent.uidActual();
      const siguiente = todas
        .filter((o) => o.uid === uid && o.estado === "pendiente")
        .sort((a, b) => a.seq - b.seq)
        .find((o) => !bloqueadaPor(o, todas));
      if (!uid || !siguiente) {
        fallosSeguidos = 0;
        return;
      }
      const r = await enviarUna(siguiente, ent);
      if (r === "sesion") {
        publicar({ sesionVencida: true });
        return;
      }
      if (r === "esperar") {
        const espera = ESPERAS_MS[Math.min(fallosSeguidos, ESPERAS_MS.length - 1)];
        fallosSeguidos += 1;
        programar(Math.max(espera, esperaSugerida));
        esperaSugerida = 0;
        return;
      }
      fallosSeguidos = 0;
    }
  } finally {
    publicar({ sincronizando: false });
  }
}

function programar(ms: number): void {
  if (temporizador) clearTimeout(temporizador);
  temporizador = setTimeout(() => {
    temporizador = null;
    void sincronizar();
  }, ms);
}

/** Envía lo pendiente. Una sola pestaña a la vez; las llamadas se agrupan. */
export function sincronizar(): Promise<void> {
  const ent = entorno;
  if (!ent) return Promise.resolve();
  if (enCurso) {
    otraVuelta = true;
    return enCurso;
  }
  if (temporizador) {
    clearTimeout(temporizador);
    temporizador = null;
  }
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  enCurso = (async () => {
    try {
      do {
        otraVuelta = false;
        if (locks) {
          await locks.request(CLAVE_LOCK, { ifAvailable: true }, async (lock) => {
            if (lock) await recorrer(ent);
            // Otra pestaña está enviando; si se cierra a medias, retomamos.
            else if (pendientes().length > 0) programar(10_000);
          });
        } else {
          await recorrer(ent);
        }
      } while (otraVuelta && !temporizador);
    } catch (e) {
      console.warn("[offline] sincronización interrumpida:", e);
      programar(ESPERAS_MS[ESPERAS_MS.length - 1]);
    } finally {
      enCurso = null;
    }
  })();
  return enCurso;
}

/** Vuelve a intentar algo rechazado, p. ej. tras corregir la causa en el servidor. */
export async function reintentar(id: string): Promise<void> {
  const op = buscarOperacion(id);
  if (!op || op.estado !== "revisar") return;
  await guardar({ ...op, estado: "pendiente", motivo: undefined, fallosServidor: 0 });
  await sincronizar();
}

/**
 * Solo se descarta lo rechazado, o lo que nunca salió del dispositivo: algo ya
 * intentado pudo llegar al servidor aunque no volviera la respuesta.
 */
export function sePuedeDescartar(op: Operacion): boolean {
  return op.estado === "revisar" || (op.estado === "pendiente" && op.intentos === 0);
}

export async function descartar(id: string): Promise<void> {
  // Con el mismo candado del envío: no se borra algo que otra pestaña está mandando.
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks) await locks.request(CLAVE_LOCK, () => descartarAhora(id));
  else {
    if (enCurso) await enCurso;
    await descartarAhora(id);
  }
}

async function descartarAhora(id: string): Promise<void> {
  await cargar();
  const op = buscarOperacion(id);
  if (!op || !sePuedeDescartar(op)) return;
  const dependientes = todas.filter(
    (o) => o.estado === "pendiente" && o.seq > op.seq && referencias(o).includes(op.id)
  );
  for (const d of dependientes) {
    await guardar({ ...d, estado: "revisar", motivo: `Dependía de «${op.titulo}», que se descartó.` });
  }
  for (const valor of Object.values(op.cuerpo)) {
    if (typeof valor === "string" && valor.startsWith(PREFIJO_FOTO)) {
      await obtenerAlmacen().borrarFoto(valor.slice(PREFIJO_FOTO.length));
    }
  }
  await obtenerAlmacen().borrarOperacion(id);
  todas = todas.filter((o) => o.id !== id);
  publicar({}, true);
}

/** Olvida confirmadas viejas; nunca toca pendientes ni rechazadas. */
export async function limpiarHechas(): Promise<void> {
  const limite = (entorno?.ahora() ?? Date.now()) - CONSERVAR_HECHAS_MS;
  const viejas = todas.filter((o) => o.estado === "hecha" && (o.confirmadaEn ?? 0) < limite);
  for (const o of viejas) await obtenerAlmacen().borrarOperacion(o.id);
  if (viejas.length) {
    todas = todas.filter((o) => !viejas.includes(o));
    publicar();
  }
}
