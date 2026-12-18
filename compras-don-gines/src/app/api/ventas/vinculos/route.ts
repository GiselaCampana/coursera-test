import { NextResponse } from "next/server";
import { requireUser, hasPermission } from "@/lib/auth/session";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { handle } from "@/lib/api";
import { PERMISSIONS } from "@/lib/auth/permissions";
import {
  confirmarVinculo,
  vistaPreviaDeVinculos,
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
    /* 18/12/2026: con `?documento=`, sólo los artículos de ese comprobante. */
    const documento =
      new URL(request.url).searchParams.get("documento")?.trim() || undefined;
    return NextResponse.json(
      await vistaPreviaDeVinculos(documento ? { documentId: documento } : {}),
    );
  });
}

/** Confirma un vínculo. Una coincidencia automática no vincula sola. */
export async function POST(request: Request) {
  return handle(async () => {
    const user = await requireUser();
    const cuerpo = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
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
