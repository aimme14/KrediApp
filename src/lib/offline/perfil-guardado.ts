import type { UserProfile } from "@/types/roles";

const CLAVE = "kredi-perfil";

/** Último perfil confirmado, para abrir la app sin conexión. Sin contraseñas ni tokens. */
export function guardarPerfil(perfil: UserProfile): void {
  try {
    localStorage.setItem(CLAVE, JSON.stringify(perfil));
  } catch {
    /* sin almacenamiento: solo se pierde el arranque sin red */
  }
}

export function leerPerfilGuardado(uid: string): UserProfile | null {
  try {
    const p = JSON.parse(localStorage.getItem(CLAVE) ?? "null") as UserProfile | null;
    if (!p || p.uid !== uid) return null;
    return {
      ...p,
      createdAt: new Date(p.createdAt),
      updatedAt: p.updatedAt ? new Date(p.updatedAt) : undefined,
    };
  } catch {
    return null;
  }
}

export function borrarPerfilGuardado(): void {
  try {
    localStorage.removeItem(CLAVE);
  } catch {
    /* nada que borrar */
  }
}
