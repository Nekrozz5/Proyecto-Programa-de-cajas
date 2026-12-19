'use client';

import { useRef, useState } from 'react';
import { obtenerRentabilidadAction } from '../../../server/actions/margenes.actions';
import { hoyBolivia, desplazarDia } from '../_lib/comparacion';

const dimensiones = [['producto', 'Producto'], ['hora', 'Hora local'], ['categoria', 'Categoría']];
const canales = [['', 'Todos los canales'], ['local', 'Local'], ['mototaxi', 'Mototaxi'],
    ['pedidos_ya', 'PedidosYa (histórico)'], ['yango', 'Yango (histórico)']];
const metricas = [['unidadesNetas', 'Unidades netas'], ['ventasNetas', 'Ventas netas'],
    ['cmv', 'CMV'], ['ganancia', 'Ganancia bruta'], ['margen', 'Margen ponderado']];
const control = 'w-full min-w-0 min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-sky-600';
const etiqueta = 'min-w-0 block space-y-1 text-sm font-medium text-slate-700';

function formato(campo, valor) {
    if (campo === 'margen') return valor === null ? 'Sin porcentaje' : `${valor} %`;
    if (campo === 'unidadesNetas') return String(valor);
    return `Bs ${valor.toFixed(2)}`;
}

function Resultados({ datos }) {
    const desglose = datos.sinDesglose;
    const dimension = dimensiones.find(([clave]) => clave === datos.dimension)[1];
    return (
        <div role="region" aria-label="Resultados de rentabilidad" className="space-y-4 min-w-0">
            <div className="text-sm text-slate-600 space-y-1">
                <p>{datos.periodo.desde} al {desplazarDia(datos.periodo.hastaExclusivo, -1)} · {dimension}</p>
                <p>Corte en Bolivia: {new Date(datos.corte).toLocaleString('es-BO', { timeZone: datos.zonaHoraria })}</p>
                {datos.periodo.incompleto && <p className="font-medium text-amber-800">Periodo incompleto al corte.</p>}
            </div>
            <dl aria-label="Totales del periodo" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
                {metricas.map(([campo, nombre]) => (
                    <div key={campo} className="rounded-xl border border-slate-200 p-3 min-w-0">
                        <dt className="text-sm font-medium text-slate-700">{nombre}</dt>
                        <dd className="text-lg font-bold text-slate-900 break-all">{formato(campo, datos.totales[campo])}</dd>
                    </div>
                ))}
            </dl>
            {desglose.tickets > 0 && (
                <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                    <p className="font-semibold">{desglose.tickets} tickets sin desglose por detalle inconsistente.</p>
                    <p>Incluidos en los totales del periodo: ventas netas {formato('ventasNetas', desglose.ventasNetas)},
                        CMV {formato('cmv', desglose.cmv)} y ganancia {formato('ganancia', desglose.ganancia)}.
                        Las unidades de esos tickets quedan fuera del total publicado.</p>
                </div>
            )}
            {datos.filas.length === 0 ? (
                <p role="status" className="rounded-lg bg-slate-100 p-3 text-sm">
                    {desglose.tickets > 0 ? 'Sin filas conciliables para el desglose.' : 'Sin ventas ni devoluciones en el periodo.'}
                </p>
            ) : (
                <div role="region" aria-label="Tabla de rentabilidad desplazable" tabIndex={0}
                    className="max-w-full overflow-x-auto rounded-xl border border-slate-200 focus-visible:outline-2 focus-visible:outline-sky-600">
                    <table className="w-full text-sm text-left">
                        <caption className="sr-only">Rentabilidad por {dimension.toLowerCase()}</caption>
                        <thead className="bg-slate-100 text-slate-700">
                            <tr>
                                <th scope="col" className="p-3">{dimension}</th>
                                {metricas.map(([campo, nombre]) => <th scope="col" key={campo} className="p-3 text-right">{nombre}</th>)}
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                            {datos.filas.map(fila => (
                                <tr key={JSON.stringify(fila.clave)}>
                                    <th scope="row" className="p-3 font-medium text-slate-900 min-w-[9rem] break-words">
                                        {fila.nombre}
                                        {datos.dimension === 'producto' && (
                                            <span className="block text-xs text-slate-600">
                                                {fila.categoria ?? 'Sin categoría'} · ID {fila.clave}{fila.activo === false ? ' · Inactivo' : ''}
                                            </span>
                                        )}
                                    </th>
                                    {metricas.map(([campo]) => <td key={campo} className="p-3 text-right whitespace-nowrap tabular-nums">{formato(campo, fila[campo])}</td>)}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}

export default function Margenes({ cajasFisicas = [] }) {
    const [filtros, setFiltros] = useState(() => {
        const hoy = hoyBolivia();
        return { desde: hoy, hasta: hoy, dimension: 'producto', cajaFisicaId: '', canal: '', campo: 'ganancia', direccion: 'desc' };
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
            solicitud = {
                periodo: { desde: filtros.desde, hastaExclusivo: desplazarDia(filtros.hasta, 1) },
                dimension: filtros.dimension,
                cajaFisicaId: filtros.cajaFisicaId === '' ? null : Number(filtros.cajaFisicaId),
                canal: filtros.canal || null,
                orden: { campo: filtros.campo, direccion: filtros.direccion }
            };
        } catch (error) {
            setEstado({ datos: null, error: error.message, cargando: false });
            return;
        }
        setEstado({ datos: null, error: '', cargando: true });
        try {
            const respuesta = await obtenerRentabilidadAction(solicitud);
            if (id !== peticion.current) return;
            if (!respuesta?.ok || !respuesta.data) {
                setEstado({ datos: null, error: respuesta?.error || 'No se pudo consultar la rentabilidad.', cargando: false });
                return;
            }
            setEstado({ datos: respuesta.data, error: '', cargando: false });
        } catch {
            if (id === peticion.current) {
                setEstado({ datos: null, error: 'No se pudo consultar la rentabilidad. Comprueba la conexión y reintenta.', cargando: false });
            }
        }
    }

    function fecha(nom, titulo) {
        return (
            <label className={etiqueta}>
                <span>{titulo}</span>
                <input type="date" name={nom} value={filtros[nom]} onChange={cambiar}
                    required min="0001-01-01" max="9999-12-30" className={control} />
            </label>
        );
    }

    function selector(nom, titulo, opciones) {
        return (
            <label className={etiqueta}>
                <span>{titulo}</span>
                <select name={nom} value={filtros[nom]} onChange={cambiar} className={control}>
                    {opciones.map(([valor, nombre]) => <option key={valor} value={valor}>{nombre}</option>)}
                </select>
            </label>
        );
    }

    const cajas = [['', 'Todas las cajas'], ...(cajasFisicas || []).map(caja =>
        [caja.id, `${caja.nombre}${Number(caja.activa) === 0 ? ' (histórica)' : ''}`])];

    return (
        <section aria-labelledby="titulo-margenes" className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 sm:p-6 space-y-4">
            <header>
                <h3 id="titulo-margenes" className="text-lg font-bold text-slate-900">Rentabilidad por hora, producto y categoría</h3>
                <p className="text-sm text-slate-600">Consulta el margen bruto comercial en fechas inclusivas del calendario de Bolivia.</p>
            </header>
            <form onSubmit={consultar} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                    {fecha('desde', 'Desde')}
                    {fecha('hasta', 'Hasta')}
                    {selector('dimension', 'Agrupar por', dimensiones)}
                    {selector('cajaFisicaId', 'Caja física', cajas)}
                    {selector('canal', 'Canal de venta', canales)}
                    {selector('campo', 'Ordenar por', [['clave', 'Clave de grupo (ID, hora o categoría)'], ...metricas])}
                    {selector('direccion', 'Dirección', [['desc', 'Descendente'], ['asc', 'Ascendente']])}
                </div>
                <button type="submit" className="min-h-[44px] w-full sm:w-auto rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600">
                    {estado.error ? 'Reintentar' : 'Consultar rentabilidad'}
                </button>
            </form>
            <div role="status" aria-live="polite" className="text-sm text-slate-600">
                {estado.cargando ? 'Cargando rentabilidad…' : estado.datos ? 'Rentabilidad actualizada.' : !estado.error ? 'Selecciona los filtros y consulta la rentabilidad.' : ''}
            </div>
            {estado.error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{estado.error}</p>}
            {estado.datos && <Resultados datos={estado.datos} />}
            <p className="text-sm text-slate-600">
                Las ventas netas incluyen descuentos y devoluciones en la fecha y hora del egreso. El CMV conserva el costo histórico y se reduce por devoluciones con reposición.
                El margen relaciona ganancia bruta y ventas netas; con ventas netas cero queda sin porcentaje. Se usan los nombres y categorías vigentes del catálogo, incluidos productos inactivos con actividad.
            </p>
        </section>
    );
}
