/**
 * Idempotencia de operaciones financieras.
 *
 * Un doc por clave en empresas/{id}/financialOperations/{key} actúa como lock:
 * quien logra crearlo ejecuta la operación, el resto recibe el resultado
 * cacheado o un 409 mientras la primera termina.
 *
 * El lock se toma dentro de una transacción para que dos requests simultáneos
 * no puedan reclamarlo a la vez.
 */

import type { Firestore, Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import {
  EMPRESAS_COLLECTION,
  FINANCIAL_OPERATIONS_SUBCOLLECTION,
} from "@/lib/empresas-db";

type StoredResult = {
  ok: boolean;
  status: number;
  payload: Record<string, unknown>;
};

export type IdempotencyReplay =
  | { replay: false }
  | { replay: true; status: number; payload: Record<string, unknown> };

/** Resultado de un handler idempotente, antes de convertirse en respuesta HTTP. */
export type IdempotentOutcome = {
  status: number;
  payload: Record<string, unknown>;
};

/**
 * Deja constancia de la operación dentro de la misma transacción que mueve el
 * dinero. Debe llamarse después de todas las lecturas de la transacción.
 */
export type MarcaCommit = (
  tx: Transaction,
  respuesta?: Record<string, unknown>
) => void;

/** `codigo` de un 409 transitorio: otro intento con la misma clave sigue en curso. */
export const CODIGO_EN_PROCESO = "EN_PROCESO";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * La clave del cliente sirve como id del documento que se crea. Así un cliente
 * o préstamo registrado sin conexión conserva su id al sincronizarse y los
 * movimientos posteriores que lo referencian siguen siendo válidos.
 */
export function idDocumentoDesdeClave(key: unknown): string | null {
  const k = typeof key === "string" ? key.trim() : "";
  return UUID_RE.test(k) ? k.toLowerCase() : null;
}

/**
 * Sin esta marca quedaba una ventana: si el proceso moría (o fallaba un paso
 * secundario) entre el commit y `finishIdempotentOperation`, un reintento
 * tardío volvía a mover el dinero.
 */
export function crearMarcaCommit(params: {
  db: Firestore;
  empresaId: string;
  key?: string | null;
}): MarcaCommit {
  const key = cleanKey(params.key);
  if (!key) return () => {};
  const ref = operationRef(params.db, params.empresaId, key);
  return (tx, respuesta) => {
    tx.set(
      ref,
      { comprometida: true, comprometidaEn: new Date(), respuestaTx: respuesta ?? { ok: true } },
      { merge: true }
    );
  };
}

/** Respuesta de una operación cuyo dinero ya se movió; `null` si no consta commit. */
function respuestaComprometida(
  data: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (data?.comprometida !== true) return null;
  return (
    (data.response as Record<string, unknown> | undefined) ??
    (data.respuestaTx as Record<string, unknown> | undefined) ?? { ok: true }
  );
}

/**
 * Un lock `processing` más viejo que esto se considera huérfano (el proceso que
 * lo tomó murió) y puede reclamarse. Sin esto, un crash dejaba la clave
 * bloqueada en 409 para siempre.
 */
export const PROCESSING_TTL_MS = 90_000;

function cleanKey(value: string | undefined | null): string {
  return (value ?? "").trim();
}

function operationRef(db: Firestore, empresaId: string, key: string) {
  return db
    .collection(EMPRESAS_COLLECTION)
    .doc(empresaId)
    .collection(FINANCIAL_OPERATIONS_SUBCOLLECTION)
    .doc(key);
}

function toMillis(value: unknown): number {
  if (!value) return 0;
  const v = value as { toMillis?: () => number; toDate?: () => Date };
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v.toDate === "function") return v.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  return 0;
}

/**
 * Reclama el lock de la clave. Devuelve `replay: false` si esta llamada debe
 * ejecutar la operación.
 */
