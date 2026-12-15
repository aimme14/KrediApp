/**
 * Lo que la app tiene en pantalla ahora mismo. La cola lo usa para nombrar una
 * operación («Cobro a Marta») y para calcular el saldo sin preguntar al servidor.
 */

import type { ClienteItem, PrestamoItem, RutaItem } from "@/lib/empresa-api";

type Conocidos = {
  clientes: ClienteItem[];
  prestamos: PrestamoItem[];
  rutas: Pick<RutaItem, "id" | "nombre">[];
  esTrabajador: boolean;
  rutaId: string;
  adminId: string;
};

const VACIO: Conocidos = {
  clientes: [],
  prestamos: [],
  rutas: [],
  esTrabajador: false,
  rutaId: "",
  adminId: "",
};
let conocidos: Conocidos = VACIO;

export function recordarDatos(datos: Partial<Conocidos>): void {
  conocidos = { ...conocidos, ...datos };
}

export function olvidarDatos(): void {
  conocidos = VACIO;
}

export function datosConocidos(): Conocidos {
  return conocidos;
}
