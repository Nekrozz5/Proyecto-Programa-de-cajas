'use client';

import { useEffect, useRef, useState } from 'react';
import { obtenerAccesoComparacionAction, obtenerComparacionVentasAction } from '../../../server/actions/comparacion.actions';
import { hoyBolivia, desplazarDia, construirSolicitud } from '../_lib/comparacion';

const canales = [
    ['local', 'Local'], ['mototaxi', 'Mototaxi'],
    ['pedidos_ya', 'PedidosYa (histórico)'], ['yango', 'Yango (histórico)']
];
const metricas = [
    ['ventasNetas', 'Ventas netas'],
    ['ventasTotales', 'Ventas cobradas'],
    ['totalDevoluciones', 'Devoluciones'],
    ['cantidadTickets', 'Cantidad de tickets'],
    ['ticketPromedio', 'Ticket promedio']
];
const control = 'w-full min-w-0 min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-sky-600';

function formato(valor, moneda, signo = false) {
    const prefijo = signo && valor > 0 ? '+' : '';
    return moneda ? `${prefijo}Bs ${valor.toFixed(2)}` : `${prefijo}${valor}`;
}

function Periodo({ titulo, periodo }) {
    return (
        <div className="min-w-0 rounded-xl border border-slate-200 p-3">
            <h4 className="font-semibold text-slate-900">{titulo}</h4>
            <p className="text-sm text-slate-700">{periodo.desde} al {desplazarDia(periodo.hastaExclusivo, -1)} ({periodo.dias} {periodo.dias === 1 ? 'día' : 'días'})</p>
            {periodo.incompleto && <p className="mt-1 text-sm font-medium text-amber-800">Periodo incompleto al corte.</p>}
        </div>
    );
}

function Resultados({ datos }) {
    const vacio = [datos.actual, datos.base].every(p => p.cantidadTickets === 0 && p.totalDevoluciones === 0);
    return (
        <div className="space-y-4" aria-label="Resultados de comparación" role="region">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Periodo titulo="Periodo actual" periodo={datos.actual} />
                <Periodo titulo="Periodo base" periodo={datos.base} />
            </div>
            <p className="text-sm text-slate-600">
                Corte en Bolivia: {new Date(datos.corte).toLocaleString('es-BO', { timeZone: datos.zonaHoraria })}
            </p>
            {datos.distintaDuracion && (
                <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Los periodos tienen distinta duración. Se comparan los totales sin ajustar por días.</p>
            )}
            {vacio && <p role="status" className="rounded-lg bg-slate-100 p-3 text-sm">Sin ventas ni devoluciones en ambos periodos.</p>}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                {metricas.map(([clave, titulo]) => {
                    const moneda = clave !== 'cantidadTickets';
                    const cambio = datos.variaciones[clave];
                    return (
                        <section key={clave} aria-label={titulo} className="min-w-0 rounded-xl border border-slate-200 p-4 space-y-2">
                            <h4 className="font-semibold text-slate-800">{titulo}</h4>
                            <dl className="space-y-1 text-sm">
                                <div className="flex flex-wrap justify-between gap-x-2">
                                    <dt>Actual</dt><dd className="font-bold break-all">{formato(datos.actual[clave], moneda)}</dd>
                                </div>
                                <div className="flex flex-wrap justify-between gap-x-2">
                                    <dt>Base</dt><dd className="break-all">{formato(datos.base[clave], moneda)}</dd>
                                </div>
                                {cambio && (
                                    <>
                                        <div className="flex flex-wrap justify-between gap-x-2 border-t border-slate-100 pt-2">
                                            <dt>Variación absoluta</dt><dd className="font-semibold break-all">{formato(cambio.absoluta, moneda, true)}</dd>
                                        </div>
                                        <div className="flex flex-wrap justify-between gap-x-2">
                                            <dt>Variación porcentual</dt>
                                            <dd className="font-semibold break-words">{cambio.porcentual === null ? 'Sin porcentaje (base cero)' : `${formato(cambio.porcentual, false, true)} %`}</dd>
                                        </div>
                                    </>
                                )}
                            </dl>
                        </section>
                    );
                })}
            </div>
            <p className="text-sm text-slate-600">
                Ventas netas: cobros de ventas completadas menos devoluciones registradas en cada periodo.
                El promedio divide las ventas cobradas entre sus tickets completados. Se excluyen anulaciones, aportes y otros egresos.
            </p>
        </div>
    );
}

