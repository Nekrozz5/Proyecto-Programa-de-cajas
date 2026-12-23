'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConectividad } from '@/components/ConexionServidor';
import { prepararEtiquetasAction, asignarCodigosAction } from '../../../server/actions/etiquetas.actions';
import {
    diferenciasLote, precioEtiqueta, mismoLoteImprimible, prepararSimbolos,
    formatoImpresion, llenarDocumentoImpresion, TAMANO_INICIAL
} from '../_lib/etiquetas';
import estilos from './Etiquetas.module.css';

function MuestraEtiqueta({ etiqueta, formato }) {
    const { simbolo, nombre, precioCentavos, codigoBarras } = etiqueta;
    // Los estilos en línea también viajan al documento aislado con la muestra.
    return (
        <article style={{
            width: `${formato.ancho}mm`, height: `${formato.alto}mm`, boxSizing: 'border-box',
            padding: '1mm', backgroundColor: '#fff', color: '#000', display: 'flex',
            flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            gap: '0.33mm', textAlign: 'center', font: '2.65mm / 3mm Arial, sans-serif'
        }}>
            <strong title={nombre} style={{
                display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2,
                overflow: 'hidden', overflowWrap: 'anywhere', maxWidth: '100%', flexShrink: 0
            }}>{nombre}</strong>
            {precioCentavos !== null && <span>{precioEtiqueta(precioCentavos)}</span>}
            <svg xmlns="http://www.w3.org/2000/svg" width={`${simbolo.ancho}mm`} height={`${simbolo.alto}mm`}
                viewBox={`${-simbolo.margen} 0 ${simbolo.ancho} ${simbolo.alto}`} aria-hidden="true"
                style={{ display: 'block', flexShrink: 0 }}>
                <path d={simbolo.trazado} transform={`scale(${simbolo.modulo} 1)`} fill="#000" />
            </svg>
            <code style={{ font: '2.8mm / 3mm monospace', whiteSpace: 'nowrap' }}>{codigoBarras}</code>
        </article>
    );
}

