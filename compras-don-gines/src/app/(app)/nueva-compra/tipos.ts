import type { CheckResult } from '@/lib/domain/validation';
import type { Conciliacion } from '@/lib/domain/conciliacion';

export interface Opcion {
  id: string;
  nombre: string;
}

export interface OpcionProveedor extends Opcion {
  cuit?: string | null;
}

export interface OpcionProducto extends Opcion {
  /**
   * Los códigos con que los proveedores facturan este mismo artículo.
   *
   * No reemplazan al PLU: cuelgan de él. Están acá para poder encontrar el
   * producto escribiendo el código que se ve en el papel, que es lo que uno
   * tiene delante mientras revisa la factura.
   */
  codigosDeProveedor?: string[];
  unidadCompra?: 'KG' | 'UNIT';
  proveedorIds?: string[];
  codigo: string;
}

export interface ArticuloRevision {
  id: string;
  renglon: number;
  codigo: string | null;
  descripcion: string;
  cantidad: string;
  /**
   * false cuando la cantidad no se leyó del comprobante.
   *
   * El cero que trae `cantidad` en ese caso es un dato que falta, no un dato.
   * La pantalla tiene que mostrar «Cantidad pendiente» y el campo vacío: un
   * «0 kg» ahí invita a confirmarlo sin mirar el papel, y un renglón con
   * cantidad cero e importe entero entra al stock sin costo por kilo.
   */
  cantidadImpresa: boolean;
  /** Peso estimado para confirmar. Nunca reemplaza a la cantidad. */
  pesoSugerido: string | null;
  unidad: 'KG' | 'UNIT';
  piezas: number | null;
  pesoTotal: string | null;
  pesoRecibidoKg?: string | null;
  /** Lo que marcó la balanza con envase y todo. */
  pesoBrutoKg?: string | null;
  /** Lo que pesa un bulto vacío. Cero es un dato; nulo es «no se declaró». */
  taraPorBultoKg?: string | null;
  /** En qué está el peso que imprime el proveedor. */
  basePesoFacturado?: 'NETO' | 'BRUTO' | null;
  /** ¿Alguien confirmó que ese peso impreso es el que se pesó? */
  pesoFacturadoEsLoPesado?: boolean;
  /** Por qué se corrigió a mano el neto calculado. */
  motivoDePeso?: string | null;
  pesoPorPieza: string | null;
  precioUnitario: string;
  bruto: string;
  /** false cuando el importe no se pudo leer y se calculó. */
  brutoImpreso: boolean;
  descuentoPct: string;
  descuento: string;
  neto: string;
  ivaTasa: string;
  iva: string;
  percepcion: string;
  costoTotal: string;
  costoUnitario: string;
  productoId: string | null;
  producto: string | null;
  asociacion: string;
  /** Sólo en notas de crédito: ¿volvió mercadería por este renglón? */
  devolucion: boolean;
  /**
   * Cómo está clasificado el renglón. `null` es mercadería.
   *
   * Es el `ExpenseKind` real del dominio y no una etiqueta paralela de
   * pantalla: lo que se elige acá es lo que se guarda, lo que la vista previa
   * muestra como «sin impacto» y lo que deja el renglón fuera del impacto
   * previsto en stock.
   */
  gasto: 'EMBALAJE' | 'FLETE' | 'OTRO' | null;
}

export interface ResumenComprobante {
  grossSubtotal: string | null;
  discountTotal: string | null;
  netTotal: string | null;
  ivaTotal: string | null;
  perceptionsTotal: string | null;
  total: string | null;
  lineCount: number | null;
  netWeightKg: string | null;
  totalUnits: string | null;
}

export interface InformeControl {
  state: 'OK' | 'RECONCILIADO' | 'DIFERENCIA' | 'PENDIENTE';
  canSave: boolean;
  checks: CheckResult[];
  errorCount: number;
  warningCount: number;
  /** Centavos que el servidor concilió, para poder avisarlo en la pantalla. */
  reconciliation?: Conciliacion | null;
  computed: {
    itemCount: number;
    grossSubtotal: string;
    discountAmount: string;
    netAmount: string;
    ivaAmount: string;
    perceptionAmount: string;
    perceptionsByLabel: { label: string; amount: string }[];
    netRounding: string;
    kgItemCount: number;
    unitItemCount: number;
    totalCost: string;
    totalQuantityKg: string;
    totalUnits: string;
  };
}

export interface PaginaComprobante {
  id: string;
  orden: number;
  url: string;
  tipo: string;
  esPdf: boolean;
  tamano: number;
}

export interface ComprobanteRevision {
  id: string;
  sucursal: Opcion;
  proveedor: Opcion | null;
  /**
   * Razón social y CUIT tal como los leyó el OCR.
   *
   * Puede haber lectura sin proveedor: es justamente el caso de la factura de
   * un proveedor que todavía no está cargado.
   */
  proveedorLeido: { nombre: string | null; cuit: string | null } | null;
  tipo: 'FACTURA' | 'REMITO' | 'NOTA_CREDITO';
  /** Para qué se compró: la empresa o un local puntual. */
  modalidadCompra?: 'GENERAL' | 'ENTREGA_DIRECTA' | null;
  letra: string | null;
  puntoDeVenta: string;
  numero: string;
  fecha: string | null;
  estado: string;
  control: string;
  informe: InformeControl | null;
  resumen: ResumenComprobante;
  /** IVA y percepciones discriminados tal como los imprime el comprobante. */
  impuestos: { tipo: 'IVA' | 'PERCEPCION'; etiqueta: string; tasa: string; importe: string }[];
  condiciones: {
    plazo: string | null;
    dias: number | null;
    formaDePago: string | null;
    ivaTasa: string | null;
    iibbTasa: string | null;
    vencimiento: string | null;
  };
  /** Motivo, cuando el comprobante es una nota de crédito. */
  motivoCredito: string | null;
  /** La factura que la nota de crédito corrige, si ya está relacionada. */
  comprobanteRelacionadoId: string | null;
  articulos: ArticuloRevision[];
  paginas: PaginaComprobante[];
  /** La versión del código que está corriendo ahora. */
  version: { commit: string | null; commitCorto: string } | null;
  lecturas: {
    numero: number;
    /** Commit que interpretó este intento, para detectar una lectura vieja. */
    build: string | null;
    buildCorto: string | null;
    etapa: string;
    estrategia: string | null;
    proveedor: string;
    modelo: string | null;
    exito: boolean;
    duracionMs: number | null;
    confianza: string | null;
    error: string | null;
  }[];
  pago: {
    id: string;
    /** La fecha que se decidió para pagar. Nula si todavía no se decidió. */
    fechaDePago: string | null;
    importe: string;
    pagado: string;
    /** Con qué se decidió pagar. Nula si todavía no se decidió. */
    formaDePago: string | null;
    estado: string;
  } | null;
}
