'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { cobrarMesaAction, crearMesaAction, guardarCuentaMesaAction, listarMesasAction } from '@/server/actions/mesas.actions';
import { trasladarMesaAction } from '@/server/actions/traslados.actions';
import { consultarDivisionMesaAction, cobrarParteMesaAction } from '@/server/actions/division.actions';
import { centavosABolivianos } from '@/lib/dinero';
import Division from './Division';
import Traslados from './Traslados';
import { useCajaContext } from '../_context/CajaContext';
import { useCarrito } from '../_hooks/useCarrito';
import { calcularPagoMesa, carritoDeMesa, lineasParaGuardar, referenciaMesa } from '../_lib/mesas';

const boton = 'min-h-11 rounded-xl border px-4 py-2 font-semibold disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2';
const principal = boton + ' bg-teal-800 text-white border-teal-800 hover:bg-teal-900';
const secundario = boton + ' bg-white border-slate-300 text-slate-800 hover:bg-slate-100';
const campo = 'block min-h-11 w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2';
const bs = valor => 'Bs ' + Number(valor).toFixed(2);

function Salon({ mesas, zona, elegirZona, seleccionar, crear }) {
    const zonas = new Map(mesas.map(m => [m.zona.toLowerCase(), m.zona]));
    const actual = zonas.has(zona) ? zona : zonas.keys().next().value;
    const visibles = mesas.filter(m => m.zona.toLowerCase() === actual);
    return <>
        {crear && <details className="rounded-xl border border-slate-200 px-4">
            <summary className="cursor-pointer py-3 font-semibold">Añadir mesa</summary>
            <form className="grid gap-3 pb-4 sm:grid-cols-3 sm:items-end" onSubmit={evento => {
                evento.preventDefault();
                const datos = new FormData(evento.currentTarget);
                crear({ zona: datos.get('zona'), numero: datos.get('numero') });
            }}>
                <label>Zona<input name="zona" required maxLength={60} className={campo} /></label>
                <label>Número de mesa<input name="numero" required type="number" min="1" className={campo} /></label>
                <button className={principal}>Crear mesa</button>
            </form>
        </details>}
        {!mesas.length ? <p role="status">Aún no hay mesas. Administración puede añadirlas por zona.</p> : <>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Zonas">
                {[...zonas].map(([z, nombre]) => <button key={z} aria-pressed={actual === z} onClick={() => elegirZona(z)}
                    className={(actual === z ? principal : secundario) + ' max-w-full wrap-anywhere'}>
                    {nombre}
                </button>)}
            </div>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
                {visibles.map(m => {
                    const libre = m.estado === 'libre';
                    return <button key={m.mesaId} disabled={!libre && !m.cuenta} onClick={() => seleccionar(m)}
                        className={'rounded-2xl border p-4 text-left grid gap-1 focus-visible:outline-2 ' +
                            (libre ? 'bg-teal-50 border-teal-300 text-teal-950' : 'bg-amber-50 border-amber-300 text-amber-950')}>
                        <strong className="text-xl">Mesa {m.numero}</strong>
                        <span>{libre ? 'Libre' : 'Ocupada'} · {m.ocupacion} pers.</span>
                        <span className="font-semibold">{libre ? 'Abrir cuenta' : m.cuenta
                            ? 'Est. ' + bs(m.cuenta.totalEstimado) : 'Otro titular'}</span>
                    </button>;
                })}
            </div>
        </>}
    </>;
}

