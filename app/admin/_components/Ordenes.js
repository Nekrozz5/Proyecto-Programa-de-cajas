'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    listarOrdenesAction, obtenerOrdenAction, crearOrdenAction, emitirOrdenAction,
    recibirOrdenAction, cancelarOrdenAction
} from '../../../server/actions/ordenes.actions';

const estados = {
    borrador: 'Borrador', emitida: 'Emitida', parcial: 'Parcial',
    recibida: 'Recibida', cancelada: 'Cancelada'
};
const acciones = {
    crear: crearOrdenAction, emitir: emitirOrdenAction,
    recibir: recibirOrdenAction, cancelar: cancelarOrdenAction
};
const claveOperacion = 'pos:ordenes:operacion';
const estiloSelect = 'h-9 w-full min-w-0 rounded-md border border-slate-300 bg-white px-2';
const lineaNueva = () => ({ insumoId: '', presentacionId: '', cantidad: '', precioAcordado: '' });
const bs = valor => Number(valor).toFixed(2);
// La recarga del inventario puede desmontar el panel. Conservar solo la referencia
// y el aviso durante ese remontaje, y volver a consultar los saldos en el servidor.
let ordenPorReabrir = null;

function Campo({ etiqueta, children }) {
    return <label className="flex min-w-0 flex-col gap-1 text-sm font-medium text-slate-700">{etiqueta}{children}</label>;
}

function FormularioOrden({ insumos, presentaciones, guardar }) {
    const [lineas, setLineas] = useState([lineaNueva()]);
    const cambiar = (indice, cambios) => setLineas(prev => prev.map((fila, i) => i === indice ? { ...fila, ...cambios } : fila));

    function enviar(evento) {
        evento.preventDefault();
        const datos = new FormData(evento.currentTarget);
        guardar({
            referencia: crypto.randomUUID(), proveedorNombre: datos.get('proveedorNombre'),
            proveedorNit: datos.get('proveedorNit') || null,
            lineas: lineas.map(fila => ({ ...fila, presentacionId: fila.presentacionId || null }))
        });
    }

    return (
        <form onSubmit={enviar} className="space-y-3">
            <h3 className="font-semibold">Nueva orden</h3>
            <div className="grid gap-3 sm:grid-cols-2">
                <Campo etiqueta="Proveedor"><Input name="proveedorNombre" required maxLength={200} /></Campo>
                <Campo etiqueta="NIT del proveedor (opcional)"><Input name="proveedorNit" maxLength={50} /></Campo>
            </div>
            {lineas.map((fila, indice) => {
                const insumo = insumos.find(i => String(i.id) === fila.insumoId);
                const disponibles = presentaciones.filter(p => String(p.insumo_id) === fila.insumoId);
                return (
                    <fieldset key={indice} className="min-w-0 rounded-lg border p-3">
                        <legend className="px-1 text-sm font-semibold">Línea {indice + 1}</legend>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <Campo etiqueta="Insumo">
                                <select aria-label="Insumo" required className={estiloSelect} value={fila.insumoId}
                                    onChange={e => cambiar(indice, { insumoId: e.target.value, presentacionId: '', cantidad: '', precioAcordado: '' })}>
                                    <option value="">Seleccionar insumo</option>
                                    {insumos.map(i => <option key={i.id} value={i.id}>{i.nombre}</option>)}
                                </select>
                            </Campo>
                            <Campo etiqueta="Unidad pedida">
                                <select aria-label="Unidad pedida" className={estiloSelect} value={fila.presentacionId}
                                    onChange={e => cambiar(indice, { presentacionId: e.target.value, cantidad: '', precioAcordado: '' })}>
                                    <option value="">Unidad base {insumo?.unidad_medida || ''}</option>
                                    {disponibles.map(p => <option key={p.id} value={p.id}>{p.nombre} ({p.cantidad_base} {insumo?.unidad_medida})</option>)}
                                </select>
                            </Campo>
                            <Campo etiqueta="Cantidad pedida">
                                <Input required type="number" min={fila.presentacionId ? '1' : '0.0001'}
                                    step={fila.presentacionId ? '1' : '0.0001'} value={fila.cantidad}
                                    onChange={e => cambiar(indice, { cantidad: e.target.value })} />
                            </Campo>
                            <Campo etiqueta="Precio acordado por unidad pedida (Bs)">
                                <Input required type="number" min="0" step="0.000001" value={fila.precioAcordado}
                                    onChange={e => cambiar(indice, { precioAcordado: e.target.value })} />
                            </Campo>
                        </div>
                        {lineas.length > 1 && <Button type="button" variant="outline" className="mt-2"
                            onClick={() => setLineas(prev => prev.filter((_, i) => i !== indice))}>Quitar línea {indice + 1}</Button>}
                    </fieldset>
                );
            })}
            <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={lineas.length >= 100}
                    onClick={() => setLineas(prev => [...prev, lineaNueva()])}>Añadir línea</Button>
                <Button type="submit" disabled={!insumos.length}>Guardar borrador</Button>
            </div>
            {!insumos.length && <p className="text-sm">Crea un insumo activo para preparar el pedido.</p>}
        </form>
    );
}

