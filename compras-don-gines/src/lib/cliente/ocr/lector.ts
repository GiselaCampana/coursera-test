/**
 * Lectura del comprobante en el navegador.
 *
 * Mantiene abierta una sesión con las páginas ya decodificadas y preparadas,
 * para que la segunda lectura no tenga que volver a hacer todo el trabajo de
 * imagen: sólo cambia qué se recorta y con cuánta agresividad se limpia.
 *
 * Lo que sale de acá es texto. Interpretarlo, calcular y controlar es tarea del
 * servidor, que es el único que decide si un comprobante cierra.
 */
import { recortar, type Mapa } from '@/lib/cliente/ocr/imagen';
import { mapaDesdeBlob } from '@/lib/cliente/ocr/lienzo';
import { limpiarFuerte, prepararPagina, prepararRecorte } from '@/lib/cliente/ocr/preproceso';
import { esPdf, paginasDePdf } from '@/lib/cliente/ocr/pdf';
import { textoDeCapaDePdf } from '@/lib/cliente/ocr/capa-de-texto';
import {
  bordeInferiorDeLaTabla,
  detectarRegiones,
  ensanchar,
  type Region,
  type RegionesDetectadas,
} from '@/lib/cliente/ocr/regiones';
import type { ZonaAReleer } from '@/lib/ocr/types';
import { PSM, leerMapa, lectorPreparado, type ProgresoLector } from '@/lib/cliente/ocr/tesseract';

export type EtapaLectura =
  | 'PREPARANDO_LECTOR'
  | 'PREPARANDO_IMAGENES'
  | 'LEYENDO_ENCABEZADO'
  | 'LEYENDO_ARTICULOS'
  | 'LEYENDO_RESUMEN'
  | 'RELEYENDO';

export interface AvanceLectura {
  etapa: EtapaLectura;
  /** 0 a 1 dentro de la etapa, o null cuando no se puede estimar. */
  avance: number | null;
  pagina?: number;
  totalPaginas?: number;
}

export interface FuentePagina {
  archivo: Blob;
  nombre: string;
  /**
   * El archivo tal como salió del teléfono, sin la recompresión previa a subir.
   *
   * Es lo que se lee en la segunda vuelta. El que se sube es `archivo`, bajado
   * de peso para no mandar doce megabytes por la red de datos del local, y esa
   * recompresión es parte del problema: la factura que falló en Safari pesaba
   * 1,5 MB y se subió en 935 kB. Lo que se perdió ahí son justamente los
   * dígitos chicos de las columnas de cantidad.
   *
   * Opcional: cuando no viene, la relectura usa `archivo`, que es lo que había.
   */
  original?: Blob | null;
}

export interface LecturaPagina {
  numero: number;
  textoCompleto: string;
  textoEncabezado: string | null;
  textoArticulos: string | null;
  textoResumen: string | null;
  confianza: number;
  inclinacion: number;
  perspectivaCorregida: boolean;
  regiones: RegionesDetectadas;
  /** Cuánto tardó cada zona, para poder ver dónde se va el tiempo. */
  tiempos: { zona: string; ms: number }[];
}

export interface LecturaComprobante {
  intento: number;
  estrategia: string;
  proveedor: string;
  modelo: string;
  paginas: LecturaPagina[];
  duracionMs: number;
  confianza: number;
  observaciones: string[];
}

/**
 * ¿Trae el texto algo con forma de número de comprobante?
 *
 * Punto de venta y número, separados: «0007-00348491», «00008-00002647».
 * Es una propiedad del formato de un comprobante argentino, no de un proveedor
 * en particular, y por eso sirve para decidir si el encabezado se leyó o no.
 */
export function traeNumeroDeComprobante(texto: string | null): boolean {
  if (!texto) return false;
  return /\b\d{4,5}\s*[-–]\s*\d{6,8}\b/.test(texto);
}

const PROVEEDOR = 'tesseract-local';
const MODELO = 'tesseract 5 · spa';

/**
 * Lo que se informa cuando el comprobante se leyó de la capa de texto del PDF.
 *
 * Se guarda junto con la lectura, igual que el modelo de reconocimiento, para
 * que mirando un comprobante se sepa de dónde salió su texto. No es un detalle:
 * un comprobante leído del PDF no tiene errores de transcripción, y uno leído de
 * una foto puede tenerlos. Saber cuál es cuál cambia dónde hay que buscar cuando
 * algo no cierra.
 */
const PROVEEDOR_CAPA_DE_TEXTO = 'pdf-capa-de-texto';
const MODELO_CAPA_DE_TEXTO = 'pdfjs · texto embebido';

/**
 * Sesión de lectura de un comprobante.
 *
 * `preparar()` decodifica y limpia las páginas una sola vez. `leer(intento)` se
 * puede llamar varias veces: en cada vuelta cambia la estrategia de recorte y
 * de limpieza, pero se reutiliza el trabajo de imagen ya hecho.
 */
