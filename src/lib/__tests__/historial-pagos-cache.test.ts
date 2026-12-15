import { historialIncluyeLiquidacion } from "@/lib/historial-pagos-cache";
import type { PagoHistorialClienteItem } from "@/lib/empresa-api";

const pago = (prestamoId: string, prestamoEstado: string) =>
  ({ prestamoId, prestamoEstado }) as PagoHistorialClienteItem;

describe("historialIncluyeLiquidacion", () => {
  it("rechaza un historial guardado antes del cobro que liquidó el préstamo", () => {
    expect(historialIncluyeLiquidacion([pago("p1", "activo")], ["p1"])).toBe(false);
    expect(historialIncluyeLiquidacion([], ["p1"])).toBe(false);
  });

  it("exige que todos los préstamos liquidados estén reflejados", () => {
    const pagos = [pago("p1", "pagado"), pago("p2", "activo")];
    expect(historialIncluyeLiquidacion(pagos, ["p1"])).toBe(true);
    expect(historialIncluyeLiquidacion(pagos, ["p1", "p2"])).toBe(false);
  });

  it("sin préstamos liquidados acepta cualquier historial guardado", () => {
    expect(historialIncluyeLiquidacion([pago("p1", "activo")], [])).toBe(true);
  });
});
