'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { agendaRetiroAction, recuperarRetiroAction, reservarRetiroAction, reprogramarRetiroAction,
    marcarListoRetiroAction, cancelarRetiroAction, cobrarRetiroAction } from '@/server/actions/retiro.actions';
import { useCajaContext } from '../_context/CajaContext';
import { calcularPagoMesa } from '../_lib/mesas';

const acciones = { reservar: reservarRetiroAction, reprogramar: reprogramarRetiroAction,
    listo: marcarListoRetiroAction, cancelar: cancelarRetiroAction, cobrar: cobrarRetiroAction };
const estados = { reservado: 'Reservado', listo: 'Listo para retirar', retirado: 'Retirado', cancelado: 'Cancelado' };
const pagos = { pendiente: 'Pendiente', sin_cobro: 'Sin cobro', pagado: 'Pagado', anulado: 'Anulado' };
const bs = valor => 'Bs ' + Number(valor).toFixed(2);
const boton = 'min-h-11 rounded-xl border border-slate-300 px-4 py-2 font-semibold disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2';
const principal = boton + ' bg-teal-800 text-white';
const campo = 'block min-h-11 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2';

function hoyLocal() {
    const partes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/La_Paz',
        year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    return ['year', 'month', 'day'].map(tipo => partes.find(p => p.type === tipo).value).join('-');
}

function Franja({ inicial, enviar, etiqueta }) {
    return <form className="space-y-3" onSubmit={evento => {
        evento.preventDefault();
        const datos = new FormData(evento.currentTarget);
        enviar({ dia: datos.get('dia'), desde: datos.get('desde'), hasta: datos.get('hasta') });
    }}>
        <div className="grid gap-2 sm:grid-cols-3">
            <label>Fecha de retiro<input name="dia" type="date" required defaultValue={inicial.dia} className={campo} /></label>
            <label>Desde<input name="desde" type="time" required defaultValue={inicial.desde} className={campo} /></label>
            <label>Hasta<input name="hasta" type="time" required defaultValue={inicial.hasta} className={campo} /></label>
        </div>
        <p className="text-sm text-slate-600">Hora local de Bolivia.</p>
        <button className={principal}>{etiqueta}</button>
    </form>;
}

function EditorReserva({ productos, dia, reservar }) {
    const [id, setId] = useState('');
    const [lineas, setLineas] = useState([]);
    const [error, setError] = useState('');
    const producto = productos.find(p => String(p.id) === id);
    function agregar(evento) {
        evento.preventDefault();
        const datos = new FormData(evento.currentTarget);
        const opciones = [];
        for (const grupo of producto.grupos_modificadores || []) {
            const ids = datos.getAll('grupo-' + grupo.id);
            const elegidas = grupo.opciones.filter(op => ids.includes(String(op.id)));
            if (grupo.es_obligatorio && !elegidas.length) return setError('Elige una opción de ' + grupo.nombre);
            opciones.push(...elegidas);
        }
        setLineas(actual => [...actual, { productoId: producto.id, nombre: producto.nombre,
            cantidad: datos.get('cantidad'), opciones }]);
        setId('');
        setError('');
    }
    return <div className="space-y-4">
        <p>El pedido se cobra al retirar. La reserva conserva los artículos y sus opciones sin apartar existencias.</p>
        <label>Producto<select aria-label="Producto" className={campo} value={id} onChange={e => { setId(e.target.value); setError(''); }}>
            <option value="">Selecciona un producto</option>
            {productos.filter(p => p.esta_vigente !== false).map(p => <option key={p.id} value={p.id}>{p.nombre} · {bs(p.precio)}</option>)}
        </select></label>
        {producto && <form key={id} onSubmit={agregar} className="space-y-2">
            <label>Cantidad<input className={campo} name="cantidad" type="number" min="0.0001" max="9999999999.9999" step="0.0001" defaultValue="1" required /></label>
            {(producto.grupos_modificadores || []).map(grupo => <fieldset key={grupo.id} className="border rounded-lg p-2">
                <legend>{grupo.nombre}{grupo.es_obligatorio && ' (obligatorio)'}</legend>
                {grupo.opciones.map(op => <label key={op.id} className="flex min-h-11 gap-2 items-center">
                    <input type={grupo.tipo_seleccion === 'unica' ? 'radio' : 'checkbox'} name={'grupo-' + grupo.id}
                        value={op.id} defaultChecked={Boolean(op.es_default)} />{op.nombre} · {bs(op.precio_adicional)}
                </label>)}
                {!grupo.es_obligatorio && grupo.tipo_seleccion === 'unica' && <label className="flex min-h-11 gap-2 items-center">
                    <input type="radio" name={'grupo-' + grupo.id} value="" />Sin opción
                </label>}
            </fieldset>)}
            {error && <p role="alert">{error}</p>}
            <button disabled={lineas.length >= 100} className={boton}>Añadir artículo</button>
        </form>}
        {lineas.map((linea, i) => <div key={i} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
            <span>{linea.cantidad} × {linea.nombre} {linea.opciones.map(op => op.nombre).join(', ')}</span>
            <button className={boton} onClick={() => setLineas(actual => actual.filter((_, j) => i !== j))}>Quitar {linea.nombre}</button>
        </div>)}
        {!!lineas.length && <Franja inicial={{ dia }} etiqueta="Confirmar reserva" enviar={franja => reservar({ ...franja,
            items: lineas.map(l => ({ productoId: l.productoId, cantidad: l.cantidad, modificadores: l.opciones.map(o => o.id) })) })} />}
    </div>;
}

