'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
    consultarCobrosPlataformaAction, registrarCobroPlataformaAction, resumenCobrosPlataformaAction
} from '@/server/actions/cobros-plataforma.actions';
import {
    iniciarSesionPlataforma, prepararIngresoPlataforma, verificarFactorPlataforma
} from '@/server/actions/identidad-plataforma.actions';
import { boton, campo, ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';

const monedas = ['BOB', 'USD'];
const tipos = { compromiso: 'Compromiso', pago: 'Abono confirmado', reversion: 'Rectificación' };
const motivos = {
    acuerdo: 'Acuerdo con el negocio', recepcion_confirmada: 'Recepción confirmada',
    duplicado: 'Pago duplicado', importe_erroneo: 'Importe erróneo',
    fecha_erronea: 'Fecha errónea', imputacion_erronea: 'Imputación errónea'
};
const necesitaIngreso = res => res.status === 401 || res.status === 403 && res.motivo !== 'permiso_cobros';
const calendario = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/La_Paz' });
const entero = new Intl.NumberFormat('es-BO');

function importe(valor, moneda) {
    const menor = BigInt(valor);
    const absoluto = menor < 0n ? -menor : menor;
    return (menor < 0n ? '−' : '') + entero.format(absoluto / 100n) + ',' +
        String(absoluto % 100n).padStart(2, '0') + ' ' + moneda;
}

function leerImporte(texto) {
    const [unidades, decimales = ''] = texto.split(/[.,]/);
    const menor = BigInt(unidades) * 100n + BigInt(decimales.padEnd(2, '0'));
    return menor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(menor) : 0;
}

function rutaFicha(id, periodo, operacionId) {
    const parametros = new URLSearchParams({ vista: 'cobros-negocio', id });
    if (periodo) parametros.set('periodo', periodo);
    return '?' + parametros + (operacionId ? '#mov-' + operacionId : '');
}

function useCobros({ csrf, bloquear, actividad }, periodo, id, moneda) {
    const [resultado, mostrar] = useState(null);
    const [revision, avanzar] = useState(0);
    useEffect(() => {
        let vigente = true;
        const envio = setTimeout(async () => {
            const res = moneda === undefined ?
                await ejecutar(consultarCobrosPlataformaAction, { csrf, tenantId: id, periodo, gestion: true }) :
                await ejecutar(resumenCobrosPlataformaAction, { csrf, mes: periodo, tenantId: id, moneda, desglose: true });
            if (!vigente) return;
            if (necesitaIngreso(res)) return bloquear(true);
            if (res.ok) actividad.current = Date.now();
            mostrar(res);
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [csrf, bloquear, actividad, periodo, id, moneda, revision]);

    function actualizar() {
        mostrar(null);
        avanzar(n => n + 1);
    }
    return [resultado, actualizar];
}

function EstadoConsulta({ resultado, actualizar }) {
    return resultado ? <div className={tarjeta}>
        <p role="alert">{resultado.error || 'No se pudo consultar el registro de cobros.'}</p>
        <button className={enlace} onClick={actualizar}>Reintentar consulta</button>
    </div> : <p role="status">Cargando cobros…</p>;
}

function Periodo({ periodo }) {
    return <label>Periodo<input className={campo} name="periodo" type="month" required
        min="1000-01" max="9999-12" defaultValue={periodo} /></label>;
}

function ListaResumen({ titulo, filas, negocios, id }) {
    return <section id={id} tabIndex={-1} className="scroll-mt-4 space-y-2">
        <h4 className="font-semibold">{titulo}</h4>
        {!filas.length ? <p className="text-sm">Sin movimientos.</p> :
            <ul className="divide-y divide-slate-200">
                {filas.map(m => <li key={m.operacionId} className="grid items-center gap-x-3 py-2 sm:grid-cols-2">
                    <a className={enlace} href={rutaFicha(m.tenantId, m.periodo, m.operacionId)}>
                        {m.referencia} · {negocios.get(m.tenantId)?.slug}
                    </a>
                    <span className="text-sm">{tipos[m.tipo]} · {m.fechaEfectiva} · {
                        importe(m.tipo === 'reversion' ? -BigInt(m.importeMenor) : m.importeMenor, m.moneda)}</span>
                </li>)}
            </ul>}
    </section>;
}

function Total({ titulo, valor, base, href }) {
    return <div className="rounded-lg bg-slate-50 p-3">
        <dt className="text-sm">{titulo}</dt>
        <dd className="text-xl font-bold tabular-nums">{valor}</dd>
        <dd className="text-sm">{base}</dd>
        {href && <dd><a className={enlace} href={href}>Ver {titulo.toLowerCase()}</a></dd>}
    </div>;
}

function ResumenMoneda({ moneda, datos, negocios }) {
    const filas = datos.movimientos.filter(m => m.moneda === moneda);
    const pactos = filas.filter(m => m.tipo === 'compromiso');
    const recibidos = filas.filter(m => m.tipo !== 'compromiso' && m.fechaEfectiva.startsWith(datos.mes + '-'));
    const total = datos.porMoneda.find(fila => fila.moneda === moneda);
    const saldos = datos.saldos.filter(saldo => saldo.moneda === moneda);
    const pendiente = saldos.reduce((suma, saldo) => suma + BigInt(saldo.saldoMenor), 0n);
    const pactosId = moneda + '-pactos';
    const recibidosId = moneda + '-recibidos';
    const saldosId = moneda + '-saldos';
    return <section className={tarjeta + ' space-y-4'} aria-label={'Totales en ' + moneda}>
        <h3 className="text-xl font-bold">{moneda}</h3>
        <dl className="grid gap-3 sm:grid-cols-3">
            <Total titulo="Importe pactado" valor={pactos.length ? importe(total.esperadoMenor, moneda) : 'Pendiente de definir'}
                base="Compromisos del periodo elegido." href={'#' + pactosId} />
            <Total titulo="Recibido neto" valor={importe(total?.recibidoNetoMenor ?? 0, moneda)}
                base="Abonos menos rectificaciones por fecha efectiva en el mes, de cualquier periodo." href={'#' + recibidosId} />
            <Total titulo="Saldo actual" valor={saldos.length ? importe(pendiente, moneda) : 'Pendiente de definir'}
                base="Compromisos del periodo menos abonos netos aplicados a ellos hasta hoy." href={'#' + saldosId} />
        </dl>
        <ListaResumen id={pactosId} titulo="Compromisos del periodo" filas={pactos} negocios={negocios} />
        <ListaResumen id={recibidosId} titulo="Movimientos por fecha efectiva en el mes" filas={recibidos} negocios={negocios} />
        <section id={saldosId} tabIndex={-1} className="space-y-2">
            <h4 className="font-semibold">Saldos por negocio</h4>
            {!saldos.length && <p className="text-sm">Sin compromisos en esta moneda.</p>}
            <ul className="divide-y divide-slate-200">
                {saldos.map(saldo => <li key={saldo.tenantId} className="py-2 text-sm">
                    <a className={enlace} href={rutaFicha(saldo.tenantId, datos.mes)}>
                        Movimientos de {negocios.get(saldo.tenantId)?.slug}
                    </a>
                    <p>Pactado {importe(saldo.esperadoMenor, moneda)} · Abonado neto {importe(saldo.abonadoNetoMenor, moneda)} · Saldo {importe(saldo.saldoMenor, moneda)}</p>
                </li>)}
            </ul>
        </section>
    </section>;
}

export function ResumenCobros(sesion) {
    const filtros = useSearchParams();
    const periodo = filtros.get('periodo') || calendario.format(Date.now()).slice(0, 7);
    const id = filtros.get('id') || null;
    const moneda = filtros.get('moneda') || null;
    const [resultado, actualizar] = useCobros(sesion, periodo, id, moneda);
    const datos = resultado?.data;
    const negocios = new Map(datos?.negocios.map(n => [n.tenantId, n]));
    return <div className="space-y-5">
        <p>El mes y las fechas efectivas se interpretan en La Paz. Los importes se concilian por moneda.</p>
        <form method="get" className={tarjeta + ' grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4'}>
            <input type="hidden" name="vista" value="cobros" />
            <Periodo periodo={periodo} />
            <label>Moneda<select className={campo} name="moneda" defaultValue={moneda || ''}>
                <option value="">Todas</option>
                {monedas.map(m => <option key={m}>{m}</option>)}
            </select></label>
            <label>Negocio<select key={Boolean(datos)} className={campo} name="id" defaultValue={id || ''} disabled={!datos}>
                <option value="">Todos los negocios</option>
                {datos?.negocios.map(n => <option key={n.tenantId} value={n.tenantId}>{n.nombre} · {n.slug}</option>)}
            </select></label>
            <div className="flex flex-wrap gap-3"><button className={boton} disabled={!resultado}>Filtrar cobros</button>
                <a className={enlace} href="?vista=cobros">Limpiar</a></div>
        </form>
        {datos ? (moneda ? [moneda] : monedas).map(m => <ResumenMoneda key={m} moneda={m} datos={datos} negocios={negocios} />) :
            <EstadoConsulta resultado={resultado} actualizar={actualizar} />}
    </div>;
}

function VerificarAcceso({ renovarSesion }) {
    const [reto, setReto] = useState('');
    const [ocupado, ocupar] = useState(false);
    const [error, informar] = useState('');

    async function verificar(event) {
        event.preventDefault();
        if (ocupado) return;
        const form = event.currentTarget;
        const datos = Object.fromEntries(new FormData(form));
        form.reset();
        ocupar(true);
        informar('');
        let resultado;
        if (reto) resultado = await ejecutar(verificarFactorPlataforma, { ...datos, csrf: reto });
        else {
            const intento = await ejecutar(prepararIngresoPlataforma);
            resultado = intento.ok ? await ejecutar(iniciarSesionPlataforma, { ...datos, csrf: intento.data.csrf }) : intento;
        }
        ocupar(false);
        if (!resultado.ok) {
            informar(resultado.status === 429 ? 'Demasiados intentos. Espera 15 minutos.' :
                'No se verificó el acceso. Revisa las credenciales o vuelve a iniciar la verificación.');
        } else if (reto) renovarSesion(resultado.data.csrf);
        else setReto(resultado.data.csrf);
    }

    return <form key={reto} method="post" onSubmit={verificar} className="space-y-3">
        <fieldset disabled={ocupado} className="grid gap-3 sm:grid-cols-2">
            {reto ? <label>Código del autenticador<input className={campo} name="codigo" pattern="[0-9]{6}" maxLength={6}
                autoComplete="one-time-code" inputMode="numeric" required /></label> : <>
                <label>Usuario<input className={campo} name="usuario" autoComplete="username" required /></label>
                <label>Contraseña<input className={campo} name="password" type="password" autoComplete="current-password" required /></label>
            </>}
        </fieldset>
        {error && <p role="alert" className="text-red-800">{error}</p>}
        <button className={boton} disabled={ocupado}>{reto ? 'Verificar código' : 'Verificar credenciales'}</button>
        {reto && <button type="button" className={enlace + ' ml-3'} disabled={ocupado} onClick={() => {
            setReto('');
            informar('');
        }}>Volver a las credenciales</button>}
    </form>;
}

function Editor({ ficha, operacion, revisar, cancelar, oculto }) {
    const { tipo, origen } = operacion;
    const esReversion = tipo === 'reversion';
    const minimo = origen?.fechaEfectiva || '1000-01-01';
    const [error, informar] = useState('');
    const titulo = useRef(null);
    useEffect(() => { if (!oculto) titulo.current?.focus(); }, [oculto]);
    return <form method="post" hidden={oculto} className={tarjeta + ' space-y-3'} onSubmit={event => {
        event.preventDefault();
        const campos = new FormData(event.currentTarget);
        const importeMenor = esReversion ? origen.importeMenor : leerImporte(campos.get('importe'));
        if (!importeMenor || tipo === 'pago' && BigInt(importeMenor) > BigInt(ficha.saldo.saldoMenor)) {
            informar(tipo === 'pago' ? 'Indica un abono positivo que no supere el saldo.' : 'Indica un importe positivo dentro del límite.');
            return;
        }
        revisar({
            tenantId: ficha.tenantId, periodo: ficha.periodo, tipo, operacionId: crypto.randomUUID(),
            moneda: origen?.moneda || campos.get('moneda'), importeMenor,
            fechaEfectiva: campos.get('fecha'), referencia: campos.get('referencia'),
            motivo: esReversion ? campos.get('motivo') : tipo === 'pago' ? 'recepcion_confirmada' : 'acuerdo',
            ...(origen && { origenId: origen.operacionId })
        });
    }}>
        <h3 ref={titulo} tabIndex={-1} className="text-lg font-bold">{tipos[tipo]}</h3>
        {origen && <p>Movimiento de origen · {origen.referencia} · {importe(origen.importeMenor, origen.moneda)}</p>}
        {tipo === 'pago' && <p>Saldo disponible · {importe(ficha.saldo.saldoMenor, origen.moneda)}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
            {!origen && <label>Moneda<select className={campo} name="moneda" required>
                {monedas.map(m => <option key={m}>{m}</option>)}
            </select></label>}
            {!esReversion && <label>Importe<input name="importe" className={campo} inputMode="decimal" required
                pattern="[0-9]{1,14}([.,][0-9]{1,2})?" placeholder="100,00" /></label>}
            <label>Fecha efectiva<input name="fecha" className={campo} type="date" required min={minimo} max={ficha.hoy} defaultValue={ficha.hoy} /></label>
            <label>Referencia interna<input name="referencia" className={campo} required pattern="[A-Z]{2,6}-[0-9]{1,8}"
                autoComplete="off" maxLength={15} placeholder="REC-123" /></label>
            {esReversion && <label>Motivo<select name="motivo" className={campo} defaultValue="" required>
                <option value="" disabled>Selecciona el motivo</option>
                {Object.entries(motivos).slice(2).map(([valor, texto]) => <option key={valor} value={valor}>{texto}</option>)}
            </select></label>}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="flex gap-3"><button className={boton}>Revisar movimiento</button>
            <button type="button" className={enlace} onClick={cancelar}>Cancelar</button></div>
    </form>;
}

export function FichaCobros({ negocio, renovarSesion, ...sesion }) {
    const periodo = useSearchParams().get('periodo') || calendario.format(Date.now()).slice(0, 7);
    const [resultado, actualizar] = useCobros(sesion, periodo, negocio.tenantId);
    const [operacion, editar] = useState(null);
    const [previa, revisar] = useState(null);
    const [ocupado, ocupar] = useState(false);
    const [incierta, reintentar] = useState(false);
    const [verificar, pedirVerificacion] = useState(false);
    const [error, informar] = useState('');
    const [aviso, anunciar] = useState('');
    const enviando = useRef(false);
    const titulo = useRef(null);
    const ficha = resultado?.data;

    useEffect(() => { if (previa) titulo.current?.focus(); }, [previa, verificar]);
    useEffect(() => {
        if (ficha && !operacion) document.getElementById(location.hash.slice(1))?.focus();
    }, [ficha, operacion]);

    async function confirmar() {
        if (enviando.current) return;
        enviando.current = true;
        ocupar(true);
        informar('');
        const res = await ejecutar(registrarCobroPlataformaAction, { csrf: sesion.csrf, ...previa });
        enviando.current = false;
        ocupar(false);
        if (necesitaIngreso(res)) return sesion.bloquear(true);
        if (res.ok) {
            sesion.actividad.current = Date.now();
            anunciar('Movimiento registrado · ' + res.data.referencia);
            editar(null);
            revisar(null);
            reintentar(false);
            actualizar();
        } else if (res.status === 428) {
            pedirVerificacion(true);
        } else if (res.status >= 500) {
            reintentar(true);
            informar('No se recibió confirmación. Reintenta el mismo movimiento con su referencia original.');
        } else {
            anunciar(res.error + ' Revisa el historial actualizado.');
            editar(null);
            revisar(null);
            reintentar(false);
            actualizar();
        }
    }

    const editando = Boolean(operacion);
    const pacto = ficha?.historial.find(m => m.tipo === 'compromiso');
    const porId = new Map(ficha?.historial.map(m => [m.operacionId, m]));
    const reversiones = new Map(ficha?.historial.filter(m => m.tipo === 'reversion').map(m => [m.origenId, m.operacionId]));
    return <div className="space-y-4">
        <div className="flex flex-wrap gap-x-5">
            <a className={enlace} href={'?vista=ficha&id=' + negocio.tenantId}>Volver a la ficha</a>
            <a className={enlace} href={'?vista=suscripciones&id=' + negocio.tenantId}>Suscripciones y renovaciones</a>
            <a className={enlace} href={'?vista=auditoria&id=' + negocio.tenantId}>Ver auditoría del negocio</a>
        </div>
        <h2 className="text-2xl font-bold">{negocio.nombre} · {negocio.slug}</h2>
        <form method="get" className="flex flex-wrap items-end gap-3">
            <input type="hidden" name="vista" value="cobros-negocio" />
            <input type="hidden" name="id" value={negocio.tenantId} />
            <fieldset disabled={editando} className="flex flex-wrap items-end gap-3">
                <Periodo periodo={periodo} /><button className={boton}>Consultar periodo</button>
            </fieldset>
        </form>
        {aviso && <p role="status">{aviso}</p>}
        {!ficha ? <EstadoConsulta resultado={resultado} actualizar={actualizar} /> : <>
            <section className={tarjeta + ' space-y-3'}>
                <h3 className="text-lg font-bold">Conciliación de {periodo}</h3>
                <dl className="grid gap-3 sm:grid-cols-3">
                    <Total titulo="Importe pactado" valor={pacto ? importe(ficha.saldo.esperadoMenor, pacto.moneda) : 'Pendiente de definir'}
                        base="Acuerdo del periodo." href="#historial-cobros" />
                    <Total titulo="Abonado neto" valor={pacto ? importe(ficha.saldo.abonadoNetoMenor, pacto.moneda) : '0 · Sin abonos'}
                        base="Abonos menos rectificaciones del periodo, de cualquier fecha efectiva." href="#historial-cobros" />
                    <Total titulo="Saldo actual" valor={pacto ? importe(ficha.saldo.saldoMenor, pacto.moneda) : 'Pendiente de definir'}
                        base="Importe pactado menos abonado neto." href="#historial-cobros" />
                </dl>
                {ficha.puedeGestionar && !pacto && (ficha.tieneSuscripcion ?
                    <button className={boton} disabled={editando} onClick={() => editar({ tipo: 'compromiso' })}>Registrar compromiso</button> :
                    <p>Se requiere una suscripción registrada para pactar un importe.</p>)}
                {ficha.puedeGestionar && pacto && BigInt(ficha.saldo.saldoMenor) > 0n &&
                    <button className={boton} disabled={editando} onClick={() => editar({ tipo: 'pago', origen: pacto })}>Registrar abono</button>}
            </section>
            {operacion && <Editor ficha={ficha} operacion={operacion} revisar={revisar}
                cancelar={() => editar(null)} oculto={!!previa} />}
        </>}
        {previa && <section className={tarjeta + ' space-y-3'}>
            <h3 ref={titulo} tabIndex={-1} className="text-lg font-bold">{verificar ? 'Verificación de acceso' : 'Confirmar movimiento'}</h3>
            <p>{tipos[previa.tipo]} · {negocio.slug} · {previa.periodo} · {
                importe(previa.tipo === 'reversion' ? -previa.importeMenor : previa.importeMenor, previa.moneda)}</p>
            <p>Fecha efectiva {previa.fechaEfectiva} · Referencia {previa.referencia} · {motivos[previa.motivo]}</p>
            {operacion.origen && <p>Movimiento de origen · {operacion.origen.referencia}</p>}
            {previa.tipo === 'reversion' && <p>La rectificación conserva el abono original y mantiene el vencimiento vigente.</p>}
            {error && <p role="alert" className="text-red-800">{error}</p>}
            {verificar ? <>
                <p>Confirma tu identidad con contraseña y autenticador para continuar con el mismo movimiento.</p>
                <VerificarAcceso renovarSesion={csrf => {
                    renovarSesion(csrf);
                    pedirVerificacion(false);
                }} />
            </> : <button className={boton} disabled={ocupado} onClick={confirmar}>
                {ocupado ? 'Registrando…' : incierta ? 'Reintentar el mismo movimiento' : 'Confirmar registro'}
            </button>}
            {!incierta && <button className={enlace + ' ml-3'} disabled={ocupado} onClick={() => {
                revisar(null);
                pedirVerificacion(false);
            }}>Volver a editar</button>}
        </section>}
        {ficha && <section id="historial-cobros" className={tarjeta} tabIndex={-1}>
            <h3 className="text-lg font-bold">Historial de movimientos</h3>
            {!ficha.historial.length && <p>Sin movimientos en este periodo.</p>}
            <ol aria-label="Movimientos del periodo" className="divide-y divide-slate-200">
                {ficha.historial.map(m => <li key={m.operacionId} id={'mov-' + m.operacionId} tabIndex={-1}
                    className="scroll-mt-4 space-y-1 rounded-lg px-2 py-3 focus:bg-teal-50 target:bg-teal-50">
                    <p className="font-semibold">{m.referencia} · {tipos[m.tipo]} · {
                        importe(m.tipo === 'reversion' ? -m.importeMenor : m.importeMenor, m.moneda)}</p>
                    <p className="text-sm">Fecha efectiva {m.fechaEfectiva} · {motivos[m.motivo]}</p>
                    <p className="text-sm">Registrado {fecha(m.registradoEn)} en La Paz</p>
                    {m.origenId && <a className={enlace} href={'#mov-' + m.origenId}>Origen · {porId.get(m.origenId)?.referencia}</a>}
                    {reversiones.has(m.operacionId) && <a className={enlace} href={'#mov-' + reversiones.get(m.operacionId)}>Rectificado</a>}
                    {ficha.puedeGestionar && m.tipo === 'pago' && !reversiones.has(m.operacionId) &&
                        <button className={enlace} disabled={editando} onClick={() => editar({ tipo: 'reversion', origen: m })}>
                            Rectificar {m.referencia}
                        </button>}
                </li>)}
            </ol>
        </section>}
    </div>;
}