export class SesionLectura {
  private paginas: Mapa[] = [];
  /**
   * Los archivos tal como llegaron.
   *
   * Se guardan para poder volver al original en una lectura dirigida. No se
   * guarda el mapa decodificado —serían casi cien megabytes por foto en el
   * teléfono—: se vuelve a decodificar sólo cuando hace falta, y el costo es
   * tiempo y no memoria.
   */
  private fuentes: FuentePagina[] = [];
  private metadatos: { inclinacion: number; perspectivaCorregida: boolean }[] = [];
  private regionesPorPagina: RegionesDetectadas[] = [];
  private observaciones: string[] = [];
  /**
   * Lo que devolvió la vuelta anterior.
   *
   * La relectura del borde de la tabla lee **una franja sola** y no la página,
   * así que por sí misma devolvería dos o tres renglones. Lo que se manda al
   * servidor es el texto anterior más el de la franja: el analizador ya sabe
   * unificar lecturas repetidas del mismo renglón, y así la vuelta focalizada
   * agrega la fila que faltaba sin perder las que ya estaban.
   */
  private ultimaLectura: LecturaPagina[] = [];
  /**
   * Cuántas veces se releyó el borde de abajo.
   *
   * Se hace una sola vez, con dos segmentaciones distintas sobre la misma
   * franja. Si con eso no aparece la fila, insistir no la va a hacer aparecer:
   * el comprobante queda en rojo para que lo mire una persona, que es lo
   * correcto. Nunca se completa el renglón faltante haciendo la resta contra el
   * neto: eso sería inventar un precio que nadie leyó.
   */
  private bordesReleidos = 0;
  /**
   * El texto que el propio PDF traía adentro, una entrada por página.
   *
   * Cuando está, no se rasteriza ni se reconoce nada: el texto ya es el que
   * escribió el emisor. Queda en null para las fotos y para los PDF que son un
   * escaneo, que siguen por el camino de siempre.
   */
  private capaDeTexto: string[] | null = null;

  constructor(private readonly alAvanzar?: (avance: AvanceLectura) => void) {}

  private avisar(avance: AvanceLectura) {
    this.alAvanzar?.(avance);
  }

  private progresoDelLector = (p: ProgresoLector, etapa: EtapaLectura) => {
    this.avisar({
      etapa: p.etapa === 'preparando' && !lectorPreparado() ? 'PREPARANDO_LECTOR' : etapa,
      avance: p.avance,
    });
  };

  /** Decodifica los archivos, rasteriza los PDF y prepara cada página. */
  async preparar(fuentes: FuentePagina[]): Promise<void> {
    this.avisar({ etapa: 'PREPARANDO_IMAGENES', avance: 0 });
    this.paginas = [];
    this.metadatos = [];
    this.observaciones = [];
    this.capaDeTexto = null;
    this.fuentes = fuentes.filter((f) => !esPdf(f.archivo, f.nombre));

    /*
     * Antes que nada: ¿el PDF ya trae el texto adentro?
     *
     * Las facturas que manda el proveedor por correo lo traen. Pasarlas por
     * reconocimiento de imagen sería tirar los caracteres exactos para después
     * adivinarlos con aritmética, que es justamente lo que hacía que la factura
     * de un proveedor con el precio a cuatro decimales no se pudiera cargar.
     *
     * Se pide que **todas** las fuentes sean PDF con texto. Una sola foto en el
     * medio y se va por el camino de siempre: media lectura exacta y media
     * adivinada en el mismo comprobante sería peor que una pareja, porque la
     * diferencia no se vería en ninguna pantalla.
     */
    const capa = await this.capaDeTextoDeTodo(fuentes);
    if (capa) {
      this.capaDeTexto = capa;
      this.observaciones.push(
        `El comprobante se leyó del texto que trae el PDF adentro (${capa.length} ` +
          `${capa.length === 1 ? 'página' : 'páginas'}), sin reconocimiento de imagen: ` +
          'los caracteres son los que escribió quien lo emitió.',
      );
      this.avisar({ etapa: 'PREPARANDO_IMAGENES', avance: 1, totalPaginas: capa.length });
      return;
    }

    const crudas: Mapa[] = [];
    for (const fuente of fuentes) {
      if (esPdf(fuente.archivo, fuente.nombre)) {
        const paginas = await paginasDePdf(fuente.archivo);
        if (paginas.length === 0) {
          this.observaciones.push(`No se pudo abrir el PDF "${fuente.nombre}".`);
        }
        crudas.push(...paginas);
      } else {
        crudas.push(await mapaDesdeBlob(fuente.archivo));
      }
    }

    for (let i = 0; i < crudas.length; i++) {
      this.avisar({
        etapa: 'PREPARANDO_IMAGENES',
        avance: (i + 1) / crudas.length,
        pagina: i + 1,
        totalPaginas: crudas.length,
      });
      const { mapa, inclinacion, perspectivaCorregida } = prepararPagina(crudas[i]);
      this.paginas.push(mapa);
      this.metadatos.push({ inclinacion, perspectivaCorregida });
    }
  }