function Opciones({ producto, agregar, cancelar }) {
    const grupos = producto.grupos_modificadores;
    const [error, setError] = useState('');
    function aceptar(evento) {
        evento.preventDefault();
        const datos = new FormData(evento.currentTarget);
        const opciones = [];
        for (const grupo of grupos) {
            const ids = datos.getAll(String(grupo.id));
            const elegidas = grupo.opciones.filter(op => ids.includes(String(op.id)));
            if (grupo.es_obligatorio && !elegidas.length) return setError('Elige una opción de ' + grupo.nombre);
            opciones.push(...elegidas);
        }
        agregar(producto, opciones);
    }
    return <form onSubmit={aceptar} className="space-y-3">
        <strong>{producto.nombre}</strong>
        {grupos.map(g => <fieldset key={g.id}>
            <legend>{g.nombre}{g.es_obligatorio && ' (obligatorio)'}</legend>
            {g.opciones.map(op => <label key={op.id} className="flex min-h-11 items-center gap-2">
                <input type={g.tipo_seleccion === 'unica' ? 'radio' : 'checkbox'} name={g.id} value={op.id}
                    defaultChecked={op.es_default} />
                {op.nombre} · {bs(op.precio_adicional)}
            </label>)}
            {!g.es_obligatorio && g.tipo_seleccion === 'unica' && <label className="flex min-h-11 items-center gap-2">
                <input type="radio" name={g.id} value="" />Sin opción
            </label>}
        </fieldset>)}
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap gap-2">
            <button className={principal}>Agregar a la mesa</button>
            <button type="button" className={secundario} onClick={cancelar}>Cancelar selección</button>
        </div>
    </form>;
}

function Editor({ cuenta, guardar, volver, avisar }) {
    const { productos } = useCajaContext();
    const [personas, setPersonas] = useState(String(cuenta.ocupacion));
    const [busqueda, setBusqueda] = useState('');
    const [producto, setProducto] = useState(null);
    const pedido = useCarrito({ onError: avisar, onLimpiarAlertas: () => avisar('') });
    const { reemplazarCarrito } = pedido;
    useLayoutEffect(() => {
        reemplazarCarrito(carritoDeMesa(cuenta.lineas));
    }, [cuenta, reemplazarCarrito]);

    function agregar(prod, opciones) {
        // Una cuenta pendiente no reserva unidades. El servidor exige existencias al cobrar.
        pedido.agregarAlCarrito({ ...prod, unidades_disponibles: null }, opciones);
        setProducto(null);
    }
    function enviar(evento) {
        evento.preventDefault();
        try {
            const { carrito } = pedido.finalizarCarrito([], { validarStock: false });
            guardar({ ...referenciaMesa(cuenta), ocupacion: personas, lineas: lineasParaGuardar(carrito) });
        } catch (error) {
            avisar(error.message);
        }
    }
    const resultados = productos.filter(p => p.esta_vigente !== false &&
        p.nombre.toLowerCase().includes(busqueda.trim().toLowerCase()));
    return <div className="grid gap-5 md:grid-cols-2">
        <div className="min-w-0">
            {producto ? <Opciones producto={producto} agregar={agregar} cancelar={() => setProducto(null)} /> : <>
                <input type="search" className={campo} aria-label="Buscar producto para la mesa"
                    placeholder="Buscar producto" value={busqueda} onChange={e => setBusqueda(e.target.value)} />
                <div className="mt-3 grid max-h-[35dvh] grid-cols-2 gap-2 overflow-y-auto md:max-h-[55dvh]">
                    {resultados.map(p => <button key={p.id} className={secundario + ' text-left wrap-anywhere'}
                        onClick={() => p.grupos_modificadores?.length ? setProducto(p) : agregar(p, [])}>
                        {p.nombre}<span className="block text-sm font-normal">{bs(p.precio)}</span>
                    </button>)}
                </div>
                {!resultados.length && <p>Sin productos disponibles para esta búsqueda.</p>}
            </>}
        </div>
        <form onSubmit={enviar} className="min-w-0 space-y-3">
            <label className="flex items-center justify-between gap-3">Personas
                <input type="number" required min="1" className={campo + ' max-w-24'} value={personas}
                    onChange={e => setPersonas(e.target.value)} />
            </label>
            {pedido.carrito.map(item => <div key={item.itemKey} className="border-t pt-2">
                <strong>{item.nombre}</strong> · {bs(item.precio)} c/u
                <p>{item.modificadores.map(op => op.nombre).join(', ')}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                    <input aria-label={'Cantidad de ' + item.nombre} inputMode="numeric" className={campo + ' max-w-24'}
                        value={item.cantidadTexto}
                        onChange={e => pedido.handleInputCantidad(item.itemKey, e.target.value)}
                        onBlur={e => pedido.finalizarEdicionCantidad(item.itemKey, e.target.value)} />
                    <button type="button" className={secundario} onClick={() => pedido.eliminarDelCarrito(item.itemKey)}>Quitar</button>
                </div>
            </div>)}
            {!pedido.carrito.length && <p>Agrega al menos un producto para abrir la cuenta.</p>}
            <p className="font-bold">Estimado {bs(pedido.subtotalBrutoCarrito)}</p>
            <p className="text-sm">Al guardar se aplican los precios vigentes. Revisa el total antes de cobrar.</p>
            <div className="flex flex-wrap gap-2">
                <button disabled={!pedido.carrito.length || Boolean(producto)} className={principal}>Guardar cuenta</button>
                <button type="button" className={secundario} onClick={volver}>Volver sin guardar</button>
            </div>
        </form>
    </div>;
}

