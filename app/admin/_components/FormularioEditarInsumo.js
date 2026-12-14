'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Edit2, X, Save } from 'lucide-react';
import { actualizarInsumoAction } from '../../../server/actions/inventario.actions';

export default function FormularioEditarInsumo({ insumoAEditar, onClose, limpiarAlertas, setMensaje, setError, cargarTodo, opcionesUnidades }) {
    const [editInsNombre, setEditInsNombre] = useState(insumoAEditar.nombre || '');
    const [editInsUnidad, setEditInsUnidad] = useState(insumoAEditar.unidad_medida || insumoAEditar.unidad || 'unidades');
    const [editInsStockSeg, setEditInsStockSeg] = useState(String(insumoAEditar.stock_seguridad ?? 0));
    const [editInsCostoUni, setEditInsCostoUni] = useState(String(insumoAEditar.costo_por_unidad ?? 0));
    const [editInsTieneVencimiento, setEditInsTieneVencimiento] = useState(Boolean(insumoAEditar.fecha_vencimiento || insumoAEditar.fechaVencimiento));
    const [editInsFechaVencimiento, setEditInsFechaVencimiento] = useState(insumoAEditar.fecha_vencimiento || insumoAEditar.fechaVencimiento || '');
    const [guardandoEdicionInsumo, setGuardandoEdicionInsumo] = useState(false);

    async function handleGuardarEdicionInsumo(e) {
        e.preventDefault();
        limpiarAlertas?.();
        setGuardandoEdicionInsumo(true);
        try {
            const id = insumoAEditar.id || insumoAEditar.insumoId;
            const nombreLimpio = editInsNombre.trim();
            if (!nombreLimpio) throw new Error('El nombre del material o insumo no puede estar vacío.');

            const costoNum = Number(editInsCostoUni);
            if (isNaN(costoNum) || costoNum < 0) {
                throw new Error('El costo unitario base debe ser un número mayor o igual a 0.');
            }

            const stockSegNum = Number(editInsStockSeg);
            if (isNaN(stockSegNum) || stockSegNum < 0) {
                throw new Error('El stock de seguridad debe ser un número mayor o igual a 0.');
            }

            const res = await actualizarInsumoAction({
                insumoId: id,
                nombre: nombreLimpio,
                unidadMedida: editInsUnidad,
                stockSeguridad: stockSegNum,
                costoPorUnidad: costoNum,
                fechaVencimiento: editInsTieneVencimiento && editInsFechaVencimiento ? editInsFechaVencimiento : null
            });

            if (!res.ok) throw new Error(res.error || 'Error al actualizar el insumo.');

            setMensaje?.(`Material / Insumo "${nombreLimpio}" calibrado y actualizado exitosamente.`);
            onClose();
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        } finally {
            setGuardandoEdicionInsumo(false);
        }
    }

    return (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150">
                    <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-lg w-full flex flex-col overflow-hidden">
                        {/* Cabecera del Modal */}
                        <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex justify-between items-center shrink-0">
                            <div>
                                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2 m-0">
                                    <Edit2 className="w-4 h-4 text-slate-700" />
                                    <span>Editar / Calibrar Insumo #{insumoAEditar.id || insumoAEditar.insumoId}</span>
                                </h3>
                                <p className="text-xs text-slate-500 m-0 mt-0.5">
                                    Actualiza los parámetros base, unidad de medida o costos del material.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => {
                                    onClose();
                                }}
                                className="text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 rounded-md p-1.5 transition-colors cursor-pointer text-sm font-bold"
                                title="Cerrar ventana"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        {/* Formulario de Edición */}
                        <form onSubmit={handleGuardarEdicionInsumo} className="p-5 flex flex-col gap-4">
                            <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                Nombre del Material / Insumo:
                                <Input
                                    type="text"
                                    required
                                    value={editInsNombre}
                                    onChange={(e) => setEditInsNombre(e.target.value)}
                                    placeholder="Nombre del insumo"
                                    className="bg-white"
                                />
                            </label>

                            <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                Unidad de Medida:
                                <select
                                    value={editInsUnidad}
                                    onChange={(e) => setEditInsUnidad(e.target.value)}
                                    className="w-full h-9 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm shadow-sm focus:outline-none"
                                >
                                    {opcionesUnidades.map((u) => (
                                        <option key={u.valor} value={u.valor}>
                                            {u.etiqueta}
                                        </option>
                                    ))}
                                </select>
                            </label>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    Stock de Seguridad (Mínimo):
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={editInsStockSeg}
                                        onChange={(e) => setEditInsStockSeg(e.target.value)}
                                        placeholder="0"
                                        className="bg-white"
                                    />
                                    <span className="text-[10px] text-slate-400">Punto de alerta para reposición</span>
                                </label>

                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    Costo Unitario Base / Ref. (Bs):
                                    <Input
                                        type="number"
                                        step="0.0001"
                                        min="0"
                                        value={editInsCostoUni}
                                        onChange={(e) => setEditInsCostoUni(e.target.value)}
                                        placeholder="0"
                                        className="bg-white"
                                    />
                                    <span className="text-[10px] text-slate-400">Permite 0 si aún están cotizando</span>
                                </label>
                            </div>

                            <div className="flex items-center gap-2 py-0.5">
                                <input
                                    type="checkbox"
                                    id="checkEditInsVencimientoModal"
                                    checked={editInsTieneVencimiento}
                                    onChange={(e) => {
                                        setEditInsTieneVencimiento(e.target.checked);
                                        if (!e.target.checked) setEditInsFechaVencimiento('');
                                    }}
                                    className="rounded border-slate-300 text-sky-600 focus:ring-sky-500 cursor-pointer"
                                />
                                <label htmlFor="checkEditInsVencimientoModal" className="text-xs font-medium text-slate-700 cursor-pointer">
                                    ¿Tiene fecha de vencimiento?
                                </label>
                            </div>
                            {editInsTieneVencimiento && (
                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    Fecha de Vencimiento:
                                    <Input
                                        type="date"
                                        required={editInsTieneVencimiento}
                                        value={editInsFechaVencimiento}
                                        onChange={(e) => setEditInsFechaVencimiento(e.target.value)}
                                        className="bg-white"
                                    />
                                </label>
                            )}

                            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-600 flex flex-col gap-1">
                                <div className="flex justify-between">
                                    <span>Stock físico actual:</span>
                                    <strong className="text-slate-800">{insumoAEditar.stock_actual ?? insumoAEditar.stockActual ?? 0} {editInsUnidad}</strong>
                                </div>
                                <span className="text-[11px] text-slate-500">
                                    Nota: Si modificas el costo unitario, se recalculará automáticamente en cascada el costo de todas las recetas y combos que utilicen este insumo.
                                </span>
                            </div>

                            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
                                <Button
                                    type="button"
                                    variant="outline"
                                    onClick={() => {
                                        onClose();
                                    }}
                                >
                                    Cancelar
                                </Button>
                                <Button
                                    type="submit"
                                    disabled={guardandoEdicionInsumo}
                                    className="bg-blue-600 hover:bg-blue-700 text-white font-bold gap-1.5"
                                >
                                    <Save className="w-4 h-4" />
                                    <span>{guardandoEdicionInsumo ? 'Guardando...' : 'Guardar Cambios'}</span>
                                </Button>
                            </div>
                        </form>
                    </div>
                </div>
    );
}
