'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ACCEPT_ATTRIBUTE } from '@/lib/formatos';
import { AppError, toUserMessage } from '@/lib/errors';
import { MENSAJE_LECTURA_INSUFICIENTE } from '@/lib/domain/lectura-utilizable';
import { consultar, pedir } from '@/lib/cliente/red';
import { formatearPeso, prepararArchivo, type ArchivoPreparado } from '@/lib/cliente/imagenes';
import { PasoRevision } from './PasoRevision';
import type { ComprobanteRevision, Opcion, OpcionProducto, OpcionProveedor } from './tipos';

const MAX_PAGINAS = 10;

type Paso = 1 | 2 | 3;

/** Etapas que se le muestran al usuario, en orden. */
const ETAPAS = [
  'PREPARANDO_LECTOR',
  'PREPARANDO_IMAGENES',
  'SUBIENDO',
  'LEYENDO_ENCABEZADO',
  'LEYENDO_ARTICULOS',
  'LEYENDO_RESUMEN',
  'VERIFICANDO_TOTALES',
] as const;

const ETAPA_TEXTO: Record<string, string> = {
  PREPARANDO_LECTOR: 'Preparando el lector',
  PREPARANDO_IMAGENES: 'Preparando las imágenes',
  SUBIENDO: 'Guardando el comprobante',
  LEYENDO_ENCABEZADO: 'Leyendo el encabezado',
  LEYENDO_ARTICULOS: 'Leyendo los artículos',
  LEYENDO_RESUMEN: 'Leyendo los totales',
  VERIFICANDO_TOTALES: 'Verificando los totales',
  RELEYENDO: 'La lectura no cerró: releyendo el comprobante',
  LISTO: 'Listo',
  ERROR: 'No se pudo leer el comprobante',
};

interface EstadoProgreso {
  etapa: string;
  detalle?: string | null;
  avance?: number | null;
}

interface Props {
  sucursales: Opcion[];
  sucursalPorDefecto: string;
  proveedores: OpcionProveedor[];
  productos: OpcionProducto[];
  hoy: string;
  puedeForzar: boolean;
  /** Permiso para fijar la fecha y la forma de pago al guardar. */
  puedeProgramarPagos: boolean;
  maximoIntentos: number;
  /** Un comprobante ya guardado que hay que reabrir para completarlo a mano. */
  comprobanteId?: string | null;
}