function FormularioRecepcion({ orden, recibir }) {
    const pendientes = orden.lineas.filter(fila => fila.pendiente > 0);
    const [seleccion, setSeleccion] = useState(String(pendientes[0].linea));
    const [factura, setFactura] = useState(false);
    const fila = pendientes.find(l => String(l.linea) === seleccion) || pendientes[0];

    function enviar(evento) {
        evento.preventDefault();
        const datos = new FormData(evento.currentTarget);
        recibir({
            referencia: orden.referencia, clave: crypto.randomUUID(), linea: fila.linea,
            presentacionId: fila.presentacionId, cantidad: datos.get('cantidad'),
            cantidadBaseReal: datos.get('cantidadBaseReal') || null,
            costoTotal: datos.get('costoTotal'), fechaVencimiento: datos.get('fechaVencimiento') || null,
            factura: factura ? {
                nroFacturaCompra: datos.get('nroFacturaCompra'), fechaFactura: datos.get('fechaFactura'),
                nroAutorizacionCuf: datos.get('nroAutorizacionCuf'), codigoControl: datos.get('codigoControl')
            } : null
        });
    }

    return (
        <form onSubmit={enviar} className="space-y-3 rounded-lg border p-3">
            <h4 className="font-semibold">Registrar entrega</h4>
            <Campo etiqueta="Línea a recibir">
                <select aria-label="Línea a recibir" className={estiloSelect} value={String(fila.linea)}
                    onChange={e => { setSeleccion(e.target.value); setFactura(false); }}>
                    {pendientes.map(l => <option key={l.linea} value={l.linea}>{l.linea}. {l.insumoNombre} · {l.pendiente} {l.unidad}</option>)}
                </select>
            </Campo>
            <div key={fila.linea} className="grid gap-3 sm:grid-cols-2">
                <Campo etiqueta={`Cantidad recibida (${fila.unidad})`}>
                    <Input name="cantidad" required type="number" min={fila.presentacionId ? '1' : '0.0001'}
                        step={fila.presentacionId ? '1' : '0.0001'} />
                </Campo>
                <Campo etiqueta="Costo total real de la entrega (Bs)">
                    <Input name="costoTotal" required type="number" min="0" step="0.01" />
                </Campo>
                {fila.presentacionId && <Campo etiqueta={`Contenido real total (${fila.unidadBase}, opcional)`}>
                    <Input name="cantidadBaseReal" type="number" min="0.0001" step="0.0001" />
                </Campo>}
                <Campo etiqueta="Vencimiento (opcional)"><Input type="date" name="fechaVencimiento" /></Campo>
                <label className="flex items-center gap-2 text-sm sm:col-span-2">
                    <input type="checkbox" checked={factura} onChange={e => setFactura(e.target.checked)} /> Compra con factura
                </label>
                {factura && <>
                    <Campo etiqueta="Número de factura"><Input name="nroFacturaCompra" maxLength={100} /></Campo>
                    <Campo etiqueta="Fecha de factura"><Input name="fechaFactura" type="date" /></Campo>
                    <Campo etiqueta="Autorización o CUF"><Input name="nroAutorizacionCuf" maxLength={250} /></Campo>
                    <Campo etiqueta="Código de control"><Input name="codigoControl" maxLength={100} /></Campo>
                </>}
            </div>
            <p className="text-sm text-slate-600">Por recibir {fila.pendiente} {fila.unidad} · Bs {fila.precioAcordado} por {fila.unidad}.
                {fila.presentacionId ? ' Si omites el contenido real se utiliza el nominal vigente.' : ''}</p>
            <Button type="submit">Registrar recepción</Button>
        </form>
    );
}

