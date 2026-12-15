/** Persistencia de la cola y de las lecturas. IndexedDB en el navegador, memoria en pruebas. */

import type { Foto, Lectura, Operacion } from "@/lib/offline/tipos";

export interface Almacen {
  operaciones(): Promise<Operacion[]>;
  guardarOperacion(op: Operacion): Promise<void>;
  borrarOperacion(id: string): Promise<void>;
  foto(id: string): Promise<Foto | undefined>;
  guardarFoto(foto: Foto): Promise<void>;
  borrarFoto(id: string): Promise<void>;
  lectura(clave: string): Promise<Lectura | undefined>;
  guardarLectura(lectura: Lectura): Promise<void>;
  /** Borra lecturas de un usuario, o las anteriores a una fecha. */
  limpiarLecturas(filtro: { uid?: string; antesDe?: number }): Promise<void>;
}

const NOMBRE_BD = "kredi-offline";
const VERSION_BD = 1;
type Tienda = "operaciones" | "fotos" | "lecturas";

class AlmacenIndexedDb implements Almacen {
  private abierta: Promise<IDBDatabase> | null = null;

  private abrir(): Promise<IDBDatabase> {
    if (!this.abierta) {
      this.abierta = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(NOMBRE_BD, VERSION_BD);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("operaciones", { keyPath: "id" });
          req.result.createObjectStore("fotos", { keyPath: "id" });
          req.result.createObjectStore("lecturas", { keyPath: "clave" });
        };
        req.onsuccess = () => {
          const bd = req.result;
          // El navegador puede cerrarla por su cuenta (memoria, otra pestaña).
          const soltar = () => {
            this.abierta = null;
          };
          bd.onclose = soltar;
          bd.onversionchange = () => {
            bd.close();
            soltar();
          };
          resolve(bd);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB bloqueada"));
      });
      this.abierta.catch(() => {
        this.abierta = null;
      });
    }
    return this.abierta;
  }

  private async usar<T>(
    tienda: Tienda,
    modo: IDBTransactionMode,
    accion: (s: IDBObjectStore) => IDBRequest<T> | void
  ): Promise<T> {
    const bd = await this.abrir();
    return new Promise<T>((resolve, reject) => {
      const tx = bd.transaction(tienda, modo);
      const req = accion(tx.objectStore(tienda));
      // Solo `oncomplete` garantiza que quedó escrito.
      tx.oncomplete = () => resolve((req ? req.result : undefined) as T);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("Escritura cancelada"));
    });
  }

  operaciones() {
    return this.usar<Operacion[]>("operaciones", "readonly", (s) => s.getAll());
  }
  async guardarOperacion(op: Operacion) {
    await this.usar("operaciones", "readwrite", (s) => s.put(op));
  }
  async borrarOperacion(id: string) {
    await this.usar("operaciones", "readwrite", (s) => s.delete(id));
  }
  foto(id: string) {
    return this.usar<Foto | undefined>("fotos", "readonly", (s) => s.get(id));
  }
  async guardarFoto(foto: Foto) {
    await this.usar("fotos", "readwrite", (s) => s.put(foto));
  }
  async borrarFoto(id: string) {
    await this.usar("fotos", "readwrite", (s) => s.delete(id));
  }
  lectura(clave: string) {
    return this.usar<Lectura | undefined>("lecturas", "readonly", (s) => s.get(clave));
  }
  async guardarLectura(lectura: Lectura) {
    await this.usar("lecturas", "readwrite", (s) => s.put(lectura));
  }
  async limpiarLecturas({ uid, antesDe }: { uid?: string; antesDe?: number }) {
    await this.usar("lecturas", "readwrite", (s) => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const l = cursor.value as Lectura;
        if ((uid && l.uid === uid) || (antesDe && l.leidaEn < antesDe)) cursor.delete();
        cursor.continue();
      };
    });
  }
}

export class AlmacenMemoria implements Almacen {
  ops = new Map<string, Operacion>();
  fotos = new Map<string, Foto>();
  lecturas = new Map<string, Lectura>();

  async operaciones() {
    return Array.from(this.ops.values()).map((o) => ({ ...o }));
  }
  async guardarOperacion(op: Operacion) {
    this.ops.set(op.id, { ...op });
  }
  async borrarOperacion(id: string) {
    this.ops.delete(id);
  }
  async foto(id: string) {
    return this.fotos.get(id);
  }
  async guardarFoto(foto: Foto) {
    this.fotos.set(foto.id, foto);
  }
  async borrarFoto(id: string) {
    this.fotos.delete(id);
  }
  async lectura(clave: string) {
    return this.lecturas.get(clave);
  }
  async guardarLectura(lectura: Lectura) {
    this.lecturas.set(lectura.clave, lectura);
  }
  async limpiarLecturas({ uid, antesDe }: { uid?: string; antesDe?: number }) {
    this.lecturas.forEach((l, k) => {
      if ((uid && l.uid === uid) || (antesDe && l.leidaEn < antesDe)) this.lecturas.delete(k);
    });
  }
}

let almacen: Almacen | null = null;

/** Sin IndexedDB (p. ej. navegación privada) no se promete guardar nada. */
export function hayAlmacen(): boolean {
  return almacen !== null || typeof indexedDB !== "undefined";
}

export function obtenerAlmacen(): Almacen {
  if (!almacen) almacen = new AlmacenIndexedDb();
  return almacen;
}

export function usarAlmacen(nuevo: Almacen | null): void {
  almacen = nuevo;
}
