import type { User } from "firebase/auth";

const ESPERA_TOKEN_MS = 8_000;

function codigo(e: unknown): string {
  return typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "";
}

/**
 * Token de sesión que tolera estar sin red: Firebase lanza si el guardado venció
 * y no puede renovarlo. Vacío significa «sin conexión», no «sin sesión».
 */
export async function obtenerToken(user: User, forzar = false): Promise<string> {
  let reloj: ReturnType<typeof setTimeout> | undefined;
  const limite = new Promise<string>((resolve) => {
    reloj = setTimeout(() => resolve(""), ESPERA_TOKEN_MS);
  });
  try {
    return await Promise.race([user.getIdToken(forzar), limite]);
  } catch (e) {
    const c = codigo(e);
    if (c === "auth/network-request-failed" || c === "auth/timeout" || c === "auth/internal-error") {
      return "";
    }
    throw e;
  } finally {
    if (reloj) clearTimeout(reloj);
  }
}