  /**
   * La capa de texto de todas las fuentes, o null si alguna no la tiene.
   *
   * Basta una foto, o un PDF escaneado, para que no se pueda: el comprobante se
   * lee entero de una sola manera.
   */
  private async capaDeTextoDeTodo(fuentes: FuentePagina[]): Promise<string[] | null> {
    if (fuentes.length === 0) return null;
    if (!fuentes.every((f) => esPdf(f.archivo, f.nombre))) return null;

    const paginas: string[] = [];
    for (const fuente of fuentes) {
      const texto = await textoDeCapaDePdf(fuente.archivo);
      if (!texto) return null;
      paginas.push(...texto);
    }
    return paginas.length > 0 ? paginas : null;
  }

  /** ¿Este comprobante se leyó del texto del PDF y no de una imagen? */
  get leidoDeCapaDeTexto(): boolean {
    return this.capaDeTexto !== null;
  }

  get cantidadDePaginas(): number {
    return this.capaDeTexto?.length ?? this.paginas.length;
  }

  /**
   * Medidas de cada página ya preparada, para la pantalla de diagnóstico.
   *
   * Es la resolución con la que Tesseract va a leer, que no es la de la foto:
   * en el medio se corrigió la perspectiva y se escaló. Cuando algo no se lee,
   * este número es lo primero que hay que mirar.
   */
  get medidasDePaginas(): { ancho: number; alto: number; inclinacion: number; perspectivaCorregida: boolean }[] {
    return this.paginas.map((mapa, i) => ({
      ancho: mapa.width,
      alto: mapa.height,
      inclinacion: this.metadatos[i]?.inclinacion ?? 0,
      perspectivaCorregida: this.metadatos[i]?.perspectivaCorregida ?? false,
    }));
  }