export default function Comparacion({ cajasFisicas = [] }) {
    const [acceso, setAcceso] = useState(null);
    const [intento, setIntento] = useState(0);

    useEffect(() => {
        let vigente = true;
        const envio = setTimeout(async () => {
            try {
                const resultado = await obtenerAccesoComparacionAction();
                if (vigente) setAcceso(resultado);
            } catch {
                if (vigente) setAcceso({ ok: false });
            }
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [intento]);

    function verificarAcceso() {
        setAcceso(null);
        setIntento(actual => actual + 1);
    }

    return (
        <section aria-labelledby="titulo-comparacion" className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 sm:p-6 space-y-4">
            <h3 id="titulo-comparacion" className="text-lg font-bold text-slate-900">Comparación de ventas entre periodos</h3>
            {!acceso ? <p role="status">Verificando acceso a Comparación de ventas…</p> :
                acceso.ok && acceso.data.consultar ?
                    <ConsultaComparacion cajasFisicas={cajasFisicas} filtrar={acceso.data.filtrar} verificarAcceso={verificarAcceso} /> :
                    <div className="space-y-2">
                        <p role={acceso.ok ? 'status' : 'alert'}>{acceso.ok ? 'Comparación no disponible con el plan actual.' :
                            acceso.error || 'No se pudo verificar el acceso a Comparación de ventas.'}</p>
                        <button className={control + ' sm:w-auto'} onClick={verificarAcceso}>
                            {acceso.ok ? 'Actualizar acceso' : 'Reintentar acceso'}
                        </button>
                    </div>}
        </section>
    );
}

function ConsultaComparacion({ cajasFisicas, filtrar, verificarAcceso }) {
    const [filtros, setFiltros] = useState(() => {
        const hoy = hoyBolivia();
        return { desde: hoy, hasta: hoy, modo: 'anterior', baseDesde: desplazarDia(hoy, -1),
            baseHasta: desplazarDia(hoy, -1), cajaFisicaId: '', canal: '' };
    });
    const [estado, setEstado] = useState({ datos: null, error: '', cargando: false });
    const peticion = useRef(0);

    function cambiar(evento) {
        const { name, value } = evento.target;
        peticion.current += 1;
        setFiltros(previos => ({ ...previos, [name]: value }));
        setEstado({ datos: null, error: '', cargando: false });
    }

    async function consultar(evento) {
        evento.preventDefault();
        const id = ++peticion.current;
        let solicitud;
        try {
            solicitud = construirSolicitud(filtros);
        } catch (error) {
            setEstado({ datos: null, error: error.message, cargando: false });
            return;
        }
        setEstado({ datos: null, error: '', cargando: true });
        try {
            const respuesta = await obtenerComparacionVentasAction(solicitud);
            if (id !== peticion.current) return;
            if (respuesta?.status === 403) {
                verificarAcceso();
                return;
            }
            if (!respuesta?.ok || !respuesta.data) {
                setEstado({ datos: null, error: respuesta?.error || 'No se pudo consultar la comparación de ventas.', cargando: false });
                return;
            }
            setEstado({ datos: respuesta.data, error: '', cargando: false });
        } catch {
            if (id === peticion.current) {
                setEstado({ datos: null, error: 'No se pudo consultar la comparación de ventas. Comprueba la conexión y reintenta.', cargando: false });
            }
        }
    }

    function campoFecha(nombre, etiqueta) {
        return (
            <label className="min-w-0 block space-y-1 text-sm font-medium text-slate-700">
                <span>{etiqueta}</span>
                <input type="date" name={nombre} value={filtros[nombre]} onChange={cambiar}
                    required min="0001-01-01" max="9999-12-30" className={control} />
            </label>
        );
    }

    return (
        <>
            <p className="text-sm text-slate-600">
                Fechas inclusivas del calendario de Bolivia. {filtrar ? 'La misma caja y canal se aplican a ambos periodos.' : 'El plan actual permite consultar totales generales.'}
            </p>
            <form onSubmit={consultar} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {campoFecha('desde', 'Actual desde')}
                    {campoFecha('hasta', 'Actual hasta')}
                    <label className="min-w-0 block space-y-1 text-sm font-medium text-slate-700 sm:col-span-2">
                        <span>Comparar con</span>
                        <select name="modo" value={filtros.modo} onChange={cambiar} className={control}>
                            <option value="anterior">Periodo anterior equivalente</option>
                            <option value="elegido">Periodo elegido</option>
                        </select>
                    </label>
                    {filtros.modo === 'elegido' && <>
                        {campoFecha('baseDesde', 'Base desde')}
                        {campoFecha('baseHasta', 'Base hasta')}
                    </>}
                    {filtrar && <>
                        <label className="min-w-0 block space-y-1 text-sm font-medium text-slate-700">
                            <span>Caja física</span>
                            <select name="cajaFisicaId" value={filtros.cajaFisicaId} onChange={cambiar} className={control}>
                                <option value="">Todas las cajas</option>
                                {(cajasFisicas || []).map(caja => (
                                    <option key={caja.id} value={caja.id}>{caja.nombre}{Number(caja.activa) === 0 ? ' (histórica)' : ''}</option>
                                ))}
                            </select>
                        </label>
                        <label className="min-w-0 block space-y-1 text-sm font-medium text-slate-700">
                            <span>Canal de venta</span>
                            <select name="canal" value={filtros.canal} onChange={cambiar} className={control}>
                                <option value="">Todos los canales</option>
                                {canales.map(([id, nombre]) => <option key={id} value={id}>{nombre}</option>)}
                            </select>
                        </label>
                    </>}
                </div>
                <button type="submit" className="min-h-[44px] w-full sm:w-auto rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600">
                    {estado.error ? 'Reintentar' : 'Comparar'}
                </button>
            </form>
            <div role="status" aria-live="polite" className="text-sm text-slate-600">
                {estado.cargando ? 'Cargando comparación de ventas…' : estado.datos ? 'Comparación actualizada.' : !estado.error ? 'Selecciona los periodos y pulsa Comparar.' : ''}
            </div>
            {estado.error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{estado.error}</p>}
            {estado.datos && <Resultados datos={estado.datos} />}
        </>
    );
}