function DetalleOrden({ orden, operar }) {
    const abierta = ['borrador', 'emitida', 'parcial'].includes(orden.estado);
    return (
        <article className="min-w-0 space-y-3 rounded-lg border border-slate-200 p-3">
            <h3 className="break-words text-lg font-semibold">Orden #{orden.numero} · {estados[orden.estado]}</h3>
            <p className="break-words text-sm">{orden.proveedorNombre}{orden.proveedorNit && ` · NIT ${orden.proveedorNit}`}</p>
            {orden.lineas.map(fila => (
                <section key={fila.linea} aria-label={`Saldo de línea ${fila.linea}`} className="rounded-md bg-slate-50 p-3 text-sm">
                    <h4 className="break-words font-semibold">{fila.linea}. {fila.insumoNombre} · {fila.unidad}</h4>
                    <p>Pedido {fila.pedido} · Recibido {fila.recibido} · Por recibir {fila.pendiente} · Cancelado {fila.cancelado}</p>
                    <p>Base nominal pedida {fila.pedidoBase} {fila.unidadBase} · Precio acordado Bs {fila.precioAcordado}</p>
                </section>
            ))}
            <h4 className="font-semibold">Recepciones</h4>
            {!orden.recepciones.length && <p className="text-sm text-slate-500">Sin recepciones registradas.</p>}
            {orden.recepciones.map(r => (
                <section key={r.clave} aria-label={`Compra #${r.compraId}`} className="rounded-md border p-3 text-sm">
                    <h5 className="font-semibold">Compra #{r.compraId} · Línea {r.linea}</h5>
                    <p>{r.cantidad} {r.nombrePresentacion || orden.lineas[r.linea - 1].unidad} · {r.cantidadBase} {orden.lineas[r.linea - 1].unidadBase} reales</p>
                    {r.nombrePresentacion && <p>Contenido por envase {r.factorBase} {orden.lineas[r.linea - 1].unidadBase}</p>}
                    <p className={r.cambioCosto ? 'font-bold text-amber-900 bg-amber-50' : ''}>
                        {r.cambioCosto && 'Cambio de costo · '}Acordado Bs {bs(r.totalAcordado)} · Real Bs {bs(r.costoTotal)}
                    </p>
                    {r.cambioContenido && <p className="font-semibold text-amber-900">Cambio de contenido respecto al pedido</p>}
                    <p>Costo por unidad base Bs {r.costoUnitarioBase} · CPP resultante Bs {r.cpp}</p>
                </section>
            ))}
            {orden.estado === 'borrador' && <Button type="button" onClick={() => operar('emitir', orden.referencia)}>Emitir orden internamente</Button>}
            {['emitida', 'parcial'].includes(orden.estado) &&
                <FormularioRecepcion key={orden.recepciones.length} orden={orden} recibir={datos => operar('recibir', datos)} />}
            {abierta && <form onSubmit={e => {
                e.preventDefault();
                operar('cancelar', { referencia: orden.referencia, motivo: new FormData(e.currentTarget).get('motivo') });
            }} className="space-y-2 border-t pt-3">
                <Campo etiqueta="Motivo de cancelación del saldo"><Input name="motivo" required maxLength={250} /></Campo>
                <Button type="submit" variant="outline">Cancelar saldo pendiente</Button>
            </form>}
            {orden.motivoCancelacion && <p className="break-words text-sm">Motivo de cancelación {orden.motivoCancelacion}</p>}
        </article>
    );
}

