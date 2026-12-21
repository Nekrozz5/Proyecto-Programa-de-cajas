'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Building2, LayoutDashboard, LifeBuoy, LogOut, Receipt, ScrollText, ShieldCheck } from 'lucide-react';
import { cerrarSesionPlataforma } from '@/server/actions/identidad-plataforma.actions';
import { listarNegociosPlataforma, listarAuditoriaPlataforma, obtenerNegocioPlataforma } from '@/server/actions/plataforma.actions';
import { avisarCierre, boton, campo, ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';
import Acceso from './Acceso';
import Alta from './Alta';
import Seguridad from './Seguridad';
import Auditoria, { FiltrosAuditoria } from './Auditoria';
import Planes from './Planes';
import Cupos from './Cupos';
import Suscripciones, { ResumenComercial } from './Suscripciones';
import { VistaPrueba, ResumenPruebas } from './Prueba';
import { FichaCobros, ResumenCobros } from './Cobros';
import Soporte from './Soporte';

const secciones = {
    resumen: ['Resumen', LayoutDashboard],
    negocios: ['Negocios', Building2],
    soporte: ['Soporte técnico', LifeBuoy],
    auditoria: ['Auditoría', ScrollText],
    seguridad: ['Seguridad', ShieldCheck]
};
const estados = { activo: 'Activos', suspendido: 'Suspendidos', migrando: 'Migrando', error: 'Con error', archivado: 'Archivados' };
const preparacion = {
    completada: 'Completada', sin_registro: 'Sin registro', en_curso: 'En curso',
    error_configuracion: 'Error de configuración', fallida: 'Fallida'
};

function Totales({ datos }) {
    return (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {Object.entries({ total: 'Total', ...estados }).map(([clave, label]) => (
                <div key={clave} className={'rounded-xl border border-slate-200 p-4 ' + (clave === 'total' ? 'bg-teal-800 text-white' : 'bg-white')}>
                    <dt className="text-sm font-medium">{label}</dt>
                    <dd className="mt-1 text-3xl font-bold tabular-nums">{clave === 'total' ? datos.total : datos.totales[clave]}</dd>
                </div>
            ))}
        </dl>
    );
}

function Ficha({ negocio, suscripciones, pruebas, cupos, altas }) {
    const copia = negocio.ultimaCopia;
    return (
        <section className={tarjeta + ' space-y-5'}>
            <h2 className="text-2xl font-bold">{negocio.nombre}</h2>
            <dl className="grid gap-5 sm:grid-cols-2">
                {[
                    ['Identificador', negocio.tenantId], ['Subdominio', negocio.slug], ['Estado', negocio.estado],
                    ['Versión registrada', negocio.version], ['Preparación', preparacion[negocio.preparacion]],
                    ['Última copia registrada', copia.fecha ? fecha(copia.fecha) + ' (La Paz)' : 'Sin registro']
                ].map(([label, valor]) => (
                    <div key={label}><dt className="text-sm text-slate-600">{label}</dt><dd className="font-medium">{valor}</dd></div>
                ))}
            </dl>
            <p>Sin evidencia de restauración de la copia.</p>
            <div className="flex flex-wrap gap-x-5">
                {altas && <a className={enlace} href={'?vista=alta&id=' + negocio.tenantId}>Consultar alta <ArrowRight size={18} aria-hidden /></a>}
                <a className={enlace} href={'?vista=planes&id=' + negocio.tenantId}>Gestionar planes <ArrowRight size={18} aria-hidden /></a>
                {cupos && <a className={enlace} href={'?vista=cupos&id=' + negocio.tenantId}>Consultar cupos <ArrowRight size={18} aria-hidden /></a>}
                {suscripciones && <a className={enlace} href={'?vista=suscripciones&id=' + negocio.tenantId}>Suscripciones y vencimientos <ArrowRight size={18} aria-hidden /></a>}
                {suscripciones && <a className={enlace} href={'?vista=cobros-negocio&id=' + negocio.tenantId}>Cobros manuales <ArrowRight size={18} aria-hidden /></a>}
                {pruebas && <a className={enlace} href={'?vista=prueba&id=' + negocio.tenantId}>Periodos de prueba gratuitos <ArrowRight size={18} aria-hidden /></a>}
                <a className={enlace} href={'?vista=auditoria&id=' + negocio.tenantId}>Ver auditoría del negocio <ArrowRight size={18} aria-hidden /></a>
            </div>
        </section>
    );
}

function Directorio({ datos, resumen, children }) {
    return <>
        {resumen && <h2 className="text-lg font-bold">Estado técnico de los negocios</h2>}
        <Totales datos={datos} />
        {children}
        <section className={tarjeta}>
            {resumen && <h2 className="mb-2 text-lg font-bold">Directorio por subdominio</h2>}
            {!datos.negocios.length && <p role="status">Sin negocios para estos filtros.</p>}
            <ul className="divide-y divide-slate-200">
                {datos.negocios.map(negocio => (
                    <li key={negocio.tenantId} className="grid items-center gap-2 py-3 sm:grid-cols-[2fr_1fr_auto]">
                        <div><strong>{negocio.nombre}</strong><p className="text-sm text-slate-600">{negocio.slug}</p></div>
                        <span className="w-fit rounded-full bg-slate-100 px-3 py-1 text-sm font-semibold">{negocio.estado}</span>
                        <a className={enlace} href={'?vista=ficha&id=' + negocio.tenantId} aria-label={'Ver ficha de ' + negocio.slug}>
                            Ver ficha <ArrowRight size={16} aria-hidden />
                        </a>
                    </li>
                ))}
            </ul>
            {resumen && <a href="?vista=negocios" className={enlace}>Consultar todos los negocios</a>}
        </section>
    </>;
}

function Consulta({ vista, id, csrf, bloquear, actividad, renovarSesion, suscripciones, pruebas, cupos, altas }) {
    const auditoria = vista === 'auditoria';
    const planes = vista === 'planes';
    const comercial = vista === 'suscripciones';
    const prueba = vista === 'prueba';
    const ficha = vista === 'ficha' || planes || comercial || prueba || vista === 'cupos' || vista === 'cobros-negocio';
    const listado = auditoria || vista === 'negocios';
    const [consulta, setConsulta] = useState({
        filtros: auditoria && id ? { destino: id } : {}, cursores: []
    });
    const [resultado, setResultado] = useState(null);
    const inicio = useRef(null);
    const { filtros, cursores } = consulta;

    useEffect(() => {
        let vigente = true;
        const accion = ficha ? obtenerNegocioPlataforma : auditoria ? listarAuditoriaPlataforma : listarNegociosPlataforma;
        const parametros = ficha ? { tenantId: id } : { ...filtros, limite: listado ? 10 : 5, cursor: cursores.at(-1) ?? null };
        // Cancelar el envío si React desmonta la vista antes de la consulta.
        const envio = setTimeout(async () => {
            const res = await ejecutar(accion, { ...parametros, csrf });
            if (!vigente) return;
            if (res.status === 401 || res.status === 403) bloquear(true);
            else {
                if (res.ok) actividad.current = Date.now();
                setResultado(res);
            }
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [csrf, filtros, cursores, auditoria, ficha, id, listado, bloquear, actividad]);

    function buscar(nuevos, paginas = []) {
        setResultado(null);
        setConsulta({ filtros: nuevos, cursores: paginas });
        inicio.current.focus();
    }

    const datos = resultado?.data;
    return (
        <div className="space-y-5">
            {listado && <form method="post" className={tarjeta} onSubmit={event => {
                event.preventDefault();
                buscar(Object.fromEntries([...new FormData(event.currentTarget)].filter(([, valor]) => valor)));
            }}>
                {auditoria && <p className="mb-3 text-sm">Fechas inclusivas y horas de La Paz.</p>}
                <div className="grid items-end gap-3 text-sm font-medium sm:grid-cols-2 lg:flex lg:[&>label]:flex-1">
                    {auditoria ? <FiltrosAuditoria destino={id} /> : <>
                        <label>Buscar negocio<input className={campo} name="busqueda" maxLength={100} placeholder="Nombre, subdominio o UUID" /></label>
                        <label>Estado<select name="estado" className={campo}><option value="">Todos</option>
                            {Object.entries(estados).map(([clave, label]) => <option key={clave} value={clave}>{label}</option>)}
                        </select></label>
                    </>}
                    <button className={boton}>Filtrar</button>
                    <a href={'?vista=' + vista} className={enlace}>Limpiar</a>
                </div>
            </form>}
            <div ref={inicio} tabIndex={-1} className="outline-none" role="status">
                {!resultado ? 'Cargando…' : datos && listado ? 'Página ' + (cursores.length + 1) : ''}
            </div>
            {resultado && !resultado.ok && <div className={tarjeta}>
                <p role="alert">{resultado.error || 'No se pudo completar la consulta.'}</p>
                <button className={enlace} onClick={() => buscar(filtros, [...cursores])}>Reintentar</button>
            </div>}
            {datos && (planes ? <Planes negocio={datos} csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                prueba ? <VistaPrueba key={id} negocio={datos} csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                comercial ? <Suscripciones key={id} negocio={datos} csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                vista === 'cobros-negocio' ? <FichaCobros key={id} negocio={datos} csrf={csrf} bloquear={bloquear}
                    actividad={actividad} renovarSesion={renovarSesion} /> :
                vista === 'cupos' ? <Cupos key={id} negocio={datos} csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                ficha ? <Ficha negocio={datos} suscripciones={suscripciones} pruebas={pruebas} cupos={cupos} altas={altas} /> : auditoria ?
                <div className={tarjeta}><Auditoria eventos={datos.eventos} /></div> :
                <Directorio datos={datos} resumen={!listado}>
                    {suscripciones && !listado && (pruebas ? <ResumenPruebas totalTecnico={datos.total} csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                        <ResumenComercial totalTecnico={datos.total} csrf={csrf} bloquear={bloquear} actividad={actividad} />)}
                </Directorio>)}
            {datos && listado && <div className="flex justify-between">
                <button className={enlace} disabled={!cursores.length} onClick={() => buscar(filtros, cursores.slice(0, -1))}>Anterior</button>
                <button className={enlace} disabled={!datos.siguiente} onClick={() => buscar(filtros, [...cursores, datos.siguiente])}>Siguiente</button>
            </div>}
        </div>
    );
}

export default function Plataforma({ csrf: csrfInicial, fallo, vista, id, tenantSoporte, ...disponibilidad }) {
    const [csrf, renovarSesion] = useState(csrfInicial);
    const [{ suscripciones, pruebas, cupos, origenAltas }] = useState(disponibilidad);
    const [bloqueada, bloquear] = useState(false);
    const [listo, setListo] = useState(false);
    const [ocupado, setOcupado] = useState(false);
    const [error, setError] = useState('');
    const raiz = useRef(null);
    const actividad = useRef(0);
    const alta = origenAltas && vista === 'alta';
    const vistaNegocio = alta || vista === 'ficha' || vista === 'planes' || suscripciones && vista === 'suscripciones'
        || pruebas && vista === 'prueba' || cupos && vista === 'cupos' || suscripciones && vista === 'cobros-negocio';
    const navegacion = suscripciones ? { ...secciones, cobros: ['Resumen mensual de cobros', Receipt] } : secciones;
    const actual = vistaNegocio ? 'negocios' : Object.hasOwn(navegacion, vista) ? vista : 'resumen';

    useEffect(() => {
        const nodo = raiz.current;
        if (!nodo) return;
        // Ocultar también antes de que el navegador congele la página en el historial.
        function ocultar() { nodo.hidden = true; }
        function volver(event) { if (event.persisted) window.location.reload(); }
        function visibilidad() {
            if (document.hidden) ocultar();
            else if (nodo.hidden) window.location.reload();
        }
        window.addEventListener('pagehide', ocultar);
        window.addEventListener('pageshow', volver);
        let canal, reloj;
        if (csrf) {
            setListo(true);
            document.addEventListener('visibilitychange', visibilidad);
            if ('BroadcastChannel' in window) {
                canal = new BroadcastChannel('admicash-sesion');
                canal.onmessage = () => bloquear(true);
            }
            // No renovar la sesión en segundo plano. El servidor sigue
            // comprobando tanto la inactividad como el límite absoluto.
            actividad.current = Date.now();
            function comprobarInactividad() {
                const restante = 15 * 60 * 1000 - (Date.now() - actividad.current);
                if (restante <= 0) bloquear(true);
                else reloj = setTimeout(comprobarInactividad, restante);
            }
            comprobarInactividad();
        }
        return () => {
            canal?.close();
            clearTimeout(reloj);
            document.removeEventListener('visibilitychange', visibilidad);
            window.removeEventListener('pagehide', ocultar);
            window.removeEventListener('pageshow', volver);
        };
    }, [csrf]);

    async function terminar(accion, datos = {}) {
        setOcupado(true);
        const res = await ejecutar(accion, { ...datos, csrf });
        if (res.ok) {
            avisarCierre();
            bloquear(true);
            window.location.replace('/plataforma');
        } else {
            setOcupado(false);
            if (res.status === 403 || (res.status === 401 && accion === cerrarSesionPlataforma)) bloquear(true);
            else setError('No se confirmó el cambio. Vuelve a intentarlo o sal e ingresa de nuevo para renovar la verificación.');
        }
    }

    if (fallo || bloqueada) return <div className="mx-auto max-w-md p-8">
        <p role="alert">{fallo ? 'No se pudo verificar la sesión.' : 'Acceso interrumpido. Verifica tu sesión para continuar.'}</p>
        <a href="/plataforma" className={enlace}>{fallo ? 'Reintentar' : 'Volver al ingreso'}</a>
    </div>;

    if (!csrf) return <div ref={raiz}><Acceso /></div>;
    return (
        <div ref={raiz}>
            <header className="bg-slate-950 text-white">
                <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4">
                    <strong className="flex items-center gap-2 text-xl"><ShieldCheck aria-hidden className="text-teal-300" />AdmiCash</strong>
                    <nav aria-label="Panel central" className="order-last grid w-full grid-cols-2 gap-1 sm:flex sm:w-auto sm:flex-wrap lg:order-none">
                        {Object.entries(navegacion).map(([clave, [label, Icono]]) => (
                            <a key={clave} href={'?vista=' + clave} aria-current={clave === actual ? 'page' : undefined}
                                className="flex min-h-11 items-center gap-2 rounded-lg px-3 text-sm font-medium hover:bg-slate-800 aria-[current=page]:bg-teal-800">
                                <Icono size={17} aria-hidden />{label}
                            </a>
                        ))}
                    </nav>
                    <button className="flex min-h-11 items-center gap-2 px-2" disabled={!listo || ocupado} onClick={() => terminar(cerrarSesionPlataforma)}>
                        Salir <LogOut size={17} aria-hidden />
                    </button>
                </div>
            </header>
            <div className="mx-auto max-w-6xl space-y-5 px-4 py-7">
                <p className="text-sm font-semibold text-teal-800">Panel central de administración de negocios</p>
                <h1 className="text-3xl font-bold tracking-tight">{alta ? 'Alta de negocio' : pruebas && vista === 'prueba' ? 'Pruebas gratuitas' : suscripciones && vista === 'suscripciones' ? 'Suscripciones y vencimientos' :
                    cupos && vista === 'cupos' ? 'Cupos del negocio' : vista === 'planes' ? 'Planes del negocio' :
                        suscripciones && vista === 'cobros-negocio' ? 'Cobros manuales' :
                            vistaNegocio ? 'Ficha del negocio' : navegacion[actual][0]}</h1>
                {error && <p role="alert" className="text-red-800">{error}</p>}
                {ocupado && <p role="status">Cerrando sesiones…</p>}
                {origenAltas && vista === 'negocios' && <a className={boton} href="?vista=alta">Crear negocio</a>}
                {alta ? <Alta key={id} tenantId={id} origen={origenAltas} csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                    actual === 'seguridad' ? <Seguridad terminar={terminar} ocupado={!listo || ocupado} /> :
                    actual === 'cobros' ? <ResumenCobros csrf={csrf} bloquear={bloquear} actividad={actividad} /> :
                    actual === 'soporte' ? <Soporte key={tenantSoporte + ':' + id} csrf={csrf} casoId={id} tenantId={tenantSoporte}
                        bloquear={bloquear} actividad={actividad} /> :
                    <Consulta key={vista + id} vista={vistaNegocio ? vista : actual} id={id} csrf={csrf} bloquear={bloquear}
                        actividad={actividad} renovarSesion={renovarSesion} suscripciones={suscripciones} pruebas={pruebas} cupos={cupos} altas={Boolean(origenAltas)} />}
            </div>
        </div>
    );
}