  /**
   * Una vuelta de lectura.
   *
   * Intento 1: se lee la página entera para ubicar las zonas, y después se
   * releen la tabla y el pie recortados y ampliados.
   *
   * Intento 2 en adelante: se ensanchan las zonas —lo que más se pierde es el
   * primer o el último renglón, justo en el borde del recorte—, se limpia más
   * fuerte y se cambia la segmentación, para que Tesseract agrupe distinto.
   */
  async leer(
    intento: number,
    motivo?: string,
    zona?: ZonaAReleer | null,
  ): Promise<LecturaComprobante> {
    if (this.capaDeTexto) return this.leerDeLaCapaDeTexto(intento, motivo);

    if (this.paginas.length === 0) {
      throw new Error('Hay que preparar las páginas antes de leer.');
    }

    /*
     * El atajo: cuando lo único que falta es el final de la tabla, se relee esa
     * franja y nada más.
     *
     * Vale la pena el desvío porque una vuelta normal cuesta la página entera
     * más la tabla por franjas más el pie —ocho o diez pasadas de OCR, que en un
     * teléfono son varios segundos cada una— para ir a buscar un renglón que se
     * sabe dónde está.
     */
    if (zona === 'BORDE_INFERIOR_TABLA' && this.puedeReleerElBorde()) {
      return this.releerBordeDeLaTabla(intento, motivo);
    }

    const comienzo = Date.now();
    const focalizada = intento > 1;
    const resultados: LecturaPagina[] = [];

    if (focalizada) {
      this.avisar({ etapa: 'RELEYENDO', avance: null });
    }

    for (let i = 0; i < this.paginas.length; i++) {
      // En la relectura se limpia fuerte: filtro de mediana y realce. En la
      // primera vuelta no, porque sobre un comprobante nítido esa limpieza
      // deforma los dígitos en vez de rescatarlos.
      const mapa = focalizada ? limpiarFuerte(this.paginas[i]) : this.paginas[i];
      const numero = i + 1;
      const total = this.paginas.length;
      const comienzoPagina = performance.now();

      // --- Página completa: ubica las zonas y sirve de red de contención ---
      this.avisar({ etapa: 'LEYENDO_ENCABEZADO', avance: null, pagina: numero, totalPaginas: total });
      const completa = await leerMapa(
        mapa,
        { psm: focalizada ? PSM.SINGLE_COLUMN : PSM.AUTO },
        (p) => this.progresoDelLector(p, 'LEYENDO_ENCABEZADO'),
      );

      const regiones =
        this.regionesPorPagina[i] && focalizada
          ? this.regionesPorPagina[i]
          : detectarRegiones(completa.lineas, mapa.width, mapa.height);
      this.regionesPorPagina[i] = regiones;

      const tiempos: { zona: string; ms: number }[] = [
        { zona: 'Página completa', ms: Math.round(performance.now() - comienzoPagina) },
      ];
      const cronometrar = async <T>(zona: string, tarea: () => Promise<T>): Promise<T> => {
        const desde = performance.now();
        const resultado = await tarea();
        tiempos.push({ zona, ms: Math.round(performance.now() - desde) });
        return resultado;
      };

      /*
       * En la relectura, la tabla y el pie salen del archivo original.
       *
       * La página se reduce a `LADO_PAGINA` para ubicar las zonas, y para eso
       * alcanza. Pero el recorte que se manda a leer salía de esa página ya
       * reducida, y ampliarlo no devuelve el detalle que se perdió: agranda
       * píxeles borrosos. Medido sobre la factura que falló en Safari, la misma
       * foto a 1449 px de ancho da 88 de confianza y 12 de 14 datos clave, y a
       * 864 px da 68 y 7 de 14 —se pierde el TOTAL—. No es el contraste: a
       * tamaño chico, realzar no recupera nada.
       *
       * Son las dos zonas donde está lo que se carga —las columnas de cantidad
       * y los importes—, así que la segunda vuelta las va a buscar al archivo.
       * Si no se puede, se sigue con la página reducida y limpiada fuerte, que
       * es lo que había.
       */
      const original = focalizada ? await this.mapaDelOriginal(i) : null;
      const mapaDeZonas = original ?? mapa;
      /*
       * Sobre el original NO se limpia fuerte.
       *
       * El filtro de mediana y el realce existen para rescatar un recorte
       * reducido y borroso. Sobre el recorte a resolución completa deforman los
       * dígitos en vez de rescatarlos, que es la misma razón por la que la
       * primera vuelta tampoco los usa.
       */
      const limpiezaFuerte = focalizada && original === null;
      if (focalizada && original) {
        this.observaciones.push(
          'La segunda lectura de la tabla y del pie se hizo sobre el archivo original ' +
            'a resolución completa, no sobre la copia reducida.',
        );
      }

      // --- Tabla de artículos, recortada y ampliada ---
      let textoArticulos: string | null = null;
      let filasEnLaTabla = 0;
      if (regiones.articulos) {
        this.avisar({ etapa: 'LEYENDO_ARTICULOS', avance: null, pagina: numero, totalPaginas: total });
        const region = focalizada ? ensanchar(regiones.articulos, 0.08) : regiones.articulos;
        let tabla = await cronometrar('Tabla de artículos', () =>
          this.leerTabla(mapaDeZonas, region, limpiezaFuerte, regiones.filasDetectadas),
        );

        /*
         * La segmentación que le cae bien a esta tabla no es la misma de siempre.
         *
         * SINGLE_COLUMN es lo correcto en la factura de veintitrés renglones
         * regleados: declarada un bloque único, Tesseract la segmenta mal y
         * devuelve un solo renglón. Pero en una tabla de dos renglones anchos y
         * bajos hace justo lo contrario: toma cada COLUMNA como una columna de
         * texto, y devuelve las descripciones en unas líneas y los importes en
         * otras. El renglón deja de existir como renglón.
         *
         * Medido sobre la factura que falló en Safari: en columna salen las dos
         * descripciones y ningún número; en bloque salen los dos renglones
         * completos, con código, cajas, kilos por caja, kilos totales, precio e
         * importe. Y la confianza que informa Tesseract no sirve para elegir
         * —da 91 a la lectura que perdió todos los números y 68 a la que los
         * trajo—, así que se decide contando filas con forma de renglón.
         *
         * Se paga la pasada extra sólo cuando la primera trajo menos filas de
         * las que el detector vio en la imagen: si ya están todas, no hay nada
         * que ganar y en un teléfono cada pasada son segundos.
         */
        if (focalizada && tabla.filasLeidas < regiones.filasDetectadas) {
          const enBloque = await cronometrar('Tabla de artículos, en bloque', () =>
            this.leerTabla(
              mapaDeZonas,
              region,
              limpiezaFuerte,
              regiones.filasDetectadas,
              PSM.SINGLE_BLOCK,
            ),
          );
          if (enBloque.filasLeidas > tabla.filasLeidas) {
            this.observaciones.push(
              'La tabla de artículos se leyó mejor tratándola como un bloque que como ' +
                `una columna de renglones: ${enBloque.filasLeidas} filas contra ${tabla.filasLeidas}.`,
            );
            tabla = enBloque;
          }
        }

        textoArticulos = tabla.texto;
        filasEnLaTabla = tabla.filasLeidas;
      }

      // --- Pie con los totales ---
      let textoResumen: string | null = null;
      if (regiones.resumen) {
        this.avisar({ etapa: 'LEYENDO_RESUMEN', avance: null, pagina: numero, totalPaginas: total });
        const region = focalizada ? ensanchar(regiones.resumen, 0.05) : regiones.resumen;
        // El pie es un recuadro de etiquetas a la izquierda e importes a la
        // derecha: también son renglones apilados, no un párrafo.
        textoResumen = await cronometrar('Pie con los totales', () =>
          this.leerRegion(mapaDeZonas, region, limpiezaFuerte, 'LEYENDO_RESUMEN', PSM.SINGLE_COLUMN),
        );
      }

      // --- Encabezado, sólo en la primera página ---
      let textoEncabezado: string | null = null;
      if (numero === 1 && regiones.encabezado) {
        textoEncabezado = await cronometrar('Encabezado', () =>
          this.leerRegion(mapa, regiones.encabezado!, false, 'LEYENDO_ENCABEZADO'),
        );

        /*
         * Si no apareció el número de comprobante, se vuelve a leer el
         * encabezado sacándolo del original.
         *
         * El disparador es la forma del dato y no el proveedor: todo
         * comprobante argentino lleva punto de venta y número, y si eso no está
         * el encabezado no sirve. Es una zona chica, así que la segunda lectura
         * cuesta poco, y sale del archivo sin la reducción a `LADO_PAGINA`:
         * ampliar el recorte de la página reducida agranda píxeles borrosos, no
         * devuelve detalle.
         *
         * Se elige entre las dos lecturas, no se mezclan: gana la que trae el
         * número. Si la segunda tampoco lo trae, queda la primera.
         */
        if (!traeNumeroDeComprobante(textoEncabezado)) {
          const dirigida = await cronometrar('Encabezado en alta resolución', () =>
            this.leerRegionDelOriginal(i, regiones.encabezado!, 'LEYENDO_ENCABEZADO'),
          );
          if (dirigida && traeNumeroDeComprobante(dirigida)) {
            this.observaciones.push(
              'El número de comprobante no salió en la primera lectura del encabezado: ' +
                'se recuperó releyendo esa zona desde la foto original.',
            );
            textoEncabezado = dirigida;
          }
        }
      }

      resultados.push({
        numero,
        textoCompleto: completa.texto,
        textoEncabezado,
        textoArticulos,
        textoResumen,
        confianza: completa.confianza,
        inclinacion: this.metadatos[i]?.inclinacion ?? 0,
        perspectivaCorregida: this.metadatos[i]?.perspectivaCorregida ?? false,
        /*
         * Cuántas filas se llegaron a ver, contando las dos fuentes.
         *
         * El detector de disposición cuenta las filas sobre la imagen de la
         * página entera, y sobre esta factura ve 17 de 23: las de abajo pierden
         * la descripción y dejan de parecer una fila. La lectura por franjas
         * recupera las 23, así que quedarse con el número del detector deja el
         * control diciendo "vi 17, interpreté 23", que además de contradictorio
         * es inútil.
         *
         * Se toma el mayor de los dos, y no el de las franjas: el del detector
         * es el que no depende de haber leído bien, y es el que delata una
         * lectura que devolvió un renglón donde hay veintitrés.
         */
        regiones: {
          ...regiones,
          filasDetectadas: Math.max(regiones.filasDetectadas, filasEnLaTabla),
        },
        tiempos,
      });
    }

    this.ultimaLectura = resultados;

    const confianza =
      resultados.reduce((suma, p) => suma + p.confianza, 0) / Math.max(1, resultados.length);

    return {
      intento,
      estrategia: focalizada
        ? `Relectura focalizada de la tabla y del pie por separado, recortadas del archivo original a resolución completa cuando se pudo, con recortes ensanchados${motivo ? `. Motivo: ${motivo}` : ''}`
        : 'Lectura completa de la página, más recortes de la tabla y del pie',
      proveedor: PROVEEDOR,
      modelo: MODELO,
      paginas: resultados,
      duracionMs: Date.now() - comienzo,
      confianza,
      observaciones: this.observaciones,
    };
  }

