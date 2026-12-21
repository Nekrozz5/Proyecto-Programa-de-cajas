'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { calcularEscenario, crearEscenario, sustituirIngrediente } from '../_lib/simulador.js';
import { analizarProducto } from '@/lib/rentabilidad-servicios';
import { obtenerProyeccionServiciosAction } from '@/server/actions/servicios.actions';
import MargenObjetivo, { useMargenObjetivo } from './MargenObjetivo';

const dinero = (valor, decimales = 2) => `Bs ${valor.toFixed(decimales)}`;
const porcentaje = valor => valor === null ? 'No definido' : `${valor.toFixed(2)} %`;

function ConServicios({ resultado, proyeccion, margen }) {
    let calculo;
    try {
        calculo = analizarProducto({ ingreso: resultado.precio, cmv: resultado.costoVenta }, proyeccion, margen);
    } catch (error) {
        return <p role="alert" className="text-sm text-red-700">{error.message}</p>;
    }
    const { serviciosUnidad, costoTotal, ganancia, precioSugerido, equilibrio } = calculo;
    if (!proyeccion.servicios.length) {
        return <p className="rounded-lg bg-sky-100 p-3 font-semibold text-sky-950">
            Precio sugerido sin servicios al {margen} % · {dinero(precioSugerido)}
        </p>;
    }
    return <div className="mt-3 border-t border-slate-200 pt-3 text-sm">
        <h5 className="font-semibold text-slate-800">Con servicios {proyeccion.sinHistorial > 0 && '(parcial)'}</h5>
        <dl className="mt-2 space-y-1.5">
            {[
                ['Servicios por unidad', dinero(serviciosUnidad, 4)],
                ['Costo total unitario', dinero(costoTotal, 4)],
                ['Ganancia por unidad', dinero(ganancia)],
                ['Margen con servicios', porcentaje(calculo.margen)],
                ['Punto de equilibrio', equilibrio === null ? 'Sin aporte positivo' : equilibrio + ' unidades']
            ].map(([nombre, valor]) => <div key={nombre} className="flex flex-wrap justify-between gap-x-3">
                <dt className="text-slate-600">{nombre}</dt>
                <dd className="break-all font-semibold tabular-nums">{valor}</dd>
            </div>)}
        </dl>
        <p className="mt-3 flex flex-wrap justify-between gap-1 rounded-lg bg-sky-100 p-3 font-semibold text-sky-950">
            <span>Precio sugerido al {margen} %</span><span>{dinero(precioSugerido)}</span>
        </p>
    </div>;
}

function Resultado({ titulo, escenario, proyeccion, margen }) {
    const resultado = calcularEscenario(escenario);
    return (
        <section aria-label={titulo} className="min-w-0 rounded-lg border border-slate-200 p-4 bg-slate-50">
            <h4 className="font-semibold text-slate-900">{titulo}</h4>
            {resultado.error ? (
                <p role="alert" className="mt-2 text-sm text-red-700">{resultado.error}</p>
            ) : (
                <div aria-live="polite" className="mt-2 space-y-2">
                    <dl className="space-y-1.5 text-sm">
                        {[
                            ['Precio de venta', dinero(resultado.precio)],
                            ['Costo unitario', dinero(resultado.costoUnitario, 4)],
                            ['CMV de una unidad', dinero(resultado.costoVenta)],
                            ['Ganancia bruta', dinero(resultado.ganancia)],
                            ['Margen sobre venta', porcentaje(resultado.margen)],
                            ['Recargo sobre costo', porcentaje(resultado.recargo)]
                        ].map(([etiqueta, valor]) => (
                            <div key={etiqueta} className="flex flex-wrap justify-between gap-x-4">
                                <dt className="text-slate-600">{etiqueta}</dt>
                                <dd className="font-semibold break-all tabular-nums">{valor}</dd>
                            </div>
                        ))}
                    </dl>
                    {proyeccion && margen !== null && <ConServicios resultado={resultado} proyeccion={proyeccion} margen={margen} />}
                    {resultado.precio === 0 && <p className="text-xs text-slate-600">Precio cero: el margen sobre venta no tiene denominador positivo. El cobro real requiere un neto positivo.</p>}
                    {resultado.costoVenta === 0 && <p className="text-xs text-slate-600">CMV cero: el recargo sobre costo no tiene denominador positivo.</p>}
                    {resultado.costosCero.length > 0 && (
                        <p className="text-xs text-amber-800">
                            Costo cero en {resultado.costosCero.join(', ')}. El catálogo puede usar cero cuando aún falta registrar un costo. Revisa estos importes.
                        </p>
                    )}
                </div>
            )}
        </section>
    );
}

