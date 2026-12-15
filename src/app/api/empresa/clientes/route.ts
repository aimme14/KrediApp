import { NextRequest, NextResponse } from "next/server";
import { FieldValue, type CollectionReference, type DocumentReference, type QuerySnapshot, type DocumentData } from "firebase-admin/firestore";
import { getAdminFirestore } from "@/lib/firebase-admin";
import { getApiUser, type ApiUser } from "@/lib/api-auth";
import {
  EMPRESAS_COLLECTION,
  CLIENTES_SUBCOLLECTION,
  RUTAS_SUBCOLLECTION,
  USUARIOS_SUBCOLLECTION,
  USERS_COLLECTION,
} from "@/lib/empresas-db";
import { idDocumentoDesdeClave } from "@/lib/financial-idempotency";
import { runIdempotentRoute } from "@/lib/idempotent-route";

const COUNTERS_COLLECTION = "counters";

/** Parsea codigo de ruta RT-001-002 → { adminNumStr: "001", rutaNumStr: "002" } o null */
function parseRutaCodigo(codigo: string | undefined): { adminNumStr: string; rutaNumStr: string } | null {
  if (typeof codigo !== "string") return null;
  const match = codigo.match(/^RT-(\d{1,3})-(\d{1,3})$/);
  if (!match) return null;
  return {
    adminNumStr: match[1].padStart(3, "0"),
    rutaNumStr: match[2].padStart(3, "0"),
  };
}

type ClienteListRow = {
  id: string;
  nombre: string;
  ubicacion: string;
  direccion: string;
  telefono: string;
  cedula: string;
  rutaId: string;
  adminId: string;
  prestamo_activo: boolean;
  moroso: boolean;
  fechaCreacion: Date | null;
  codigo?: string;
};

function mapClienteDoc(d: { id: string; data: () => DocumentData | undefined }): ClienteListRow {
  const data = d.data() ?? {};
  const fc = data.fechaCreacion as { toDate?: () => Date } | Date | null | undefined;
  let fechaCreacion: Date | null = null;
  if (fc && typeof (fc as { toDate?: () => Date }).toDate === "function") {
    fechaCreacion = (fc as { toDate: () => Date }).toDate();
  } else if (fc instanceof Date) {
    fechaCreacion = fc;
  }
  return {
    id: d.id,
    nombre: String(data.nombre ?? ""),
    ubicacion: String(data.ubicacion ?? ""),
    direccion: String(data.direccion ?? ""),
    telefono: String(data.telefono ?? ""),
    cedula: String(data.cedula ?? ""),
    rutaId: String(data.rutaId ?? ""),
    adminId: String(data.adminId ?? ""),
    prestamo_activo: data.prestamo_activo === true,
    moroso: data.moroso === true,
    fechaCreacion,
    codigo: data.codigo != null ? String(data.codigo) : undefined,
  };
}

function clienteInScope(
  c: ClienteListRow,
  apiUser: ApiUser,
  rutaIdsDelAdmin?: Set<string>
): boolean {
  if (apiUser.role === "empleado") {
    return Boolean(apiUser.rutaId && c.rutaId === apiUser.rutaId);
  }
  if (apiUser.role === "jefe") return true;
  if (c.adminId === apiUser.uid) return true;
  if (rutaIdsDelAdmin && c.rutaId && rutaIdsDelAdmin.has(c.rutaId)) return true;
  return false;
}

/**
 * Búsqueda puntual por cédula o código (igualdad). 1–2 queries, sin scan.
 * Códigos cortos "002-045" se expanden a CL-{adminNum}-002-045.
 */