export async function startIdempotentOperation(params: {
  db: Firestore;
  empresaId: string;
  key?: string | null;
  endpoint: string;
  uid: string;
  nowMs?: number;
}): Promise<IdempotencyReplay> {
  const key = cleanKey(params.key);
  if (!key) return { replay: false };

  const ref = operationRef(params.db, params.empresaId, key);
  const nowMs = params.nowMs ?? Date.now();

  return params.db.runTransaction<IdempotencyReplay>(async (tx) => {
    const snap = await tx.get(ref);

    const claim = (attempts: number) => {
      tx.set(
        ref,
        {
          key,
          endpoint: params.endpoint,
          uid: params.uid,
          status: "processing",
          createdAt: new Date(nowMs),
          attempts,
          // Restos de un intento anterior que no debe replayarse.
          ok: FieldValue.delete(),
          httpStatus: FieldValue.delete(),
          response: FieldValue.delete(),
          finishedAt: FieldValue.delete(),
        },
        { merge: true }
      );
    };

    if (!snap.exists) {
      claim(1);
      return { replay: false };
    }

    const data = snap.data() as Record<string, unknown>;

    // La clave pertenece a otra operación: no revelar ni repetir su resultado.
    if (
      (typeof data.uid === "string" && data.uid !== params.uid) ||
      (typeof data.endpoint === "string" && data.endpoint !== params.endpoint)
    ) {
      return {
        replay: true,
        status: 409,
        payload: { error: "La clave de esta operación ya se usó en otra." },
      };
    }

    // Solo los éxitos son terminales: un fallo debe poder reintentarse con la
    // misma clave una vez corregida la causa (p. ej. tras fondear la caja).
    if (
      data.status === "done" &&
      data.ok === true &&
      typeof data.httpStatus === "number"
    ) {
      return {
        replay: true,
        status: data.httpStatus,
        payload: (data.response as Record<string, unknown>) ?? { ok: true },
      };
    }

    const comprometida = respuestaComprometida(data);
    if (comprometida) {
      return { replay: true, status: 200, payload: comprometida };
    }

    const attempts = typeof data.attempts === "number" ? data.attempts : 0;
    const lockVencido = nowMs - toMillis(data.createdAt) > PROCESSING_TTL_MS;

    if (data.status !== "processing" || lockVencido) {
      claim(attempts + 1);
      return { replay: false };
    }

    return {
      replay: true,
      status: 409,
      payload: {
        error: "Operación en proceso. Reintenta en unos segundos.",
        codigo: CODIGO_EN_PROCESO,
      },
    };
  });
}

/**
 * Cierra la operación. Los éxitos quedan cacheados; los fallos liberan la
 * clave para permitir un reintento legítimo.
 *
 * Devuelve el resultado que debe ver el cliente: si el dinero ya se movió y lo
 * que falló fue un paso posterior, es un éxito aunque `result` diga lo contrario.
 */
export async function finishIdempotentOperation(params: {
  db: Firestore;
  empresaId: string;
  key?: string | null;
  result: StoredResult;
}): Promise<IdempotentOutcome> {
  const { status, payload } = params.result;
  const key = cleanKey(params.key);
  if (!key) return { status, payload };
  const ref = operationRef(params.db, params.empresaId, key);

  if (!params.result.ok) {
    const comprometida = await releaseIdempotentOperation({
      db: params.db,
      empresaId: params.empresaId,
      key,
    });
    return comprometida ? { status: 200, payload: comprometida } : { status, payload };
  }

  await ref.set(
    {
      status: "done",
      httpStatus: params.result.status,
      response: params.result.payload,
      ok: true,
      finishedAt: new Date(),
    },
    { merge: true }
  );
  return { status, payload };
}

/**
 * Libera la clave sin cachear resultado (fallo de negocio o excepción).
 * Si la operación ya se había confirmado no la libera: devuelve su respuesta.
 */
export async function releaseIdempotentOperation(params: {
  db: Firestore;
  empresaId: string;
  key?: string | null;
}): Promise<Record<string, unknown> | null> {
  const key = cleanKey(params.key);
  if (!key) return null;
  const ref = operationRef(params.db, params.empresaId, key);
  try {
    return await params.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const comprometida = respuestaComprometida(snap.data());
      if (!comprometida) tx.delete(ref);
      return comprometida;
    });
  } catch (e) {
    // Si no se puede borrar, el TTL de `processing` lo recupera igualmente.
    console.warn("[idempotencia] No se pudo liberar la clave", key, e);
    return null;
  }
}

/**
 * Ejecuta `handler` bajo el lock de idempotencia, garantizando que la clave se
 * libere aunque el handler lance una excepción no controlada.
 */
export async function runIdempotent(params: {
  db: Firestore;
  empresaId: string;
  key?: string | null;
  endpoint: string;
  uid: string;
  handler: (marca: MarcaCommit) => Promise<IdempotentOutcome>;
}): Promise<IdempotentOutcome> {
  const { db, empresaId, key, endpoint, uid, handler } = params;

  const idem = await startIdempotentOperation({
    db,
    empresaId,
    key,
    endpoint,
    uid,
  });
  if (idem.replay) {
    return { status: idem.status, payload: idem.payload };
  }

  let outcome: IdempotentOutcome;
  try {
    outcome = await handler(crearMarcaCommit({ db, empresaId, key }));
  } catch (e) {
    const comprometida = await releaseIdempotentOperation({ db, empresaId, key });
    if (comprometida) return { status: 200, payload: comprometida };
    throw e;
  }

  return finishIdempotentOperation({
    db,
    empresaId,
    key,
    result: {
      ok: outcome.status < 400,
      status: outcome.status,
      payload: outcome.payload,
    },
  });
}