export default function Ordenes({ insumos, presentaciones, cargarTodo }) {
    const [abierta, setAbierta] = useState(false);
    const [lista, setLista] = useState(null);
    const [detalle, setDetalle] = useState(null);
    const [nueva, setNueva] = useState(false);
    const [ocupada, setOcupada] = useState(false);
    const [error, setError] = useState('');
    const [mensaje, setMensaje] = useState('');
    const [pendiente, setPendiente] = useState(null);
    const [hayMas, setHayMas] = useState(false);
    const [soloEnMemoria, setSoloEnMemoria] = useState(false);
    const bloqueo = useRef(false);

    async function ejecutar(tarea) {
        if (bloqueo.current) return;
        bloqueo.current = true;
        setOcupada(true);
        setError('');
        setMensaje('');
        try {
            await tarea();
        } catch {
            setError('No se pudo recuperar la respuesta. Reintenta la operación.');
        } finally {
            bloqueo.current = false;
            setOcupada(false);
        }
    }

    async function listar(antesDe = null) {
        const resultado = await listarOrdenesAction(antesDe);
        if (!resultado.ok) { setError(resultado.error); return; }
        setLista(prev => antesDe ? [...prev, ...resultado.data] : resultado.data);
        setHayMas(resultado.data.length === 50);
    }

    async function consultarDetalle(referencia) {
        const resultado = await obtenerOrdenAction(referencia);
        if (!resultado.ok) { setError(resultado.error); return; }
        setNueva(false);
        setDetalle(resultado.data);
    }

    useEffect(() => {
        if (!ordenPorReabrir) return;
        const { referencia, aviso } = ordenPorReabrir;
        ordenPorReabrir = null;
        setAbierta(true);
        ejecutar(async () => {
            await listar();
            await consultarDetalle(referencia);
            setMensaje(aviso);
        });
    }, []);

    function abrir() {
        setAbierta(true);
        try {
            const guardada = JSON.parse(sessionStorage.getItem(claveOperacion) || 'null');
            if (!pendiente && guardada && Object.hasOwn(acciones, guardada.tipo)) setPendiente(guardada);
        } catch {
            // La recuperación también conserva la operación en memoria durante la sesión.
        }
        ejecutar(() => listar());
    }

    function operar(tipo, datos) {
        ejecutar(async () => {
            const operacion = { tipo, datos };
            setPendiente(operacion);
            try {
                sessionStorage.setItem(claveOperacion, JSON.stringify(operacion));
                setSoloEnMemoria(false);
            } catch {
                setSoloEnMemoria(true);
            }
            const resultado = await acciones[tipo](datos);
            if (!resultado.ok) {
                setError(resultado.error);
                if (![400, 404, 409].includes(resultado.status)) return;
            }
            // Un rechazo de negocio confirmado permite corregir los datos. Un resultado
            // incierto conserva exactamente la referencia, clave y contenido para reintentar.
            try { sessionStorage.removeItem(claveOperacion); } catch {}
            setPendiente(null);
            if (!resultado.ok) return;
            setDetalle(resultado.data);
            setNueva(false);
            const aviso = resultado.data.repetida ? 'Recepción recuperada. La compra ya estaba registrada.' : 'Orden actualizada.';
            setMensaje(aviso);
            setLista(prev => {
                const actual = resultado.data;
                return [actual, ...(prev || []).filter(o => o.referencia !== actual.referencia)]
                    .sort((a, b) => BigInt(a.numero) > BigInt(b.numero) ? -1 : 1);
            });
            if (tipo === 'recibir' && cargarTodo) {
                ordenPorReabrir = { referencia: resultado.data.referencia, aviso };
                try {
                    await cargarTodo();
                } catch {
                    setError('Compra registrada. Recarga el inventario para ver los saldos actualizados.');
                }
            }
        });
    }

    return (
        <section aria-label="Órdenes de compra a proveedores" className="min-w-0 space-y-3 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-xl font-bold text-slate-900">Órdenes de compra a proveedores</h2>
                <Button type="button" variant="outline" aria-expanded={abierta} disabled={ocupada}
                    onClick={() => abierta ? setAbierta(false) : abrir()}>
                    {abierta ? 'Ocultar órdenes' : 'Consultar órdenes'}
                </Button>
            </div>
            {abierta && <>
                <p className="text-sm text-slate-600">La emisión es interna. El envío al proveedor se realiza por separado. El stock y el CPP se actualizan al recibir.</p>
                {ocupada && <p role="status">Procesando órdenes…</p>}
                {error && <p role="alert" className="break-words text-sm font-medium text-red-800">{error}</p>}
                {mensaje && <p role="status" className="text-sm text-emerald-800">{mensaje}</p>}
                {pendiente && <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3">
                    <p className="text-sm">Hay una operación pendiente de confirmar. Recupera su resultado antes de registrar otra.</p>
                    {soloEnMemoria && <p className="text-sm">No se pudo guardar la operación en esta pestaña. Mantén la pantalla abierta hasta recuperarla.</p>}
                    <Button type="button" disabled={ocupada} onClick={() => operar(pendiente.tipo, pendiente.datos)}>Reintentar operación</Button>
                </div>}
                <fieldset disabled={ocupada || Boolean(pendiente)} className="min-w-0 space-y-3">
                    <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="outline" onClick={() => ejecutar(() => listar())}>{lista === null ? 'Reintentar listado' : 'Actualizar listado'}</Button>
                        <Button type="button" onClick={() => { setNueva(true); setDetalle(null); }}>Nueva orden</Button>
                    </div>
                    {lista?.length === 0 && <p className="text-sm text-slate-500">No hay órdenes de compra.</p>}
                    {lista?.map(o => <div key={o.referencia} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2">
                        <span className="min-w-0 break-words text-sm">#{o.numero} · {o.proveedorNombre} · {estados[o.estado]}</span>
                        <Button type="button" variant="outline" onClick={() => ejecutar(() => consultarDetalle(o.referencia))}>Ver orden #{o.numero}</Button>
                    </div>)}
                    {hayMas && <Button type="button" variant="outline" onClick={() => ejecutar(() => listar(lista.at(-1).numero))}>Cargar más órdenes</Button>}
                    {nueva && <FormularioOrden insumos={insumos} presentaciones={presentaciones} guardar={datos => operar('crear', datos)} />}
                    {detalle && <DetalleOrden key={detalle.referencia} orden={detalle} operar={operar} />}
                </fieldset>
            </>}
        </section>
    );
}