function CompararEscenarios({ base, alternativa }) {
    const [consulta, setConsulta] = useState({});
    const [respuesta, setRespuesta] = useState(null);
    const [volumen, setVolumen] = useState(null);
    const margen = useMargenObjetivo();
    const datos = respuesta?.data;
    const unidades = volumen ?? String(datos?.unidades || '');
    const activos = datos?.servicios.length > 0;
    const proyeccion = datos && (!activos || Number(unidades) > 0) ? { ...datos, unidades } : null;

    useEffect(() => {
        let activa = true;
        obtenerProyeccionServiciosAction(consulta).then(res => {
            if (activa) setRespuesta(res);
        }).catch(() => {
            if (activa) setRespuesta({ error: 'No se pudieron consultar los servicios.' });
        });
        return () => { activa = false; };
    }, [consulta]);

    function consultar(mes) {
        setVolumen(null);
        setRespuesta(null);
        setConsulta(mes ? { mes } : {});
    }

    return <>
        <section aria-label="Servicios del mes" className="space-y-3 rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm text-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold">Servicios del mes</h4>
                <Button type="button" variant="outline" disabled={!respuesta} onClick={() => consultar(datos?.mes || consulta.mes)}>
                    {respuesta?.error ? 'Reintentar' : 'Actualizar servicios'}
                </Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
                <label className="flex min-w-0 flex-col gap-1 font-medium">Mes de referencia
                    <Input type="month" value={datos?.mes ?? consulta.mes ?? ''} disabled={!respuesta}
                        onChange={e => consultar(e.target.value)} />
                </label>
                {activos && <label className="flex min-w-0 flex-col gap-1 font-medium">Unidades del negocio
                    <Input type="number" min="0.0001" step="0.0001" placeholder="Volumen esperado"
                        value={unidades} onChange={e => setVolumen(e.target.value)} />
                </label>}
                <MargenObjetivo />
            </div>
            {!respuesta ? <p role="status">Consultando servicios…</p> : respuesta.error ?
                <p role="alert" className="text-red-700">{respuesta.error}</p> : !activos ?
                <p>Para incluir gastos indirectos, agrega servicios en Ventas y Resumen o selecciona otro mes.</p> : <>
                    <div className="flex flex-wrap gap-x-5 gap-y-1">
                        <p>Registrados <strong>{dinero(datos.total)}</strong></p>
                        <p>Con estimaciones <strong>{dinero(datos.previsto)}</strong></p>
                        <p>Unidades vendidas <strong>{datos.unidades}</strong></p>
                    </div>
                    {volumen !== null && <button type="button" className="min-h-11 font-semibold underline" onClick={() => setVolumen(null)}>
                        Usar ventas del mes
                    </button>}
                    {!proyeccion && <p className="text-amber-900">Ingresa el volumen mensual esperado para calcular el costo por unidad.</p>}
                    {datos.sinHistorial > 0 && <p className="text-amber-900">Cálculo parcial. Hay servicios pendientes sin historial suficiente.</p>}
                    <details>
                        <summary className="cursor-pointer font-medium">Ver costos y estimaciones</summary>
                        <ul className="mt-2 space-y-1">
                            {datos.servicios.map(s => <li key={s.version} className="flex flex-wrap justify-between gap-x-3">
                                <span className="break-words">{s.nombre} · {s.tipo}</span>
                                <span>{s.importe !== null ? dinero(s.importe) : s.estimacion === undefined ? 'Pendiente sin historial' :
                                    dinero(s.estimacion) + ' estimados con ' + s.muestras + (s.muestras === 1 ? ' mes' : ' meses')}</span>
                            </li>)}
                        </ul>
                    </details>
                    <p className="text-xs">Cada unidad cubre la misma parte. Para facturas pendientes se promedian los importes disponibles de los tres meses anteriores. Puedes probar otro volumen sin cambiar tus ventas.</p>
                    <p className="text-xs">El punto de equilibrio indica cuántas unidades de este producto cubrirían todos los servicios previstos al precio del escenario. El precio sugerido se redondea hacia arriba al centavo.</p>
                </>}
        </section>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Resultado titulo="Escenario base" escenario={base} proyeccion={proyeccion} margen={margen} />
            <Resultado titulo="Escenario alternativo" escenario={alternativa} proyeccion={proyeccion} margen={margen} />
        </div>
    </>;
}