  /**
   * La lectura cuando el texto salió del propio PDF.
   *
   * No hay zonas ni recortes: no hace falta recortar nada para leer mejor algo
   * que ya está escrito. Se manda el texto de cada página como «texto completo»,
   * y el servidor lo reparte con sus analizadores, igual que siempre.
   *
   * Tampoco hay relectura que valga. Si el servidor pide volver a leer, se
   * devuelve el mismo texto —no hay otro— y el circuito termina sus vueltas sin
   * costo: no se prepara el reconocedor ni se pasa una sola imagen. Un
   * comprobante que no cierra con el texto exacto del emisor no es un problema
   * de lectura; es un comprobante para mirar a mano, y a esa pantalla va.
   */
  private leerDeLaCapaDeTexto(intento: number, motivo?: string): LecturaComprobante {
    const comienzo = Date.now();
    const paginas = this.capaDeTexto ?? [];

    const resultados: LecturaPagina[] = paginas.map((texto, i) => ({
      numero: i + 1,
      textoCompleto: texto,
      /*
       * Sin recortes por zona, y a propósito.
       *
       * Los tres recortes existen para darle al analizador una segunda lectura,
       * ampliada, de la parte de la foto que importa. Acá no hay nada que
       * ampliar: el texto es exacto y está entero. Mandarlo tres veces, partido
       * por una regla inventada acá, sólo agregaría una forma de equivocarse.
       */
      textoEncabezado: null,
      textoArticulos: null,
      textoResumen: null,
      // El texto es el que escribió el emisor: no hay nada que el reconocimiento
      // pueda haber confundido, y la confianza no es una estimación.
      confianza: 100,
      inclinacion: 0,
      perspectivaCorregida: false,
      regiones: {
        encabezado: null,
        articulos: null,
        resumen: null,
        /*
         * Cuántas filas con forma de renglón se ven en el texto.
         *
         * El servidor contrasta este número contra cuántos renglones llegó a
         * interpretar, y así se da cuenta de que se le perdió uno. Vale igual
         * acá: no sale de mirar la imagen, sale de contar las líneas que tienen
         * forma de fila, y eso se puede hacer sobre cualquier texto.
         */
        filasDetectadas: contarFilasLegibles(texto),
      },
      tiempos: [{ zona: 'Capa de texto del PDF', ms: 0 }],
    }));

    this.ultimaLectura = resultados;

    return {
      intento,
      estrategia:
        intento > 1
          ? 'El texto salió de la capa del PDF: no hay nada que releer, es el mismo' +
            (motivo ? `. Motivo del pedido: ${motivo}` : '')
          : 'Texto tomado de la capa del PDF, sin reconocimiento de imagen',
      proveedor: PROVEEDOR_CAPA_DE_TEXTO,
      modelo: MODELO_CAPA_DE_TEXTO,
      paginas: resultados,
      duracionMs: Date.now() - comienzo,
      confianza: 100,
      observaciones: this.observaciones,
    };
  }

