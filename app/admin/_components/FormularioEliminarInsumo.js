'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Trash2, AlertTriangle, X } from 'lucide-react';
import { eliminarInsumoAction } from '../../../server/actions/inventario.actions';

export default function FormularioEliminarInsumo({ insumoAEliminar, onClose, limpiarAlertas, setMensaje, setError, cargarTodo }) {
    const [motivoEliminarInsumo, setMotivoEliminarInsumo] = useState('');
    const [eliminandoInsumo, setEliminandoInsumo] = useState(false);

    async function handleConfirmarEliminarInsumo(e) {
        e.preventDefault();
        const motivo = motivoEliminarInsumo.trim();
        if (!motivo || motivo.length < 3) {
            setError?.('Es obligatorio ingresar una justificación o motivo para dar de baja el insumo (mínimo 3 caracteres).');
            return;
        }

        limpiarAlertas?.();
        setEliminandoInsumo(true);
        try {
            const id = insumoAEliminar.insumoId || insumoAEliminar.id;
            const res = await eliminarInsumoAction({
                insumoId: Number(id),
                motivo
            });

            if (!res.ok) throw new Error(res.error || 'Error al eliminar el insumo.');

            setMensaje?.(`Insumo "${insumoAEliminar.nombre}" dado de baja exitosamente. Motivo: ${motivo}`);
            onClose();
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        } finally {
            setEliminandoInsumo(false);
        }
    }

    return (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150">
                    <div className="bg-white rounded-xl shadow-2xl border border-red-200 max-w-md w-full flex flex-col overflow-hidden">
                        <div className="px-5 py-4 border-b border-red-100 bg-red-50/70 flex justify-between items-center shrink-0">
                            <div className="flex items-center gap-2">
                                <Trash2 className="w-5 h-5 text-red-700" />
                                <div>
                                    <h3 className="text-base font-bold text-red-900 m-0">
                                        Eliminar Material / Insumo
                                    </h3>
                                    <p className="text-xs text-red-700 m-0">
                                        Baja justificada de #{insumoAEliminar.id || insumoAEliminar.insumoId} - {insumoAEliminar.nombre}
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => {
                                    onClose();
                                }}
                                className="text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 rounded-md p-1.5 transition-colors cursor-pointer text-sm font-bold"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                        <form onSubmit={handleConfirmarEliminarInsumo} className="p-5 flex flex-col gap-3.5">
                            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
                                <p className="m-0 font-semibold mb-1 flex items-center gap-1.5">
                                    <AlertTriangle className="w-4 h-4 text-amber-700" />
                                    <span>Confirmación y Justificación Obligatoria:</span>
                                </p>
                                <p className="m-0">
                                    ¿Está seguro de eliminar el insumo <strong>&ldquo;{insumoAEliminar.nombre}&rdquo;</strong>?
                                    {Number(insumoAEliminar.stock_actual ?? insumoAEliminar.stockActual ?? 0) > 0 && (
                                        <span className="block mt-1 text-red-800 font-medium">
                                            El insumo cuenta actualmente con {insumoAEliminar.stock_actual ?? insumoAEliminar.stockActual} {insumoAEliminar.unidad_medida || insumoAEliminar.unidad} en almacén. Se registrará la baja con este justificativo en el Kardex.
                                        </span>
                                    )}
                                </p>
                            </div>
                            <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                <span>Motivo o Justificación de la Eliminación (Obligatorio):</span>
                                <Input
                                    type="text"
                                    required
                                    minLength={3}
                                    placeholder="Ej. Insumo vencido descontinuado, cambio de menú, etc."
                                    value={motivoEliminarInsumo}
                                    onChange={(e) => setMotivoEliminarInsumo(e.target.value)}
                                    className="bg-white text-xs h-9"
                                    autoFocus
                                />
                                <span className="text-[10px] text-slate-400">
                                    Debe ingresar una justificación válida para auditoría interna.
                                </span>
                            </label>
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
                                    disabled={eliminandoInsumo || !motivoEliminarInsumo || motivoEliminarInsumo.trim().length < 3}
                                    className="bg-red-600 hover:bg-red-700 text-white font-bold gap-1.5"
                                >
                                    <Trash2 className="w-4 h-4" />
                                    <span>{eliminandoInsumo ? 'Eliminando...' : 'Confirmar Eliminación'}</span>
                                </Button>
                            </div>
                        </form>
                    </div>
                </div>
    );
}