export default function Simulador({ datos, cargarTodo }) {
    const [seleccion, setSeleccion] = useState(null);
    const [alternativa, setAlternativa] = useState(null);
    const [cargando, setCargando] = useState(false);
    const [errorCarga, setErrorCarga] = useState('');
    const selectorReceta = useRef(null);
    const recetas = (datos?.productos || []).filter(p => p.tipo_inventario === 'receta');
    const datosDisponibles = Array.isArray(datos?.productos) && Array.isArray(datos?.insumos);

    function elegirReceta(id) {
        const producto = recetas.find(p => String(p.id) === id);
        if (!producto) {
            setSeleccion(null);
            setAlternativa(null);
            return;
        }
        const insumos = datos.insumos.map(i => ({ ...i }));
        const base = crearEscenario(producto, insumos);
        setSeleccion({ id, insumos, base });
        setAlternativa(base);
    }

    function editarIngrediente(indice, cambios) {
        setAlternativa(actual => ({
            ...actual,
            ingredientes: actual.ingredientes.map((i, n) => n === indice ? { ...i, ...cambios } : i)
        }));
    }

    async function recargar() {
        setCargando(true);
        setErrorCarga('');
        setSeleccion(null);
        setAlternativa(null);
        try {
            const resultado = await cargarTodo(undefined, { mostrarCarga: false });
            if (resultado === false || resultado?.ok === false) {
                throw new Error('No se pudo actualizar el catálogo.');
            }
        } catch {
            setErrorCarga('No se pudieron actualizar los datos del catálogo.');
        } finally {
            setCargando(false);
        }
    }

    return (
        <section aria-labelledby="titulo-simulador" className="min-w-0 rounded-lg border border-slate-200 bg-white p-3 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <h3 id="titulo-simulador" className="text-lg font-bold text-slate-900">Simulador de rentabilidad</h3>
                    <p className="text-sm text-slate-600">Compara una receta vigente con cambios temporales. Los cambios se descartan al salir.</p>
                </div>
                <Button type="button" variant="outline" disabled={cargando} onClick={recargar}>
                    {errorCarga || !datosDisponibles ? 'Reintentar carga' : 'Actualizar catálogo'}
                </Button>
            </div>
            {cargando ? (
                <p role="status" className="text-sm text-slate-600">Cargando catálogo…</p>
            ) : errorCarga || !datosDisponibles ? (
                <p role="alert" className="text-sm text-red-700">{errorCarga || 'Los datos del catálogo no están disponibles.'}</p>
            ) : recetas.length === 0 ? (
                <p role="status" className="text-sm text-slate-600">No hay productos con receta registrados para simular.</p>
            ) : (
                <>
                    <label className="flex flex-col gap-1 text-sm font-medium text-slate-700">
                        Producto con receta
                        <select ref={selectorReceta} className="w-full min-w-0 rounded-md border border-slate-300 bg-white p-2 text-sm" value={seleccion?.id ?? ''} onChange={e => elegirReceta(e.target.value)}>
                            <option value="">Selecciona una receta</option>
                            {recetas.map(p => <option key={p.id} value={p.id}>{p.nombre}</option>)}
                        </select>
                    </label>
                    {!seleccion ? (
                        <p className="text-sm text-slate-500">Selecciona un producto para comparar sus costos por unidad.</p>
                    ) : (
                        <>
                            <CompararEscenarios key={seleccion.id} base={seleccion.base} alternativa={alternativa} />
                            <p className="text-xs text-slate-600">
                                Referencia de una venta de una unidad al precio indicado, sin descuentos ni modificadores.
                                Ganancia bruta = precio − CMV. Margen = ganancia / precio × 100. Recargo = ganancia / CMV × 100.
                                El costo unitario conserva cuatro decimales y el CMV se liquida a centavos.
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <label className="flex flex-col gap-1 text-sm font-medium">Precio alternativo (Bs)
                                    <Input type="number" min="0" step="0.01" value={alternativa.precio} onChange={e => setAlternativa({ ...alternativa, precio: e.target.value })} />
                                </label>
                                <label className="flex flex-col gap-1 text-sm font-medium">Rendimiento (unidades por tanda)
                                    <Input type="number" min="0.0001" step="0.0001" value={alternativa.rendimiento} onChange={e => setAlternativa({ ...alternativa, rendimiento: e.target.value })} />
                                </label>
                            </div>
                            <p className="text-sm text-slate-600">La receta original corresponde a una unidad. Indica las cantidades de la tanda en las unidades base de cada insumo.</p>
                            <div className="space-y-3">
                                {alternativa.ingredientes.map((ingrediente, indice) => (
                                    <fieldset key={indice} className="min-w-0 rounded-lg border border-slate-200 p-3 space-y-2">
                                        <legend className="px-1 text-sm font-semibold break-words">Ingrediente {indice + 1}</legend>
                                        <p className="text-xs text-slate-600 break-words">
                                            Base: {seleccion.base.ingredientes[indice].nombre}, {seleccion.base.ingredientes[indice].cantidad} {seleccion.base.ingredientes[indice].unidad} · CPP {seleccion.base.ingredientes[indice].costo === '' ? 'sin costo registrado' : `Bs ${seleccion.base.ingredientes[indice].costo}`}
                                        </p>
                                        <label className="flex flex-col gap-1 text-sm font-medium">
                                            Insumo
                                            <select className="w-full min-w-0 rounded-md border border-slate-300 bg-white p-2 text-sm" value={ingrediente.id} onChange={e => {
                                                const insumo = seleccion.insumos.find(i => String(i.id) === e.target.value);
                                                if (insumo) editarIngrediente(indice, sustituirIngrediente(ingrediente, insumo));
                                            }}>
                                                {!ingrediente.disponible && <option value={ingrediente.id}>{ingrediente.nombre} (no disponible)</option>}
                                                {seleccion.insumos.map(i => <option key={i.id} value={i.id}>{i.nombre} ({i.unidad_medida})</option>)}
                                            </select>
                                        </label>
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                            <label className="flex flex-col gap-1 text-sm font-medium">Cantidad ({ingrediente.unidad || 'unidad pendiente'})
                                                <Input type="number" min="0.0001" step="0.0001" value={ingrediente.cantidad} onChange={e => editarIngrediente(indice, { cantidad: e.target.value })} />
                                            </label>
                                            <label className="flex flex-col gap-1 text-sm font-medium">Costo por {ingrediente.unidad || 'unidad'} (Bs)
                                                <Input type="number" min="0" step="0.000001" placeholder="Sin costo registrado" value={ingrediente.costo} onChange={e => editarIngrediente(indice, { costo: e.target.value })} />
                                            </label>
                                        </div>
                                    </fieldset>
                                ))}
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <Button type="button" variant="outline" onClick={() => setAlternativa(seleccion.base)}>Restablecer escenario</Button>
                                <Button type="button" variant="outline" onClick={() => {
                                    elegirReceta('');
                                    selectorReceta.current?.focus();
                                }}>Salir de la simulación</Button>
                            </div>
                        </>
                    )}
                </>
            )}
        </section>
    );
}