function Cobro({ cuenta, intento, confirmar, cancelar, parte }) {
    const [datos, setDatos] = useState({
        metodoPago: 'efectivo', descuento: '', motivo: '', efectivo: '', recibido: '', referencia: ''
    });
    const total = parte ? centavosABolivianos(parte.netoCentavos) : cuenta.totalEstimado;
    const { pago, neto, error } = calcularPagoMesa(total, datos);
    function entrada(nombre, etiqueta, inputMode = 'decimal') {
        return <label>{etiqueta}<input className={campo} inputMode={inputMode} value={datos[nombre]}
            onChange={e => setDatos({ ...datos, [nombre]: e.target.value })} /></label>;
    }
    if (intento) return <div className="space-y-3">
        <p role="alert">Resultado sin confirmar. No vuelvas a recibir dinero. Recupera el mismo cobro o concilia la clave con el historial.</p>
        <p className="wrap-anywhere">{intento.pago.claveVenta}</p>
        <button className={principal} onClick={() => confirmar(intento)}>Recuperar resultado</button>
    </div>;
    return <div className="space-y-4">
        {parte && <h3 className="text-lg font-bold">Persona {parte.parte} · A cobrar {bs(total)}</h3>}
        <div className="flex flex-wrap gap-2">
            {['efectivo', 'qr', 'mixto'].map(m => <button key={m} aria-pressed={datos.metodoPago === m}
                className={datos.metodoPago === m ? principal : secundario}
                onClick={() => setDatos({ ...datos, metodoPago: m })}>
                {{ efectivo: 'Efectivo', qr: 'QR', mixto: 'Mixto' }[m]}
            </button>)}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
            {!parte && entrada('descuento', 'Descuento (Bs)')}
            {datos.descuento && entrada('motivo', 'Motivo del descuento', 'text')}
            {datos.metodoPago === 'mixto' && entrada('efectivo', 'Parte en efectivo (Bs)')}
            {datos.metodoPago !== 'qr' && entrada('recibido', 'Efectivo recibido (opcional)')}
            {datos.metodoPago !== 'efectivo' && entrada('referencia', 'Referencia QR (opcional)', 'text')}
        </div>
        {error ? <p role="alert">{error}</p> : <div aria-live="polite">
            <strong>Total {bs(neto)} · Recibo interno</strong>
            <p>Efectivo {bs(pago.montoEfectivo)} · QR {bs(pago.montoQr)} · Cambio {bs(pago.cambioEntregado)}</p>
        </div>}
        <div className="flex flex-wrap gap-2">
            <button className={principal} disabled={!pago} onClick={() => confirmar({
                ...referenciaMesa(cuenta), pago: { ...pago, claveVenta: crypto.randomUUID() }
            })}>{parte ? 'Confirmar cobro de persona ' + parte.parte : 'Confirmar cobro de mesa'}</button>
            <button className={secundario} onClick={cancelar}>Cancelar cobro</button>
        </div>
    </div>;
}

