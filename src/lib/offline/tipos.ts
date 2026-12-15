export type TipoOperacion =
  | "pago"
  | "no_pago"
  | "pasa_mas_tarde"
  | "perdida"
  | "anular_pago"
  | "crear_cliente"
  | "editar_cliente"
  | "moroso_cliente"
  | "eliminar_cliente"
  | "crear_prestamo"
  | "eliminar_prestamo"
  | "solicitar_prestamo"
  | "aprobar_solicitud"
  | "rechazar_solicitud"
  | "crear_gasto"
  | "crear_ruta"
  | "asignar_base"
  | "invertir_ruta"
  | "invertir_admin"
  | "ingresar_base"
  | "invertir_empresa"
  | "transferir_admin"
  | "entregar_reporte";

export type Cuerpo = Record<string, unknown>;

/**
 * - `pendiente`: falta enviarla.
 * - `revisar`: el servidor la rechazó; decide una persona.
 * - `hecha`: confirmada. Se conserva un tiempo para que una lectura guardada
 *   antes de ella no muestre el saldo viejo.
 */
export type EstadoOperacion = "pendiente" | "revisar" | "hecha";

export type Operacion = {
  /** UUID. Es también la clave de idempotencia y el id de lo que se crea. */
  id: string;
  /** Orden de registro en este dispositivo. */
  seq: number;
  uid: string;
  tipo: TipoOperacion;
  metodo: string;
  url: string;
  cuerpo: Cuerpo;
  /** Préstamo, cliente, solicitud, ruta o pago sobre el que actúa. */
  objetivoId: string | null;
  titulo: string;
  detalle: string;
  /** Datos del momento del registro que el servidor no recibe (nombre, saldo). */
  contexto: {
    clienteId?: string;
    clienteNombre?: string;
    rutaId?: string;
    saldoAntes?: number;
    prestamoId?: string;
    monto?: number;
    /** Quien registra cobra a la caja de la ruta (administrador) o a la propia. */
    esTrabajador?: boolean;
  };
  creadaEn: number;
  estado: EstadoOperacion;
  intentos: number;
  fallosServidor: number;
  motivo?: string;
  respuesta?: Cuerpo;
  confirmadaEn?: number;
};

export type Lectura = {
  clave: string;
  uid: string;
  url: string;
  cuerpo: unknown;
  /** Inicio de la petición: lo confirmado después puede no estar incluido. */
  leidaEn: number;
};

export type Foto = {
  id: string;
  uid: string;
  carpeta: string;
  blob: Blob;
  extension: string;
  creadaEn: number;
};

export const PREFIJO_FOTO = "offline-foto:";

export const MSG_REQUIERE_INTERNET =
  "Esta función necesita internet. Conéctate e inténtalo de nuevo.";
export const MSG_SIN_DATOS_GUARDADOS =
  "Sin conexión. Esta información no está guardada en el dispositivo.";
export const MSG_GUARDADO_OFFLINE =
  "Guardado en el dispositivo. Se enviará cuando haya conexión.";
