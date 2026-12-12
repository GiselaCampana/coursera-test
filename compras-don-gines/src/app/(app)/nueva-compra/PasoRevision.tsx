'use client';

import { useEffect, useMemo, useState } from 'react';
import { faltaLaLetra, motivoDeLetraFaltante } from '@/lib/domain/letra-del-comprobante';
import { consistentPerceptionLines, costItems, type RawItem } from '@/lib/domain/costing';
import { validateDocument } from '@/lib/domain/validation';
import { PAYMENT_METHODS, PAYMENT_METHOD_LABEL } from '@/lib/domain/payments';
import { Decimal, formatARS, formatQty } from '@/lib/money';
import { resolverPeso } from '@/lib/domain/pesos';
import { AppError, toUserMessage } from '@/lib/errors';
import { consultar, pedir } from '@/lib/cliente/red';
import { filtrarCatalogo } from '@/lib/catalogo-busqueda';
import {
  admiteDevolucion,
  MOTIVOS_DE_CREDITO,
  MOTIVO_DE_CREDITO_LABEL,
  type MotivoDeCredito,
} from '@/lib/domain/notas-credito';
import { ListaControles, Semaforo } from '@/components/Estado';
import { Pasos } from './NuevaCompra';
import type { ComprobanteRevision, OpcionProducto, OpcionProveedor } from './tipos';

interface Props {
  comprobante: ComprobanteRevision;
  proveedores: OpcionProveedor[];
  productos: OpcionProducto[];
  hoy: string;
  puedeForzar: boolean;
  /** Permiso para fijar la fecha y la forma de pago al guardar. */
  puedeProgramarPagos: boolean;
  paso: 1 | 2 | 3;
  onPaso: (paso: 1 | 2 | 3) => void;
  onVolver: () => void;
  /** Vuelve a leer desde las imágenes guardadas, con el analizador actual. */
  onReleer: () => void;
  onGuardado: (documentId: string) => void;
  onActualizar: (comprobante: ComprobanteRevision) => void;
}

interface ArticuloEditable {
  clave: string;
  renglon: number;
  codigo: string | null;
  descripcion: string;
  cantidad: string;
  /**
   * El neto que entra al inventario.
   *
   * Con `pesoBrutoKg` cargado es una corrección del neto calculado y pide
   * motivo; sin bruto medido es el neto pesado directo.
   */
  pesoRecibidoKg: string;
  pesoBrutoKg: string;
  taraPorBultoKg: string;
  basePesoFacturado: '' | 'NETO' | 'BRUTO';
  pesoFacturadoEsLoPesado: boolean;
  motivoDePeso: string;
  unidad: 'KG' | 'UNIT';
  piezas: string;
  precioUnitario: string;
  /**
   * Importe impreso del renglón, tal como salió del comprobante, y si de
   * verdad salió de ahí. Se conserva aunque se corrija la cantidad: es contra
   * este número que el control verifica que cantidad × precio dé bien.
   */
  bruto: string;
  brutoImpreso: boolean;
  /** false cuando la cantidad no se leyó del comprobante: el cero es un faltante. */
  cantidadImpresa: boolean;
  /** Peso estimado para confirmar. Nunca se escribe solo en la cantidad. */
  pesoSugerido: string | null;
  descuentoPct: string;
  ivaTasa: string;
  productoId: string;
  asociacionOriginal: string;
  /** ¿Se guarda la asociación para las próximas facturas del proveedor? */
  recordar: boolean;
  /**
   * En una nota de crédito: ¿volvió mercadería por este renglón?
   *
   * Se contesta renglón por renglón y arranca en "no". Que exista una nota de
   * crédito no dice nada sobre si algo volvió al proveedor: una bonificación
   * no saca un kilo del mostrador, y descontarla del stock lo dejaría corto
   * para siempre.
   */
  devolucion: boolean;
  /**
   * Cómo se clasifica el renglón, y es una de TRES cosas, no dos.
   *
   * `MERCADERIA` entra al impacto previsto en stock. Un `ExpenseKind` —el real
   * del dominio, no una etiqueta de pantalla— lo saca del impacto y lo deja
   * dentro del total y de la deuda. Y `PENDIENTE` es la tercera: nadie decidió
   * todavía, y **bloquea la aplicación**.
   *
   * Hace falta que PENDIENTE exista y sea distinto de MERCADERIA. Sin él, un
   * renglón que nadie miró se aplicaría como mercadería por omisión, que es
   * justamente la decisión silenciosa que no puede tomar el sistema.
   */
  clasificacion: 'MERCADERIA' | 'PENDIENTE' | 'EMBALAJE' | 'FLETE' | 'OTRO';
}



const vacio = (v: string | null | undefined) => (v === null || v === undefined ? '' : v);

/**
 * Prepara un número para un campo editable.
 *
 * Los valores llegan del servidor en formato canónico, con punto decimal:
 * "2196120.52". Esta es la pantalla donde alguien compara contra el papel, así
 * que tienen que verse como en el papel: "2.196.120,52". Lo que se escribe en
 * el campo se vuelve a interpretar con las reglas argentinas, así que el
 * formato de ida y el de vuelta son el mismo.
 *
 * Las tasas quedan afuera: la bonificación viaja como fracción (0,14) y el
 * recálculo en vivo la lee como tal, no como porcentaje.
 */
const editable = (v: string | null | undefined, decimales = 2) =>
  v === null || v === undefined || v.trim() === '' ? '' : formatQty(v, decimales);

/**
 * ¿Este renglón sigue esperando que alguien lea su cantidad?
 *
 * Son las dos cosas a la vez: que el lector no la trajo y que todavía está en
 * blanco. Una vez que alguien la escribe deja de estar pendiente —el control se
 * apaga y la compra se puede confirmar— pero el renglón conserva la nota de que
 * ese número no salió del comprobante.
 */
const cantidadPendiente = (a: { cantidadImpresa: boolean; cantidad: string }) =>
  !a.cantidadImpresa && a.cantidad.trim() === '';