async function buscarClienteExacto(
  apiUser: ApiUser,
  col: CollectionReference,
  empresaRef: DocumentReference,
  qRaw: string
): Promise<NextResponse> {
  const q = qRaw.trim();
  if (!q) {
    return NextResponse.json({ error: "Indica cédula o código para buscar" }, { status: 400 });
  }

  let rutaIdsDelAdmin: Set<string> | undefined;
  if (apiUser.role === "admin" || apiUser.role === "adminEmpresa") {
    const rutasSnap = await empresaRef
      .collection(RUTAS_SUBCOLLECTION)
      .where("adminId", "==", apiUser.uid)
      .get();
    rutaIdsDelAdmin = new Set(rutasSnap.docs.map((d) => d.id));
  }

  const byId = new Map<string, ClienteListRow>();
  const addSnap = (snap: QuerySnapshot) => {
    for (const doc of snap.docs) {
      const row = mapClienteDoc(doc);
      if (clienteInScope(row, apiUser, rutaIdsDelAdmin)) byId.set(row.id, row);
    }
  };

  const codigoFull = q.match(/^CL-(\d{1,3})-(\d{1,3})-(\d{1,3})$/i);
  const codigoCorto = q.match(/^(\d{1,3})-(\d{1,3})$/);

  if (codigoFull || codigoCorto) {
    let codigoExact: string;
    if (codigoFull) {
      codigoExact = `CL-${codigoFull[1].padStart(3, "0")}-${codigoFull[2].padStart(3, "0")}-${codigoFull[3].padStart(3, "0")}`;
    } else {
      const adminSnap = await empresaRef.collection(USUARIOS_SUBCOLLECTION).doc(apiUser.uid).get();
      const adminData = adminSnap.data() as { adminNum?: number; codigo?: string } | undefined;
      let adminNum = 0;
      if (typeof adminData?.adminNum === "number") adminNum = adminData.adminNum;
      else if (typeof adminData?.codigo === "string") {
        const m = adminData.codigo.match(/^(?:AD|AE)-(\d+)$/i);
        if (m) adminNum = parseInt(m[1], 10);
      }
      codigoExact = `CL-${String(adminNum).padStart(3, "0")}-${codigoCorto![1].padStart(3, "0")}-${codigoCorto![2].padStart(3, "0")}`;
    }
    addSnap(await col.where("codigo", "==", codigoExact).limit(5).get());
  } else {
    const variants = Array.from(
      new Set([q, q.replace(/\D/g, "")].filter((v) => v.length > 0))
    );
    const snaps = await Promise.all(
      variants.map((ced) => col.where("cedula", "==", ced).limit(5).get())
    );
    for (const snap of snaps) addSnap(snap);
  }

  const list = Array.from(byId.values()).sort((a, b) =>
    (a.nombre ?? "").localeCompare(b.nombre ?? "", "es", { sensitivity: "base" })
  );
  const clientes = list.map((c) => ({
    ...c,
    fechaCreacion: c.fechaCreacion?.toISOString?.() ?? null,
  }));

  return NextResponse.json({ clientes });
}

/** GET: lista clientes. Empleado: solo los de su ruta. Admin/Jefe: ?rutaId= opcional.
 *  ?q= cédula o código exacto → búsqueda puntual barata (sin listar 200). */
