'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { obtenerHistorialPreciosAction } from '../../../server/actions/precios.actions';
import { obtenerOrdenAction } from '../../../server/actions/ordenes.actions';

const costo = new Intl.NumberFormat('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const diferencia = new Intl.NumberFormat('es-BO', { maximumFractionDigits: 6, signDisplay: 'exceptZero' });
const porcentaje = new Intl.NumberFormat('es-BO', { maximumFractionDigits: 2, signDisplay: 'exceptZero' });
const cantidad = new Intl.NumberFormat('es-BO', { maximumFractionDigits: 4 });
const abreviaturas = { kilos: 'kg', gramos: 'g', miligramos: 'mg', litros: 'l', mililitros: 'ml', metros: 'm', centimetros: 'cm' };
const motivos = {
    proveedor_sin_identificar: 'Proveedor sin identificar',
    unidad_desconocida: 'Unidad de compra desconocida',
    costo_no_disponible: 'Costo unitario no disponible',
    fecha_desconocida: 'Fecha de compra desconocida',
    sin_anterior_comparable: 'Sin compra anterior comparable',
    anterior_cero: 'Porcentaje no disponible porque el precio anterior es cero'
};
const estadosOrden = { borrador: 'Borrador', emitida: 'Emitida', parcial: 'Parcial', recibida: 'Recibida', cancelada: 'Cancelada' };

const errorHistorial = 'No se pudo consultar el historial de precios.';

function insumosConHistorial(insumos, kardex) {
    const opciones = new Map(insumos.map(i => [String(i.id), i.nombre]));
    for (const movimiento of kardex) {
        const id = String(movimiento.insumo_id);
        if (movimiento.tipo === 'compra' && !opciones.has(id)) opciones.set(id, `${movimiento.item_nombre} (inactivo)`);
    }
    return opciones;
}

function etiquetaProveedor(compra) {
    const nombre = compra.proveedorNombre || 'Proveedor sin nombre';
    if (compra.proveedorNit) return `${nombre} · NIT ${compra.proveedorNit}`;
    if (compra.proveedorId) return `${nombre} · Ficha #${compra.proveedorId}`;
    return compra.proveedorNombre ? `${nombre} · Sin identificar` : 'Proveedor sin identificar';
}

function DetalleOrdenCompra({ compra }) {
    const [orden, setOrden] = useState(null);
    const [pendiente, setPendiente] = useState(false);
    const [error, setError] = useState(false);

    async function consultar() {
        setError(false);
        setPendiente(true);
        try {
            const respuesta = await obtenerOrdenAction(compra.ordenReferencia);
            if (respuesta.ok) setOrden(respuesta.data);
            else setError(true);
        } catch {
            setError(true);
        } finally {
            setPendiente(false);
        }
    }

    if (orden) {
        const linea = orden.lineas.find(l => l.linea === compra.ordenLinea);
        return (
            <section aria-label={`Detalle de orden #${orden.numero}`} className="space-y-1 rounded-md bg-slate-50 p-3">
                <h5 className="font-semibold">Orden #{orden.numero} · {estadosOrden[orden.estado]}</h5>
                {linea && <>
                    <p>Línea {linea.linea} · {linea.insumoNombre}</p>
                    <p>Precio acordado Bs {costo.format(linea.precioAcordado)} por {linea.unidad}</p>
                    <p>Pedido {linea.pedido} · Recibido {linea.recibido} · Por recibir {linea.pendiente} · Cancelado {linea.cancelado}</p>
                </>}
            </section>
        );
    }
    return (
        <div className="space-y-2">
            {error && <p role="alert">No se pudo abrir la orden de compra.</p>}
            {pendiente && <p role="status">Cargando orden…</p>}
            <Button type="button" variant="outline" size="sm" disabled={pendiente} onClick={consultar}>
                {error ? `Reintentar orden #${compra.ordenNumero}` : `Ver orden #${compra.ordenNumero}`}
            </Button>
        </div>
    );
}

function FilaPrecio({ compra, filtrar }) {
    const unidad = abreviaturas[compra.unidadComparacion] || compra.unidadBase;
    const proveedor = etiquetaProveedor(compra);
    const comparable = compra.variacionAbsoluta !== null;
    return (
        <li className="min-w-0 space-y-3 rounded-lg border border-slate-200 p-3 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <div className="min-w-0">
                    <h4 className="font-semibold">{proveedor}</h4>
                    <p className="text-xs text-slate-600">{compra.fecha || 'Fecha desconocida'} · Compra #{compra.compraId} · Versión {compra.version}</p>
                </div>
                {filtrar && (
                    <Button type="button" variant="outline" size="sm" aria-label={`Filtrar proveedor ${proveedor} de compra #${compra.compraId}`} onClick={filtrar}>
                        Filtrar proveedor
                    </Button>
                )}
            </div>
            <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                <div>
                    <dt className="text-slate-600">Costo por unidad base</dt>
                    <dd className="font-semibold tabular-nums">
                        {compra.costoUnitarioBase === null || !unidad ? 'No disponible' : `Bs ${costo.format(compra.costoUnitarioBase)} / ${unidad}`}
                    </dd>
                    {compra.unidadInferida && <dd className="text-xs text-amber-900">
                        {compra.fuenteUnidad === 'catalogo_actual' ? 'Unidad inferida del catálogo' : 'Unidad anterior inferida del catálogo'}
                        {comparable && ' · Comparación provisional'}
                    </dd>}
                </div>
                <div>
                    <dt className="text-slate-600">Variación frente a la compra anterior</dt>
                    {comparable && <>
                        <dd className="font-semibold tabular-nums">
                            {diferencia.format(compra.variacionAbsoluta)} Bs / {unidad}
                            {compra.variacionPorcentual !== null && ` · ${porcentaje.format(compra.variacionPorcentual)} %`}
                        </dd>
                        <dd className="text-xs text-slate-600">Compra #{compra.compraAnteriorId} · Bs {costo.format(compra.costoAnterior)} / {unidad}</dd>
                    </>}
                    {compra.motivoSinComparacion && <dd>{motivos[compra.motivoSinComparacion]}</dd>}
                </div>
            </dl>
            <details className="text-sm">
                <summary className="w-fit cursor-pointer rounded font-medium text-sky-800 focus-visible:outline-2 focus-visible:outline-offset-2">
                    Comprobante de compra #{compra.compraId}
                </summary>
                <div className="mt-2 space-y-1 border-l-2 border-slate-200 pl-3">
                    <p>{compra.origen === 'recepcion_orden' ? `Recepción de orden #${compra.ordenNumero}, línea ${compra.ordenLinea}` : 'Compra directa'}</p>
                    <p>{compra.conFactura ? `Factura ${compra.nroFacturaCompra || 'sin número registrado'}` : 'Sin factura registrada'}{compra.fechaFactura && ` · ${compra.fechaFactura}`}</p>
                    {compra.nroAutorizacionCuf && <p>Autorización o CUF {compra.nroAutorizacionCuf}</p>}
                    {compra.codigoControl && compra.codigoControl !== '0' && <p>Código de control {compra.codigoControl}</p>}
                    {compra.datosFiscalesPendientes && <p>Datos fiscales pendientes</p>}
                    <p>Registro vigente #{compra.compraVigenteId}{compra.fechaVersion && ` · ${compra.fechaVersion}`}</p>
                    {compra.cantidadBase !== null && <p>Cantidad efectiva {cantidad.format(compra.cantidadBase)} {unidad}</p>}
                    {compra.nombrePresentacion && <p>{compra.cantidadPresentaciones} × {compra.nombrePresentacion}</p>}
                    {compra.costoTotal !== null && <p>Total registrado Bs {costo.format(compra.costoTotal)}</p>}
                    {compra.ordenReferencia && <DetalleOrdenCompra compra={compra} />}
                </div>
            </details>
        </li>
    );
}

export default function Precios({ insumos, kardex, revision }) {
    const [insumoId, setInsumoId] = useState('');
    const [desde, setDesde] = useState('');
    const [hasta, setHasta] = useState('');
    const [solicitud, setSolicitud] = useState(null);
    const [respuesta, setRespuesta] = useState(null);
    const opciones = insumosConHistorial(insumos, kardex);
    const resultado = respuesta?.solicitud === solicitud && respuesta.revision === revision ? respuesta : null;
    const cargando = solicitud !== null && resultado === null;
    const filtroProveedor = solicitud?.proveedor;

    useEffect(() => {
        if (!solicitud) return;
        let vigente = true;
        const pagina = solicitud.revision === revision ? solicitud.pagina : null;

        async function consultar() {
            try {
                const res = await obtenerHistorialPreciosAction({
                    ...solicitud.filtros, antesDe: pagina?.cursor, limite: 30
                });
                if (!vigente) return;
                if (!res.ok) {
                    setRespuesta({ solicitud, revision, error: res.status < 500 ? res.error : errorHistorial });
                    return;
                }
                const compras = [...(pagina?.compras || []), ...res.data.compras];
                setRespuesta({ solicitud, revision, datos: { ...res.data, compras } });
            } catch {
                if (vigente) setRespuesta({ solicitud, revision, error: errorHistorial });
            }
        }

        consultar();
        return () => { vigente = false; };
    }, [solicitud, revision]);

    function consultar(filtros, proveedor = null, pagina = null) {
        setSolicitud({ filtros: { ...filtros, proveedorClave: proveedor?.clave }, proveedor, pagina, revision });
    }

    function enviar(evento) {
        evento.preventDefault();
        consultar({ insumoId, desde, hasta }, insumoId === solicitud?.filtros.insumoId ? filtroProveedor : null);
    }

    const datos = resultado?.datos;
    return (
        <section aria-label="Historial de precios por proveedor" className="min-w-0 space-y-3 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-xl font-bold text-slate-900">Historial de precios por proveedor</h2>
            <p className="text-sm text-slate-600">Costo total pagado en Bs por unidad base. Solo incluye compras efectivas y entregas recibidas. Las cotizaciones, los precios acordados y las entregas pendientes quedan fuera de la evolución.</p>
            <form onSubmit={enviar} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_auto] lg:items-end">
                <div className="flex min-w-0 flex-col gap-1 text-sm font-medium">
                    <label htmlFor="historial-precios-insumo">Insumo</label>
                    <select id="historial-precios-insumo" required value={insumoId} onChange={e => setInsumoId(e.target.value)} className="h-9 min-w-0 w-full rounded-md border border-slate-300 bg-white px-2 focus-visible:outline-2 focus-visible:outline-offset-2">
                        <option value="">Seleccionar insumo</option>
                        {[...opciones].map(([id, nombre]) => <option key={id} value={id}>{nombre}</option>)}
                    </select>
                </div>
                <label className="flex min-w-0 flex-col gap-1 text-sm font-medium">Desde
                    <Input type="date" value={desde} onChange={e => setDesde(e.target.value)} className="min-w-0" />
                </label>
                <label className="flex min-w-0 flex-col gap-1 text-sm font-medium">Hasta
                    <Input type="date" value={hasta} onChange={e => setHasta(e.target.value)} className="min-w-0" />
                </label>
                <Button type="submit" disabled={opciones.size === 0}>Consultar historial</Button>
            </form>
            {!opciones.size && <p role="status" className="text-sm text-slate-600">No hay insumos para consultar.</p>}
            {filtroProveedor && <div className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
                <span>Proveedor seleccionado · {filtroProveedor.etiqueta}</span>
                <Button type="button" variant="outline" size="sm" onClick={() => consultar(solicitud.filtros)}>Quitar filtro de proveedor</Button>
            </div>}
            {cargando && <p role="status" className="text-sm">Cargando historial de precios…</p>}
            {resultado?.error && <div className="space-y-2">
                <p role="alert" className="text-sm text-red-800">{resultado.error}</p>
                <Button type="button" variant="outline" size="sm" onClick={() => setSolicitud({ ...solicitud })}>Reintentar historial</Button>
            </div>}
            {datos && <div className="space-y-3">
                <h3 className="font-semibold [overflow-wrap:anywhere]">{datos.insumo.nombre}{!datos.insumo.activo && ' (inactivo)'}</h3>
                <p role="status" className="text-sm text-slate-600">
                    {datos.compras.length ? `${datos.compras.length} compras mostradas` : 'No hay compras efectivas para los filtros seleccionados.'}
                </p>
                {datos.compras.length > 0 && <ul className="space-y-2">
                    {datos.compras.map(compra => (
                        <FilaPrecio key={compra.compraId} compra={compra} filtrar={filtroProveedor ? null : () => consultar(solicitud.filtros, {
                            clave: compra.proveedorClave, etiqueta: etiquetaProveedor(compra)
                        })} />
                    ))}
                </ul>}
                {datos.siguienteCursor && <Button type="button" variant="outline" onClick={() => consultar(solicitud.filtros, filtroProveedor, {
                    cursor: datos.siguienteCursor, compras: datos.compras
                })}>Cargar compras anteriores</Button>}
            </div>}
        </section>
    );
}
