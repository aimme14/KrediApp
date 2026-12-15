import { NextRequest, NextResponse } from "next/server";
import { getAdminFirestore, getAdminMessaging } from "@/lib/firebase-admin";
import { getApiUser } from "@/lib/api-auth";
import { crearSolicitudEntregaReporte } from "@/lib/solicitud-entrega-reporte-admin";
import { notifyAdminEntregaReporte } from "@/lib/fcm-notify-admin";
import { idDocumentoDesdeClave } from "@/lib/financial-idempotency";
import { runIdempotentRoute } from "@/lib/idempotent-route";

const MAX_COMENTARIO_REPORTE = 2000;

/**
 * POST: el trabajador solicita entregar el reporte diario (efectivo de su caja → base de la ruta).
 * El traspaso real ocurre cuando el administrador aprueba la solicitud.
 */
export async function POST(request: NextRequest) {
  const apiUser = await getApiUser(request);
  if (!apiUser) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  if (apiUser.role !== "empleado") {
    return NextResponse.json({ error: "Solo trabajadores" }, { status: 403 });
  }

  let comentarioTrimmed: string | null = null;
  const body = (await request.json().catch(() => ({}))) as {
    comentario?: unknown;
    idempotencyKey?: unknown;
  };
  if (body?.comentario !== undefined && body.comentario !== null) {
    if (typeof body.comentario !== "string") {
      return NextResponse.json({ error: "El comentario debe ser texto" }, { status: 400 });
    }
    const t = body.comentario.trim();
    if (t.length > MAX_COMENTARIO_REPORTE) {
      return NextResponse.json(
        { error: `El comentario no puede superar ${MAX_COMENTARIO_REPORTE} caracteres` },
        { status: 400 }
      );
    }
    comentarioTrimmed = t.length > 0 ? t : null;
  }

  const db = getAdminFirestore();
  return runIdempotentRoute({
    db,
    empresaId: apiUser.empresaId,
    key: body.idempotencyKey,
    endpoint: "entregar-reporte",
    uid: apiUser.uid,
    handler: async (marca) => {
      try {
        const result = await crearSolicitudEntregaReporte(
          db,
          apiUser.empresaId,
          apiUser.uid,
          comentarioTrimmed,
          { solicitudId: idDocumentoDesdeClave(body.idempotencyKey), marca }
        );

        void (async () => {
          try {
            if (result.adminId?.trim()) {
              await notifyAdminEntregaReporte(getAdminMessaging(), {
                adminUid: result.adminId,
                empresaId: apiUser.empresaId,
                empleadoNombre: result.empleadoNombre ?? "Trabajador",
                monto: result.montoAlSolicitar,
                solicitudId: result.solicitudId,
                rutaNombre: result.rutaNombre ?? "",
              });
            }
          } catch (e) {
            console.warn("[fcm] notify admin entrega reporte:", e);
          }
        })();

        return NextResponse.json({
          ok: true,
          solicitudId: result.solicitudId,
          montoAlSolicitar: result.montoAlSolicitar,
          rutaId: result.rutaId,
          mensaje:
             "",
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Error al solicitar entrega de reporte";
        const status =
          msg.includes("No hay efectivo") ||
          msg.includes("Ya enviaste") ||
          msg.includes("No tienes") ||
          msg.includes("no tiene administrador")
            ? 400
            : 500;
        return NextResponse.json({ error: msg }, { status });
      }
    },
  });
}