export async function GET(request: NextRequest) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const rutaIdParam = searchParams.get("rutaId");
  const soloMorosos = searchParams.get("moroso") === "true";
  const qParam = searchParams.get("q")?.trim() ?? "";

  const db = getAdminFirestore();
  const empresaRef = db.collection(EMPRESAS_COLLECTION).doc(apiUser.empresaId);
  const col = empresaRef.collection(CLIENTES_SUBCOLLECTION);

  if (qParam) {
    return buscarClienteExacto(apiUser, col, empresaRef, qParam);
  }

  let list: Array<{
    id: string;
    nombre: string;
    ubicacion: string;
    direccion: string;
    telefono: string;
    cedula: string;
    rutaId: string;
    adminId: string;
    prestamo_activo: boolean;
    moroso: boolean;
    fechaCreacion: Date | null;
    codigo?: string;
  }> = [];

  if (apiUser.role === "empleado" && apiUser.rutaId) {
    const snap = await col.where("rutaId", "==", apiUser.rutaId).limit(200).get();
    list = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        nombre: data.nombre ?? "",
        ubicacion: data.ubicacion ?? "",
        direccion: data.direccion ?? "",
        telefono: data.telefono ?? "",
        cedula: data.cedula ?? "",
        rutaId: data.rutaId ?? "",
        adminId: data.adminId ?? "",
        prestamo_activo: data.prestamo_activo === true,
        moroso: data.moroso === true,
        fechaCreacion: data.fechaCreacion?.toDate?.() ?? null,
        codigo: data.codigo ?? undefined,
      };
    });
  } else {
    // Admin/Jefe: clientes con adminId == uid Y además clientes de sus rutas (por si adminId quedó mal en algún cliente)
    const [snapByAdmin, rutasSnap] = await Promise.all([
      col.where("adminId", "==", apiUser.uid).limit(200).get(),
      empresaRef
        .collection(RUTAS_SUBCOLLECTION)
        .where("adminId", "==", apiUser.uid)
        .get(),
    ]);
    const rutaIds = rutasSnap.docs.map((d) => d.id);
    const byId = new Map<string, (typeof list)[0]>();
    /** Convierte valor Firestore (Timestamp o Date) a Date | null */
    const toDateOrNull = (v: unknown): Date | null => {
      if (v == null) return null;
      const t = v as { toDate?: () => Date };
      return typeof t.toDate === "function" ? t.toDate() : null;
    };
    const add = (d: { id: string; data: () => Record<string, unknown> | undefined }) => {
      const data = d.data();
      const item: (typeof list)[0] = {
        id: d.id,
        nombre: String(data?.nombre ?? ""),
        ubicacion: String(data?.ubicacion ?? ""),
        direccion: String(data?.direccion ?? ""),
        telefono: String(data?.telefono ?? ""),
        cedula: String(data?.cedula ?? ""),
        rutaId: String(data?.rutaId ?? ""),
        adminId: String(data?.adminId ?? ""),
        prestamo_activo: data?.prestamo_activo === true,
        moroso: data?.moroso === true,
        fechaCreacion: toDateOrNull(data?.fechaCreacion) ?? null,
        codigo: data?.codigo != null ? String(data.codigo) : undefined,
      };
      byId.set(d.id, item);
    };
    snapByAdmin.docs.forEach(add);
    if (rutaIds.length > 0) {
      const limitIn = 30;
      const chunks: string[][] = [];
      for (let i = 0; i < rutaIds.length; i += limitIn) {
        chunks.push(rutaIds.slice(i, i + limitIn));
      }
      const chunkSnaps = await Promise.all(
        chunks.map((chunk) => col.where("rutaId", "in", chunk).limit(200).get())
      );
      for (const snapByRuta of chunkSnaps) {
        snapByRuta.docs.forEach(add);
      }
    }
    list = Array.from(byId.values());
  }

  if (apiUser.role !== "empleado" && rutaIdParam) {
    list = list.filter((c) => c.rutaId === rutaIdParam);
  }
  if (soloMorosos) {
    list = list.filter((c) => c.moroso);
  }
  list.sort((a, b) =>
    (a.nombre ?? "").localeCompare(b.nombre ?? "", "es", { sensitivity: "base" })
  );
  const clientes = list.map((c) => ({ ...c, fechaCreacion: c.fechaCreacion?.toISOString?.() ?? null }));

  return NextResponse.json({ clientes });
}