export function NuevaCompra({
  sucursales,
  sucursalPorDefecto,
  proveedores,
  productos,
  hoy,
  puedeForzar,
  puedeProgramarPagos,
  maximoIntentos,
  comprobanteId = null,
}: Props) {
  const router = useRouter();
  const borradorManual = useRef<{ id: string; sucursalId: string } | null>(null);
  const [paso, setPaso] = useState<Paso>(1);
  const [sucursalId, setSucursalId] = useState(sucursalPorDefecto);
  /*
   * 22/12/2026: para qué se compra, elegido desde el comienzo. «Compra general» es una sola
   * factura y una sola deuda; los kilos y las unidades se reparten después entre las sucursales,
   * al recibir la mercadería. Se puede cambiar en la revisión.
   */
  const [modalidad, setModalidad] = useState<'GENERAL' | 'ENTREGA_DIRECTA'>('ENTREGA_DIRECTA');
  const conModalidad = (c: ComprobanteRevision): ComprobanteRevision =>
    c.tipo === 'NOTA_CREDITO' ? c : { ...c, modalidadCompra: modalidad };
  const [archivos, setArchivos] = useState<ArchivoPreparado[]>([]);
  const [avisos, setAvisos] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [trabajando, setTrabajando] = useState(false);
  const [progreso, setProgreso] = useState<EstadoProgreso | null>(null);
  const [despertando, setDespertando] = useState<string | null>(null);
  const [etapasHechas, setEtapasHechas] = useState<string[]>([]);
  const [comprobante, setComprobante] = useState<ComprobanteRevision | null>(null);
  /**
   * La lectura no alcanzó: el motivo, y las dos puertas que se ofrecen.
   *
   * No es un error. Un error se muestra y se va; esto es una bifurcación con
   * dos salidas legítimas —sacar la foto de nuevo, o cargar los renglones a
   * mano— y tiene que quedar en pantalla hasta que la persona elija una.
   */
  const [lecturaInsuficiente, setLecturaInsuficiente] = useState<string | null>(null);
  /** El comprobante que quedó guardado, para poder abrirlo a mano. */
  const [documentoARevisar, setDocumentoARevisar] = useState<string | null>(null);

  /*
   * Reabrir un comprobante que ya está guardado, cuando llega por la URL.
   *
   * Se trae del mismo endpoint que usa el resto del circuito, así que no hay
   * una segunda proyección del comprobante que pueda quedar desincronizada. Si
   * falla, se queda en el paso 1 con el error a la vista en vez de mostrar un
   * editor vacío que no se puede guardar.
   */
  useEffect(() => {
    if (!comprobanteId) return;
    let vigente = true;
    (async () => {
      setTrabajando(true);
      try {
        const detalle = await consultar(`/api/comprobantes/${comprobanteId}`, {
          alEsperar: setDespertando,
        });
        const datos = await detalle.json();
        if (!vigente) return;
        if (!detalle.ok) {
          throw new AppError(datos.error ?? 'No pudimos abrir ese comprobante.');
        }
        setComprobante(datos as ComprobanteRevision);
        setPaso(2);
      } catch (e) {
        if (vigente) setError(toUserMessage(e));
      } finally {
        if (vigente) {
          setTrabajando(false);
          setDespertando(null);
        }
      }
    })();
    return () => {
      vigente = false;
    };
  }, [comprobanteId]);

  const inputCamara = useRef<HTMLInputElement>(null);
  const inputGaleria = useRef<HTMLInputElement>(null);

  // Las vistas previas son object URLs: hay que soltarlas al desmontar.
  useEffect(() => {
    return () => {
      for (const a of archivos) {
        if (a.vistaPrevia) URL.revokeObjectURL(a.vistaPrevia);
      }
    };
    // Sólo al desmontar: la limpieza por archivo la hace quitarArchivo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const marcarEtapa = useCallback((etapa: string, detalle?: string | null, avance?: number | null) => {
    setProgreso({ etapa, detalle: detalle ?? null, avance: avance ?? null });
    const indice = (ETAPAS as readonly string[]).indexOf(etapa);
    if (indice >= 0) setEtapasHechas(ETAPAS.slice(0, indice));
  }, []);

  const agregarArchivos = useCallback(
    async (lista: FileList | null) => {
      if (!lista || lista.length === 0) return;
      setError(null);
      const nuevosAvisos: string[] = [];
      const preparados: ArchivoPreparado[] = [];

      for (const archivo of Array.from(lista)) {
        if (archivos.length + preparados.length >= MAX_PAGINAS) {
          nuevosAvisos.push(`Un comprobante admite hasta ${MAX_PAGINAS} imágenes.`);
          break;
        }
        try {
          const preparado = await prepararArchivo(archivo);
          const yaEsta =
            archivos.some((a) => a.huella === preparado.huella) ||
            preparados.some((a) => a.huella === preparado.huella);
          if (yaEsta) {
            nuevosAvisos.push(`"${preparado.nombre}" ya estaba agregada.`);
            if (preparado.vistaPrevia) URL.revokeObjectURL(preparado.vistaPrevia);
            continue;
          }
          if (preparado.comprimido) {
            nuevosAvisos.push(
              `"${preparado.nombre}" se optimizó de ${formatearPeso(preparado.pesoOriginal)} a ${formatearPeso(preparado.pesoFinal)}.`,
            );
          }
          preparados.push(preparado);
        } catch {
          nuevosAvisos.push(`No pudimos preparar "${archivo.name}". Probá sacar la foto de nuevo.`);
        }
      }

      if (preparados.length > 0) setArchivos((prev) => [...prev, ...preparados]);
      setAvisos(nuevosAvisos);
    },
    [archivos],
  );

  const quitarArchivo = (indice: number) => {
    setArchivos((prev) => {
      const objetivo = prev[indice];
      if (objetivo?.vistaPrevia) URL.revokeObjectURL(objetivo.vistaPrevia);
      return prev.filter((_, i) => i !== indice);
    });
  };

  const moverArchivo = (indice: number, direccion: -1 | 1) => {
    setArchivos((prev) => {
      const destino = indice + direccion;
      if (destino < 0 || destino >= prev.length) return prev;
      const copia = [...prev];
      [copia[indice], copia[destino]] = [copia[destino], copia[indice]];
      return copia;
    });
  };

  /**
   * Lee el comprobante.
   *
   * El OCR corre acá, en el teléfono, con Tesseract: las imágenes no salen del
   * aparato para leerse. Al servidor sólo van las fotos —para guardarlas— y el
   * texto reconocido. Interpretar ese texto y decidir si el comprobante cierra
   * es tarea del servidor, que puede rechazar la lectura y pedir otra vuelta.
   */
  const leerComprobante = async () => {
    if (archivos.length === 0) {
      setError('Agregá al menos una foto o un PDF del comprobante.');
      return;
    }
    if (!sucursalId) {
      setError('Elegí la sucursal en la que estás cargando el comprobante.');
      return;
    }

    setTrabajando(true);
    setError(null);
    setEtapasHechas([]);
    marcarEtapa('PREPARANDO_LECTOR');

    try {
      // 1. Abrir el comprobante y subir las páginas para guardarlas.
      marcarEtapa('SUBIENDO');
      const alta = await pedir('/api/comprobantes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchId: sucursalId }),
        alEsperar: setDespertando,
      });
      const datosAlta = await alta.json();
      if (!alta.ok) throw new AppError(datosAlta.error ?? 'No pudimos abrir el comprobante.');
      const documentId: string = datosAlta.id;

      const form = new FormData();
      for (const a of archivos) form.append('archivos', a.archivo, a.nombre);
      const subida = await pedir(`/api/comprobantes/${documentId}/archivos`, {
        method: 'POST',
        body: form,
        alEsperar: setDespertando,
      });
      const datosSubida = await subida.json();
      if (!subida.ok) throw new AppError(datosSubida.error ?? 'No pudimos subir las imágenes.');
      if (Array.isArray(datosSubida.rejected) && datosSubida.rejected.length > 0) {
        setAvisos(
          datosSubida.rejected.map(
            (r: { filename: string; reason: string }) => `"${r.filename}": ${r.reason}`,
          ),
        );
      }

      // 2. Leer y controlar, con relectura focalizada si no cierra. El circuito
      //    es compartido con "volver a leer": una sola implementación.
      const { leerYControlar } = await import('@/lib/cliente/ocr/circuito');
      const salida = await leerYControlar({
        documentId,
        /*
         * Se sube la foto optimizada y se lee la original.
         *
         * Son dos necesidades distintas y tiran para lados opuestos: subir
         * pesa en la red de datos del local, leer pesa en el detalle de los
         * dígitos. Antes ganaba la primera para las dos cosas, y la segunda
         * vuelta releía la misma copia recomprimida —más grande, igual de
         * borrosa—. El archivo original no se sube ni sale del teléfono.
         */
        fuentes: archivos.map((a) => ({
          archivo: a.archivo,
          nombre: a.nombre,
          original: a.original,
        })),
        maximoIntentos,
        alAvanzar: (a) => marcarEtapa(a.etapa, a.detalle, a.avance),
        alEsperar: setDespertando,
      });
      if (salida.observaciones.length > 0) {
        setAvisos((prev) => [...new Set([...prev, ...salida.observaciones])]);
      }

      /*
       * Si la foto no se leyó, acá se termina: no se entra a la revisión.
       *
       * La pantalla de revisión existe para corregir un comprobante que no
       * cierra, y eso supone que hay un comprobante. Cuando de once renglones
       * salieron dos, lo que se ofrecería revisar no es una factura incompleta:
       * es una factura que no se leyó, y confirmarla crearía una compra por una
       * fracción de lo que dice el papel. Se vuelve al paso 1, donde están los
       * dos botones para sacar la foto de nuevo o elegir otra.
       */
      if (salida.lecturaInsuficiente) {
        /*
         * La lectura no alcanzó. **No se entra solo a la revisión**, y no se
         * termina tampoco.
         *
         * Entrar solo crearía una compra por una fracción de lo que dice el
         * papel: de once renglones salieron dos y confirmarlos sería registrar
         * una factura que no existe. Terminar dejaba la operación bloqueada
         * cuando la foto no se puede mejorar, que es el caso de Los Calvos.
         *
         * Así que se ofrecen las dos puertas y decide la persona. El
         * comprobante ya quedó guardado en REQUIERE_REVISION con la imagen y el
         * texto reconocido; lo que el OCR no pudo demostrar sigue sin estar.
         */
        setLecturaInsuficiente(salida.motivoInsuficiente ?? MENSAJE_LECTURA_INSUFICIENTE);
        setDocumentoARevisar(documentId);
        setProgreso({ etapa: 'ERROR' });
        return;
      }

      // 3. Traer el comprobante ya calculado para revisarlo.
      const detalle = await consultar(`/api/comprobantes/${documentId}`, { alEsperar: setDespertando });
      const datosDetalle = await detalle.json();
      if (!detalle.ok) {
        throw new AppError(datosDetalle.error ?? 'No pudimos abrir el comprobante leído.');
      }
      setComprobante(conModalidad(datosDetalle as ComprobanteRevision));
      setPaso(2);
    } catch (e) {
      // La lectura corre en el teléfono, así que acá caen también los errores
      // del navegador —decodificar la imagen, quedarse sin memoria—, que vienen
      // en inglés. Se traducen igual que los del servidor.
      setError(toUserMessage(e));
      setProgreso({ etapa: 'ERROR' });
    } finally {
      setTrabajando(false);
      setDespertando(null);
    }
  };

  const cargarManual = async () => {
    if (!sucursalId) {
      setError('Elegí la sucursal en la que estás cargando el comprobante.');
      return;
    }

    setTrabajando(true);
    setError(null);
    setProgreso(null);
    try {
      if (borradorManual.current?.sucursalId !== sucursalId) {
        const alta = await pedir('/api/comprobantes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branchId: sucursalId }),
          alEsperar: setDespertando,
        });
        const datos = await alta.json();
        if (!alta.ok) throw new AppError(datos.error ?? 'No pudimos abrir el comprobante.');
        borradorManual.current = { id: datos.id, sucursalId };
      }

      const detalle = await consultar(`/api/comprobantes/${borradorManual.current.id}`, {
        alEsperar: setDespertando,
      });
      const datos = await detalle.json();
      if (!detalle.ok) throw new AppError(datos.error ?? 'No pudimos abrir el comprobante.');
      setComprobante(conModalidad(datos as ComprobanteRevision));
      setPaso(2);
    } catch (e) {
      setError(toUserMessage(e));
    } finally {
      setTrabajando(false);
      setDespertando(null);
    }
  };

  const volverAlPaso1 = () => {
    setComprobante(null);
    setLecturaInsuficiente(null);
    setDocumentoARevisar(null);
    setPaso(1);
  };

  /**
   * La tercera puerta: abrir el comprobante para cargarlo a mano.
   *
   * No inventa nada. Abre el MISMO editor de revisión sobre el comprobante que
   * ya quedó guardado, con lo que el OCR pudo demostrar —que puede ser nada— y
   * con la imagen al lado para transcribir. Los frenos de siempre siguen
   * puestos: no se puede aplicar con un renglón sin resolver, sin proveedor, o
   * con el total sin cerrar.
   */
  const cargarAMano = async () => {
    if (!documentoARevisar) return;
    setTrabajando(true);
    setError(null);
    try {
      const detalle = await consultar(`/api/comprobantes/${documentoARevisar}`, {
        alEsperar: setDespertando,
      });
      const datos = await detalle.json();
      if (!detalle.ok) {
        throw new AppError(datos.error ?? 'No pudimos abrir el comprobante para cargarlo a mano.');
      }
      setComprobante(conModalidad(datos as ComprobanteRevision));
      setLecturaInsuficiente(null);
      setPaso(2);
    } catch (e) {
      setError(toUserMessage(e));
    } finally {
      setTrabajando(false);
      setDespertando(null);
    }
  };

  /**
   * Vuelve a leer el comprobante desde las imágenes que ya están guardadas.
   *
   * Parte del archivo original —el mismo que quedó en el comprobante— y lo pasa
   * por el circuito completo otra vez: preparación de imagen, Tesseract,
   * analizador del proveedor y autocontroles, todos en su versión actual. Del
   * lado del servidor, un intento 1 borra los intentos anteriores, los renglones
   * y los impuestos guardados antes de escribir nada, así que no queda ni un
   * dato del análisis viejo. Es la diferencia entre volver a leer y volver a
   * mostrar lo mismo.
   */
  const releerComprobante = async () => {
    if (!comprobante) return;
    if (comprobante.paginas.length === 0) {
      setError('Este comprobante no tiene imágenes guardadas para volver a leer.');
      return;
    }

    setTrabajando(true);
    setError(null);
    setAvisos([]);
    setEtapasHechas([]);
    setPaso(1);
    setComprobante(null);
    marcarEtapa('PREPARANDO_LECTOR');

    try {
      const { bajarPaginas, leerYControlar } = await import('@/lib/cliente/ocr/circuito');
      const fuentes = await bajarPaginas(comprobante.paginas);

      const salida = await leerYControlar({
        documentId: comprobante.id,
        fuentes,
        maximoIntentos,
        alAvanzar: (a) => marcarEtapa(a.etapa, a.detalle, a.avance),
        alEsperar: setDespertando,
      });
      if (salida.observaciones.length > 0) setAvisos(salida.observaciones);
      /*
       * Volver a leer la misma imagen guardada no la mejora: si sigue sin
       * leerse, hace falta otra foto **o cargarla a mano**. Las dos puertas,
       * igual que en el alta.
       */
      if (salida.lecturaInsuficiente) {
        setLecturaInsuficiente(salida.motivoInsuficiente ?? MENSAJE_LECTURA_INSUFICIENTE);
        setDocumentoARevisar(comprobante.id);
        setProgreso({ etapa: 'ERROR' });
        return;
      }

      const detalle = await consultar(`/api/comprobantes/${comprobante.id}`, {
        alEsperar: setDespertando,
      });
      const datosDetalle = await detalle.json();
      if (!detalle.ok) {
        throw new AppError(datosDetalle.error ?? 'No pudimos abrir el comprobante leído.');
      }
      setComprobante(conModalidad(datosDetalle as ComprobanteRevision));
      setPaso(2);
    } catch (e) {
      setError(toUserMessage(e));
      setProgreso({ etapa: 'ERROR' });
    } finally {
      setTrabajando(false);
      setDespertando(null);
    }
  };

  // --- Pasos 2 y 3 -------------------------------------------------------
  if (paso >= 2 && comprobante) {
    return (
      <PasoRevision
        comprobante={comprobante}
        proveedores={proveedores}
        productos={productos}
        hoy={hoy}
        puedeForzar={puedeForzar}
        puedeProgramarPagos={puedeProgramarPagos}
        paso={paso}
        onPaso={setPaso}
        onVolver={volverAlPaso1}
        onReleer={releerComprobante}
        onGuardado={(id) => {
          borradorManual.current = null;
          router.push(`/comprobantes/${id}?guardado=1`);
        }}
        onActualizar={setComprobante}
      />
    );
  }

  // --- Paso 1: el comprobante --------------------------------------------
  return (
    <>
      <h1>Nueva compra</h1>
      <Pasos actual={1} />

      {despertando ? (
        <p className="mensaje mensaje-info" role="status">
          {despertando}
        </p>
      ) : null}

      {error ? (
        <p className="mensaje mensaje-error" role="alert">
          {error}
        </p>
      ) : null}

      {/*
        La lectura no alcanzó, y hay DOS salidas legítimas.

        Va antes de los avisos y con las dos puertas juntas, porque lo que hay
        que decidir es cuál de las dos: una foto mejor puede arreglarlo, y
        cuando no —una factura con la tabla borrosa, un papel arrugado— la
        operación no puede quedar bloqueada esperando una foto que no va a
        salir. Lo que no se ofrece es seguir de largo: el botón de continuar no
        existe acá.
      */}
      {lecturaInsuficiente ? (
        <div className="card" data-prueba="lectura-insuficiente">
          <div className="card-titulo">
            <h2>La lectura no alcanzó</h2>
          </div>
          <p className="mensaje mensaje-error" role="alert" data-prueba="motivo-insuficiente">
            {lecturaInsuficiente}
          </p>
          <p className="ayuda">
            La imagen y el texto reconocido quedaron guardados. No se cargó ningún renglón que
            no se pudiera leer: lo que falte hay que escribirlo mirando la foto.
          </p>
          <div className="acciones">
            <button
              type="button"
              className="boton"
              onClick={volverAlPaso1}
              disabled={trabajando}
              data-prueba="otra-foto"
            >
              Sacar la foto de nuevo
            </button>
            <button
              type="button"
              className="boton boton-secundario"
              onClick={cargarAMano}
              disabled={trabajando || !documentoARevisar}
              data-prueba="cargar-a-mano"
            >
              Cargar los renglones a mano
            </button>
          </div>
        </div>
      ) : null}

      {avisos.length > 0 ? (
        <div className="mensaje mensaje-info">
          {avisos.map((aviso, i) => (
            <div key={i}>{aviso}</div>
          ))}
        </div>
      ) : null}

      <div className="card card-compacta" data-prueba="destino-de-la-compra">
        <fieldset className="campo mb0">
          <legend>¿Para qué es esta compra?</legend>
          <label className="opcion">
            <input
              type="radio"
              name="modalidad"
              value="ENTREGA_DIRECTA"
              checked={modalidad === 'ENTREGA_DIRECTA'}
              onChange={() => setModalidad('ENTREGA_DIRECTA')}
              disabled={trabajando}
              data-prueba="modalidad-entrega-directa"
            />{' '}
            Entrega directa en un local
          </label>
          <label className="opcion">
            <input
              type="radio"
              name="modalidad"
              value="GENERAL"
              checked={modalidad === 'GENERAL'}
              onChange={() => setModalidad('GENERAL')}
              disabled={trabajando}
              data-prueba="modalidad-general"
            />{' '}
            Compra general (se reparte después entre las sucursales)
          </label>
          {modalidad === 'GENERAL' ? (
            <p className="ayuda mb0">
              Una sola factura y una sola deuda con el proveedor. Los kilos y las unidades se
              reparten entre las sucursales al recibir la mercadería, sin duplicar nada.
            </p>
          ) : null}
        </fieldset>
      </div>

      {sucursales.length > 1 ? (
        <div className="card card-compacta">
          <div className="campo mb0">
            <label htmlFor="sucursal">
              {modalidad === 'GENERAL' ? 'Sucursal que recibe el papel' : 'Sucursal'}
            </label>
            <select
              id="sucursal"
              value={sucursalId}
              onChange={(e) => setSucursalId(e.target.value)}
              disabled={trabajando}
            >
              {sucursales.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.nombre}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : null}

      <div className="card">
        <h2>Foto o PDF del comprobante</h2>
        <p className="medio chico">
          Sacale una foto a la factura o al remito, o elegí una imagen que ya tengas en el teléfono.
          Podés cargar hasta {MAX_PAGINAS} páginas y también archivos PDF. La lectura se hace en el
          teléfono: las fotos no se mandan a ningún servicio externo.
        </p>

        {/* Dos accesos bien separados, como pide el mostrador: uno abre la
            cámara trasera y el otro la galería. */}
        <div className="acciones">
          <button
            type="button"
            className="boton"
            onClick={() => inputCamara.current?.click()}
            disabled={trabajando || archivos.length >= MAX_PAGINAS}
          >
            Sacar foto
          </button>
          <button
            type="button"
            className="boton boton-secundario"
            onClick={() => inputGaleria.current?.click()}
            disabled={trabajando || archivos.length >= MAX_PAGINAS}
          >
            Elegir del teléfono
          </button>
        </div>

        <input
          ref={inputCamara}
          type="file"
          accept="image/*"
          capture="environment"
          className="sr-only"
          onChange={(e) => {
            void agregarArchivos(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={inputGaleria}
          type="file"
          accept={ACCEPT_ATTRIBUTE}
          multiple
          className="sr-only"
          onChange={(e) => {
            void agregarArchivos(e.target.files);
            e.target.value = '';
          }}
        />

        {archivos.length > 0 ? (
          <>
            <ul className="miniaturas">
              {archivos.map((archivo, indice) => (
                <li key={archivo.huella} className="miniatura">
                  <span className="miniatura-orden">{indice + 1}</span>
                  {archivo.esPdf ? (
                    <div className="miniatura-pdf">
                      PDF
                      <br />
                      {formatearPeso(archivo.pesoFinal)}
                    </div>
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={archivo.vistaPrevia ?? ''} alt={`Página ${indice + 1}`} />
                  )}
                  <div className="miniatura-acciones">
                    <button
                      type="button"
                      onClick={() => moverArchivo(indice, -1)}
                      disabled={indice === 0 || trabajando}
                      aria-label={`Mover la página ${indice + 1} hacia atrás`}
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      onClick={() => moverArchivo(indice, 1)}
                      disabled={indice === archivos.length - 1 || trabajando}
                      aria-label={`Mover la página ${indice + 1} hacia adelante`}
                    >
                      ›
                    </button>
                    <button
                      type="button"
                      className="quitar"
                      onClick={() => quitarArchivo(indice)}
                      disabled={trabajando}
                      aria-label={`Quitar la página ${indice + 1}`}
                    >
                      ×
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            <p className="ayuda">
              {archivos.length} de {MAX_PAGINAS} páginas. El orden es el de la numeración.
            </p>
          </>
        ) : (
          <div className="vacio">
            <div className="vacio-titulo">Todavía no agregaste ninguna página</div>
            <p className="mb0">Aceptamos fotos JPG, PNG, WEBP y HEIC, y archivos PDF.</p>
          </div>
        )}
        <p className="ayuda mt">
          Después de leerlo vas a revisar y corregir cada dato antes de guardar. Si no tenés el
          papel a mano, se puede cargar sin foto.
        </p>
        <div className="acciones">
          <button
            type="button"
            className="boton boton-secundario"
            onClick={cargarManual}
            disabled={trabajando}
            data-prueba="cargar-manualmente"
          >
            Cargar manualmente
          </button>
        </div>
      </div>

      {trabajando && progreso ? (
        <div className="card">
          <h2>Leyendo el comprobante</h2>
          <div className="progreso">
            {ETAPAS.map((etapa) => {
              const hecha = etapasHechas.includes(etapa);
              const activa = progreso.etapa === etapa;
              return (
                <div
                  key={etapa}
                  className={`progreso-paso ${activa ? 'activo' : hecha ? 'hecho' : ''}`}
                >
                  <span className="progreso-marca" aria-hidden="true" />
                  <span>{ETAPA_TEXTO[etapa]}</span>
                </div>
              );
            })}
            {progreso.etapa === 'RELEYENDO' ? (
              <div className="progreso-paso activo">
                <span className="progreso-marca" aria-hidden="true" />
                <span>{ETAPA_TEXTO.RELEYENDO}</span>
              </div>
            ) : null}
          </div>
          {progreso.detalle ? <p className="ayuda mb0">{progreso.detalle}</p> : null}
          <p className="ayuda mb0">
            La primera lectura tarda un poco más porque el teléfono descarga el lector. Después
            queda guardado.
          </p>
        </div>
      ) : null}

      <div className="barra-accion">
        <button
          type="button"
          className="boton boton-bloque"
          onClick={leerComprobante}
          disabled={trabajando || archivos.length === 0}
        >
          {trabajando ? 'Leyendo…' : 'Leer el comprobante'}
        </button>
      </div>
    </>
  );
}

export function Pasos({ actual }: { actual: Paso }) {
  const nombres = ['Comprobante', 'Revisar datos', 'Guardar y agendar'];
  return (
    <ol className="pasos">
      {nombres.map((nombre, i) => {
        const numero = (i + 1) as Paso;
        return (
          <li
            key={nombre}
            className={`paso ${numero === actual ? 'activo' : numero < actual ? 'hecho' : ''}`}
            aria-current={numero === actual ? 'step' : undefined}
          >
            {numero}. {nombre}
          </li>
        );
      })}
    </ol>
  );
}