  /** ¿Hay con qué hacer la relectura del borde, y no se hizo ya? */
  private puedeReleerElBorde(): boolean {
    if (this.bordesReleidos >= 1) return false;
    if (this.ultimaLectura.length === 0) return false;
    return this.regionesPorPagina.some((r) => r && bordeInferiorDeLaTabla(r) !== null);
  }

  /**
   * Relee sólo la franja de abajo de la tabla y la agrega a lo ya leído.
   *
   * Dos pasadas sobre la misma franja, y se cambian **las dos cosas** entre una
   * y otra: la segmentación y la limpieza.
   *
   * La primera va sobre la página tal como se preparó, tratando la franja como
   * una columna de renglones apilados. La segunda sobre la página limpiada
   * fuerte —filtro de mediana y realce— y tratándola como un bloque.
   *
   * Cambiar sólo la segmentación desperdiciaría la segunda pasada, porque la
   * limpieza fuerte es sospechosa justamente acá: sobre una fila que ya salía
   * débil, el filtro de mediana termina de borrarle los trazos finos en vez de
   * rescatarlos. Si la fila que falta es de las tenues, la pasada sin limpiar es
   * la que la trae; si es de las que se ven bien pero con ruido alrededor, la
   * limpiada. Dos pasadas y dos hipótesis distintas.
   *
   * Dos y no más. Si la fila no aparece con ninguna de las dos segmentaciones,
   * es que en esa parte de la foto no se lee, y repetir la misma pasada no la va
   * a hacer legible. Ahí el comprobante tiene que quedar en rojo: la alternativa
   * —completar el renglón que falta restando contra el neto impreso— daría un
   * importe que cierra y un precio que nadie leyó, y ese precio terminaría en el
   * costo del artículo y en el precio de venta.
   */
  private async releerBordeDeLaTabla(
    intento: number,
    motivo?: string,
  ): Promise<LecturaComprobante> {
    const comienzo = Date.now();
    this.bordesReleidos += 1;
    this.avisar({ etapa: 'RELEYENDO', avance: null });

    const resultados: LecturaPagina[] = [];

    for (let i = 0; i < this.paginas.length; i++) {
      const previa = this.ultimaLectura[i];
      const regiones = this.regionesPorPagina[i];
      const banda = regiones ? bordeInferiorDeLaTabla(regiones) : null;

      // Una página sin tabla detectada, o sin lectura previa, se deja como está:
      // no hay nada que releer ni con qué empalmarlo.
      if (!previa || !banda) {
        if (previa) resultados.push(previa);
        continue;
      }

      const desde = performance.now();
      const pasadas: { mapa: Mapa; agresivo: boolean; psm: PSM }[] = [
        { mapa: this.paginas[i], agresivo: false, psm: PSM.SINGLE_COLUMN },
        { mapa: limpiarFuerte(this.paginas[i]), agresivo: true, psm: PSM.SINGLE_BLOCK },
      ];

      const partes: string[] = [];
      for (const pasada of pasadas) {
        this.avisar({
          etapa: 'LEYENDO_ARTICULOS',
          avance: null,
          pagina: i + 1,
          totalPaginas: this.paginas.length,
        });
        partes.push(
          await this.leerRegion(pasada.mapa, banda, pasada.agresivo, 'LEYENDO_ARTICULOS', pasada.psm),
        );
      }

      const textoArticulos = [previa.textoArticulos, ...partes]
        .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        .join('\n');

      resultados.push({
        ...previa,
        textoArticulos,
        tiempos: [
          ...(previa.tiempos ?? []),
          { zona: 'Borde inferior de la tabla', ms: Math.round(performance.now() - desde) },
        ],
      });
    }

    this.ultimaLectura = resultados;

    return {
      intento,
      estrategia:
        'Relectura del borde inferior de la tabla, con dos segmentaciones sobre la misma franja' +
        (motivo ? `. Motivo: ${motivo}` : ''),
      proveedor: PROVEEDOR,
      modelo: MODELO,
      paginas: resultados,
      duracionMs: Date.now() - comienzo,
      confianza:
        resultados.reduce((suma, p) => suma + p.confianza, 0) / Math.max(1, resultados.length),
      observaciones: this.observaciones,
    };
  }