function Lineas({ lineas, diferencias = [] }) {
    return <ul className="space-y-2">
        {lineas.map((l, i) => <li key={i} className={'rounded-lg border p-2 wrap-anywhere ' + (diferencias.includes(i) ? 'border-amber-500 bg-amber-50' : 'border-slate-200')}>
            <strong>{l.cantidad} × {l.nombre}</strong> · {bs(l.precioUnitario)} c/u · {bs(l.subtotal)}
            {l.opciones.map(op => <p key={op.id} className="text-sm">{op.nombre} · {bs(op.precioAdicional)}</p>)}
            {diferencias.includes(i) && <p className="text-sm font-semibold">Línea con cambios</p>}
        </li>)}
    </ul>;
}

function Cobrar({ detalle, confirmar }) {
    const { actual } = detalle;
    const [aceptarCambios, setAceptar] = useState(false);
    const [datos, setDatos] = useState({ metodoPago: 'efectivo', efectivo: '', recibido: '', referencia: '', descuento: '' });
    const { pago, error } = calcularPagoMesa(actual.total, datos);
    return <form className="space-y-3" onSubmit={e => {
        e.preventDefault();
        if (!pago || (actual.diferencias.length && !aceptarCambios)) return;
        const { metodoPago, montoEfectivo, montoQr, montoRecibido, cambioEntregado } = pago;
        confirmar({ metodoPago, montoEfectivo, montoQr, montoRecibido, cambioEntregado,
            cotizacion: actual.cotizacion, aceptarCambios });
    }}>
        {!!actual.diferencias.length && <label className="flex gap-2 items-center bg-amber-50 p-3 rounded-lg">
            <input type="checkbox" checked={aceptarCambios} onChange={e => setAceptar(e.target.checked)} />Acepto los cambios del catálogo y el total vigente.
        </label>}
        <label>Medio de pago<select aria-label="Medio de pago" className={campo} value={datos.metodoPago} onChange={e => setDatos({ ...datos, metodoPago: e.target.value })}>
            <option value="efectivo">Efectivo</option><option value="qr">QR</option><option value="mixto">Mixto</option>
        </select></label>
        {datos.metodoPago === 'mixto' && <label>Parte en efectivo (Bs)<input className={campo} inputMode="decimal"
            value={datos.efectivo} onChange={e => setDatos({ ...datos, efectivo: e.target.value })} /></label>}
        {datos.metodoPago !== 'qr' && <label>Efectivo recibido (opcional)<input className={campo} inputMode="decimal"
            value={datos.recibido} onChange={e => setDatos({ ...datos, recibido: e.target.value })} /></label>}
        {error ? <p role="alert">{error}</p> : <p aria-live="polite">Efectivo {bs(pago.montoEfectivo)} · QR {bs(pago.montoQr)} · Cambio {bs(pago.cambioEntregado)}</p>}
        <button className={principal} disabled={!pago || (actual.diferencias.length > 0 && !aceptarCambios)}>Confirmar cobro de retiro</button>
    </form>;
}

