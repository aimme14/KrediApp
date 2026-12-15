import { NextRequest, NextResponse } from "next/server";
import { getAdminFirestore } from "@/lib/firebase-admin";
import { getApiUser } from "@/lib/api-auth";
import { asignarBaseCajaRutaAEmpleado } from "@/lib/asignar-base-ruta-empleado-admin";
import { isAdminPanelApiUser } from "@/lib/admin-panel-role";
import { runIdempotent } from "@/lib/financial-idempotency";

/** POST: traspasa efectivo de la base de la ruta (cajaRuta) a la base del trabajador. Solo admin dueño de la ruta. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ rutaId: string }> }
) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  if (!isAdminPanelApiUser(apiUser)) {
    return NextResponse.json({ error: "Solo administradores" }, { status: 403 });
  }

  const { rutaId } = await params;
  if (!rutaId || typeof rutaId !== "string") {
    return NextResponse.json({ error: "Ruta no válida" }, { status: 400 });
  }

  const body = await request.json().catch(() => ({}));
  const empleadoUid =
    typeof body.empleadoUid === "string" ? body.empleadoUid.trim() : "";
  const monto = typeof body.monto === "number" ? body.monto : NaN;

  if (!empleadoUid) {
    return NextResponse.json({ error: "empleadoUid es obligatorio" }, { status: 400 });
  }
  if (!Number.isFinite(monto) || monto <= 0) {
    return NextResponse.json({ error: "El monto debe ser un número mayor a cero" }, { status: 400 });
  }

  const db = getAdminFirestore();
  const outcome = await runIdempotent({
    db,
    empresaId: apiUser.empresaId,
    key: typeof body.idempotencyKey === "string" ? body.idempotencyKey : null,
    endpoint: `rutas:${rutaId}:asignar-base-empleado`,
    uid: apiUser.uid,
    handler: async (marca) => {
      try {
        const result = await asignarBaseCajaRutaAEmpleado(
          db,
          apiUser.empresaId,
          apiUser.uid,
          rutaId,
          empleadoUid,
          monto,
          marca
        );
        return { status: 200, payload: { ...result } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Error al asignar base";
        const status =
          msg.includes("no está asignado") ||
          msg.includes("Solo puedes") ||
          msg.includes("Saldo insuficiente") ||
          msg.includes("Datos incompletos")
            ? 400
            : 500;
        return { status, payload: { error: msg } };
      }
    },
  });
  return NextResponse.json(outcome.payload, { status: outcome.status });
}