export function PasoRevision({
  comprobante,
  proveedores,
  productos,
  hoy,
  puedeForzar,
  puedeProgramarPagos,
  paso,
  onPaso,
  onVolver,
  onReleer,
  onGuardado,
}: Props) {
  /**
   * ¿Esto es una carga que empieza en blanco, o el editor de algo ya leído?
   *
   * Una carga manual es un comprobante que **no tiene nada**: ni imágenes ni
   * renglones. Ahí la pantalla arranca por los artículos del proveedor, que es
   * lo único por donde se puede empezar.
   *
   * Los renglones hacen falta en la condición, y no son un detalle. Sin ellos,
   * un comprobante **leído** cuyas imágenes no están —la factura de Ezra que se
   * siembra con sus seis renglones, o un borrador al que alguien le borró las
   * fotos— se abría como si fuera una carga en blanco: título «Carga manual» y
   * la lista de artículos del proveedor por delante, con sus seis renglones ya
   * cargados más abajo. Volver a completar a mano lo que ya se leyó es
   * exactamente lo que esa pantalla no tiene que pedir.
   */
  const cargaManual =
    comprobante.estado === 'BORRADOR' &&
    comprobante.paginas.length === 0 &&
    comprobante.articulos.length === 0;
  const [buscarProveedor, setBuscarProveedor] = useState(false);
  const [revisarArticulos, setRevisarArticulos] = useState(false);
  const [verCatalogo, setVerCatalogo] = useState(false);
  const [busquedaCompra, setBusquedaCompra] = useState('');
  const [proveedorId, setProveedorId] = useState(comprobante.proveedor?.id ?? '');
  const [tipo, setTipo] = useState<'FACTURA' | 'REMITO' | 'NOTA_CREDITO'>(comprobante.tipo);
  const esNotaDeCredito = tipo === 'NOTA_CREDITO';
  const [letra, setLetra] = useState(vacio(comprobante.letra));
  /*
   * Para qué se compró. Arranca en entrega directa, que es el modo de siempre:
   * el camión que descarga en el local. «Compra general» es la compra de la
   * empresa, que se confirma sin asignarle un local arbitrario.
   */
  const [modalidad, setModalidad] = useState<'GENERAL' | 'ENTREGA_DIRECTA'>(
    comprobante.modalidadCompra ?? 'ENTREGA_DIRECTA',
  );
  const [puntoDeVenta, setPuntoDeVenta] = useState(comprobante.puntoDeVenta);
  const [numero, setNumero] = useState(comprobante.numero);
  const [fecha, setFecha] = useState(comprobante.fecha ?? hoy);

  const [resumen, setResumen] = useState({
    grossSubtotal: editable(comprobante.resumen.grossSubtotal),
    discountTotal: editable(comprobante.resumen.discountTotal),
    netTotal: editable(comprobante.resumen.netTotal),
    ivaTotal: editable(comprobante.resumen.ivaTotal),
    perceptionsTotal: editable(comprobante.resumen.perceptionsTotal),
    total: editable(comprobante.resumen.total),
    lineCount: comprobante.resumen.lineCount?.toString() ?? '',
    netWeightKg: editable(comprobante.resumen.netWeightKg),
    totalUnits: editable(comprobante.resumen.totalUnits),
  });

  const [articulos, setArticulos] = useState<ArticuloEditable[]>(() =>
    comprobante.articulos.map((a) => ({
      clave: a.id,
      renglon: a.renglon,
      codigo: a.codigo,
      descripcion: a.descripcion,
      /*
       * Una cantidad que no se leyó arranca en blanco, no en «0,00».
       *
       * `editable('0')` devuelve «0,00», y eso es lo que se veía: un cero con
       * formato de dato, en el mismo lugar donde va un kilaje leído del papel.
       * Quien revisa no tiene con qué distinguirlo de un cero impreso, y el
       * renglón se confirma con cantidad cero e importe entero.
       */
      cantidad: a.cantidadImpresa ? editable(a.cantidad) : '',
      pesoRecibidoKg: editable(a.pesoRecibidoKg),
      pesoBrutoKg: editable(a.pesoBrutoKg),
      taraPorBultoKg: editable(a.taraPorBultoKg),
      basePesoFacturado: a.basePesoFacturado ?? '',
      pesoFacturadoEsLoPesado: a.pesoFacturadoEsLoPesado ?? false,
      motivoDePeso: a.motivoDePeso ?? '',
      cantidadImpresa: a.cantidadImpresa,
      pesoSugerido: a.pesoSugerido,
      unidad: a.unidad,
      piezas: a.piezas?.toString() ?? '',
      precioUnitario: editable(a.precioUnitario),
      bruto: a.bruto,
      brutoImpreso: a.brutoImpreso,
      descuentoPct: a.descuentoPct,
      ivaTasa: a.ivaTasa,
      productoId: a.productoId ?? '',
      asociacionOriginal: a.asociacion,
      devolucion: a.devolucion === true,
      /*
       * ¿Se guarda la asociación para las próximas facturas?
       *
       * Marcado por omisión, porque es lo que uno quiere el 99 % de las veces:
       * asociar a mano el mismo artículo en cada factura es exactamente el
       * trabajo que la aplicación viene a sacarse de encima. Se puede
       * desmarcar cuando la asociación es de este comprobante y nada más —una
       * descripción rara, un artículo que vino por única vez—.
       */
      recordar: true,
      /*
       * Lo que ya está guardado manda. Un renglón sin gasto es mercadería: no
       * se marca PENDIENTE al abrir, porque el OCR ya lo clasificó como
       * mercadería y eso es una decisión tomada. PENDIENTE es para los
       * renglones que una persona agrega y todavía no clasificó.
       */
      clasificacion: a.gasto ?? 'MERCADERIA',
    })),
  );

  /*
   * El alta de un proveedor que todavía no existe, sin salir del comprobante.
   *
   * Cuando aparece una factura de un proveedor nuevo, todo el trabajo ya está
   * hecho: la foto sacada, el OCR corrido, los renglones asociados a mano.
   * Mandar a Configuración → Proveedores en ese momento tira todo eso, así que
   * el alta pasa acá, con lo que se leyó del papel ya cargado en los campos.
   */
  const leido = comprobante.proveedorLeido;
  const [proveedoresDisponibles, setProveedoresDisponibles] = useState(proveedores);
  const [altaProveedorAbierta, setAltaProveedorAbierta] = useState(false);
  const [proveedorNombre, setProveedorNombre] = useState(leido?.nombre ?? '');
  const [proveedorCuit, setProveedorCuit] = useState(leido?.cuit ?? '');
  const [proveedorGuardando, setProveedorGuardando] = useState(false);
  const [proveedorError, setProveedorError] = useState<string | null>(null);
  const [proveedorAviso, setProveedorAviso] = useState<string | null>(null);

  const crearProveedorRapido = async () => {
    setProveedorError(null);
    setProveedorAviso(null);
    setProveedorGuardando(true);
    try {
      const respuesta = await fetch('/api/proveedores/rapido', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nombre: proveedorNombre,
          razonSocial: leido?.nombre ?? null,
          cuit: proveedorCuit || null,
        }),
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) throw new AppError(datos.error ?? 'No pudimos crear el proveedor.');

      setProveedoresDisponibles((prev) =>
        prev.some((p) => p.id === datos.id) ? prev : [...prev, { id: datos.id, nombre: datos.nombre }],
      );
      setProveedorId(datos.id);
      setAltaProveedorAbierta(false);
      /*
       * Si el CUIT ya estaba cargado no se creó nada: se enganchó al que existe.
       * Decirlo importa, porque si no la pantalla mostraría un proveedor con
       * otro nombre que el tipeado y parecería un error.
       */
      if (!datos.creado) {
        setProveedorAviso(
          datos.motivo === 'CUIT'
            ? `Ese CUIT ya estaba cargado como ${datos.nombre}: se usó el proveedor que ya existía.`
            : `Ya había un proveedor llamado ${datos.nombre}: se usó ése.`,
        );
      }
    } catch (e) {
      setProveedorError(toUserMessage(e));
    } finally {
      setProveedorGuardando(false);
    }
  };

  /*
   * Lo que una nota de crédito necesita y una factura no.
   *
   * El motivo no está en el papel de forma que se pueda leer con confianza, y
   * de él depende si la aplicación va a aceptar que además haya vuelto
   * mercadería. Por eso lo elige una persona.
   */
  const [motivoCredito, setMotivoCredito] = useState(
    comprobante.motivoCredito ?? 'BONIFICACION',
  );
  const [facturaRelacionada, setFacturaRelacionada] = useState(
    comprobante.comprobanteRelacionadoId ?? '',
  );
  const [facturasDelProveedor, setFacturasDelProveedor] = useState<
    { id: string; numero: string; fecha: string | null; total: string; creditoAplicado: string }[]
  >([]);
  const motivoMueveStock = admiteDevolucion(motivoCredito);

  const [productosDisponibles, setProductosDisponibles] = useState(productos);
  /** Lo que se está escribiendo en el buscador de catálogo de cada renglón. */
  const [busquedaProducto, setBusquedaProducto] = useState<Record<string, string>>({});
  const [altaProductoClave, setAltaProductoClave] = useState<string | null>(null);
  const [altaNombre, setAltaNombre] = useState('');
  const [altaPlu, setAltaPlu] = useState('');
  const [altaBarcode, setAltaBarcode] = useState('');
  const [altaUsaPlu, setAltaUsaPlu] = useState(true);
  const [altaGuardando, setAltaGuardando] = useState(false);
  const [altaError, setAltaError] = useState<string | null>(null);

  const abrirAltaProducto = (articulo: ArticuloEditable) => {
    setAltaProductoClave(articulo.clave);
    setAltaNombre(articulo.descripcion);
    setAltaPlu('');
    setAltaBarcode('');
    setAltaUsaPlu(true);
    setAltaError(null);
  };

  const crearProductoRapido = async (articulo: ArticuloEditable) => {
    setAltaError(null);
    setAltaGuardando(true);
    try {
      const respuesta = await fetch('/api/productos/rapido', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nombre: altaNombre,
          plu: altaPlu || null,
          usaPlu: altaUsaPlu,
          codigoBarras: altaBarcode || null,
          unidadCompra: articulo.unidad,
        }),
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) {
        throw new AppError(datos.error ?? 'No pudimos crear el producto.');
      }
      setProductosDisponibles((prev) => [...prev, datos]);
      actualizarArticulo(articulo.clave, 'productoId', datos.id);
      // El buscador vuelve a cero: lo que se buscaba ya no hace falta, y con el
      // filtro puesto el artículo recién creado podría no verse en la lista.
      setBusquedaProducto((prev) => ({ ...prev, [articulo.clave]: '' }));
      setAltaProductoClave(null);
    } catch (e) {
      setAltaError(toUserMessage(e));
    } finally {
      setAltaGuardando(false);
    }
  };

  /*
   * Con "factura contra factura" la fecha no se completa sola.
   *
   * Los demás plazos salen de una cuenta —el mismo día, a x días— y siempre dan
   * algo. Éste depende de cuándo vuelve a pasar el proveedor, y si esa fecha no
   * está cargada no hay nada que calcular: poner la de emisión, o sumarle días
   * inventados, sería agendar plata en un día que no acordó nadie. Se deja
   * vacía y la completa quien está mirando la factura, que es el que sabe.
   */
  const contraFactura = comprobante.condiciones.plazo === 'NEXT_INVOICE';
  /*
   * Sin condición configurada, los dos campos arrancan vacíos.
   *
   * Antes la fecha caía en la de emisión y la forma en «Transferencia». Las dos
   * se veían igual que una sugerencia calculada con el plazo del proveedor, así
   * que el operador no tenía modo de saber que no las había elegido nadie: lo
   * normal era aceptarlas, y así se agendaba plata para el día en que se emitió
   * la factura, con una forma de pago inventada.
   *
   * Vacío es incómodo a propósito. Es lo único que hace visible que falta una
   * decisión, y una decisión que falta no se tapa con un valor plausible.
   */
  const [vencimiento, setVencimiento] = useState(comprobante.condiciones.vencimiento ?? '');
  const [plazoTexto, setPlazoTexto] = useState<string | null>(null);
  const [referenciaPrecios, setReferenciaPrecios] = useState<{
    proveedorId: string;
    precios: { productoId: string; unidad: 'KG' | 'UNIT'; precioNeto: string }[];
  } | null>(null);
  const [formaDePago, setFormaDePago] = useState(comprobante.condiciones.formaDePago ?? '');
  const [observaciones, setObservaciones] = useState('');
  const [motivoForzado, setMotivoForzado] = useState('');
  const [quiereForzar, setQuiereForzar] = useState(false);

  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /*
   * ¿Lo que se está mostrando lo produjo la versión que está corriendo?
   *
   * Cada intento guarda el commit que lo interpretó. Si el más reciente no es el
   * de ahora, el comprobante se leyó antes de un despliegue y lo que hay en
   * pantalla salió de otro código. Cuando alguna de las dos puntas no se conoce
   * —una lectura vieja, anterior a que se guardara el dato— no se dice nada:
   * avisar de una diferencia que no se puede afirmar sería peor que callarse.
   */
  const lecturaDeOtraVersion = useMemo(() => {
    const actual = comprobante.version?.commit;
    if (!actual) return null;
    const ultima = [...comprobante.lecturas].sort((a, b) => b.numero - a.numero)[0];
    if (!ultima?.build || ultima.build === actual) return null;
    return ultima;
  }, [comprobante.version?.commit, comprobante.lecturas]);

  // --- Recálculo en vivo --------------------------------------------------
  // Se usan exactamente las mismas funciones que corre el backend al guardar,
  // así que lo que se ve en pantalla no puede diferir de lo que se controla.
  const { costeados, informe } = useMemo(() => {
    const crudos: RawItem[] = articulos.map((a) => ({
      lineNumber: a.renglon,
      supplierCode: a.codigo,
      description: a.descripcion,
      quantity: a.cantidad || '0',
      /*
       * Si sigue en blanco, la cantidad sigue pendiente.
       *
       * Escribirla es decir «la leí del papel», y ahí deja de estar pendiente:
       * el control se apaga y la compra se puede confirmar. Mientras el campo
       * esté vacío el cero que viaja es un faltante, y tiene que viajar
       * marcado para que el informe de esta pantalla diga lo mismo que el del
       * servidor.
       */
      quantityFromPrint: !cantidadPendiente(a),
      suggestedWeightKg: a.pesoSugerido ?? undefined,
      unit: a.unidad,
      pieceCount: a.piezas ? Number(a.piezas) : null,
      unitNetPrice: a.precioUnitario || '0',
      // Sólo se pasa cuando salió impreso: si se calculó, no hay nada que
      // verificar y el informe de la pantalla tiene que decir lo mismo que el
      // del servidor.
      grossSubtotal: a.brutoImpreso ? a.bruto : undefined,
      discountPct: a.descuentoPct || '0',
      ivaRate: a.ivaTasa || '0',
    }));

    const printed = {
      grossSubtotal: resumen.grossSubtotal || undefined,
      discountTotal: resumen.discountTotal || undefined,
      netTotal: resumen.netTotal || undefined,
      ivaTotal: resumen.ivaTotal || undefined,
      perceptionsTotal: resumen.perceptionsTotal || undefined,
      total: resumen.total || undefined,
      lineCount: resumen.lineCount ? Number(resumen.lineCount) : null,
      netWeightKg: resumen.netWeightKg || undefined,
      totalUnits: resumen.totalUnits || undefined,
    };

    const costeados = costItems(crudos, {
      netTotal: printed.netTotal ?? '0',
      ivaTotal: printed.ivaTotal ?? '0',
      perceptionsTotal: printed.perceptionsTotal ?? '0',
      // Las percepciones que el comprobante discrimina. `consistentPerceptionLines`
      // las descarta si alguien editó el total y ya no lo suman, para que el
      // desglose no contradiga el número de arriba.
      perceptionLines: consistentPerceptionLines(
        comprobante.impuestos
          .filter((i) => i.tipo === 'PERCEPCION')
          .map((i) => ({ label: i.etiqueta, amount: i.importe })),
        printed.perceptionsTotal ?? '0',
      ),
    });

    const reglas =
      comprobante.condiciones.ivaTasa || comprobante.condiciones.iibbTasa
        ? {
            ivaRate: comprobante.condiciones.ivaTasa ?? undefined,
            iibbRate: comprobante.condiciones.iibbTasa ?? undefined,
          }
        : undefined;

    return {
      costeados,
      informe: validateDocument({
        items: costeados,
        printed,
        supplierRules: reglas,
        attempts: comprobante.lecturas.length,
        /*
         * La conciliación de centavos viene del servidor y se arrastra tal cual.
         *
         * Esta pantalla recalcula los controles en vivo mientras se editan los
         * renglones, pero la conciliación no se puede recalcular acá: es el
         * servidor el que decide si se dieron sus condiciones, y el importe que
         * *se leyó de la foto* ya no está en la pantalla —lo que se ve es el
         * conciliado—. Sin arrastrarla, el aviso desaparecía en cuanto la
         * pantalla recalculaba, que es siempre.
         */
        reconciliation: comprobante.informe?.reconciliation ?? null,
      }),
    };
  }, [
    articulos,
    resumen,
    comprobante.condiciones,
    comprobante.lecturas.length,
    comprobante.informe,
    comprobante.impuestos,
  ]);

  // Al cambiar el proveedor o la fecha se recalcula la fecha prevista de pago.
  useEffect(() => {
    if (!proveedorId || !fecha) return;
    let cancelado = false;
    consultar(`/api/proveedores/${proveedorId}/condiciones?fecha=${fecha}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((datos) => {
        if (cancelado || !datos) return;
        /*
         * Nulo es una respuesta, y vacía el campo.
         *
         * El servidor devuelve null cuando no hay nada que sugerir. Dejar lo
         * que hubiera —la sugerencia del proveedor anterior— haría que al
         * cambiar de proveedor la fecha del viejo quedara puesta para el nuevo.
         */
        setVencimiento(datos.vencimiento ?? '');
        setPlazoTexto(datos.plazo);
        setReferenciaPrecios({ proveedorId, precios: datos.preciosAbonados ?? [] });
        setFormaDePago(datos.formaDePago ?? '');
      })
      .catch(() => {
        // Si falla, quedan los valores que ya había: no se bloquea la carga.
      });
    return () => {
      cancelado = true;
    };
  }, [proveedorId, fecha]);

  /*
   * Las facturas del proveedor, para poder decir cuál corrige la nota.
   *
   * Se piden sólo cuando hacen falta. Relacionarla no es obligatorio —hay notas
   * de crédito generales, como una bonificación trimestral— pero cuando se sabe
   * a qué factura corresponde conviene decirlo: es lo que permite después
   * mostrar esa factura por lo que de verdad hay que pagar.
   */
  useEffect(() => {
    if (!esNotaDeCredito || !proveedorId) {
      setFacturasDelProveedor([]);
      return;
    }
    let cancelado = false;
    consultar(`/api/proveedores/${proveedorId}/facturas`)
      .then((r) => (r.ok ? r.json() : null))
      .then((datos) => {
        if (!cancelado && datos) setFacturasDelProveedor(datos.facturas ?? []);
      })
      .catch(() => {
        // Sin la lista, la nota se puede guardar igual sin relacionar.
      });
    return () => {
      cancelado = true;
    };
  }, [esNotaDeCredito, proveedorId]);

  /*
   * Un motivo sólo financiero borra las devoluciones que hubiera marcadas.
   *
   * Sin esto quedaría una casilla tildada que la pantalla ya no muestra y que
   * el servidor rechaza: el operador vería un error sobre un renglón que no
   * tiene delante.
   */
  useEffect(() => {
    if (esNotaDeCredito && !motivoMueveStock) {
      setArticulos((prev) =>
        prev.some((a) => a.devolucion) ? prev.map((a) => ({ ...a, devolucion: false })) : prev,
      );
    }
  }, [esNotaDeCredito, motivoMueveStock]);

  const actualizarArticulo = (
    clave: string,
    campo: keyof ArticuloEditable,
    valor: string | boolean,
  ) => {
    setArticulos((prev) =>
      prev.map((a) => (a.clave === clave ? { ...a, [campo]: valor } : a)),
    );
  };

  const quitarArticulo = (clave: string) => {
    setArticulos((prev) => prev.filter((a) => a.clave !== clave));
  };

  const articulosDelProveedor = cargaManual && proveedorId
    ? productosDisponibles.filter((producto) => producto.proveedorIds?.includes(proveedorId))
    : [];

  const agregarArticulo = (producto?: OpcionProducto) => {
    setArticulos((prev) => {
      const renglon = prev.reduce((max, a) => Math.max(max, a.renglon), 0) + 1;
      return [
        ...prev,
        {
          clave: `nuevo-${renglon}-${Date.now()}`,
          renglon,
          codigo: null,
          descripcion: producto?.nombre ?? '',
          cantidad: '',
          pesoRecibidoKg: '',
          pesoBrutoKg: '',
          taraPorBultoKg: '',
          basePesoFacturado: '' as const,
          pesoFacturadoEsLoPesado: false,
          motivoDePeso: '',
          cantidadImpresa: true,
          pesoSugerido: null,
          bruto: '',
          brutoImpreso: false,
          unidad: producto?.unidadCompra ?? 'KG',
          piezas: '',
          precioUnitario: '',
          descuentoPct: comprobante.articulos[0]?.descuentoPct ?? '0',
          ivaTasa: comprobante.condiciones.ivaTasa ?? '0.21',
          productoId: producto?.id ?? '',
          asociacionOriginal: 'MANUAL',
          recordar: true,
          devolucion: false,
          // Sólo los artículos elegidos del catálogo arrancan como mercadería.
          clasificacion: producto ? 'MERCADERIA' : 'PENDIENTE',
        },
      ];
    });
  };

  const guardar = async () => {
    setError(null);

    if (!proveedorId) {
      setError('Elegí el proveedor del comprobante.');
      return;
    }
    if (!puntoDeVenta.trim() || !numero.trim()) {
      setError('Cargá el punto de venta y el número del comprobante.');
      return;
    }
    /*
     * La letra, antes de mandar nada.
     *
     * El servidor también la exige —ahí está la regla de verdad— pero frenar
     * acá le ahorra el viaje a quien está con el papel delante y, sobre todo,
     * le dice dónde mirar. El remito no lleva letra y sigue de largo.
     */
    if (faltaLaLetra(tipo, letra)) {
      setError(motivoDeLetraFaltante(tipo));
      document.getElementById('letra')?.focus();
      return;
    }
    if (!informe.canSave && !quiereForzar) {
      setError(
        'El comprobante no cierra: revisá los controles en rojo antes de guardarlo.',
      );
      return;
    }
    if (esNotaDeCredito && motivoCredito === 'DEVOLUCION_MERCADERIA'
        && !articulos.some((a) => a.devolucion)) {
      setError(
        'Marcá en qué renglones volvió la mercadería. Si no volvió nada, elegí otro motivo: ' +
          'la nota de crédito descuenta del saldo igual.',
      );
      return;
    }

    const sinClasificar = articulos.filter((a) => a.clasificacion === 'PENDIENTE');
    if (sinClasificar.length > 0) {
      setError(
        `Falta decidir qué son los renglones ${sinClasificar.map((a) => a.renglon).join(', ')}: ` +
          'mercadería o gasto. Un renglón sin clasificar no se puede aplicar.',
      );
      return;
    }

    setGuardando(true);
    try {
      const cuerpo = {
        supplierId: proveedorId,
        docType: tipo,
        /*
         * Lo propio de la nota de crédito. En una factura viajan en null y el
         * servidor los ignora: es el mismo endpoint porque es el mismo acto
         * —confirmar lo que dice el papel—, pero lo que se deriva es distinto.
         */
        motivo: esNotaDeCredito ? motivoCredito : undefined,
        relatedDocumentId: esNotaDeCredito ? facturaRelacionada || null : undefined,
        letter: letra || null,
        purchaseMode: esNotaDeCredito ? undefined : modalidad,
        pointOfSale: puntoDeVenta.trim(),
        number: numero.trim(),
        issueDate: fecha,
        printed: {
          grossSubtotal: resumen.grossSubtotal || undefined,
          discountTotal: resumen.discountTotal || undefined,
          netTotal: resumen.netTotal || undefined,
          ivaTotal: resumen.ivaTotal || undefined,
          perceptionsTotal: resumen.perceptionsTotal || undefined,
          total: resumen.total || undefined,
          lineCount: resumen.lineCount ? Number(resumen.lineCount) : null,
          netWeightKg: resumen.netWeightKg || undefined,
          totalUnits: resumen.totalUnits || undefined,
        },
        items: articulos.map((a) => ({
          lineNumber: a.renglon,
          supplierCode: a.codigo,
          description: a.descripcion,
          quantity: a.cantidad || '0',
          ...(!esNotaDeCredito && a.clasificacion === 'MERCADERIA' && a.unidad === 'KG'
            ? {
                receivedWeightKg: a.pesoRecibidoKg || null,
                grossWeightKg: a.pesoBrutoKg || null,
                tarePerPackageKg: a.taraPorBultoKg || null,
                invoicedWeightBasis: a.basePesoFacturado || null,
                invoicedWeightIsMeasured: a.pesoFacturadoEsLoPesado,
                weightCorrectionReason: a.motivoDePeso || null,
              }
            : { receivedWeightKg: null }),
          quantityFromPrint: !cantidadPendiente(a),
          suggestedWeightKg: a.pesoSugerido ?? undefined,
          unit: a.unidad,
          pieceCount: a.piezas ? Number(a.piezas) : null,
          unitNetPrice: a.precioUnitario || '0',
          grossSubtotal: a.brutoImpreso ? a.bruto : undefined,
          discountPct: a.descuentoPct || '0',
          ivaRate: a.ivaTasa || '0',
          productId: a.productoId || null,
          /*
           * Aprender la asociación es lo que hace que la próxima factura del
           * proveedor se vincule sola: queda guardado que su ART-00228 es el
           * PLU 1211, y desde entonces el código alcanza.
           *
           * No se aprende nada cuando ya vino asociado por código —ya estaba
           * aprendido— ni cuando el operador desmarcó la casilla.
           */
          learnAlias:
            Boolean(a.productoId) && a.recordar && a.asociacionOriginal !== 'SUPPLIER_CODE',
          /*
           * La respuesta a "¿volvió la mercadería?", renglón por renglón.
           *
           * Viaja siempre explícita y nunca deducida: es la diferencia entre
           * una nota de crédito que sólo corrige plata y una que además saca
           * kilos del negocio, y esa diferencia no se puede adivinar.
           */
          stockReturn: esNotaDeCredito ? a.devolucion : undefined,
        })),
        /*
          * Una nota de crédito no se agenda para pagar: se descuenta.
          *
          * Y quien no decide pagos no manda nada de pago: ni fecha, ni forma,
          * ni observaciones. No es que la pantalla las oculte y las siga
          * enviando con un valor cualquiera —eso dejaría al servidor
          * rechazándolas— sino que no existen en lo que se envía.
          */
        payment:
          esNotaDeCredito || !puedeProgramarPagos
            ? undefined
            : { dueDate: vencimiento, paymentMethod: formaDePago, notes: observaciones || null },
        notes: esNotaDeCredito ? observaciones || null : undefined,
        override: quiereForzar ? { reason: motivoForzado } : undefined,
      };

      const respuesta = await fetch(`/api/comprobantes/${comprobante.id}/confirmar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cuerpo),
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) throw new AppError(datos.error ?? 'No pudimos guardar el comprobante.');
      onGuardado(datos.documentId);
    } catch (e) {
      setError(toUserMessage(e));
    } finally {
      setGuardando(false);
    }
  };

  const totalAPagar = resumen.total || informe.computed.totalCost;

  /*
   * Administración mirando una factura sin condición acordada.
   *
   * Los dos campos quedan vacíos porque no hay nada que sugerir, y dejarlos así
   * es una opción legítima: la factura se guarda y queda pendiente de
   * programación. Lo que no se puede es decidir media cosa, así que el botón y
   * el aviso dicen exactamente qué va a pasar con lo que hay puesto.
   */
  const sinProgramarElPago = puedeProgramarPagos && !vencimiento && !formaDePago;
  const programadoAMedias =
    puedeProgramarPagos && Boolean(vencimiento) !== Boolean(formaDePago);

  // --- Paso 3: agenda de pago --------------------------------------------
  if (paso === 3) {
    return (
      <>
        <h1>
          {esNotaDeCredito
            ? 'Guardar la nota de crédito'
            : puedeProgramarPagos
              ? 'Guardar y agendar el pago'
              : 'Guardar la factura'}
        </h1>
        <Pasos actual={3} />

        {error ? (
          <p className="mensaje mensaje-error" role="alert">
            {error}
          </p>
        ) : null}

        <Semaforo report={informe} />

        {esNotaDeCredito ? (
          /*
           * El paso final de una nota de crédito no es una agenda.
           *
           * Acá va lo que va a pasar cuando se guarde, dicho de la manera en
           * que le importa a quien la está cargando: cuánto deja de deberse y
           * si sale mercadería. Ofrecer una fecha de pago para un comprobante
           * que no se paga sería, además de inútil, una invitación a agendar
           * plata que nadie va a transferir.
           */
          <div className="card">
            <h2>Qué va a pasar</h2>
            <dl style={{ margin: '0 0 6px' }}>
              <div className="dato destacado">
                <dt>Se descuenta del saldo con el proveedor</dt>
                <dd>−{formatARS(totalAPagar)}</dd>
              </div>
              <div className="dato">
                <dt>Motivo</dt>
                <dd>
                  {MOTIVO_DE_CREDITO_LABEL[motivoCredito as MotivoDeCredito] ?? motivoCredito}
                </dd>
              </div>
              <div className="dato">
                <dt>Factura que corrige</dt>
                <dd>
                  {facturasDelProveedor.find((f) => f.id === facturaRelacionada)?.numero ??
                    'Ninguna en particular'}
                </dd>
              </div>
              <div className="dato">
                <dt>Mercadería devuelta</dt>
                <dd>
                  {articulos.filter((a) => a.devolucion).length === 0
                    ? 'Ninguna: no se mueve stock'
                    : `${articulos.filter((a) => a.devolucion).length} de ${articulos.length} renglones`}
                </dd>
              </div>
            </dl>

            <div className="campo">
              <label htmlFor="observaciones-nc">Observaciones</label>
              <textarea
                id="observaciones-nc"
                value={observaciones}
                onChange={(e) => setObservaciones(e.target.value)}
                placeholder="Opcional: qué se acordó con el proveedor."
              />
            </div>

            <p className="mensaje mensaje-info mb0">
              La nota de crédito <strong>no se agenda para pagar</strong>. Queda restando en la
              cuenta del proveedor, y las facturas que corrige se van a mostrar por lo que de
              verdad hay que transferir.
            </p>
          </div>
        ) : !puedeProgramarPagos ? (
          /*
           * El último paso de quien no decide pagos es un resumen, no una agenda.
           *
           * Acá se le mostraba la fecha prevista, la forma de pago y las
           * observaciones del pago: tres campos que su usuario no puede
           * decidir. Lo que hacía el operador era aceptar lo que viniera puesto
           * para poder terminar, y esa aceptación quedaba guardada como si
           * alguien hubiera elegido la fecha.
           *
           * Lo que va en su lugar es lo que él sí tiene que poder revisar antes
           * de guardar: qué comprobante es, de quién, por cuánto y con cuántos
           * renglones. Es lo que firma con el botón.
           */
          <div className="card">
            <h2>Qué va a pasar</h2>
            <dl style={{ margin: '0 0 6px' }}>
              <div className="dato destacado">
                <dt>Total del comprobante</dt>
                <dd>{formatARS(totalAPagar)}</dd>
              </div>
              <div className="dato">
                <dt>Proveedor</dt>
                <dd>
                  {proveedores.find((pr) => pr.id === proveedorId)?.nombre ?? 'Sin identificar'}
                </dd>
              </div>
              <div className="dato">
                <dt>Comprobante</dt>
                <dd>
                  {tipo === 'REMITO' ? 'Remito' : 'Factura'} {letra ? `${letra} ` : ''}
                  {puntoDeVenta}-{numero}
                </dd>
              </div>
              <div className="dato">
                <dt>Fecha de emisión</dt>
                <dd>{fecha.split('-').reverse().join('/')}</dd>
              </div>
              <div className="dato">
                <dt>Renglones</dt>
                <dd>
                  {articulos.length} renglon{articulos.length === 1 ? '' : 'es'} ·{' '}
                  {articulos.filter((a) => a.productoId).length} asociado
                  {articulos.filter((a) => a.productoId).length === 1 ? '' : 's'} al catálogo
                </dd>
              </div>
              <div className="dato">
                <dt>Vencimiento del comprobante</dt>
                <dd>
                  {comprobante.condiciones.vencimiento
                    ? comprobante.condiciones.vencimiento.split('-').reverse().join('/')
                    : 'Sin definir: el proveedor no tiene plazo configurado'}
                </dd>
              </div>
            </dl>

            <p className="mensaje mensaje-info mb0">
              La factura queda <strong>guardada y controlada</strong>, y aparece en Pagos como
              pendiente de programación. <strong>Cuándo y con qué se paga lo define
              Administración</strong>: tu usuario no agenda pagos, así que no hace falta que
              pongas ninguna fecha.
            </p>
          </div>
        ) : (
        <div className="card">
          <h2>El pago</h2>
          <dl style={{ margin: '0 0 6px' }}>
            <div className="dato destacado">
              <dt>Total a pagar</dt>
              <dd>{formatARS(totalAPagar)}</dd>
            </div>
            <div className="dato">
              <dt>Fecha de emisión</dt>
              <dd>{fecha.split('-').reverse().join('/')}</dd>
            </div>
            <div className="dato">
              <dt>Plazo del proveedor</dt>
              <dd>{plazoTexto ?? 'Sin condición configurada'}</dd>
            </div>
          </dl>

          <div className="fila fila-2 mt">
            <div className="campo">
              <label htmlFor="vencimiento">Fecha prevista de pago</label>
              <input
                id="vencimiento"
                type="date"
                value={vencimiento}
                onChange={(e) => setVencimiento(e.target.value)}
              />
              <p className="ayuda">
                {contraFactura
                  ? vencimiento
                    ? 'Es la fecha en que se espera la próxima factura del proveedor, así que es provisoria: cuando llegue, se confirma contra la fecha real. Podés cambiarla.'
                    : 'Este proveedor cobra factura contra factura y no hay una próxima visita cargada. Poné vos la fecha en que esperás que vuelva a pasar.'
                  : plazoTexto && plazoTexto !== 'Sin condición configurada'
                    ? 'Se calcula con el plazo del proveedor. Podés cambiarla antes de guardar.'
                    : 'Este proveedor no tiene plazo configurado, así que no hay ninguna fecha para proponer. Podés elegirla ahora o dejarla vacía: la factura queda pendiente de programación.'}
              </p>
            </div>
            <div className="campo">
              <label htmlFor="formaDePago">Forma de pago prevista</label>
              <select
                id="formaDePago"
                value={formaDePago}
                onChange={(e) => setFormaDePago(e.target.value)}
              >
                {/* Sin condición configurada no hay ninguna preseleccionada. */}
                <option value="">Sin definir</option>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {PAYMENT_METHOD_LABEL[m]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="campo">
            <label htmlFor="observaciones">Observaciones</label>
            <textarea
              id="observaciones"
              value={observaciones}
              onChange={(e) => setObservaciones(e.target.value)}
              placeholder="Opcional: algo para tener en cuenta al pagar."
            />
          </div>

          {programadoAMedias ? (
            <p className="mensaje mensaje-aviso mb0" role="alert">
              Falta {vencimiento ? 'la forma de pago' : 'la fecha'}. Completá las dos para
              agendarlo, o vaciá las dos para guardar la factura sin programar el pago.
            </p>
          ) : sinProgramarElPago ? (
            <p className="mensaje mensaje-info mb0">
              Sin fecha ni forma de pago, la factura queda{' '}
              <strong>pendiente de programación</strong> en Pagos. Es deuda igual y figura como
              tal; lo que falta es decidir cuándo se paga, y se puede decidir después.
            </p>
          ) : (
            <p className="mensaje mensaje-info mb0">
              El comprobante queda <strong>agendado</strong>, no pagado. Vas a poder confirmar el
              pago desde la pantalla de Pagos cuando efectivamente se abone.
            </p>
          )}
        </div>
        )}

        {!informe.canSave ? (
          <div className="card">
            <h2>El comprobante no cierra</h2>
            <p className="chico medio">
              Mientras el detalle no coincida con los totales impresos no se puede guardar como
              controlado.
            </p>
            {puedeForzar ? (
              <>
                <label className="etiqueta" htmlFor="forzar">
                  <input
                    id="forzar"
                    type="checkbox"
                    checked={quiereForzar}
                    onChange={(e) => setQuiereForzar(e.target.checked)}
                    style={{ width: 'auto', minHeight: 0, marginRight: 8 }}
                  />
                  Guardarlo igual, dejando constancia del motivo
                </label>
                {quiereForzar ? (
                  <div className="campo">
                    <label htmlFor="motivo">Motivo de la anulación del control</label>
                    <textarea
                      id="motivo"
                      value={motivoForzado}
                      onChange={(e) => setMotivoForzado(e.target.value)}
                      placeholder="Por ejemplo: el proveedor imprimió mal el subtotal y lo confirmó por teléfono."
                    />
                    <p className="ayuda">
                      Queda registrado en la auditoría con tu usuario y la fecha.
                    </p>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="mensaje mensaje-aviso mb0">
                Sólo un administrador puede guardar un comprobante que no cierra.
              </p>
            )}
          </div>
        ) : null}

        <div className="barra-accion">
          <div className="acciones" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="boton boton-secundario"
              onClick={() => onPaso(2)}
              disabled={guardando}
            >
              Volver a revisar
            </button>
            <button
              type="button"
              className="boton"
              onClick={guardar}
              disabled={guardando || programadoAMedias || (!informe.canSave && !quiereForzar)}
            >
              {guardando
                ? 'Guardando…'
                : esNotaDeCredito
                  ? 'Guardar la nota de crédito'
                  : !puedeProgramarPagos || sinProgramarElPago
                    ? 'Guardar la factura'
                    : 'Guardar y agendar el pago'}
            </button>
          </div>
        </div>
      </>
    );
  }

  const proveedorElegido = proveedoresDisponibles.find((p) => p.id === proveedorId);
  const selectorProveedor = (
    <div className="campo">
      <label htmlFor="proveedor">Proveedor</label>
      <select
        id="proveedor"
        value={proveedorId}
        onChange={(e) => {
          setProveedorId(e.target.value);
          if (cargaManual) {
            setRevisarArticulos(false);
            setVerCatalogo(false);
            setBusquedaCompra('');
          }
        }}
      >
        <option value="">Elegí el proveedor…</option>
        {proveedoresDisponibles.map((p) => (
          <option key={p.id} value={p.id}>
            {p.nombre}
          </option>
        ))}
      </select>
    </div>
  );

  const formularioProveedor = (
    <>
      <div className="fila fila-2">
        <div className="campo">
          <label htmlFor="alta-proveedor-nombre">Nombre del proveedor</label>
          <input
            id="alta-proveedor-nombre"
            type="text"
            value={proveedorNombre}
            onChange={(e) => setProveedorNombre(e.target.value)}
          />
        </div>
        <div className="campo">
          <label htmlFor="alta-proveedor-cuit">CUIT</label>
          <input
            id="alta-proveedor-cuit"
            type="text"
            inputMode="numeric"
            value={proveedorCuit}
            onChange={(e) => setProveedorCuit(e.target.value)}
            placeholder="30-12345678-9"
          />
        </div>
      </div>
      <p className="ayuda">
        El plazo de pago y las tasas se cargan en
        Configuración → Proveedores; hasta entonces la fecha prevista de pago se completa a
        mano.
      </p>
      <div className="acciones">
        <button
          type="button"
          className="boton boton-secundario"
          onClick={() => setAltaProveedorAbierta(false)}
          disabled={proveedorGuardando}
        >
          Cancelar
        </button>
        <button
          type="button"
          className="boton"
          onClick={crearProveedorRapido}
          disabled={proveedorGuardando}
        >
          {proveedorGuardando ? 'Creando…' : 'Crear proveedor y continuar'}
        </button>
      </div>
    </>
  );

  if (cargaManual && !proveedorId) {
    return (
      <>
        <h1>Proveedor de la compra</h1>
        <div className="card">
          {proveedorError ? (
            <p className="mensaje mensaje-error" role="alert">{proveedorError}</p>
          ) : null}
          {altaProveedorAbierta ? (
            formularioProveedor
          ) : buscarProveedor ? (
            <>
              {selectorProveedor}
              <button type="button" className="boton boton-secundario" onClick={() => setBuscarProveedor(false)}>
                Volver
              </button>
            </>
          ) : (
            <div className="acciones">
              <button type="button" className="boton" onClick={() => setBuscarProveedor(true)}>
                Proveedor registrado
              </button>
              <button type="button" className="boton boton-secundario" onClick={() => setAltaProveedorAbierta(true)}>
                Registrar proveedor
              </button>
              <button type="button" className="boton boton-secundario" onClick={onVolver}>
                Volver a la carga
              </button>
            </div>
          )}
        </div>
      </>
    );
  }

  if (cargaManual && !revisarArticulos) {
    const opciones = filtrarCatalogo(
      verCatalogo ? productosDisponibles : articulosDelProveedor,
      busquedaCompra,
    );
    return (
      <>
        <h1>Artículos de {proveedorElegido?.nombre ?? 'la compra'}</h1>
        <div className="card">
          {proveedorElegido?.cuit ? (
            <p className="ayuda">CUIT {proveedorElegido.cuit} · {plazoTexto ?? 'Consultando condición de pago…'}</p>
          ) : null}
          <h2>{verCatalogo ? 'Catálogo de Compras' : 'Artículos habituales'}</h2>
          <div className="campo">
            <label htmlFor="buscar-articulos-compra">Buscar artículo</label>
            <input
              id="buscar-articulos-compra"
              type="search"
              value={busquedaCompra}
              onChange={(e) => setBusquedaCompra(e.target.value)}
              placeholder="Nombre, PLU o código"
            />
          </div>
          {opciones.length ? (
            <ul className="lista">
              {opciones.map((producto) => (
                <li className="fila-dato compra-articulo-opcion" key={producto.id}>
                  <span className="fila-dato-titulo">{producto.nombre} <small>· {producto.codigo}</small></span>
                  <button
                    type="button"
                    className="boton boton-secundario"
                    aria-label={`Agregar ${producto.nombre}`}
                    onClick={() => agregarArticulo(producto)}
                  >
                    Agregar
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ayuda">
              {busquedaCompra ? 'No encontramos artículos con esa búsqueda.' : 'Este proveedor todavía no tiene artículos asociados.'}
            </p>
          )}
          <div className="acciones">
            <button
              type="button"
              className="boton boton-secundario"
              onClick={() => {
                setVerCatalogo(!verCatalogo);
                setBusquedaCompra('');
              }}
            >
              {verCatalogo ? 'Ver artículos habituales' : 'Buscar en el catálogo completo'}
            </button>
            <button type="button" className="boton boton-secundario" onClick={() => {
              setProveedorId('');
              setVerCatalogo(false);
              setBusquedaCompra('');
            }}>
              Cambiar proveedor
            </button>
          </div>
        </div>
        <div className="barra-accion">
          <p className="ayuda" role="status">
            {articulos.length === 1 ? '1 artículo agregado' : `${articulos.length} artículos agregados`}
          </p>
          <button type="button" className="boton boton-bloque" onClick={() => setRevisarArticulos(true)}>
            Revisar renglones
          </button>
        </div>
      </>
    );
  }

  // --- Paso 2: revisar los datos -----------------------------------------
  return (
    <>
      <h1>{cargaManual ? 'Cargar artículos y comprobante' : 'Revisar los datos'}</h1>
      <Pasos actual={2} />

      {error ? (
        <p className="mensaje mensaje-error" role="alert">
          {error}
        </p>
      ) : null}

      {/*
        La lectura no alcanzó y esto es una carga manual.

        Va primero y con todas las letras, porque cambia lo que la persona
        tiene que hacer: no está revisando lo que leyó el OCR, está
        transcribiendo desde la foto. Un banner que diga «revisá» cuando en
        realidad hay que escribir todo invita a apretar guardar sin mirar.
      */}
      {!cargaManual && (articulos.length === 0 || comprobante.control === 'PENDIENTE') ? (
        <div className="card" data-prueba="carga-manual">
          <p className="mensaje mensaje-aviso mb0" role="status">
            <strong>
              {articulos.length === 0
                ? 'Esta lectura no recuperó ningún renglón.'
                : 'Esta lectura quedó incompleta.'}
            </strong>{' '}
            Lo que falte hay que escribirlo mirando la foto, que está abajo. No se cargó ningún
            renglón que no se pudiera leer: lo que ves acá es lo único que el lector pudo
            demostrar. Agregá los que falten con «Agregar renglón», decidí de cada uno si es
            mercadería o gasto, y el control de abajo te dice cuándo cierra.
          </p>
        </div>
      ) : null}

      {/*
        Si lo que está en pantalla lo produjo una versión anterior del código,
        hay que decirlo. Es el caso que hace perder horas: se despliega una
        corrección, se abre un comprobante que ya estaba leído y los números
        siguen siendo los de antes —porque son los de antes, guardados—, y no hay
        nada en la pantalla que lo distinga de una corrección que no funcionó.
      */}
      {lecturaDeOtraVersion ? (
        <div className="card">
          <p className="mensaje mensaje-info mb0" role="status">
            Estos números los calculó una versión anterior de la aplicación
            {lecturaDeOtraVersion.buildCorto ? ` (${lecturaDeOtraVersion.buildCorto})` : ''}; ahora
            está corriendo {comprobante.version?.commitCorto ?? 'otra'}. Volvé a leer el comprobante
            para que se procese con la versión actual.
          </p>
          <div className="acciones">
            <button type="button" className="boton" onClick={onReleer}>
              Volver a leer esta imagen
            </button>
          </div>
        </div>
      ) : null}

      <Semaforo report={informe} />

      {!informe.canSave ? (
        <div className="card">
          <div className="card-titulo">
            <h2>Qué no cierra</h2>
          </div>
          <ListaControles checks={informe.checks.filter((c) => c.severity !== 'OK')} />
          {!cargaManual ? (
            <div className="acciones">
              <button type="button" className="boton" onClick={onReleer}>
                Volver a leer esta imagen
              </button>
              <button type="button" className="boton boton-secundario" onClick={onVolver}>
                Reemplazar la imagen
              </button>
            </div>
          ) : null}
          <p className="ayuda mb0">
            &quot;Volver a leer&quot; arranca de cero desde la foto guardada y descarta la lectura
            anterior por completo.
          </p>
        </div>
      ) : null}

      {/*
        Un proveedor que no está cargado tiene que decirse antes que nada.

        Sin este aviso, el comprobante llega a la revisión con el desplegable de
        proveedor vacío y no hay forma de distinguir "el OCR no lo reconoció" de
        "este proveedor no existe todavía". Son dos problemas distintos y se
        arreglan distinto.
      */}
      {!proveedorId && leido ? (
        <div className="card">
          <div className="card-titulo">
            <h2>Proveedor nuevo</h2>
          </div>
          <p className="mensaje mensaje-info" role="status">
            Este comprobante lo emite{' '}
            <strong>{leido.nombre ?? 'un proveedor sin nombre legible'}</strong>
            {leido.cuit ? (
              <>
                {' '}
                (CUIT <strong>{leido.cuit}</strong>)
              </>
            ) : null}
            , que todavía no está cargado. Podés darlo de alta acá mismo sin perder la lectura ni
            las asociaciones que ya hiciste.
          </p>
          {proveedorError ? (
            <p className="mensaje mensaje-error" role="alert">
              {proveedorError}
            </p>
          ) : null}
          {altaProveedorAbierta ? (
            <>
              <div className="fila fila-2">
                <div className="campo">
                  <label htmlFor="alta-proveedor-nombre">Nombre del proveedor</label>
                  <input
                    id="alta-proveedor-nombre"
                    type="text"
                    value={proveedorNombre}
                    onChange={(e) => setProveedorNombre(e.target.value)}
                  />
                </div>
                <div className="campo">
                  <label htmlFor="alta-proveedor-cuit">CUIT</label>
                  <input
                    id="alta-proveedor-cuit"
                    type="text"
                    inputMode="numeric"
                    value={proveedorCuit}
                    onChange={(e) => setProveedorCuit(e.target.value)}
                    placeholder="30-12345678-9"
                  />
                </div>
              </div>
              <p className="ayuda">
                Queda con lo que se lee del papel. El plazo de pago y las tasas se cargan después en
                Configuración → Proveedores; hasta entonces la fecha prevista de pago se completa a
                mano.
              </p>
              <div className="acciones">
                <button
                  type="button"
                  className="boton boton-secundario"
                  onClick={() => setAltaProveedorAbierta(false)}
                  disabled={proveedorGuardando}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className="boton"
                  onClick={crearProveedorRapido}
                  disabled={proveedorGuardando}
                >
                  {proveedorGuardando ? 'Creando…' : 'Crear proveedor y continuar'}
                </button>
              </div>
            </>
          ) : (
            <div className="acciones">
              <button
                type="button"
                className="boton"
                onClick={() => {
                  setProveedorNombre(leido.nombre ?? '');
                  setProveedorCuit(leido.cuit ?? '');
                  setProveedorError(null);
                  setAltaProveedorAbierta(true);
                }}
              >
                Crear proveedor y continuar
              </button>
            </div>
          )}
        </div>
      ) : null}

      <div className="card">
        <h2>El comprobante</h2>
        {proveedorAviso ? (
          <p className="mensaje mensaje-info" role="status">
            {proveedorAviso}
          </p>
        ) : null}
        <div className="fila fila-2">
          <div className="campo">
            <label htmlFor="proveedor">Proveedor</label>
            <select
              id="proveedor"
              value={proveedorId}
              onChange={(e) => setProveedorId(e.target.value)}
            >
              <option value="">Elegí el proveedor…</option>
              {proveedoresDisponibles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.nombre}
                </option>
              ))}
            </select>
          </div>
          <div className="campo">
            <label htmlFor="fecha">Fecha de emisión</label>
            <input
              id="fecha"
              type="date"
              value={fecha}
              onChange={(e) => setFecha(e.target.value)}
            />
          </div>
        </div>

        <div className="fila fila-2">
          <div className="campo">
            <label htmlFor="tipo">Tipo</label>
            <select
              id="tipo"
              value={tipo}
              onChange={(e) =>
                setTipo(e.target.value as 'FACTURA' | 'REMITO' | 'NOTA_CREDITO')
              }
            >
              <option value="FACTURA">Factura</option>
              <option value="REMITO">Remito</option>
              <option value="NOTA_CREDITO">Nota de crédito</option>
            </select>
          </div>
          {!esNotaDeCredito ? (
            <div className="campo">
              <label htmlFor="modalidad-compra">Destino de la compra</label>
              <select
                id="modalidad-compra"
                value={modalidad}
                onChange={(e) => setModalidad(e.target.value as 'GENERAL' | 'ENTREGA_DIRECTA')}
              >
                <option value="ENTREGA_DIRECTA">Entrega directa en el local</option>
                <option value="GENERAL">Compra general de la empresa</option>
              </select>
              {modalidad === 'GENERAL' ? (
                <p className="ayuda">
                  Una compra general no se asigna a un local: queda una sola factura y una sola
                  deuda, y la mercadería se reparte cuando se declara dónde entró.
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="campo">
            <label htmlFor="letra">Letra{faltaLaLetra(tipo, letra) ? ' (falta)' : ''}</label>
            <input
              id="letra"
              type="text"
              value={letra}
              maxLength={1}
              onChange={(e) => setLetra(e.target.value.toUpperCase())}
              autoCapitalize="characters"
              aria-invalid={faltaLaLetra(tipo, letra) || undefined}
              aria-describedby={faltaLaLetra(tipo, letra) ? 'letra-nota' : undefined}
              placeholder={faltaLaLetra(tipo, letra) ? 'A, B, C o M' : undefined}
            />
            {/*
              Se dice dónde está impresa, no sólo que falta.
              Quien carga tiene el papel en la mano: «A, B, C o M, al lado del
              número» resuelve el problema; «campo obligatorio» lo deja igual.
            */}
            {faltaLaLetra(tipo, letra) ? (
              <p className="aviso-sin-producto" id="letra-nota">
                Está impresa al lado del número, en grande. Hace falta para saber si el IVA viene
                discriminado. El borrador queda guardado igual.
              </p>
            ) : null}
          </div>
        </div>

        <div className="fila fila-2">
          <div className="campo">
            <label htmlFor="pv">Punto de venta</label>
            <input
              id="pv"
              type="text"
              inputMode="numeric"
              value={puntoDeVenta}
              onChange={(e) => setPuntoDeVenta(e.target.value)}
            />
          </div>
          <div className="campo">
            <label htmlFor="numero">Número</label>
            <input
              id="numero"
              type="text"
              inputMode="numeric"
              value={numero}
              onChange={(e) => setNumero(e.target.value)}
            />
          </div>
        </div>
      </div>

      {esNotaDeCredito ? (
        <div className="card">
          <div className="card-titulo">
            <h2>Nota de crédito</h2>
          </div>
          {/*
            Lo primero y en grande: qué hace este comprobante.

            Una nota de crédito cargada como si fuera una factura suma en la
            cuenta corriente en vez de restar, y el error se descubre pagando
            de más. Decirlo acá, antes de cualquier otro campo, es lo que evita
            que alguien la revise en piloto automático.
          */}
          <p className="mensaje mensaje-info" role="status">
            <strong>Este comprobante reduce el saldo con el proveedor.</strong> No se agenda para
            pagar: descuenta de lo que hay que pagarle.
          </p>

          <div className="campo">
            <label htmlFor="motivo-credito">Motivo</label>
            <select
              id="motivo-credito"
              value={motivoCredito}
              onChange={(e) => setMotivoCredito(e.target.value)}
            >
              {MOTIVOS_DE_CREDITO.map((m) => (
                <option key={m} value={m}>
                  {MOTIVO_DE_CREDITO_LABEL[m]}
                </option>
              ))}
            </select>
            <p className="ayuda">
              {motivoMueveStock
                ? 'Con este motivo podés marcar, renglón por renglón, si la mercadería volvió al proveedor.'
                : 'Este motivo es sólo financiero: descuenta plata y no mueve mercadería. Si además volvió mercadería, elegí «Devolución de mercadería».'}
            </p>
          </div>

          <div className="campo">
            <label htmlFor="factura-relacionada">Factura que corrige</label>
            <select
              id="factura-relacionada"
              value={facturaRelacionada}
              onChange={(e) => setFacturaRelacionada(e.target.value)}
            >
              <option value="">Ninguna en particular</option>
              {facturasDelProveedor.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.numero}
                  {f.fecha ? ` · ${f.fecha.split('-').reverse().join('/')}` : ''} ·{' '}
                  {formatARS(f.total)}
                  {Number(f.creditoAplicado) > 0
                    ? ` · ya acreditado ${formatARS(f.creditoAplicado)}`
                    : ''}
                </option>
              ))}
            </select>
            <p className="ayuda mb0">
              Opcional. Si la relacionás, la agenda de pagos va a mostrar esa factura por lo que
              de verdad hay que transferir. Si no, la nota descuenta del saldo general del
              proveedor.
            </p>
          </div>
        </div>
      ) : null}

      <div className="card">
        <div className="card-titulo">
          <h2>{esNotaDeCredito ? 'Renglones acreditados' : 'Artículos'}</h2>
          <span className="chico medio">
            {articulos.length === 1 ? '1 renglón' : `${articulos.length} renglones`}
          </span>
        </div>

        {cargaManual ? (
          <div className="acciones">
            <button type="button" className="boton boton-secundario" onClick={() => setRevisarArticulos(false)}>
              Elegir más artículos
            </button>
          </div>
        ) : null}

        <ul className="lista">
          {articulos.map((articulo, indice) => {
            const calculado = costeados[indice];
            const precioAnterior = tipo === 'FACTURA' && referenciaPrecios?.proveedorId === proveedorId
              ? referenciaPrecios.precios.find((p) => p.productoId === articulo.productoId && p.unidad === articulo.unidad)
              : undefined;
            const precioActual = calculado?.quantity.gt(0)
              ? calculado.netAmount.div(calculado.quantity).toDecimalPlaces(4)
              : null;
            const aumento = precioAnterior && precioActual?.gt(precioAnterior.precioNeto)
              ? precioActual.div(new Decimal(precioAnterior.precioNeto)).minus(1).mul(100)
              : null;
            return (
              <li key={articulo.clave} className="fila-dato">
                <div className="campo">
                  <label htmlFor={`desc-${articulo.clave}`}>
                    Renglón {articulo.renglon}
                    {articulo.codigo ? ` · código ${articulo.codigo}` : ''}
                  </label>
                  <input
                    id={`desc-${articulo.clave}`}
                    type="text"
                    value={articulo.descripcion}
                    onChange={(e) =>
                      actualizarArticulo(articulo.clave, 'descripcion', e.target.value)
                    }
                  />
                </div>

                <div className="fila fila-3">
                  {/*
                    La cantidad que el lector no pudo leer se dice, no se rellena.
                    Es el renglón de cajas y kilos: el comprobante imprime «4
                    cajas · 5 kg por caja · 20 kg totales» y la columna de kilos
                    totales no se leyó. Los 5 kg por caja NO son la cantidad
                    comprada, así que no se ponen ahí, y el cero que el dominio
                    necesita para calcular no se muestra como si fuera un dato.

                    El peso que se puede deducir del importe y el precio se
                    ofrece aparte, como sugerencia y con un botón: confirmarlo es
                    un acto de quien tiene el papel delante, no un valor que ya
                    viene puesto.
                  */}
                  <div className="campo">
                    <label htmlFor={`cant-${articulo.clave}`}>
                      {cantidadPendiente(articulo)
                        ? 'Cantidad pendiente'
                        : articulo.unidad === 'KG'
                          ? (cargaManual ? 'Peso facturado (kg)' : 'Kilos')
                          : (cargaManual ? 'Unidades facturadas' : 'Unidades')}
                    </label>
                    <input
                      id={`cant-${articulo.clave}`}
                      type="text"
                      inputMode="decimal"
                      value={articulo.cantidad}
                      placeholder={cantidadPendiente(articulo) ? 'Sin leer' : undefined}
                      aria-invalid={cantidadPendiente(articulo) || undefined}
                      aria-describedby={
                        articulo.cantidadImpresa ? undefined : `cant-nota-${articulo.clave}`
                      }
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'cantidad', e.target.value)
                      }
                    />
                    {!articulo.cantidadImpresa ? (
                      <p className="aviso-sin-producto" id={`cant-nota-${articulo.clave}`}>
                        {cantidadPendiente(articulo) ? (
                          <>
                            No se leyó del comprobante.{' '}
                            {articulo.unidad === 'KG'
                              ? 'Son los kilos totales del renglón, no los kilos por caja.'
                              : 'Hay que leerla del comprobante.'}{' '}
                            {articulo.pesoSugerido ? (
                              <>
                                Sugerencia a confirmar:{' '}
                                <button
                                  type="button"
                                  className="boton boton-secundario boton-chico"
                                  onClick={() =>
                                    actualizarArticulo(
                                      articulo.clave,
                                      'cantidad',
                                      editable(articulo.pesoSugerido),
                                    )
                                  }
                                >
                                  {editable(articulo.pesoSugerido)}
                                  {articulo.unidad === 'KG' ? ' kg' : ''}
                                </button>
                              </>
                            ) : null}
                          </>
                        ) : (
                          <>Completada a mano: el lector no la trajo del comprobante.</>
                        )}
                      </p>
                    ) : null}
                  </div>
                  <div className="campo">
                    <label htmlFor={`precio-${articulo.clave}`}>
                      {cargaManual && articulo.unidad === 'KG' ? 'Precio facturado por kg' : 'Precio unitario'}
                    </label>
                    <input
                      id={`precio-${articulo.clave}`}
                      type="text"
                      inputMode="decimal"
                      value={articulo.precioUnitario}
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'precioUnitario', e.target.value)
                      }
                    />
                  </div>
                  <div className="campo">
                    <label htmlFor={`desc-pct-${articulo.clave}`}>Bonificación</label>
                    <input
                      id={`desc-pct-${articulo.clave}`}
                      type="text"
                      inputMode="decimal"
                      value={articulo.descuentoPct}
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'descuentoPct', e.target.value)
                      }
                    />
                  </div>
                </div>

                {precioAnterior ? (
                  <p className={aumento ? 'mensaje mensaje-aviso' : 'ayuda'} role="status">
                    {aumento ? <strong>Aumento del {aumento.toFixed(2).replace('.', ',')} %. </strong> : null}
                    Último precio neto abonado {formatARS(precioAnterior.precioNeto)}
                    {articulo.unidad === 'KG' ? '/kg' : ' por unidad'}.
                  </p>
                ) : null}

                {!esNotaDeCredito && articulo.clasificacion === 'MERCADERIA' && articulo.unidad === 'KG' ? (
                  <PanelDePesables
                    articulo={articulo}
                    onCambio={(campo, valor) => actualizarArticulo(articulo.clave, campo, valor)}
                  />
                ) : null}

                {cargaManual ? (
                  <div className="campo">
                    <label htmlFor={`importe-${articulo.clave}`}>Importe de línea antes de bonificación</label>
                    <input
                      id={`importe-${articulo.clave}`}
                      type="text"
                      inputMode="decimal"
                      value={articulo.bruto}
                      onChange={(e) => {
                        const bruto = e.target.value;
                        setArticulos((prev) => prev.map((a) =>
                          a.clave === articulo.clave ? { ...a, bruto, brutoImpreso: bruto.trim() !== '' } : a,
                        ));
                      }}
                    />
                    {calculado ? <p className="ayuda">Neto de línea {formatARS(calculado.netAmount)}</p> : null}
                  </div>
                ) : null}

                <div className="fila fila-3">
                  <div className="campo">
                    <label htmlFor={`unidad-${articulo.clave}`}>Unidad</label>
                    <select
                      id={`unidad-${articulo.clave}`}
                      value={articulo.unidad}
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'unidad', e.target.value)
                      }
                    >
                      <option value="KG">Kilos</option>
                      <option value="UNIT">Unidades</option>
                    </select>
                  </div>
                  <div className="campo">
                    <label htmlFor={`piezas-${articulo.clave}`}>Piezas</label>
                    <input
                      id={`piezas-${articulo.clave}`}
                      type="text"
                      inputMode="numeric"
                      value={articulo.piezas}
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'piezas', e.target.value)
                      }
                    />
                  </div>
                  <div className="campo">
                    <label htmlFor={`clase-${articulo.clave}`}>Qué es este renglón</label>
                    {/*
                      Las tres opciones, y la tercera no es decorativa.

                      «Sin clasificar» bloquea aplicar. Es lo que impide que un
                      renglón que alguien agregó y nadie miró entre como
                      mercadería por omisión: el sistema no puede decidir eso
                      solo, porque el papel no lo dice y el renglón lo escribió
                      una persona.

                      Los gastos usan el ExpenseKind real del dominio, así que
                      elegir acá es lo mismo que configurar el código del
                      proveedor: el renglón se paga, entra al total y a la
                      deuda, y queda fuera del impacto previsto en stock.
                    */}
                    <select
                      id={`clase-${articulo.clave}`}
                      value={articulo.clasificacion}
                      data-prueba="clasificacion"
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'clasificacion', e.target.value)
                      }
                    >
                      <option value="PENDIENTE">Sin clasificar — no se puede aplicar</option>
                      <option value="MERCADERIA">Mercadería</option>
                      <option value="EMBALAJE">Gasto: embalaje (bolsas, cajones)</option>
                      <option value="FLETE">Gasto: flete</option>
                      <option value="OTRO">Gasto: otro</option>
                    </select>
                    {articulo.clasificacion !== 'MERCADERIA' &&
                    articulo.clasificacion !== 'PENDIENTE' ? (
                      <div className="chico suave" data-prueba="gasto-sin-impacto">
                        Se paga con la factura y no mueve existencias. No necesita artículo.
                      </div>
                    ) : null}
                  </div>

                  <div className="campo">
                    <label htmlFor={`prod-${articulo.clave}`}>PLU Don Ginés</label>
                    {/*
                      Buscar en el catálogo antes de elegir.

                      Con ciento veinticinco PLU, el desplegable solo obliga a
                      barrer la lista entera con el pulgar en cada renglón. Acá
                      se escribe cualquier pedazo de lo que se está mirando —el
                      PLU, una palabra del nombre, el código que imprime el
                      proveedor— y quedan a la vista las pocas opciones que
                      pueden ser.
                    */}
                    <input
                      id={`buscar-${articulo.clave}`}
                      type="search"
                      className="mb-chico"
                      value={busquedaProducto[articulo.clave] ?? ''}
                      placeholder="Buscar por PLU, nombre o código del proveedor…"
                      aria-label={`Buscar el producto del renglón ${articulo.renglon}`}
                      onChange={(e) =>
                        setBusquedaProducto((prev) => ({
                          ...prev,
                          [articulo.clave]: e.target.value,
                        }))
                      }
                    />
                    <select
                      id={`prod-${articulo.clave}`}
                      value={articulo.productoId}
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'productoId', e.target.value)
                      }
                    >
                      <option value="">Sin asociar</option>
                      {/*
                        Cada opción lleva el PLU, el nombre y los códigos con
                        que los proveedores lo facturan. Es lo que permite
                        encontrarlo tecleando cualquiera de los tres: el PLU si
                        se lo sabe de memoria, el nombre si no, y el código que
                        se está mirando en el papel.
                      */}
                      {filtrarCatalogo(
                        productosDisponibles,
                        busquedaProducto[articulo.clave],
                        articulo.productoId,
                      ).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.codigo} · {p.nombre}
                          {p.codigosDeProveedor && p.codigosDeProveedor.length > 0
                            ? ` · ${p.codigosDeProveedor.join(' ')}`
                            : ''}
                        </option>
                      ))}
                    </select>
                    <div className="acciones">
                      <button
                        type="button"
                        className="boton boton-secundario boton-chico"
                        onClick={() => abrirAltaProducto(articulo)}
                      >
                        Crear producto nuevo…
                      </button>
                    </div>
                  </div>
                </div>

                {altaProductoClave === articulo.clave ? (
                  <div className="card card-compacta mt">
                    <h3>Nuevo producto</h3>
                    {altaError ? <p className="mensaje mensaje-error">{altaError}</p> : null}
                    <div className="campo">
                      <label htmlFor={`alta-nombre-${articulo.clave}`}>Nombre</label>
                      <input
                        id={`alta-nombre-${articulo.clave}`}
                        type="text"
                        value={altaNombre}
                        onChange={(e) => setAltaNombre(e.target.value)}
                      />
                    </div>
                    <label className="casilla">
                      <input
                        type="checkbox"
                        checked={altaUsaPlu}
                        onChange={(e) => setAltaUsaPlu(e.target.checked)}
                      />
                      <span>Este producto usa PLU</span>
                    </label>
                    <div className="fila fila-2">
                      <div className="campo">
                        <label htmlFor={`alta-plu-${articulo.clave}`}>PLU nuevo</label>
                        <input
                          id={`alta-plu-${articulo.clave}`}
                          type="text"
                          value={altaPlu}
                          onChange={(e) => setAltaPlu(e.target.value)}
                          disabled={!altaUsaPlu}
                          placeholder="Ej. 9099"
                        />
                      </div>
                      <div className="campo">
                        <label htmlFor={`alta-barcode-${articulo.clave}`}>Código de barras</label>
                        <input
                          id={`alta-barcode-${articulo.clave}`}
                          type="text"
                          inputMode="numeric"
                          value={altaBarcode}
                          onChange={(e) => setAltaBarcode(e.target.value)}
                          placeholder="Escanealo o escribilo"
                        />
                      </div>
                    </div>
                    <p className="ayuda">
                      Al crear el artículo queda seleccionado en este renglón. Si marcás “recordar
                      asociación”, el código del proveedor se aprende al guardar la factura.
                    </p>
                    <div className="acciones">
                      <button
                        type="button"
                        className="boton boton-secundario"
                        onClick={() => setAltaProductoClave(null)}
                        disabled={altaGuardando}
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        className="boton"
                        onClick={() => crearProductoRapido(articulo)}
                        disabled={altaGuardando}
                      >
                        {altaGuardando ? 'Creando…' : 'Crear y seleccionar'}
                      </button>
                    </div>
                  </div>
                ) : null}

                {/*
                  La pregunta que decide si este renglón mueve mercadería.

                  Va con las dos respuestas a la vista y sin ninguna elegida de
                  antemano por conveniencia: la que está marcada al abrir es
                  "no", que es la que no toca el stock. Deducir que hubo
                  devolución porque hay una nota de crédito es exactamente el
                  error que deja el stock corto sin que nadie se entere.
                */}
                {esNotaDeCredito && motivoMueveStock ? (
                  <fieldset className="campo" style={{ border: 0, margin: 0, padding: 0 }}>
                    <legend className="etiqueta">
                      ¿Hubo devolución física de mercadería?
                    </legend>
                    <div className="acciones" style={{ marginTop: 0 }}>
                      <label className="casilla">
                        <input
                          type="radio"
                          name={`devolucion-${articulo.clave}`}
                          checked={articulo.devolucion}
                          onChange={() =>
                            actualizarArticulo(articulo.clave, 'devolucion', true)
                          }
                        />
                        <span>Sí, volvió al proveedor</span>
                      </label>
                      <label className="casilla">
                        <input
                          type="radio"
                          name={`devolucion-${articulo.clave}`}
                          checked={!articulo.devolucion}
                          onChange={() =>
                            actualizarArticulo(articulo.clave, 'devolucion', false)
                          }
                        />
                        <span>No, sólo corrige el importe</span>
                      </label>
                    </div>
                    <p className="ayuda mb0">
                      {articulo.devolucion
                        ? 'Se va a registrar el movimiento inverso: salen del negocio los kilos o las unidades de este renglón.'
                        : 'No se mueve mercadería. El importe se descuenta del saldo y ajusta el costo del artículo.'}
                    </p>
                  </fieldset>
                ) : null}

                {/*
                  Los dos códigos, uno al lado del otro y sin ocupar lugar.

                  Son cosas distintas y conviene que se vean como tales: a la
                  izquierda el que imprime el proveedor en su factura, a la
                  derecha el PLU con el que Don Ginés vende el artículo. El de
                  la factura nunca reemplaza al PLU.
                */}
                <div className="fila-dato-meta">
                  <span>
                    Código proveedor: <strong>{articulo.codigo ?? 'sin código'}</strong>
                  </span>
                  <span>
                    Producto Don Ginés:{' '}
                    <strong>
                      {(() => {
                        /*
                          El PLU con su nombre, no el número solo.
                          
                          "PLU 1211" no alcanza para saber si es el artículo
                          correcto: quien revisa la factura está mirando
                          "CREMOSO PUNTA DEL AGUA" en el papel y necesita ver
                          contra qué se lo está asociando.
                        */
                        const elegido = productosDisponibles.find((p) => p.id === articulo.productoId);
                        return elegido
                          ? `PLU ${elegido.codigo} · ${elegido.nombre}`
                          : 'Sin asociar';
                      })()}
                    </strong>
                  </span>
                  {articulo.asociacionOriginal === 'SUPPLIER_CODE' ? (
                    <span>Vinculado por el código del proveedor</span>
                  ) : null}
                </div>

                {/*
                  Un renglón sin producto asociado se carga igual, y hay que
                  decir exactamente hasta dónde llega.

                  Es el caso de la BOLSA GRANDE de Distribuidora Ezra: un insumo
                  que no está en el catálogo comercial. Su importe integra el
                  neto, el IVA, el total y la deuda con el proveedor —se compró
                  y se paga— pero no hay ningún producto al que cargarle el
                  costo ni cuyo stock mover.

                  Sin este aviso las dos cosas se confunden: el renglón aparece
                  en la lista como cualquier otro y quien revisa no tiene forma
                  de saber que ese artículo no va a figurar después en ningún
                  reporte por producto. Y peor, podría creer que hace falta
                  inventarle un PLU para "arreglarlo", que es justo lo que no
                  hay que hacer.
                */}
                {!articulo.productoId ? (
                  <p className="aviso-sin-producto">
                    Línea sin producto asociado: integra el comprobante, pero no
                    actualiza stock ni costo de producto.
                  </p>
                ) : null}

                {/*
                  Sólo se ofrece recordar cuando hay algo nuevo que recordar: si
                  el renglón ya vino asociado por código, la asociación existe.
                */}
                {articulo.productoId && articulo.asociacionOriginal !== 'SUPPLIER_CODE' ? (
                  <label className="casilla">
                    <input
                      type="checkbox"
                      checked={articulo.recordar}
                      onChange={(e) =>
                        actualizarArticulo(articulo.clave, 'recordar', e.target.checked)
                      }
                    />
                    <span>
                      Recordar esta asociación para futuras facturas de{' '}
                      {proveedoresDisponibles.find((p) => p.id === proveedorId)?.nombre ??
                        'este proveedor'}
                    </span>
                  </label>
                ) : null}

                {calculado ? (
                  <dl style={{ margin: 0 }}>
                    <div className="dato">
                      <dt>Neto del renglón</dt>
                      <dd>{formatARS(calculado.netAmount)}</dd>
                    </div>
                    {/*
                      De dónde sale el costo de este artículo: su neto más la
                      parte que le toca de cada impuesto del comprobante. Sin
                      esto, el costo unitario final es un número que aparece sin
                      explicación.
                    */}
                    <div className="dato">
                      <dt>IVA proporcional</dt>
                      <dd>{formatARS(calculado.ivaAmount)}</dd>
                    </div>
                    {calculado.perceptionBreakdown.map((percepcion) => (
                      <div className="dato" key={percepcion.label}>
                        <dt>{percepcion.label} proporcional</dt>
                        <dd>{formatARS(percepcion.amount)}</dd>
                      </div>
                    ))}
                    {/* El centavo de redondeo que le tocó, si le tocó alguno. */}
                    {!calculado.netCostBase.eq(calculado.netAmount) ? (
                      <div className="dato">
                        <dt>Redondeo</dt>
                        <dd>{formatARS(calculado.netCostBase.minus(calculado.netAmount))}</dd>
                      </div>
                    ) : null}
                    <div className="dato">
                      <dt>Costo final del renglón</dt>
                      <dd>{formatARS(calculado.totalCost)}</dd>
                    </div>
                    <div className="dato">
                      <dt>Costo unitario final</dt>
                      <dd>
                        {formatARS(calculado.unitCost)} por{' '}
                        {articulo.unidad === 'KG' ? 'kg' : 'unidad'}
                      </dd>
                    </div>
                  </dl>
                ) : null}

                <div className="acciones">
                  <button
                    type="button"
                    className="boton boton-secundario boton-chico"
                    onClick={() => quitarArticulo(articulo.clave)}
                  >
                    Quitar este renglón
                  </button>
                </div>
              </li>
            );
          })}
        </ul>

        <div className="acciones">
          <button
            type="button"
            className="boton boton-secundario"
            onClick={() => agregarArticulo()}
            data-prueba="agregar-renglon"
          >
            Agregar un renglón
          </button>
        </div>
      </div>

      <div className="card">
        <h2>Totales impresos en el comprobante</h2>
        <p className="chico medio">
          Son los del pie de la factura. Contra estos se controla el detalle, así que tienen que
          ser exactamente los que están impresos.
        </p>

        <div className="fila fila-2">
          <CampoImporte
            id="grossSubtotal"
            etiqueta="Subtotal bruto"
            valor={resumen.grossSubtotal}
            onChange={(v) => setResumen((r) => ({ ...r, grossSubtotal: v }))}
          />
          <CampoImporte
            id="discountTotal"
            etiqueta="Descuento total"
            valor={resumen.discountTotal}
            onChange={(v) => setResumen((r) => ({ ...r, discountTotal: v }))}
          />
        </div>
        <div className="fila fila-2">
          <CampoImporte
            id="netTotal"
            etiqueta="Neto gravado"
            valor={resumen.netTotal}
            onChange={(v) => setResumen((r) => ({ ...r, netTotal: v }))}
          />
          <CampoImporte
            id="ivaTotal"
            etiqueta="IVA"
            valor={resumen.ivaTotal}
            onChange={(v) => setResumen((r) => ({ ...r, ivaTotal: v }))}
          />
        </div>
        <div className="fila fila-2">
          <CampoImporte
            id="perceptionsTotal"
            etiqueta="Percepciones"
            valor={resumen.perceptionsTotal}
            onChange={(v) => setResumen((r) => ({ ...r, perceptionsTotal: v }))}
          />
          <CampoImporte
            id="total"
            etiqueta="Total"
            valor={resumen.total}
            onChange={(v) => setResumen((r) => ({ ...r, total: v }))}
          />
        </div>
        <div className="fila fila-2">
          <div className="campo">
            <label htmlFor="lineCount">Cantidad de renglones</label>
            <input
              id="lineCount"
              type="text"
              inputMode="numeric"
              value={resumen.lineCount}
              onChange={(e) => setResumen((r) => ({ ...r, lineCount: e.target.value }))}
            />
          </div>
          <CampoImporte
            id="netWeightKg"
            etiqueta="Peso neto (kg)"
            valor={resumen.netWeightKg}
            onChange={(v) => setResumen((r) => ({ ...r, netWeightKg: v }))}
          />
        </div>
      </div>

      <div className="card">
        <h2>Lo que da el detalle</h2>
        <dl style={{ margin: 0 }}>
          <div className="dato">
            <dt>Renglones</dt>
            <dd>{informe.computed.itemCount}</dd>
          </div>
          {/*
            Kilos y unidades por separado, nunca sumados.
            Son magnitudes distintas: 480,34 kg de fiambre y 71 latas no se
            suman a 551. Cada una dice cuántos artículos la componen, para poder
            contarlos contra el papel.
          */}
          <div className="dato">
            <dt>Kilos</dt>
            <dd>
              {formatQty(informe.computed.totalQuantityKg, 2)} kg
              <span className="chico medio"> · {informe.computed.kgItemCount} artículos</span>
            </dd>
          </div>
          <div className="dato">
            <dt>Unidades</dt>
            <dd>
              {formatQty(informe.computed.totalUnits, 0)}
              <span className="chico medio"> · {informe.computed.unitItemCount} artículos</span>
            </dd>
          </div>
          <div className="dato">
            <dt>Subtotal bruto</dt>
            <dd>{formatARS(informe.computed.grossSubtotal)}</dd>
          </div>
          <div className="dato">
            <dt>Descuentos</dt>
            <dd>{formatARS(informe.computed.discountAmount)}</dd>
          </div>
          <div className="dato">
            <dt>Neto</dt>
            <dd>{formatARS(informe.computed.netAmount)}</dd>
          </div>
          {/*
            Los centavos que separan la suma de los renglones del neto impreso.
            El costo final se arma sobre los importes del pie, que es lo que la
            sucursal termina pagando, así que si los renglones quedan a unos
            centavos hay que decir dónde están: el resumen tiene que poder
            sumarse a mano y dar el total de abajo.
          */}
          {informe.computed.netRounding !== '0.00' ? (
            <div className="dato">
              <dt>Redondeo contra el neto impreso</dt>
              <dd>{formatARS(informe.computed.netRounding)}</dd>
            </div>
          ) : null}

          {/*
            Del neto al costo final, un renglón por cada impuesto.
            El costo de comprar no es el neto: es el neto más todo lo que hay
            que pagar por él. Mostrarlos sumados en un solo "impuestos" impide
            contrastar cada uno con su renglón del pie de la factura.
          */}
          <div className="dato">
            <dt>IVA</dt>
            <dd>{formatARS(informe.computed.ivaAmount)}</dd>
          </div>
          {informe.computed.perceptionsByLabel.map((percepcion) => (
            <div className="dato" key={percepcion.label}>
              <dt>{percepcion.label}</dt>
              <dd>{formatARS(percepcion.amount)}</dd>
            </div>
          ))}
          <div className="dato destacado">
            <dt>Total del comprobante</dt>
            <dd>{formatARS(informe.computed.totalCost)}</dd>
          </div>
        </dl>
        <p className="ayuda mb0">
          El total es el costo real de la compra: el neto más el IVA y las percepciones. Cada
          artículo lleva su parte proporcional, repartida sobre los importes impresos del pie.
        </p>
      </div>

      {informe.canSave ? (
        <div className="card">
          <div className="card-titulo">
            <h2>Controles</h2>
          </div>
          <ListaControles checks={informe.checks} />
        </div>
      ) : null}

      {comprobante.paginas.length > 0 ? (
        <div className="card">
          <h2>Imágenes del comprobante</h2>
          <ul className="miniaturas">
            {comprobante.paginas.map((pagina) => (
              <li key={pagina.id} className="miniatura">
                <span className="miniatura-orden">{pagina.orden}</span>
                <a href={pagina.url} target="_blank" rel="noreferrer">
                  {pagina.esPdf ? (
                    <div className="miniatura-pdf">Ver el PDF</div>
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={pagina.url} alt={`Página ${pagina.orden} del comprobante`} />
                  )}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="barra-accion">
        <div className="acciones" style={{ marginTop: 0 }}>
          <button type="button" className="boton boton-secundario" onClick={onVolver}>
            {cargaManual ? 'Volver a elegir cómo cargar' : 'Volver a las imágenes'}
          </button>
          {/*
            Una nota de crédito no tiene fecha prevista de pago, así que no se
            la puede pedir para seguir: no se paga, se descuenta.
          */}
          <button
            type="button"
            className="boton"
            /*
              La letra se frena acá y no recién al guardar.
              El campo está en ESTE paso: mandar a alguien al paso del pago
              para después devolverlo a corregir un dato que tenía delante es
              hacerle recorrer el camino dos veces. El guardado la vuelve a
              exigir, y el servidor también.
            */
            onClick={() => {
              if (faltaLaLetra(tipo, letra)) {
                setError(motivoDeLetraFaltante(tipo));
                document.getElementById('letra')?.focus();
                return;
              }
              onPaso(3);
            }}
            disabled={!esNotaDeCredito && vencimiento === ''}
            title={
              !esNotaDeCredito && vencimiento === ''
                ? 'Falta la fecha prevista de pago.'
                : undefined
            }
          >
            {esNotaDeCredito ? 'Continuar' : 'Continuar al pago'}
          </button>
        </div>
      </div>
    </>
  );
}

function CampoImporte({
  id,
  etiqueta,
  valor,
  onChange,
}: {
  id: string;
  etiqueta: string;
  valor: string;
  onChange: (valor: string) => void;
}) {
  return (
    <div className="campo">
      <label htmlFor={id}>{etiqueta}</label>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        value={valor}
        onChange={(e) => onChange(e.target.value)}
        placeholder="—"
      />
    </div>
  );
}

/**
 * **El panel de pesables: cómo se llega al neto que entra al inventario.**
 *
 * Muestra los dos pesos que no son el mismo dato —el que imprime el proveedor
 * y el que marca la balanza— y la cuenta que los une. Calcula con
 * `resolverPeso`, el MISMO dominio que usa el servidor al confirmar: si cada
 * uno hiciera su cuenta, la pantalla mostraría un neto y el inventario
 * guardaría otro.
 *
 * Los problemas se muestran acá, con el campo que hay que corregir, en vez de
 * esperar el rechazo de la confirmación.
 */
function PanelDePesables({
  articulo,
  onCambio,
}: {
  articulo: ArticuloEditable;
  onCambio: (campo: keyof ArticuloEditable, valor: string | boolean) => void;
}) {
  const bultos = articulo.piezas.trim() === '' ? null : Number(articulo.piezas.replace(',', '.'));
  const aPunto = (v: string) => (v.trim() === '' ? null : v.trim().replace(/\./g, '').replace(',', '.'));

  const resuelto = resolverPeso({
    basePesoFacturado: articulo.basePesoFacturado || null,
    pesoFacturadoKg: aPunto(articulo.cantidad),
    elPesoFacturadoEsLoPesado: articulo.pesoFacturadoEsLoPesado,
    bultos: bultos !== null && Number.isFinite(bultos) ? bultos : null,
    taraPorBultoKg: aPunto(articulo.taraPorBultoKg),
    brutoMedidoKg: aPunto(articulo.pesoBrutoKg),
    netoMedidoKg: aPunto(articulo.pesoBrutoKg) === null ? aPunto(articulo.pesoRecibidoKg) : null,
    netoCorregidoKg: aPunto(articulo.pesoBrutoKg) === null ? null : aPunto(articulo.pesoRecibidoKg),
    motivoDeLaCorreccion: articulo.motivoDePeso || null,
    recepcionPositiva: true,
  });

  const hayAlgoCargado =
    articulo.pesoBrutoKg.trim() !== '' ||
    articulo.pesoRecibidoKg.trim() !== '' ||
    articulo.taraPorBultoKg.trim() !== '' ||
    articulo.basePesoFacturado !== '';

  return (
    <fieldset className="panel-pesables">
      <legend>Peso recibido</legend>

      <div className="campo">
        <label htmlFor={`base-peso-${articulo.clave}`}>El peso del comprobante está en</label>
        <select
          id={`base-peso-${articulo.clave}`}
          value={articulo.basePesoFacturado}
          onChange={(e) => onCambio('basePesoFacturado', e.target.value)}
        >
          <option value="">No lo sé</option>
          <option value="NETO">Neto (sin envase)</option>
          <option value="BRUTO">Bruto (con envase)</option>
        </select>
      </div>

      <div className="grilla-dos">
        <CampoImporte
          id={`peso-bruto-${articulo.clave}`}
          etiqueta="Bruto medido (kg)"
          valor={articulo.pesoBrutoKg}
          onChange={(v: string) => onCambio('pesoBrutoKg', v)}
        />
        <CampoImporte
          id={`tara-bulto-${articulo.clave}`}
          etiqueta="Tara por pieza (kg)"
          valor={articulo.taraPorBultoKg}
          onChange={(v: string) => onCambio('taraPorBultoKg', v)}
        />
      </div>

      {resuelto.taraTotalKg !== null ? (
        <p className="ayuda">
          Tara total {formatQty(resuelto.taraTotalKg, 3)} kg
          {bultos !== null ? ` (${bultos} piezas × la tara de cada una)` : null}
          {resuelto.netoCalculadoKg !== null
            ? `. Peso sin caja ${formatQty(resuelto.netoCalculadoKg, 3)} kg.`
            : '.'}
        </p>
      ) : null}

      <div className="campo">
        <label htmlFor={`peso-recibido-${articulo.clave}`}>
          {articulo.pesoBrutoKg.trim() === ''
            ? 'Peso real recibido (kg)'
            : 'Corregir el neto calculado (kg)'}
        </label>
        <input
          id={`peso-recibido-${articulo.clave}`}
          type="text"
          inputMode="decimal"
          value={articulo.pesoRecibidoKg}
          aria-describedby={`peso-recibido-ayuda-${articulo.clave}`}
          onChange={(e) => onCambio('pesoRecibidoKg', e.target.value)}
        />
        <p className="ayuda" id={`peso-recibido-ayuda-${articulo.clave}`}>
          {articulo.pesoBrutoKg.trim() === ''
            ? 'Pesalo sin la caja. Si no lo pesaste, dejalo vacío.'
            : 'Sólo si el neto calculado no es el que entró. Pide motivo.'}
        </p>
      </div>

      {articulo.pesoBrutoKg.trim() !== '' && articulo.pesoRecibidoKg.trim() !== '' ? (
        <div className="campo">
          <label htmlFor={`motivo-peso-${articulo.clave}`}>Motivo de la corrección</label>
          <input
            id={`motivo-peso-${articulo.clave}`}
            type="text"
            value={articulo.motivoDePeso}
            onChange={(e) => onCambio('motivoDePeso', e.target.value)}
          />
        </div>
      ) : null}

      {articulo.basePesoFacturado === 'BRUTO' &&
      articulo.pesoBrutoKg.trim() === '' &&
      articulo.pesoRecibidoKg.trim() === '' ? (
        <label className="campo-casilla" htmlFor={`peso-impreso-pesado-${articulo.clave}`}>
          <input
            id={`peso-impreso-pesado-${articulo.clave}`}
            type="checkbox"
            checked={articulo.pesoFacturadoEsLoPesado}
            onChange={(e) => onCambio('pesoFacturadoEsLoPesado', e.target.checked)}
          />
          <span>El peso impreso es el que se pesó: usarlo como bruto</span>
        </label>
      ) : null}

      {resuelto.problemas.length > 0 ? (
        <ul className="mensaje mensaje-error" role="status">
          {resuelto.problemas.map((p) => (
            <li key={`${p.code}-${p.field ?? ''}`}>{p.message}</li>
          ))}
        </ul>
      ) : resuelto.netoRealKg !== null ? (
        <p className="mensaje mensaje-ok" role="status">
          Entran {formatQty(resuelto.netoRealKg, 3)} kg
          {resuelto.origen === 'BRUTO_MENOS_TARA' ? ' (bruto menos tara)' : null}
          {resuelto.origen === 'NETO_MEDIDO' ? ' (neto pesado)' : null}
          {resuelto.origen === 'NETO_CORREGIDO' ? ' (neto corregido)' : null}.
        </p>
      ) : hayAlgoCargado ? (
        <p className="ayuda" role="status">
          Sin medición completa: el peso recibido queda pendiente y el costo por kilo
          también. La factura se puede confirmar igual.
        </p>
      ) : null}
    </fieldset>
  );
}