export default function Mesas() {
    const { cajaAbierta, usuarioActual, conectado, ventasEnEspera, posOcupado, turnoVigente,
        mesasAbiertas, handleMesaCobrada } = useCajaContext();
    const turno = { cajaId: cajaAbierta.id, apertura: cajaAbierta.veces_reabierta };
    const dialogo = useRef(null);
    const titulo = useRef(null);
    const ocupado = useRef(false);
    const [cargando, setCargando] = useState(false);
    const [mesas, setMesas] = useState(null);
    const [zona, elegirZona] = useState('');
    const [vista, setVista] = useState('salon');
    const [mesa, setMesa] = useState(null);
    const [intento, setIntento] = useState(null);
    const [intentoTraslado, setIntentoTraslado] = useState(null);
    const [repartoGuardado, setRepartoGuardado] = useState(null);
    const [propuesta, setPropuesta] = useState(null);
    const division = propuesta?.vista ?? repartoGuardado;
    const [parte, setParte] = useState(null);
    const [error, avisar] = useState('');
    const [mensaje, informar] = useState('');
    const cuenta = mesa?.cuenta;

    useLayoutEffect(() => () => { mesasAbiertas.current = false; }, [mesasAbiertas]);
    useLayoutEffect(() => {
        if (dialogo.current.open) {
            dialogo.current.scrollTop = 0;
            titulo.current.focus();
        }
    }, [vista, division, intento]);

    function cambiarVista(siguiente) {
        avisar('');
        informar('');
        setVista(siguiente);
    }

    async function operar(accion, datos, alConfirmar, alRechazar) {
        if (ocupado.current || !turnoVigente()) return;
        if (!conectado) return avisar('Recupera la conexión para continuar.');
        ocupado.current = true;
        setCargando(true);
        avisar('');
        let respuesta;
        try {
            respuesta = await accion(datos);
        } catch {
            // La petición puede haber llegado al servidor aunque se pierda la respuesta.
        } finally {
            ocupado.current = false;
            setCargando(false);
        }
        if (!turnoVigente() || !dialogo.current?.open) return;
        if (respuesta?.ok && respuesta.data) {
            alConfirmar(respuesta.data);
            return;
        }
        if (alRechazar) {
            alRechazar(respuesta);
            return;
        }
        if (accion === cobrarMesaAction) {
            const rechazo = respuesta?.status >= 400 && respuesta.status < 500;
            setIntento(rechazo ? null : datos);
        }
        dialogo.current.scrollTop = 0;
        avisar(respuesta?.error || 'Sin respuesta del servidor. Verifica el estado de la mesa.');
    }

    function actualizar(aviso = '', rechazo = '', traslado = null) {
        cambiarVista('salon');
        setRepartoGuardado(null);
        setPropuesta(null);
        setParte(null);
        informar(aviso);
        setMesa(null);
        setMesas(null);
        void operar(listarMesasAction, turno, filas => {
            setMesas(filas);
            const actual = traslado && filas.find(fila => fila.cuenta?.cuentaId === traslado.cuentaId);
            const destino = traslado && filas.find(fila => fila.mesaId === traslado.destinoId);
            if (actual || destino) elegirZona((actual || destino).zona.toLowerCase());
            avisar(rechazo);
        });
    }

    function abrir() {
        mesasAbiertas.current = true;
        dialogo.current.showModal();
        titulo.current.focus();
        actualizar();
    }

    function volver() {
        if (ocupado.current || intento || intentoTraslado) return;
        if (vista === 'parcial') return cambiarVista('division');
        if (vista === 'division' && !division.divisionPersistida) return cambiarVista('detalle');
        if (vista === 'cobro' || vista === 'traslado' || (vista === 'editor' && cuenta.version)) return cambiarVista('detalle');
        if (vista !== 'salon') return actualizar();
        dialogo.current.close();
        mesasAbiertas.current = false;
        setMesas(null);
    }

    function crear(datos) {
        void operar(crearMesaAction, datos, alta => {
            elegirZona(alta.zona.toLowerCase());
            actualizar('Mesa creada.');
        });
    }

    function seleccionar(fila) {
        const nueva = fila.estado === 'libre';
        setMesa(nueva ? { ...fila, cuenta: { ...turno, mesaId: fila.mesaId, cuentaId: crypto.randomUUID(),
            version: 0, ocupacion: 1, lineas: [] } } : fila);
        if (nueva) cambiarVista('editor');
        else consultarReparto(fila.cuenta, true);
    }

    function referenciaDivision(actual) {
        return { ...referenciaMesa(actual), tenantIdEsperado: usuarioActual.tenantId };
    }

    // La lista de mesas solo conoce el bruto. Verifica la versión antes de ofrecer el cobro íntegro.
    function consultarReparto(actual, mostrarDetalle = false, aviso = '') {
        cambiarVista('consulta');
        informar(aviso);
        setPropuesta(null);
        setParte(null);
        setRepartoGuardado(null);
        void operar(consultarDivisionMesaAction, referenciaDivision(actual), estado => {
            if (estado.cerrada) return actualizar(aviso);
            setRepartoGuardado(estado);
            setVista(mostrarDetalle && !estado.divisionPersistida ? 'detalle' : 'division');
        }, respuesta => {
            if (respuesta?.status === 409) return actualizar(aviso, respuesta.error);
            avisar(respuesta?.error || 'No se pudo consultar el reparto.');
        });
    }

    function previsualizar(plan) {
        void operar(consultarDivisionMesaAction, { ...referenciaDivision(cuenta), plan }, vista => {
            setPropuesta({ plan, vista });
        }, rechazoDivision);
    }

    function rechazoDivision(respuesta) {
        if (respuesta?.status === 409) return actualizar('', respuesta.error);
        dialogo.current.scrollTop = 0;
        avisar(respuesta?.error || 'Sin respuesta del servidor. Vuelve a consultar el reparto.');
    }

    function confirmarParte({ pago }) {
        // El descuento pertenece al plan. Enviar únicamente los campos del medio de pago.
        const { claveVenta, metodoPago, montoEfectivo, montoQr, montoRecibido, cambioEntregado, referenciaQr } = pago;
        const solicitud = intento ?? {
            ...referenciaDivision(cuenta), parte: parte.parte, ...(propuesta ? { plan: propuesta.plan } : {}),
            pago: { claveVenta, metodoPago, montoEfectivo, montoQr, montoRecibido, cambioEntregado, referenciaQr }
        };
        void operar(cobrarParteMesaAction, solicitud, venta => {
            setIntento(null);
            handleMesaCobrada({ ...venta, descuentoTotal: centavosABolivianos(parte.descuentoCentavos) }, cuenta.cajaId);
            const aviso = 'Persona ' + venta.parte + ' · Venta #' + venta.movimientoId +
                (venta.repetida ? ' recuperada' : ' confirmada') + ' · ' + bs(venta.montoTotal) + ' · Cambio ' + bs(venta.cambio);
            if (venta.cerrada) return actualizar(aviso + ' · Cuenta saldada');
            const actual = { ...cuenta, version: venta.version };
            setMesa({ ...mesa, cuenta: actual });
            consultarReparto(actual, false, aviso);
        }, respuesta => {
            if (respuesta?.status >= 400 && respuesta.status < 500) {
                setIntento(null);
                rechazoDivision(respuesta);
            } else {
                setIntento(solicitud);
            }
        });
    }

    function guardar(datos) {
        void operar(guardarCuentaMesaAction, datos, guardada => {
            setMesa({ ...mesa, cuenta: guardada });
            cambiarVista('detalle');
            informar('Cuenta guardada. La mesa sigue ocupada hasta confirmar la venta.');
        });
    }

    function confirmar(datos) {
        void operar(cobrarMesaAction, datos, venta => {
            setIntento(null);
            handleMesaCobrada({ ...venta, descuentoTotal: datos.pago.descuentoTotal,
                montoRecibido: datos.pago.montoRecibido }, datos.cajaId);
            actualizar('Venta #' + venta.movimientoId + (venta.repetida ? ' recuperada' : ' confirmada') +
                ' · ' + bs(venta.montoTotal) + ' · Cambio ' + bs(venta.cambio));
        });
    }

    function consultarDestinos() {
        cambiarVista('traslado');
        titulo.current.focus();
        setMesas(null);
        void operar(listarMesasAction, turno, filas => {
            const origen = filas.find(fila => fila.mesaId === mesa.mesaId && fila.cuenta?.cuentaId === cuenta.cuentaId);
            setMesas(filas);
            if (origen && origen.cuenta.version === cuenta.version) {
                setMesa(origen);
                return;
            }
            if (origen) {
                setMesa(origen);
                consultarReparto(origen.cuenta, true, 'La cuenta cambió. Revisa la versión actual.');
                return;
            }
            setMesa(null);
            cambiarVista('salon');
            avisar('La cuenta cambió de mesa o ya se cerró. Revisa el plano.');
        });
    }

    function confirmarTraslado(datos) {
        const solicitud = intentoTraslado ?? {
            ...referenciaMesa(cuenta), ...datos, tenantIdEsperado: usuarioActual.tenantId,
            versionDestino: 0, claveTraslado: crypto.randomUUID()
        };
        void operar(trasladarMesaAction, solicitud, traslado => {
            setIntentoTraslado(null);
            const aviso = traslado.repetida ? 'Traslado recuperado' : 'Traslado confirmado';
            actualizar(aviso + ' · ' + bs(traslado.totalEstimado), '', traslado);
        }, respuesta => {
            if (respuesta?.status >= 400 && respuesta.status < 500) {
                setIntentoTraslado(null);
                actualizar('', respuesta.error);
                return;
            }
            setIntentoTraslado(solicitud);
            setMesas(null);
            void operar(listarMesasAction, turno, setMesas);
        });
    }

    return <div className="col-span-full flex flex-wrap items-center gap-3">
        <button className={principal} onClick={abrir} disabled={posOcupado || ventasEnEspera.ocupado || !conectado}>
            Mesas
        </button>
        <span className="text-sm">{conectado ? 'Cuentas compartidas del negocio' : 'Las mesas requieren conexión'}</span>
        <dialog ref={dialogo} aria-labelledby="titulo-mesas" onCancel={e => { e.preventDefault(); volver(); }}
            className="m-auto max-h-[92dvh] w-[min(54rem,94vw)] max-w-full rounded-2xl bg-white text-slate-900 shadow-xl backdrop:bg-slate-950/55">
            <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b bg-white p-4">
                <h2 id="titulo-mesas" tabIndex={-1} ref={titulo} className="text-xl font-bold wrap-anywhere">
                    {vista === 'traslado' && 'Trasladar · '}{mesa ? mesa.zona + ' · Mesa ' + mesa.numero : 'Mesas por zona'}
                </h2>
                <button className={secundario} disabled={cargando || Boolean(intento || intentoTraslado)} onClick={volver}>
                    {{ salon: 'Volver al mostrador', editor: 'Cancelar edición', detalle: 'Ver mesas',
                        consulta: 'Ver mesas', division: division?.divisionPersistida ? 'Ver mesas' : 'Volver a la cuenta',
                        parcial: 'Volver al reparto',
                        cobro: 'Volver a la cuenta', traslado: 'Volver a la cuenta' }[vista]}
                </button>
            </header>
            <div className="space-y-4 p-4 sm:p-6 wrap-anywhere">
                {mensaje && <p role="status" className="rounded-xl bg-teal-50 p-3 text-teal-900">{mensaje}</p>}
                {!conectado && <p role="alert">Sin conexión. Espera a reconectar para operar mesas.</p>}
                {cargando && <p role="status">{vista === 'salon' ? 'Cargando mesas…' : 'Procesando cuenta…'}</p>}
                {error && <div role="alert" className="rounded-xl bg-red-50 p-3 text-red-900">
                    {error}
                    {vista !== 'salon' && vista !== 'traslado' && vista !== 'consulta' && !intento && <button className={secundario + ' ml-2'}
                        onClick={() => actualizar()}>Recargar mesas sin guardar</button>}
                </div>}
                <fieldset disabled={cargando || !conectado} className="min-w-0 space-y-4">
                    {vista === 'salon' && <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-sm">Cuentas en línea · Las ventas en espera quedan en este dispositivo.</p>
                            <button className={secundario} onClick={() => actualizar()}>{error && !mesas ? 'Reintentar' : 'Actualizar mesas'}</button>
                        </div>
                        {mesas && <Salon mesas={mesas} zona={zona} elegirZona={elegirZona} seleccionar={seleccionar}
                            crear={usuarioActual.rol === 'user' ? null : crear} />}
                    </>}
                    {cuenta && !intentoTraslado && <p>Turno #{cuenta.cajaId} · {cuenta.version ? 'Versión ' + cuenta.version : 'Nueva cuenta'}</p>}
                    {vista === 'editor' && <Editor cuenta={cuenta} guardar={guardar} volver={volver} avisar={avisar} />}
                    {vista === 'consulta' && !cargando && <button className={secundario}
                        onClick={() => consultarReparto(cuenta, false, mensaje)}>Reintentar consulta de reparto</button>}
                    {vista === 'division' && <Division estado={division} ocupacion={cuenta.ocupacion}
                        plan={propuesta?.plan} previsualizar={previsualizar} principal={principal} secundario={secundario}
                        editar={() => setPropuesta({ plan: propuesta.plan })}
                        elegir={p => { setParte(p); cambiarVista('parcial'); }} />}
                    {vista === 'parcial' && <Cobro cuenta={cuenta} parte={parte} intento={intento}
                        confirmar={confirmarParte} cancelar={volver} />}
                    {(vista === 'detalle' || vista === 'cobro' || (vista === 'traslado' && !intentoTraslado)) && <>
                        <p>Ocupada · {cuenta.ocupacion} pers. · Titular #{cuenta.titularId}</p>
                        <ul className="divide-y">
                            {cuenta.lineas.map((l, i) => <li key={i} className="flex justify-between gap-3 py-2">
                                <span>{l.cantidad} × {l.nombre} {l.opciones.map(op => op.nombre).join(', ')}</span>
                                <span className="shrink-0">{bs(l.subtotal)}</span>
                            </li>)}
                        </ul>
                        <p className="text-lg font-bold">Total estimado {bs(cuenta.totalEstimado)}</p>
                        {vista === 'detalle' ? <div className="flex flex-wrap gap-2">
                            <button className={secundario} onClick={() => cambiarVista('editor')}>Editar cuenta</button>
                            <button className={secundario} onClick={consultarDestinos}>Trasladar mesa</button>
                            <button className={secundario} onClick={() => consultarReparto(cuenta)}>Dividir cuenta</button>
                            <button className={principal} onClick={() => cambiarVista('cobro')}>Cobrar mesa</button>
                        </div> : vista === 'cobro' && <Cobro cuenta={cuenta} intento={intento} confirmar={confirmar} cancelar={volver} />}
                    </>}
                    {vista === 'traslado' && <Traslados origen={mesa} mesas={mesas} intento={intentoTraslado}
                        confirmar={confirmarTraslado} recargar={consultarDestinos} volver={volver}
                        principal={principal} secundario={secundario} />}
                </fieldset>
            </div>
        </dialog>
    </div>;
}