export default function Etiquetas({ productos, cargarTodo }) {
    const conexion = useConectividad();
    const [buscar, setBuscar] = useState('');
    const [seleccion, setSeleccion] = useState([]);
    const [incluirPrecio, setIncluirPrecio] = useState(false);
    const [confirmados, setConfirmados] = useState({});
    const [lote, setLote] = useState(null);
    const [ocupado, setOcupado] = useState(false);
    const [aviso, setAviso] = useState('');
    const [cambios, setCambios] = useState([]);
    const [tamano, setTamano] = useState(TAMANO_INICIAL);
    const [desactualizado, setDesactualizado] = useState(false);
    const [impresionSolicitada, setImpresionSolicitada] = useState(false);
    const muestras = useRef(null);
    const ventanaImpresion = useRef(null);
    const simbolos = useMemo(() => {
        try {
            return prepararSimbolos(lote);
        } catch {
            return null;
        }
    }, [lote]);
    useEffect(() => () => ventanaImpresion.current?.close(), []);

    if (!productos) return <p role="status">Cargando catálogo…</p>;
    if (!productos.length) return <p>Añade artículos al catálogo para preparar etiquetas.</p>;

    const catalogo = productos.map(p => confirmados[p.id] ?? p);
    const porId = new Map(catalogo.map(p => [String(p.id), p]));
    const elegidos = new Set(seleccion.map(item => item.productoId));
    const visibles = catalogo.filter(p => p.nombre.toLowerCase().includes(buscar.trim().toLowerCase())
        || p.codigo_barras === buscar);
    const total = seleccion.reduce((suma, p) => suma + Number(p.copias), 0);
    const pendientes = new Set(lote?.asignacionesPendientes.map(p => p.productoId));
    const listo = lote?.estado === 'listas';
    const formato = listo && simbolos ? formatoImpresion(simbolos, tamano) : null;

    function editar(items, precio = incluirPrecio) {
        setSeleccion(items);
        setIncluirPrecio(precio);
        setLote(null);
        setAviso('');
        setCambios([]);
        setDesactualizado(false);
        setImpresionSolicitada(false);
    }

    function modificar(item, valores) {
        editar(seleccion.map(p => p === item ? { ...p, ...valores } : p));
    }

    function solicitarLote() {
        return {
            incluirPrecio,
            productos: seleccion.map(item => ({ ...item, copias: Number(item.copias) }))
        };
    }

    async function consultar(asignar) {
        if (ocupado) return;
        const solicitud = solicitarLote();
        setOcupado(true);
        setAviso('');
        setCambios([]);
        if (!asignar) {
            setLote(null);
            setDesactualizado(false);
            setImpresionSolicitada(false);
        }
        try {
            let respuesta = asignar
                ? await asignarCodigosAction(solicitud, { revision: lote.revision, pendientes: [...pendientes] })
                : await prepararEtiquetasAction(solicitud);
            if (asignar && [400, 404, 409].includes(respuesta.status)) {
                setLote(null);
                respuesta = await prepararEtiquetasAction(solicitud);
                if (respuesta.ok) {
                    setCambios(diferenciasLote(lote, respuesta.data));
                    setAviso('Cambió el catálogo. Revisa la nueva propuesta antes de continuar.');
                }
            }
            if (!respuesta.ok) {
                if (respuesta.status !== 503) setLote(null);
                setAviso(respuesta.error);
                return;
            }
            const plan = respuesta.data;
            setLote(plan);
            const propuestos = new Set(plan.asignacionesPendientes.map(p => p.productoId));
            const actualizados = { ...confirmados };
            for (const p of plan.resumen) {
                actualizados[p.productoId] = {
                    ...porId.get(p.productoId), nombre: p.nombre,
                    codigo_barras: propuestos.has(p.productoId) ? null : p.codigoBarras
                };
            }
            setConfirmados(actualizados);
        } catch {
            setAviso('No se recibió la confirmación. Comprueba la conexión y vuelve a intentar.');
        } finally {
            setOcupado(false);
        }
    }

    async function imprimir() {
        if (ocupado || !formato || formato.error || desactualizado || !muestras.current) return;
        setAviso('');
        if (!navigator.onLine || conexion?.estaOffline) {
            setAviso('Recupera la conexión con el POS y vuelve a intentar.');
            return;
        }

        // La apertura ocurre con el gesto del usuario. El documento recibe
        // las etiquetas solo después de verificar el catálogo.
        ventanaImpresion.current?.close();
        const ventana = window.open('', '_blank');
        if (!ventana) {
            setAviso('Permite abrir la ventana de impresión para este sitio y vuelve a intentar.');
            return;
        }
        ventanaImpresion.current = ventana;
        ventana.opener = null;
        ventana.document.title = 'Verificando etiquetas';
        ventana.document.body.textContent = 'Verificando el lote con el POS…';
        const interruptor = () => {
            ventana.close();
            setAviso('Se cortó la conexión. Vuelve a intentar cuando el POS esté en línea.');
        };
        window.addEventListener('offline', interruptor);
        let invocado = false;
        setOcupado(true);
        try {
            if (!await conexion?.comprobar()) {
                setAviso('No hay conexión con el POS. Vuelve a intentar cuando esté en línea.');
                return;
            }
            if (ventana.closed) return;
            const solicitud = solicitarLote();
            const respuesta = await prepararEtiquetasAction({
                ...solicitud, productos: solicitud.productos.map(item => ({ ...item, generarCodigo: false }))
            });
            if (ventana.closed || !navigator.onLine) return;
            if (respuesta.status === 503) {
                setAviso(respuesta.error);
                return;
            }
            if (!respuesta.ok || !mismoLoteImprimible(lote, respuesta.data)) {
                setDesactualizado(true);
                setAviso(`${respuesta.ok ? 'Cambió el catálogo.' : respuesta.error} Actualiza la vista previa dentro del POS.`);
                return;
            }
            llenarDocumentoImpresion(ventana.document, formato, simbolos, muestras.current.children);
            ventana.addEventListener('afterprint', () => ventana.close(), { once: true });
            ventana.focus();
            ventana.print();
            invocado = true;
            setImpresionSolicitada(true);
        } catch {
            setAviso('No se pudo abrir la impresión. Comprueba la conexión y vuelve a intentar.');
        } finally {
            window.removeEventListener('offline', interruptor);
            if (!invocado) ventana.close();
            setOcupado(false);
        }
    }

    return (
        <section aria-label="Lote de etiquetas" className="min-w-0 rounded-lg border bg-white p-4 text-sm shadow-sm">
            <h3 className="text-lg font-bold">Preparar etiquetas</h3>
            <p className="mb-4 text-slate-600">Recomendamos una copia por artículo. Si falta el código, al seleccionar el artículo se propone uno interno en CODE128.</p>
            <fieldset disabled={ocupado} className="grid min-w-0 gap-4 lg:grid-cols-2">
                <div className="min-w-0">
                    <Input type="search" aria-label="Buscar para etiquetas" placeholder="Nombre o código exacto"
                        value={buscar} onChange={e => setBuscar(e.target.value)} />
                    <div className="mt-2 max-h-64 divide-y overflow-y-auto rounded-lg border">
                        {!visibles.length && <p className="p-3">Sin coincidencias.</p>}
                        {visibles.map(p => {
                            const id = String(p.id);
                            return (
                                <label key={id} className="flex min-h-11 items-center gap-3 p-2 hover:bg-slate-50">
                                    <input type="checkbox" aria-label={`Seleccionar ${p.nombre}`} checked={elegidos.has(id)}
                                        onChange={e => editar(e.target.checked
                                            ? [...seleccion, { productoId: id, copias: '1', simbologia: 'CODE128', generarCodigo: p.codigo_barras === null }]
                                            : seleccion.filter(item => item.productoId !== id))} />
                                    <span className="min-w-0 break-words">{p.nombre}
                                        <span className="block break-all font-mono text-xs text-slate-600">{p.codigo_barras ?? 'Sin código'}</span>
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                </div>
                <div className="min-w-0 space-y-3">
                    {!seleccion.length && <p>Selecciona al menos un artículo.</p>}
                    {seleccion.map(item => {
                        const p = porId.get(item.productoId);
                        const nombre = p?.nombre ?? `Artículo retirado #${item.productoId}`;
                        return (
                            <div key={item.productoId} className="rounded-lg bg-slate-50 p-3">
                                <div className="flex items-center justify-between gap-2">
                                    <strong className="min-w-0 break-words">{nombre}</strong>
                                    <button type="button" className="min-h-11 text-sky-800 underline" aria-label={`Quitar ${nombre}`}
                                        onClick={() => editar(seleccion.filter(i => i !== item))}>Quitar</button>
                                </div>
                                <div className="grid grid-cols-2 gap-2">
                                    <label>Copias
                                        <Input aria-label={`Copias de ${nombre}`} type="number" min="1" max="1000" step="1"
                                            value={item.copias} onChange={e => modificar(item, { copias: e.target.value })} />
                                    </label>
                                    <label>Formato
                                        <select aria-label={`Formato de ${nombre}`} className="block h-10 w-full rounded-md border bg-white"
                                            value={item.simbologia} disabled={!p?.codigo_barras}
                                            onChange={e => modificar(item, { simbologia: e.target.value })}>
                                            {['CODE128', 'EAN8', 'EAN13', 'UPCA'].map(tipo => <option key={tipo}>{tipo}</option>)}
                                        </select>
                                    </label>
                                </div>
                            </div>
                        );
                    })}
                    <label className="flex min-h-11 items-center gap-2">
                        <input type="checkbox" checked={incluirPrecio} onChange={e => editar(seleccion, e.target.checked)} />
                        Mostrar precio base
                    </label>
                    <div className="flex flex-wrap items-center gap-3">
                        <Button type="button" disabled={!seleccion.length || total > 1000} onClick={() => consultar(false)}>
                            {desactualizado ? 'Actualizar vista previa' : 'Vista previa'}
                        </Button>
                        <span className={total > 1000 ? 'text-red-700' : ''}>{total} / 1000 copias</span>
                    </div>
                </div>
            </fieldset>
            {ocupado && <p role="status" className="mt-3">Consultando el catálogo…</p>}
            {aviso && <div role="alert" className="mt-4 break-words rounded-lg bg-amber-50 p-3 text-amber-950">
                {aviso}
                {cambios.map((texto, i) => <p key={i}>{texto}</p>)}
                {!lote && <button type="button" className="block min-h-11 underline" onClick={() => {
                    editar([]);
                    setConfirmados({});
                    void cargarTodo?.();
                }}>Actualizar catálogo y reiniciar selección</button>}
            </div>}
            {lote && (
                <div className="mt-5 space-y-2 border-t pt-4">
                    <h4 role="status" className="font-bold">{desactualizado ? 'Vista previa desactualizada' : listo
                        ? `Etiquetas listas · ${lote.totalCopias} copias`
                        : 'Asigna los códigos pendientes antes de imprimir.'}</h4>
                    {(!formato || formato.error) && lote.resumen.map((p, i) => (
                        <div key={p.productoId} className="break-words rounded-lg border p-3">
                            <strong>{p.nombre}</strong> × {seleccion[i].copias} · {seleccion[i].simbologia}
                            {p.precioCentavos !== null && <span> · {precioEtiqueta(p.precioCentavos)}</span>}
                            <code className="block break-all">{p.codigoBarras}</code>
                            {pendientes.has(p.productoId) && <span className="text-amber-800">Pendiente de asignación</span>}
                        </div>
                    ))}
                    {lote.estado === 'requiere_asignacion' && (
                        <Button type="button" disabled={ocupado || conexion?.estaOffline} onClick={() => consultar(true)}>Asignar códigos</Button>
                    )}
                    {listo && (
                        <fieldset disabled={ocupado} className="min-w-0 space-y-3">
                            <div className="grid gap-2 sm:grid-cols-3">
                                <label>Ancho (mm)
                                    <Input type="number" min="20" max="600" step="1" value={tamano.ancho}
                                        onChange={e => setTamano({ ...tamano, ancho: e.target.value })} />
                                </label>
                                <label>Alto (mm)
                                    <Input type="number" min="20" max="297" step="1" value={tamano.alto}
                                        onChange={e => setTamano({ ...tamano, alto: e.target.value })} />
                                </label>
                                <label>Papel
                                    <select value={tamano.papel} className="block h-10 w-full rounded-md border bg-white"
                                        onChange={e => setTamano({ ...tamano, papel: e.target.value })}>
                                        <option value="a4">A4</option>
                                        <option value="etiqueta">Una etiqueta por página</option>
                                    </select>
                                </label>
                            </div>
                            {formato?.error && (
                                <div className="rounded-md bg-amber-50 p-3 text-amber-950">
                                    <p role="status">{formato.error}</p>
                                    <Button type="button" variant="outline" onClick={() => setTamano(formato.sugerido)}>
                                        Usar {formato.sugerido.ancho} × {formato.sugerido.alto} mm
                                    </Button>
                                </div>
                            )}
                            {!formato && <p role="alert">No se pudieron representar las barras de este lote.</p>}
                            {formato && !formato.error && (
                                <>
                                    <p>
                                        Tamaño real {formato.ancho} × {formato.alto} mm. Imprime al 100 %,
                                        con el papel seleccionado y los encabezados y pies del navegador desactivados.
                                    </p>
                                    <div className={estilos.desplazamiento} tabIndex={0} role="region" aria-label="Muestras a tamaño real">
                                        <div className={estilos.muestras} ref={muestras}>
                                            {simbolos.map(etiqueta => <MuestraEtiqueta key={etiqueta.productoId}
                                                etiqueta={etiqueta} formato={formato} />)}
                                        </div>
                                    </div>
                                </>
                            )}
                            <Button type="button" onClick={imprimir}
                                disabled={!formato || !!formato.error || desactualizado || conexion?.estaOffline}>
                                {impresionSolicitada ? 'Reimprimir etiquetas' : 'Imprimir etiquetas'}
                            </Button>
                        </fieldset>
                    )}
                </div>
            )}
        </section>
    );
}
