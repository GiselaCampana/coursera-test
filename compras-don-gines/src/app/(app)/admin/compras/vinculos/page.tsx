import type { Metadata } from "next";
import Link from "next/link";
import { requireUserOrRedirect, hasPermission } from "@/lib/auth/session";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { exigirPerfilAdministrativo } from "@/lib/auth/perfiles";
import { prisma } from "@/lib/db";
import { VinculosConCaja } from "./VinculosConCaja";

export const metadata: Metadata = { title: "Vincular con Caja" };
export const dynamic = "force-dynamic";

/**
 * **Vincular los artículos de Compras con el maestro de Caja (18/12/2026).**
 *
 * Un costo sólo viaja a Caja con el identificador estable del artículo de Caja: sin vínculo, el
 * renglón queda pendiente. Esta pantalla lee el maestro de Caja (sólo lectura, sin precios) y
 * propone para cada artículo su candidato por PLU o por código; una persona lo confirma, elige
 * otro o lo deja a revisión. Arranca por la factura autorizada antes del pase (Los Calvos), que es
 * la que hay que poder confirmar primero.
 */
export default async function PaginaVinculosConCaja() {
  const user = await requireUserOrRedirect();
  exigirPerfilAdministrativo(user);
  if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
    return (
      <p className="medio">
        No tenés permiso para vincular artículos con Caja.
      </p>
    );
  }

  /* La factura autorizada antes del pase, si está configurada: va primero. */
  let autorizada: { id: string; titulo: string } | null = null;
  try {
    const valor = JSON.parse(
      process.env.VENTAS_BORRADOR_REAL_PREVIO ?? "null",
    ) as {
      id?: unknown;
    } | null;
    if (valor && typeof valor.id === "string") {
      const doc = await prisma.document.findUnique({
        where: { id: valor.id },
        select: {
          id: true,
          pointOfSale: true,
          number: true,
          supplier: { select: { tradeName: true } },
        },
      });
      if (doc) {
        autorizada = {
          id: doc.id,
          titulo: `${doc.supplier?.tradeName ?? "Proveedor"} · ${[doc.pointOfSale, doc.number].filter(Boolean).join("-")}`,
        };
      }
    }
  } catch {
    autorizada = null;
  }

  return (
    <>
      <p className="chico">
        <Link href="/admin">Admin</Link> ›{" "}
        <Link href="/admin/compras">Compras</Link> › Vincular con Caja
      </p>
      <h1>Vincular con Caja</h1>
      <p className="medio">
        Cada artículo de Compras se ata a su artículo de Caja. Sólo los
        vinculados mandan su costo; el resto queda pendiente, sin cambiar nada
        en Caja.
      </p>
      <VinculosConCaja autorizada={autorizada} />
    </>
  );
}
