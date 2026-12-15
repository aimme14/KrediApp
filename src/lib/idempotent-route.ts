import { NextResponse } from "next/server";
import type { Firestore } from "firebase-admin/firestore";
import { runIdempotent, type MarcaCommit } from "@/lib/financial-idempotency";

/** `runIdempotent` para handlers que ya responden con `NextResponse`. */
export async function runIdempotentRoute(params: {
  db: Firestore;
  empresaId: string;
  key: unknown;
  endpoint: string;
  uid: string;
  handler: (marca: MarcaCommit) => Promise<NextResponse>;
}): Promise<NextResponse> {
  const outcome = await runIdempotent({
    ...params,
    key: typeof params.key === "string" ? params.key : null,
    handler: async (marca) => {
      const res = await params.handler(marca);
      return { status: res.status, payload: (await res.json()) as Record<string, unknown> };
    },
  });
  return NextResponse.json(outcome.payload, { status: outcome.status });
}
