import { NextRequest, NextResponse } from "next/server";
import { getAdminFirestore } from "@/lib/firebase-admin";
import { getApiUser } from "@/lib/api-auth";
import { EMPRESAS_COLLECTION, RUTAS_SUBCOLLECTION, USERS_COLLECTION } from "@/lib/empresas-db";
import {
  empleadoAsignadoEnDocumentoRuta,
  rutaIdsConEmpleadoEnUsuarios,
} from "@/lib/ruta-empleado-ocupada";
import { applyDescontarCajaAdminEnTx, cajaAdminRef } from "@/lib/admin-capital";
import { computeCapitalTotalRutaDesdeSaldos } from "@/lib/capital-formulas";
import { upsertCapitalRutaSnapshot } from "@/lib/capital-ruta-snapshot";
import { isAdminPanelApiUser } from "@/lib/admin-panel-role";
import { idDocumentoDesdeClave } from "@/lib/financial-idempotency";
import { runIdempotentRoute } from "@/lib/idempotent-route";

const COUNTERS_COLLECTION = "counters";

/** Obtiene el número de admin (001, 002...) desde adminNum o parseando codigo AD-001 */
function getAdminNumForRuta(data: Record<string, unknown> | undefined): number {
  if (!data) return 0;
  if (data.adminNum != null && typeof data.adminNum === "number") return data.adminNum;
  const codigo = data.codigo;
  if (typeof codigo === "string") {
    const match = codigo.match(/^AD-(\d+)$/);
    if (match) return parseInt(match[1], 10);
  }
  return 0;
}

/** GET: lista rutas (admin: solo las suyas por adminId; jefe/empleado: todas las de la empresa) */
export async function GET(request: NextRequest) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const db = getAdminFirestore();
  const sinEmpleado =
    request.nextUrl.searchParams.get("sinEmpleado") === "true" ||
    request.nextUrl.searchParams.get("sinEmpleado") === "1";

  const rutasCol = db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(RUTAS_SUBCOLLECTION);

  const snap =
    isAdminPanelApiUser(apiUser)
      ? await rutasCol.where("adminId", "==", apiUser.uid).get()
      : await rutasCol.get();

  let rutaIdsOcupadasUsuarios: Set<string> | null = null;
  if (sinEmpleado) {
    rutaIdsOcupadasUsuarios = await rutaIdsConEmpleadoEnUsuarios(db, apiUser.empresaId);
  }

  const docsFiltrados = sinEmpleado
    ? snap.docs.filter((d) => {
        const data = d.data() as Record<string, unknown>;
        if (empleadoAsignadoEnDocumentoRuta(data)) return false;
        if (rutaIdsOcupadasUsuarios!.has(d.id)) return false;
        return true;
      })
    : snap.docs;

  const list = docsFiltrados.map((d) => {
    const data = d.data();
    const cajaRuta = typeof data.cajaRuta === "number" ? data.cajaRuta : 0;
    const cajasEmpleados = typeof data.cajasEmpleados === "number" ? data.cajasEmpleados : 0;
    const inversiones = typeof data.inversiones === "number" ? data.inversiones : 0;
    const ganancias = typeof data.ganancias === "number" ? data.ganancias : 0;
    const perdidas = typeof data.perdidas === "number" ? data.perdidas : 0;
    const capitalTotalRaw =
      typeof data.capitalTotal === "number"
        ? data.capitalTotal
        : computeCapitalTotalRutaDesdeSaldos({
            cajaRuta,
            cajasEmpleados,
            inversiones,
            perdidas,
          });
    return {
      id: d.id,
      nombre: data.nombre ?? "",
      ubicacion: data.ubicacion ?? "",
      base: data.base ?? "",
      descripcion: data.descripcion ?? "",
      adminId: data.adminId ?? "",
      empleadoId: data.empleadoId ?? "",
      fechaCreacion: data.fechaCreacion?.toDate?.() ?? null,
      codigo: data.codigo ?? undefined,
      cajaRuta,
      cajasEmpleados,
      inversiones,
      ganancias,
      capitalTotal: Math.round(capitalTotalRaw * 100) / 100,
    };
  });

  list.sort((a, b) => (b.fechaCreacion ? new Date(b.fechaCreacion).getTime() : 0) - (a.fechaCreacion ? new Date(a.fechaCreacion).getTime() : 0));
  const rutas = list.map((r) => ({ ...r, fechaCreacion: r.fechaCreacion?.toISOString?.() ?? null }));

  return NextResponse.json({ rutas });
}