  /**
   * Lee la tabla de artículos por franjas horizontales.
   *
   * Dos decisiones, las dos medidas sobre una factura real de veintitrés
   * renglones fotografiada con un iPhone:
   *
   *  - **SINGLE_COLUMN y no SINGLE_BLOCK.** La tabla trae una línea horizontal
   *    entre fila y fila; tratada como un bloque único, Tesseract la segmenta
   *    mal y devuelve *un solo renglón*. Declarándola una columna de renglones
   *    apilados salen todos.
   *
   *  - **Por franjas y no de una.** Con la tabla entera en una sola pasada se
   *    leían 17 de 23, y las seis que faltaban perdían la descripción aunque en
   *    la imagen se leen perfectas: el análisis de disposición se le complica en
   *    una imagen muy alta con muchas filas regladas. Partida en tres franjas se
   *    recuperan los veintitrés códigos y sus descripciones. No es cuestión de
   *    resolución —probado hasta 4284 px de ancho, no cambia— sino de cuántas
   *    filas ve de una vez.
   *
   * Las franjas se solapan un poco para no cortar un renglón justo en el borde.
   * El renglón que cae en las dos sale repetido, y de eso se ocupa el analizador,
   * que descarta el duplicado: preferimos leerlo dos veces que perderlo.
   */
  private async leerTabla(
    mapa: Mapa,
    region: Region,
    agresivo: boolean,
    filasEsperadas: number,
    psm: PSM = PSM.SINGLE_COLUMN,
  ): Promise<{ texto: string; filasLeidas: number }> {
    const franjas = this.cuantasFranjas(region);
    if (franjas === 1) {
      const texto = await this.leerRegion(mapa, region, agresivo, 'LEYENDO_ARTICULOS', psm);
      return { texto, filasLeidas: contarFilasLegibles(texto) };
    }

    /*
     * Se lee dos veces con divisiones distintas, y se manda todo junto.
     *
     * Dónde cae el corte cambia el resultado más de lo que uno esperaría: la
     * fila que con una división sale partida en dos líneas —descripción por un
     * lado, importes por otro— con la otra sale entera. Como no hay forma de
     * saber de antemano cuál corte le va a caer bien a cada fila, se hacen las
     * dos y se concatenan.
     *
     * El texto sale con casi todos los renglones repetidos, y está bien: el
     * analizador los unifica por código de artículo y se queda con la lectura
     * que cierra contra su subtotal impreso. Repetir sale barato; perder un
     * renglón, no.
     *
     * Pero sólo cuando hace falta. La segunda división cuesta otras tres o
     * cuatro pasadas de OCR, que en un iPhone son minutos, y no aporta nada si
     * la primera ya recuperó todas las filas que el detector vio en la imagen.
     * Así que se corta ahí: no es aflojar un control —los controles corren
     * después, en el servidor, sobre el texto que salga— sino dejar de pagar
     * por una lectura que no va a agregar un renglón.
     */
    const partes: string[] = [];
    let filasLeidas = 0;

    for (const division of [franjas, franjas + 1]) {
      if (division > franjas && alcanzaConUnaDivision(filasLeidas, filasEsperadas)) break;
      for (const franja of this.franjasDe(region, division)) {
        partes.push(await this.leerRegion(mapa, franja, agresivo, 'LEYENDO_ARTICULOS', psm));
      }
      filasLeidas = contarFilasLegibles(partes.join('\n'));
    }

    return { texto: partes.join('\n'), filasLeidas };
  }

  /** Reparte la región en franjas que se solapan un poco. */
  private franjasDe(region: Region, cuantas: number): Region[] {
    const alto = region.height / cuantas;
    const solape = Math.min(alto * 0.08, 0.015);
    const franjas: Region[] = [];

    for (let i = 0; i < cuantas; i++) {
      const arriba = Math.max(0, region.top + alto * i - (i === 0 ? 0 : solape));
      franjas.push({
        left: region.left,
        top: arriba,
        width: region.width,
        height: Math.min(1 - arriba, alto + solape * 2),
      });
    }
    return franjas;
  }

  /**
   * En cuántas franjas conviene partir la tabla.
   *
   * Se apunta a unas ocho filas por franja. Con menos filas que eso no hay nada
   * que ganar partiendo, y cada franja cuesta una pasada de OCR.
   */
  private cuantasFranjas(region: Region): number {
    if (region.height < 0.2) return 1;
    return Math.min(4, Math.max(2, Math.round(region.height / 0.18)));
  }

  /**
   * Lee una zona sacándola del original, sin la reducción de la página.
   *
   * La página se baja a `LADO_PAGINA` para ubicar las zonas, y para eso está
   * bien. Pero el recorte que se manda a leer sale de esa página ya reducida, y
   * ampliarlo no devuelve el detalle que se perdió al reducir: agranda píxeles
   * borrosos. Para una zona chica y decisiva —el encabezado, con el número de
   * comprobante— conviene volver al archivo y recortar de ahí.
   *
   * Cuesta una decodificación más y una pasada de OCR, y se hace sobre una
   * región, no sobre la página entera. Devuelve null si no se puede —un PDF, un
   * archivo que ya no está— y entonces se sigue con lo que había.
   */
  private async leerRegionDelOriginal(
    indice: number,
    region: Region,
    etapa: EtapaLectura,
    psm: PSM = PSM.SINGLE_BLOCK,
  ): Promise<string | null> {
    const mapa = await this.mapaDelOriginal(indice);
    if (!mapa) return null;
    try {
      const recorte = prepararRecorte(recortar(mapa, region));
      const lectura = await leerMapa(recorte, { psm }, (p) => this.progresoDelLector(p, etapa));
      return lectura.texto;
    } catch {
      // Una lectura dirigida que falla no puede tumbar la lectura entera: lo
      // que ya se leyó sigue valiendo.
      return null;
    }
  }