/** POST: crea un cliente. Empleado: se anexa a su ruta y adminId del trabajador */
export async function POST(request: NextRequest) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const body = await request.json();
  const { nombre, ubicacion, direccion, telefono, cedula, rutaId, idempotencyKey } = body as {
    nombre?: string;
    ubicacion?: string;
    direccion?: string;
    telefono?: string;
    cedula?: string;
    rutaId?: string;
    idempotencyKey?: string;
  };

  if (!nombre || typeof nombre !== "string" || !nombre.trim()) {
    return NextResponse.json({ error: "El nombre es obligatorio" }, { status: 400 });
  }

  const db = getAdminFirestore();
  const now = new Date();
  const clientesCol = db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(CLIENTES_SUBCOLLECTION);
  const idPropuesto = idDocumentoDesdeClave(idempotencyKey);
  const ref = idPropuesto ? clientesCol.doc(idPropuesto) : clientesCol.doc();

  const rutaFinal = apiUser.role === "empleado" && apiUser.rutaId
    ? apiUser.rutaId
    : (rutaId && typeof rutaId === "string" && rutaId.trim() ? rutaId.trim() : null);
  if (!rutaFinal) {
    return NextResponse.json({ error: "La ruta es obligatoria" }, { status: 400 });
  }

  // Código CL-{adminNum}-{rutaNum}-{clienteNum}: desde codigo de la ruta + contador por ruta
  let adminNumStr = "000";
  let rutaNumStr = "000";
  const rutaSnap = await db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(RUTAS_SUBCOLLECTION)
    .doc(rutaFinal)
    .get();
  const rutaData = rutaSnap.data();
  const parsed = parseRutaCodigo(rutaData?.codigo);

  // adminId del cliente: si es empleado, usar su adminId o el de la ruta (para que el admin vea estos clientes)
  const adminIdFinal =
    apiUser.role === "empleado"
      ? (apiUser.adminId || (rutaData?.adminId as string | undefined) || apiUser.uid)
      : apiUser.uid;
  if (parsed) {
    adminNumStr = parsed.adminNumStr;
    rutaNumStr = parsed.rutaNumStr;
  }

  const counterRef = db.collection(COUNTERS_COLLECTION).doc(`clientes_${rutaFinal}`);

  const userSnapEmp = await db.collection(USERS_COLLECTION).doc(apiUser.uid).get();
  const creadoPorNombre =
    (userSnapEmp.data()?.displayName as string)?.trim() ||
    (userSnapEmp.data()?.email as string)?.trim() ||
    apiUser.uid;

  const usuarioRef = db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(USUARIOS_SUBCOLLECTION)
    .doc(adminIdFinal);

  return runIdempotentRoute({
    db,
    empresaId: apiUser.empresaId,
    key: idempotencyKey,
    endpoint: "clientes:create",
    uid: apiUser.uid,
    handler: async (marca) => {
      await db.runTransaction(async (tx) => {
        const counterSnap = await tx.get(counterRef);
        const clienteNum = (counterSnap.data()?.lastNum ?? 0) + 1;
        tx.set(counterRef, { lastNum: clienteNum }, { merge: true });
        tx.create(ref, {
          nombre: nombre.trim(),
          ubicacion: (ubicacion ?? "").trim() || "",
          direccion: (direccion ?? "").trim() || "",
          telefono: (telefono ?? "").trim() || "",
          cedula: (cedula ?? "").trim() || "",
          rutaId: rutaFinal,
          adminId: adminIdFinal,
          prestamo_activo: false,
          moroso: false,
          fechaCreacion: now,
          codigo: `CL-${adminNumStr}-${rutaNumStr}-${String(clienteNum).padStart(3, "0")}`,
          creadoPorUid: apiUser.uid,
          creadoPorRol: apiUser.role,
          creadoPorNombre,
        });
        tx.set(usuarioRef, { totalClientes: FieldValue.increment(1) }, { merge: true });
        marca(tx, { id: ref.id });
      });

      const adminUidCliente = adminIdFinal.trim();
      if (apiUser.role === "empleado" && adminUidCliente) {
        void (async () => {
          try {
            const { getAdminMessaging } = await import("@/lib/firebase-admin");
            const { notifyAdminClienteEmpleado } = await import("@/lib/fcm-notify-admin");
            await notifyAdminClienteEmpleado(getAdminMessaging(), {
              adminUid: adminUidCliente,
              empresaId: apiUser.empresaId,
              empleadoNombre: creadoPorNombre ?? apiUser.uid,
              clienteNombre: nombre.trim(),
              clienteId: ref.id,
            });
          } catch (e) {
            console.warn("[fcm] notify admin cliente:", e);
          }
        })();
      }

      return NextResponse.json({ id: ref.id });
    },
  });
}