/** POST: crea una ruta. Opcional: capitalInicial (sale de la base del admin). */
export async function POST(request: NextRequest) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  if (!isAdminPanelApiUser(apiUser)) {
    return NextResponse.json({ error: "Solo administradores" }, { status: 403 });
  }

  const body = await request.json().catch(() => ({}));
  const { nombre, ubicacion, capitalInicial: capitalInicialBody, idempotencyKey } = body as {
    nombre?: string;
    ubicacion?: string;
    capitalInicial?: number;
    idempotencyKey?: string;
  };

  if (!nombre || typeof nombre !== "string" || !nombre.trim()) {
    return NextResponse.json({ error: "El nombre es obligatorio" }, { status: 400 });
  }

  const capitalInicial = typeof capitalInicialBody === "number" && capitalInicialBody >= 0
    ? capitalInicialBody
    : 0;

  const db = getAdminFirestore();
  const now = new Date();

  // `adminNum` es un dato estático del perfil: leerlo fuera de la transacción
  // no introduce carreras y evita bloquear un documento de otra colección.
  const adminSnap = await db.collection(USERS_COLLECTION).doc(apiUser.uid).get();
  const adminNum = getAdminNumForRuta(adminSnap.data());

  const counterRef = db.collection(COUNTERS_COLLECTION).doc(`rutas_${apiUser.uid}`);
  const adminRef = cajaAdminRef(db, apiUser.empresaId, apiUser.uid);
  const rutasCol = db
    .collection(EMPRESAS_COLLECTION)
    .doc(apiUser.empresaId)
    .collection(RUTAS_SUBCOLLECTION);
  const idPropuesto = idDocumentoDesdeClave(idempotencyKey);
  const ref = idPropuesto ? rutasCol.doc(idPropuesto) : rutasCol.doc();

  const zonaId = (ubicacion ?? "").trim() || "";

  return runIdempotentRoute({
    db,
    empresaId: apiUser.empresaId,
    key: idempotencyKey,
    endpoint: "rutas:create",
    uid: apiUser.uid,
    handler: async (marca) => {
      let codigo = "";
      try {
        // Débito de caja, contador y documento de ruta en una sola transacción:
        // antes eran tres operaciones sueltas y un fallo intermedio dejaba la caja
        // descontada sin ruta creada.
        await db.runTransaction(async (tx) => {
          const counterSnap = await tx.get(counterRef);
          const adminCajaSnap =
            capitalInicial > 0 ? await tx.get(adminRef) : null;

          if (capitalInicial > 0 && adminCajaSnap) {
            applyDescontarCajaAdminEnTx(tx, {
              adminRef,
              adminSnap: adminCajaSnap,
              monto: capitalInicial,
              now,
            });
          }

          const lastNum = counterSnap.exists ? (counterSnap.data()?.lastNum ?? 0) : 0;
          const routeNum = lastNum + 1;
          tx.set(counterRef, { lastNum: routeNum }, { merge: true });

          codigo = `RT-${String(adminNum).padStart(3, "0")}-${String(routeNum).padStart(3, "0")}`;

          tx.create(ref, {
            nombre: nombre.trim(),
            ubicacion: zonaId || null,
            base: null,
            descripcion: null,
            adminId: apiUser.uid,
            fechaCreacion: now,
            codigo,
            zonaId,
            empleadosIds: [],
            cajaRuta: capitalInicial,
            cajasEmpleados: 0,
            inversiones: 0,
            capitalTotal: capitalInicial,
            ganancias: 0,
            gastos: 0,
            perdidas: 0,
            ultimaActualizacion: now,
          });
          marca(tx, { id: ref.id });
        });
      } catch (e) {
        return NextResponse.json(
          { error: e instanceof Error ? e.message : "Saldo insuficiente en base del administrador" },
          { status: 400 }
        );
      }

      await upsertCapitalRutaSnapshot(db, apiUser.empresaId, ref.id, {
        nombre: nombre.trim(),
        adminId: apiUser.uid,
        cajaRuta: capitalInicial,
        cajasEmpleados: 0,
        inversiones: 0,
        capitalTotal: capitalInicial,
        ganancias: 0,
        perdidas: 0,
      });

      return NextResponse.json({ id: ref.id });
    },
  });
}