export default function Retiro() {
    const { usuarioActual, cajaAbierta, productos, conectado, ventasEnEspera, posOcupado, turnoVigente,
        retiroAbierto, handleRetiroCobrado } = useCajaContext();
    const claveLocal = 'pos-retiro:' + JSON.stringify([usuarioActual.tenantId, usuarioActual.id, usuarioActual.deviceId]);
    const dialogo = useRef(null);
    const titulo = useRef(null);
    const disparador = useRef(null);
    const ocupado = useRef(false);
    const [dia, setDia] = useState(hoyLocal);
    const [referencia, setReferencia] = useState('');
    const [filas, setFilas] = useState(null);
    const [vista, setVista] = useState('agenda');
    const [detalle, setDetalle] = useState(null);
    const [refDetalle, setRefDetalle] = useState('');
    const [intento, setIntento] = useState(null);
    const [cargando, setCargando] = useState(false);
    const [error, setError] = useState('');
    const [mensaje, setMensaje] = useState('');
    const [revision, setRevision] = useState(0);

    useLayoutEffect(() => {
        try {
            const guardado = JSON.parse(sessionStorage.getItem(claveLocal));
            if (guardado && Object.hasOwn(acciones, guardado.tipo) && guardado.datos?.clave) setIntento(guardado);
        } catch { setError('No se pudo leer la operación de retiro de esta sesión.'); }
        return () => { retiroAbierto.current = false; };
    }, [claveLocal, retiroAbierto]);

    useLayoutEffect(() => {
        if (dialogo.current.open) titulo.current.focus();
    }, [vista, intento]);

    async function consultar(accion, datos, recibir) {
        if (ocupado.current || !turnoVigente()) return;
        if (!conectado) return setError('Recupera la conexión y reintenta.');
        ocupado.current = true;
        setCargando(true);
        setError('');
        try {
            const respuesta = await accion(datos);
            if (!turnoVigente()) return;
            if (respuesta.ok) recibir(respuesta.data);
            else setError(respuesta.error);
        } catch { if (turnoVigente()) setError('No se pudo consultar el pedido. Reintenta.'); }
        finally { ocupado.current = false; setCargando(false); }
    }

    function agenda(fecha = dia, filtro = referencia) {
        setVista('agenda');
        setDetalle(null);
        setFilas(null);
        void consultar(agendaRetiroAction, { dia: fecha, referencia: filtro.trim() || undefined }, setFilas);
    }

    function recuperar(ref) {
        setVista('detalle');
        setRefDetalle(ref);
        setDetalle(null);
        void consultar(recuperarRetiroAction, { referencia: ref.trim() }, datos => {
            setDetalle(datos);
            setRevision(v => v + 1);
        });
    }

    function abrir() {
        retiroAbierto.current = true;
        dialogo.current.showModal();
        titulo.current.focus();
        if (!intento) agenda();
    }

    function cerrar() {
        if (ocupado.current || intento) return;
        dialogo.current.close();
        retiroAbierto.current = false;
        disparador.current?.focus();
        setMensaje('');
    }

    async function enviar(tipo, campos, repetir = false) {
        if (ocupado.current || !turnoVigente() || !conectado) return;
        const solicitud = repetir ? intento : { tipo, datos: { ...campos, clave: crypto.randomUUID() } };
        try { sessionStorage.setItem(claveLocal, JSON.stringify(solicitud)); }
        catch { return setError('No se pudo conservar la clave de recuperación. Revisa el almacenamiento de la sesión.'); }
        setIntento(solicitud);
        ocupado.current = true;
        setCargando(true);
        setError('');
        let respuesta;
        try { respuesta = await acciones[solicitud.tipo](solicitud.datos); }
        catch { /* La operación puede haber llegado al servidor. */ }
        finally { ocupado.current = false; setCargando(false); }
        if (!turnoVigente()) return;
        if (!respuesta?.ok && !(respuesta?.status >= 400 && respuesta.status < 500 &&
            (!repetir || ![401, 403].includes(respuesta.status)))) {
            return setError(respuesta?.error || 'Resultado sin confirmar. Recupera la operación con la misma clave.');
        }
        try { sessionStorage.removeItem(claveLocal); }
        catch { return setError('No se pudo limpiar el intento. Recupera el resultado antes de continuar.'); }
        setIntento(null);
        if (!respuesta.ok) {
            if (solicitud.tipo !== 'reservar') {
                setVista('detalle'); setRefDetalle(solicitud.datos.referencia); setDetalle(null);
            }
            return setError(respuesta.error);
        }
        const { pedido, venta, repetida } = respuesta.data;
        setDia(pedido.dia);
        setReferencia('');
        if (venta) {
            handleRetiroCobrado({ ...venta, repetida, descuentoTotal: 0 }, solicitud.datos.cajaId);
            setMensaje(`Retiro ${pedido.referencia} · Venta #${venta.movimientoId} · ${bs(venta.montoTotal)} · Cambio ${bs(venta.cambio)}${repetida ? ' · Registro recuperado' : ''}`);
        } else setMensaje(`Pedido ${pedido.referencia} · ${estados[pedido.estado]} · Estimado ${bs(pedido.totalEstimado)}`);
        recuperar(pedido.referencia);
    }

    const pedido = detalle?.pedido;
    const abierto = pedido && ['reservado', 'listo'].includes(pedido.estado);
    const datosPedido = pedido && { referencia: pedido.referencia, version: pedido.version };
    const cambiar = (tipo, datos = {}) => enviar(tipo, { ...datosPedido, ...datos });

    return <>
        <button ref={disparador} className={boton + ' bg-white'} onClick={abrir}
            disabled={posOcupado || ventasEnEspera.ocupado}>{intento ? 'Recuperar operación de retiro' : 'Pedidos para recoger'}</button>
        <dialog ref={dialogo} aria-labelledby="titulo-retiro" onCancel={e => { e.preventDefault(); cerrar(); }}
            className="fixed m-auto max-h-[90dvh] w-[calc(100%-1rem)] max-w-3xl overflow-y-auto rounded-2xl bg-white p-4 shadow-xl backdrop:bg-slate-900/60 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                <h2 id="titulo-retiro" ref={titulo} tabIndex={-1} className="text-xl font-bold">Pedidos para recoger</h2>
                <button className={boton} disabled={cargando || Boolean(intento)} onClick={cerrar}>Cerrar agenda</button>
            </div>
            {mensaje && <p role="status" className="mb-3 rounded-lg bg-emerald-50 p-3 wrap-anywhere">{mensaje}</p>}
            {error && <p role="alert" className="mb-3 rounded-lg bg-rose-50 p-3 text-rose-900 wrap-anywhere">{error}</p>}
            {cargando && <p role="status">Cargando pedido…</p>}
            {!conectado && <p role="status">Sin conexión. Recupera la conexión para operar.</p>}
            {intento ? <div className="space-y-3">
                <p>Operación pendiente de confirmar. {intento.tipo === 'cobrar' && 'No vuelvas a recibir dinero.'}</p>
                <p className="wrap-anywhere text-sm">{intento.datos.referencia} · Clave {intento.datos.clave}</p>
                <button className={principal} disabled={cargando || !conectado} onClick={() => enviar(intento.tipo, {}, true)}>Recuperar resultado</button>
            </div> : null}
            <fieldset hidden={Boolean(intento)} disabled={cargando || !conectado || Boolean(intento)} className="space-y-4 min-w-0">
                {vista === 'agenda' ? <>
                    <form className="grid gap-2 sm:grid-cols-2" onSubmit={e => { e.preventDefault(); agenda(); }}>
                        <label>Día de agenda<input type="date" required className={campo} value={dia} onChange={e => { setDia(e.target.value); setFilas(null); }} /></label>
                        <label>Referencia<input className={campo} value={referencia} onChange={e => { setReferencia(e.target.value); setFilas(null); }} maxLength={12} /></label>
                        <button className={principal}>Consultar agenda</button>
                        <button type="button" className={boton} disabled={!referencia.trim()} onClick={() => recuperar(referencia)}>Buscar por referencia</button>
                    </form>
                    <button className={boton} onClick={() => { setVista('nuevo'); setError(''); setMensaje(''); }}>Nuevo pedido</button>
                    {filas?.length === 0 && <p role="status">No hay pedidos para este día.</p>}
                    {filas?.map(fila => <div key={fila.referencia} className="rounded-xl border p-3 flex flex-wrap gap-3 justify-between items-center">
                        <div className="min-w-0"><strong>{fila.referencia}</strong><p>{fila.desde}–{fila.hasta} · {estados[fila.estado]}</p>
                            <p>{pagos[fila.estadoPago]} · Est. {bs(fila.totalEstimado)}</p></div>
                        <button className={boton} onClick={() => recuperar(fila.referencia)}>Recuperar {fila.referencia}</button>
                    </div>)}
                </> : <>
                    <button className={boton} onClick={() => agenda()}>Volver a la agenda</button>
                    {vista === 'nuevo' ? <EditorReserva productos={productos} dia={dia} reservar={datos => enviar('reservar', datos)} /> : <>
                        <button className={boton} onClick={() => recuperar(refDetalle)}>Actualizar pedido</button>
                        {pedido && <div className="space-y-3" key={revision}>
                            <h3 className="font-bold text-lg">{pedido.referencia} · {estados[pedido.estado]}</h3>
                            <p>{pedido.dia} · {pedido.desde}–{pedido.hasta} · {pagos[pedido.estadoPago]}</p>
                            {pedido.movimientoId && <p>Venta #{pedido.movimientoId}</p>}
                            <h4 className="font-semibold">Reserva · {bs(pedido.totalEstimado)}</h4>
                            <Lineas lineas={pedido.lineas} diferencias={detalle.actual?.diferencias} />
                            {detalle.actual && <><h4 className="font-semibold">Catálogo vigente · {bs(detalle.actual.total)}</h4>
                                <Lineas lineas={detalle.actual.lineas} diferencias={detalle.actual.diferencias} /></>}
                            {detalle.impedimento && <p role="alert" className="rounded-lg bg-amber-50 p-3">{detalle.impedimento}</p>}
                            {pedido.estado === 'reservado' && <>
                                <button className={principal} onClick={() => cambiar('listo')}>Marcar listo para retirar</button>
                                <Franja inicial={pedido} etiqueta="Reprogramar retiro" enviar={datos => cambiar('reprogramar', datos)} />
                            </>}
                            {pedido.estado === 'listo' && detalle.actual && !detalle.impedimento && <Cobrar detalle={detalle}
                                confirmar={datos => cambiar('cobrar', { ...datos, cajaId: cajaAbierta.id })} />}
                            {abierto && <form className="border-t pt-3 space-y-2" onSubmit={e => {
                                e.preventDefault(); cambiar('cancelar', { motivo: new FormData(e.currentTarget).get('motivo') });
                            }}>
                                <label>Motivo de cancelación<input name="motivo" className={campo} required minLength={3} maxLength={250} />
                                    <span className="text-sm text-slate-600">Evita datos personales.</span></label>
                                <button className={boton}>Cancelar pedido</button>
                            </form>}
                        </div>}
                    </>}
                </>}
            </fieldset>
        </dialog>
    </>;
}
