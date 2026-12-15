/**
 * Único paso entre las pantallas y la API.
 *
 * Lecturas: red primero; si no responde, lo último guardado en el dispositivo.
 * Escrituras: directas con red; si no la hay, o hay otras esperando turno, van a
 * la cola y la pantalla recibe la respuesta que se espera del servidor.
 */

import { auth } from "@/lib/firebase";
import { hayAlmacen, obtenerAlmacen } from "@/lib/offline/almacen";
import { clasificar, describir, respuestaOptimista } from "@/lib/offline/catalogo";
import {
  anotarHecha,
  buscarOperacion,
  cargar,
  encolar,
  esTransitoria,
  leerEstado,
  leerJson,
  pendientes,
  sincronizar,
} from "@/lib/offline/cola";
import { aplicarALectura } from "@/lib/offline/overlay";
import { obtenerToken } from "@/lib/offline/token";
import {
  MSG_REQUIERE_INTERNET,
  MSG_SIN_DATOS_GUARDADOS,
  type Cuerpo,
  type Operacion,
} from "@/lib/offline/tipos";

const LECTURA_TIMEOUT_MS = 30_000;
/** Con copia guardada no hace falta esperar tanto a una red mala. */
const LECTURA_CON_COPIA_TIMEOUT_MS = 15_000;
/** Solo valen recién leídas (o son archivos): nunca se guardan ni se sustituyen. */
const SIN_COPIA = /\/pdf$|\/preview$|\/check-idempotency$/;
const ESCRITURA_TIMEOUT_MS = 20_000;

const avisos = new Set<() => void>();
/** Se llama cada vez que algo queda guardado en el dispositivo. */
export function escucharGuardadoOffline(fn: () => void): () => void {
  avisos.add(fn);
  return () => avisos.delete(fn);
}

export function enLinea(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function json(cuerpo: unknown, status = 200): Response {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function pedir(url: string, token: string, init: RequestInit, ms: number): Promise<Response> {
  // El token pudo faltar por un corte momentáneo: se intenta una vez más.
  const t = token || (auth?.currentUser ? await obtenerToken(auth.currentUser) : "");
  if (!t) throw new TypeError("sin token");
  return fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${t}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(ms),
  });
}

let usandoCopia = false;
const oyentesCopia = new Set<() => void>();
/** Hay red, pero lo último que se pidió salió de la copia del dispositivo. */
export const copiaEnUso = {
  leer: () => usandoCopia,
  suscribir: (fn: () => void) => {
    oyentesCopia.add(fn);
    return () => oyentesCopia.delete(fn);
  },
};
function marcarCopia(valor: boolean): void {
  if (usandoCopia === valor) return;
  usandoCopia = valor;
  oyentesCopia.forEach((fn) => fn());
}

async function leer(url: string, token: string, init: RequestInit): Promise<Response> {
  if (SIN_COPIA.test(url.split("?")[0])) {
    if (!enLinea()) throw new Error(MSG_REQUIERE_INTERNET);
    return pedir(url, token, init, url.includes("check-idempotency") ? 8_000 : 60_000);
  }
  const uid = auth?.currentUser?.uid ?? "";
  const clave = `${uid}|${url}`;
  const guardable = hayAlmacen() && uid !== "";
  const copia = guardable ? await obtenerAlmacen().lectura(clave).catch(() => undefined) : undefined;

  if (enLinea()) {
    const leidaEn = Date.now();
    try {
      const res = await pedir(url, token, init, copia ? LECTURA_CON_COPIA_TIMEOUT_MS : LECTURA_TIMEOUT_MS);
      const cuerpo = await leerJson(res);
      // 429 y 503 no son datos, pero la pantalla sabe explicarlos si no hay copia.
      const sirve = cuerpo !== null && !(copia && esTransitoria(res.status, cuerpo));
      if (sirve) {
        marcarCopia(false);
        if (!res.ok) {
          return new Response(JSON.stringify(cuerpo), { status: res.status, headers: res.headers });
        }
        if (guardable) {
          await obtenerAlmacen()
            .guardarLectura({ clave, uid, url, cuerpo, leidaEn })
            .catch((e) => console.warn("[offline] no se guardó la lectura:", e));
        }
        // Recién leído: solo falta lo que sigue en la cola.
        return json(aplicarALectura(url, cuerpo, leerEstado().operaciones, Infinity));
      }
    } catch {
      /* sin respuesta: se usa la copia */
    }
  }
  if (!copia) throw new Error(MSG_SIN_DATOS_GUARDADOS);
  marcarCopia(enLinea());
  return json(aplicarALectura(url, copia.cuerpo, leerEstado().operaciones, copia.leidaEn));
}

