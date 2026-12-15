import type { Operacion } from "@/lib/offline/tipos";

/** Ids de los que depende: si uno se creó sin conexión, debe enviarse antes. */
export function referencias(op: Pick<Operacion, "objetivoId" | "cuerpo" | "contexto">): string[] {
  const c = op.cuerpo;
  return [
    op.objetivoId,
    c.clienteId,
    c.rutaId,
    c.prestamoId,
    op.contexto.clienteId,
    op.contexto.prestamoId,
    op.contexto.rutaId,
  ].filter((x): x is string => typeof x === "string" && x.length > 0);
}

/** Operación rechazada de la que esta depende, directa o indirectamente. */
export function bloqueadaPor(op: Operacion, lista: Operacion[]): Operacion | null {
  const refs = new Set(referencias(op));
  for (const o of lista) {
    if (o.seq >= op.seq || o.estado === "hecha" || !refs.has(o.id)) continue;
    const causa = o.estado === "revisar" ? o : bloqueadaPor(o, lista);
    if (causa) return causa;
  }
  return null;
}