  /**
   * La página a resolución completa, decodificada del archivo que se subió.
   *
   * No se guarda en memoria: una foto de teléfono descomprimida son decenas de
   * megabytes, y tener la reducida y la original a la vez durante toda la
   * lectura es lo que hace que el navegador del celular mate la pestaña. Se
   * pide donde se usa y se suelta al terminar con esa página.
   *
   * Devuelve null si no se puede —un PDF, un archivo que ya no está, memoria
   * que no alcanza— y entonces se sigue con la página reducida, que es lo que
   * había antes.
   */
  private async mapaDelOriginal(indice: number): Promise<Mapa | null> {
    const fuente = this.fuentes[indice];
    if (!fuente) return null;
    try {
      const cruda = await mapaDesdeBlob(fuente.original ?? fuente.archivo);
      return prepararPagina(cruda, { reducir: false }).mapa;
    } catch {
      return null;
    }
  }

  private async leerRegion(
    mapa: Mapa,
    region: Region,
    agresivo: boolean,
    etapa: EtapaLectura,
    psm: PSM = PSM.SINGLE_BLOCK,
  ): Promise<string> {
    const recorte = prepararRecorte(recortar(mapa, region), agresivo);
    const lectura = await leerMapa(recorte, { psm }, (p) => this.progresoDelLector(p, etapa));
    return lectura.texto;
  }
}

/**
 * ¿Vale la pena la segunda división de franjas, o alcanza con la primera?
 *
 * La segunda cuesta otras tres o cuatro pasadas de OCR, que en un iPhone son
 * minutos. Se saltea sólo cuando la primera ya recuperó **más** filas de las que
 * el detector de disposición vio en la página entera.
 *
 * "Más" y no "las mismas", y la diferencia importa. Si la lectura por franjas
 * devuelve exactamente tantas filas como vio el detector, puede ser que estén
 * todas... o que las franjas se estén perdiendo las mismas de abajo que se
 * perdió la página completa, que es el caso conocido de esta factura: el
 * detector ve 17 de 23 justamente porque a las últimas se les corta la
 * descripción. Empatar no prueba nada; superarlo sí prueba que las franjas están
 * recuperando lo que la página entera no vio.
 *
 * Ante la duda se paga la segunda división: perder un renglón cuesta mucho más
 * que un minuto de lectura.
 */
export function alcanzaConUnaDivision(filasLeidas: number, filasEsperadas: number): boolean {
  if (filasEsperadas <= 0) return false;
  return filasLeidas > filasEsperadas;
}

/**
 * Cuántas filas distintas de tabla se reconocen en un texto ya leído.
 *
 * Es a propósito tosca: una fila es una línea con al menos tres grupos de
 * dígitos —cantidad, precio e importe— y algo de texto delante. No intenta
 * interpretar nada, y no podría: quién es cada columna lo decide el analizador
 * del proveedor, en el servidor, y duplicar ese criterio acá sería tener la
 * misma regla escrita en dos lados.
 *
 * Sirve para dos cosas que no necesitan precisión. Una es decidir si vale la
 * pena pagar otra tanda de OCR: si ya se recuperaron todas las filas que el
 * detector vio en la imagen, no hay nada que ganar. La otra es informar cuántas
 * filas se llegaron a ver, que en el servidor se contrasta contra cuántas se
 * pudieron interpretar. Si se queda corta, se lee de más; nunca se guarda algo
 * de menos por su culpa.
 *
 * Las líneas repetidas entre franjas se cuentan una sola vez, comparándolas por
 * su parte alfabética, que es la que se mantiene estable entre pasadas.
 */
export function contarFilasLegibles(texto: string): number {
  const vistas = new Set<string>();
  for (const cruda of texto.split('\n')) {
    const linea = cruda.trim();
    if (linea.length < 12) continue;
    const numeros = linea.match(/\d[\d.,]*/g) ?? [];
    if (numeros.length < 3) continue;
    const letras = linea.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '').toUpperCase();
    if (letras.length < 6) continue;
    vistas.add(letras.slice(0, 14));
  }
  return vistas.size;
}

export const ETAPA_TEXTO: Record<EtapaLectura, string> = {
  PREPARANDO_LECTOR: 'Preparando el lector',
  PREPARANDO_IMAGENES: 'Preparando las imágenes',
  LEYENDO_ENCABEZADO: 'Leyendo el encabezado',
  LEYENDO_ARTICULOS: 'Leyendo los artículos',
  LEYENDO_RESUMEN: 'Verificando los totales',
  RELEYENDO: 'La lectura no cerró: releyendo el comprobante',
};
