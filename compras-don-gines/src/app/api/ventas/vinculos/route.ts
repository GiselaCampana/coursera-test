import { NextResponse } from "next/server";
import { requireUser, hasPermission } from "@/lib/auth/session";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { handle } from "@/lib/api";
import { PERMISSIONS } from "@/lib/auth/permissions";
import {
  CONFLICTOS,
  confirmarVinculo,
  confirmarVinculosEnBloque,
  vistaPreviaDeVinculos,
  type EstadoDeFila,
  type TipoDeConflicto,
} from "@/lib/services/ventas/maestro";

/**
 * La vista previa de vinculaciones con el maestro de Ventas. **No escribe.**
 *
 * Lee la exportación del maestro (`VENTAS_MAESTRO_SNAPSHOT`) y devuelve, por
 * artículo local, su posible correspondencia, con qué criterio se encontró y
 * qué hay que mirar antes de confirmar.
 */
export async function GET(request: Request) {
  return handle(async () => {
    const user = await requireUser();
    if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
      throw new ForbiddenError(
        "No tenés permiso para ver las vinculaciones con Ventas.",
      );
    }
    /*
     * Los filtros. Ninguno es obligatorio: sin nada, la lista es el catálogo
     * entero, que es lo que hacía falta para que esto deje de ser la pantalla
     * de un proveedor.
     */
    const q = new URL(request.url).searchParams;
    const documento = q.get("documento")?.trim() || undefined;
    const proveedor = q.get("proveedor")?.trim() || undefined;
    const texto = q.get("q")?.trim() || undefined;
    const crudo = q.get("estado")?.trim();
    const estados = ["CANDIDATO", "A_REVISAR", "SIN_CANDIDATO", "VINCULADO"];
    const estado =
      crudo && estados.includes(crudo) ? (crudo as EstadoDeFila) : undefined;
    /*
     * El tipo de conflicto. Un valor que no esté en la lista se ignora en vez
     * de rechazarse: un filtro mal escrito en la URL tiene que mostrar de más,
     * nunca de menos. Mostrar de menos haría parecer resuelto lo que no lo está.
     */
    const pedido = q.get("conflicto")?.trim();
    const conflicto =
      pedido && (CONFLICTOS as readonly string[]).includes(pedido)
        ? (pedido as TipoDeConflicto)
        : undefined;

    return NextResponse.json(
      await vistaPreviaDeVinculos({
        ...(documento ? { documentId: documento } : {}),
        ...(proveedor ? { supplierId: proveedor } : {}),
        ...(texto ? { texto } : {}),
        ...(estado ? { estado } : {}),
        ...(conflicto ? { conflicto } : {}),
      }),
    );
  });
}

/**
 * Confirma un vínculo, o una tanda de los inequívocos.
 *
 * Con `productIds` es la tanda: sólo entran los que la vista previa marca como
 * CANDIDATO, y hay que decir cuántos se esperaban. Una coincidencia automática
 * nunca vincula sola, ni de a una ni de a cien.
 */
export async function POST(request: Request) {
  return handle(async (): Promise<NextResponse> => {
    const user = await requireUser();
    const cuerpo = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    if (Array.isArray(cuerpo?.productIds)) {
      const productIds = cuerpo.productIds.filter(
        (x): x is string => typeof x === "string",
      );
      if (productIds.length === 0) {
        throw new ValidationError("No viene ningún artículo para vincular.");
      }
      if (typeof cuerpo.esperado !== "number") {
        throw new ValidationError(
          "Falta cuántos se esperaban: sin eso no se puede comprobar que la pantalla y la base digan lo mismo.",
        );
      }
      return NextResponse.json(
        await confirmarVinculosEnBloque(user, {
          productIds,
          esperado: cuerpo.esperado,
          ...(typeof cuerpo.supplierId === "string"
            ? { supplierId: cuerpo.supplierId }
            : {}),
        }),
      );
    }
    const productId =
      typeof cuerpo?.productId === "string" ? cuerpo.productId : null;
    const ventasArticuloId =
      typeof cuerpo?.ventasArticuloId === "string"
        ? cuerpo.ventasArticuloId
        : null;
    const plu = Number(cuerpo?.plu);
    const unidad = cuerpo?.unidadDeVentas === "UNIT" ? "UNIT" : "KG";
    if (!productId || !ventasArticuloId || !Number.isInteger(plu)) {
      throw new ValidationError(
        "Falta el artículo local, el de Ventas o su PLU.",
      );
    }
    const criterio =
      cuerpo?.criterio === "PLU" || cuerpo?.criterio === "CODIGO"
        ? cuerpo.criterio
        : "MANUAL";
    return NextResponse.json(
      await confirmarVinculo(user, {
        productId,
        ventasArticuloId,
        plu,
        unidadDeVentas: unidad,
        criterio,
        ...(typeof cuerpo?.aRevisar === "string"
          ? { aRevisar: cuerpo.aRevisar }
          : {}),
      }),
    );
  });
}