function cuerpoDe(init: RequestInit): Cuerpo {
  if (typeof init.body !== "string") return {};
  try {
    const c = JSON.parse(init.body) as unknown;
    return c && typeof c === "object" ? (c as Cuerpo) : {};
  } catch {
    return {};
  }
}

async function escribir(url: string, token: string, init: RequestInit, metodo: string): Promise<Response> {
  const cuerpo = cuerpoDe(init);
  const clas = clasificar(metodo, url, cuerpo);
  const uid = auth?.currentUser?.uid ?? "";
  if (!clas || !hayAlmacen() || !uid) {
    if (!enLinea()) throw new Error(MSG_REQUIERE_INTERNET);
    return pedir(url, token, init, ESCRITURA_TIMEOUT_MS * 3).catch((e) => {
      if (e instanceof TypeError) throw new Error(MSG_REQUIERE_INTERNET);
      throw e;
    });
  }
  if (!leerEstado().cargada) await cargar();

  const id =
    typeof cuerpo.idempotencyKey === "string" && cuerpo.idempotencyKey
      ? cuerpo.idempotencyKey
      : crypto.randomUUID();
  const cuerpoConClave = { ...cuerpo, idempotencyKey: id };
  const { titulo, detalle, contexto } = describir(clas, cuerpo);
  const nueva = {
    id,
    uid,
    tipo: clas.tipo,
    metodo,
    url,
    cuerpo: cuerpoConClave,
    objetivoId: clas.pagoId ?? clas.objetivoId,
    titulo,
    detalle,
    contexto: {
      ...contexto,
      prestamoId: contexto.prestamoId ?? (url.includes("/prestamos/") ? clas.objetivoId ?? undefined : undefined),
    },
    creadaEn: Date.now(),
  };

  const alaCola = async (intentada: boolean): Promise<Response> => {
    let op: Operacion;
    try {
      op = await encolar(nueva, intentada);
    } catch {
      throw new Error("No se pudo guardar en el dispositivo. Libera espacio o conéctate a internet.");
    }
    avisos.forEach((fn) => fn());
    if (enLinea()) void sincronizar();
    return json(op.estado === "hecha" && op.respuesta ? op.respuesta : respuestaOptimista(op));
  };

  // Con algo en espera, adelantarse rompería el orden (p. ej. cobrar un préstamo
  // que aún no se ha enviado).
  const previa = buscarOperacion(id);
  if (!enLinea() || pendientes().length > 0 || (previa && previa.estado !== "revisar")) {
    return alaCola(false);
  }

  let res: Response;
  let data: Cuerpo | null;
  try {
    res = await pedir(url, token, { ...init, body: JSON.stringify(cuerpoConClave) }, ESCRITURA_TIMEOUT_MS);
    data = await leerJson(res);
  } catch {
    return alaCola(true);
  }
  if (esTransitoria(res.status, data)) return alaCola(true);
  if (res.ok && data) {
    await anotarHecha(nueva, data, Date.now()).catch(() => undefined);
  }
  return new Response(JSON.stringify(data), { status: res.status, headers: res.headers });
}

export function fetchConAuth(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  const metodo = (init.method ?? "GET").toUpperCase();
  return metodo === "GET" ? leer(url, token, init) : escribir(url, token, init, metodo);
}
