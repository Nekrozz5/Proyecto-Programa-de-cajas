'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { corregirCompraInsumoAction } from '../../../server/actions/inventario.actions';

export default function FormularioCorregirCompra({ compra, onClose, limpiarAlertas, setMensaje, setError, cargarTodo }) {
    const [cantidadCorregida, setCantidadCorregida] = useState(String(compra.cantidad));
    const [costoCorregido, setCostoCorregido] = useState(String(compra.monto_total));
    const [motivoCorreccionCompra, setMotivoCorreccionCompra] = useState('');

    async function handleCorregirCompra(e) {
        e.preventDefault();
        limpiarAlertas?.();
        try {
            const res = await corregirCompraInsumoAction({
                insumoId: compra.insumo_id,
                compraId: compra.id,
                cantidadNueva: Number(cantidadCorregida),
                costoNuevo: Number(costoCorregido),
                motivo: motivoCorreccionCompra.trim()
            });
            if (!res.ok) throw new Error(res.error || 'No se pudo corregir la compra.');
            setMensaje?.(`Compra corregida. Nuevo stock: ${res.data.correccion.stockFinal}; CPP: Bs ${res.data.correccion.cppFinal.toFixed(6)}.`);
            onClose();
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    return (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-xl shadow-2xl border border-amber-200 max-w-lg w-full overflow-hidden">
                <div className="px-5 py-4 border-b border-amber-100 bg-amber-50">
                    <h3 className="text-base font-bold text-amber-950 m-0">Corregir digitación de compra #{compra.id}</h3>
                    <p className="text-xs text-amber-800 m-0 mt-1">Solo corrige el registro interno. La factura original no cambia. Ventas previas conservan su costo congelado.</p>
                </div>
                <form onSubmit={handleCorregirCompra} className="p-5 flex flex-col gap-3">
                    <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">Cantidad base corregida ({compra.unidad_medida}):
                        <Input type="number" min="0.0001" step="0.0001" required value={cantidadCorregida} onChange={(e) => setCantidadCorregida(e.target.value)} />
                    </label>
                    <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">Costo total pagado correcto (Bs):
                        <Input type="number" min="0" step="0.01" required value={costoCorregido} onChange={(e) => setCostoCorregido(e.target.value)} />
                    </label>
                    <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">Motivo obligatorio:
                        <Input required minLength={3} value={motivoCorreccionCompra} onChange={(e) => setMotivoCorreccionCompra(e.target.value)} placeholder="Ej. Se digitó 450 en vez de 45" />
                    </label>
                    <p className="m-0 rounded bg-slate-50 p-2 text-xs text-slate-600">La corrección se bloquea si existe otra compra o ajuste de costo posterior, o si el stock no permite reducir la cantidad.</p>
                    <div className="flex justify-end gap-2">
                        <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
                        <Button type="submit" className="bg-amber-700 text-white hover:bg-amber-800">Registrar corrección</Button>
                    </div>
                </form>
            </div>
        </div>
    );
}
