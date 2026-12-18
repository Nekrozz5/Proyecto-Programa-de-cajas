'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { calcularEscenario, crearEscenario, sustituirIngrediente } from '../_lib/simulador.js';

const dinero = (valor, decimales = 2) => `Bs ${valor.toFixed(decimales)}`;
const porcentaje = valor => valor === null ? 'No definido' : `${valor.toFixed(2)} %`;

function Resultado({ titulo, escenario }) {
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
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <Resultado titulo="Escenario base" escenario={seleccion.base} />
                                <Resultado titulo="Escenario alternativo" escenario={alternativa} />
                            </div>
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
