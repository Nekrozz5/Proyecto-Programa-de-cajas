'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Edit2, X, Check, Tag, Plus, Save } from 'lucide-react';
import { actualizarProductoAction } from '../../../server/actions/catalogo.actions';
import { calcularCostoProducto } from './calcularCostoProducto';

export function CampoCodigoBarras({ valor, cambiar, guardando, edicion = false }) {
    return (
        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-slate-700">
            Código de barras (opcional)
            <Input
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="Escanea, pega o escribe el código"
                pattern="[!-~]{1,128}"
                title="Usa de 1 a 128 caracteres ASCII visibles, sin espacios."
                value={valor}
                disabled={guardando}
                onChange={e => cambiar(e.target.value)}
                onKeyDown={e => {
                    // El sufijo del lector no debe guardar el formulario.
                    if (e.key === 'Enter') e.preventDefault();
                }}
                onPaste={e => {
                    // Un input de una línea uniría silenciosamente varios códigos.
                    if (/[\r\n]/.test(e.clipboardData.getData('text'))) {
                        e.preventDefault();
                        e.currentTarget.setCustomValidity('Pega un solo código sin saltos de línea.');
                        e.currentTarget.reportValidity();
                        e.currentTarget.setCustomValidity('');
                    }
                }}
                className="bg-white font-mono placeholder:font-sans"
            />
            <span className="text-xs font-normal text-slate-500">
                Hasta 128 caracteres sin espacios. {edicion && 'Déjalo vacío para retirar el código.'}
            </span>
        </label>
    );
}

export default function FormularioEditarProducto({ productoAEditar, datos, onClose, cargarTodo, setMensaje, setError, limpiarAlertas, obtenerUnidadesCompatibles, convertirMedidaReceta }) {
    const [editNombre, setEditNombre] = useState(productoAEditar.nombre || '');
    const [codigoBarras, setCodigoBarras] = useState(productoAEditar.codigo_barras ?? '');
    const [errorGuardado, setErrorGuardado] = useState('');
    const [editPrecio, setEditPrecio] = useState(productoAEditar.precio != null ? String(productoAEditar.precio) : '0');
    const [editCategorias, setEditCategorias] = useState(
        typeof productoAEditar.categoria === 'string'
            ? productoAEditar.categoria.split(',').map((c) => c.trim()).filter(Boolean)
            : []
    );
    const [editFilasReceta, setEditFilasReceta] = useState(() => {
        if (productoAEditar.tipo_inventario !== 'receta') return [];
        const filas = (productoAEditar.receta || []).map((r) => {
            const ins = (datos?.insumos || []).find((i) => Number(i.id) === Number(r.insumo_id));
            return {
                insumoId: String(r.insumo_id),
                cantidad: String(r.cantidad_requerida || ''),
                unidadReceta: r.insumo_unidad || ins?.unidad_medida || 'unidades'
            };
        });
        if (filas.length) return filas;
        const primerInsumo = (datos?.insumos || [])[0];
        return [{
            insumoId: primerInsumo ? String(primerInsumo.id) : '',
            cantidad: '',
            unidadReceta: primerInsumo ? primerInsumo.unidad_medida : 'unidades'
        }];
    });
    const [guardandoEdicion, setGuardandoEdicion] = useState(false);

    const costoEstimadoEdit = calcularCostoProducto({
        tipo: productoAEditar.tipo_inventario, insumos: datos?.insumos,
        filasReceta: editFilasReceta, costoActual: productoAEditar.costo,
        convertirMedida: convertirMedidaReceta
    });
    const gananciaEstimadaEdit = Number(editPrecio || 0) - costoEstimadoEdit;
    const margenPorcentajeEdit = Number(editPrecio) > 0 ? (gananciaEstimadaEdit / Number(editPrecio)) * 100 : 0;

    function toggleCategoriaEdit(nomCat) {
        if (!nomCat) return;
        setEditCategorias((prev) => {
            const existe = prev.some((c) => c.toLowerCase() === nomCat.toLowerCase());
            return existe ? prev.filter((c) => c.toLowerCase() !== nomCat.toLowerCase()) : [...prev, nomCat];
        });
    }

    function agregarFilaRecetaEdit() {
        if (editFilasReceta.length >= 30) {
            setError?.('Límite alcanzado: una receta no puede tener más de 30 insumos.');
            return;
        }
        const primerInsumo = (datos?.insumos || [])[0];
        setEditFilasReceta([
            ...editFilasReceta,
            {
                insumoId: primerInsumo ? String(primerInsumo.id) : '',
                cantidad: '',
                unidadReceta: primerInsumo ? primerInsumo.unidad_medida : 'unidades'
            }
        ]);
    }

    function quitarFilaRecetaEdit(index) {
        if (editFilasReceta.length <= 1) return;
        setEditFilasReceta(editFilasReceta.filter((_, i) => i !== index));
    }

    function cambiarFilaRecetaEdit(index, campo, valor) {
        const copia = [...editFilasReceta];
        copia[index] = { ...copia[index], [campo]: valor };
        if (campo === 'insumoId') {
            const ins = (datos?.insumos || []).find((i) => String(i.id) === String(valor));
            if (ins) copia[index].unidadReceta = ins.unidad_medida;
        }
        setEditFilasReceta(copia);
    }

    async function handleGuardarEdicionProducto(e) {
        e.preventDefault();
        if (guardandoEdicion) return;
        setErrorGuardado('');
        limpiarAlertas?.();
        const nom = editNombre.trim();
        if (!nom) {
            setError?.('El nombre del producto no puede estar vacío.');
            return;
        }
        const precioNum = Number(editPrecio);
        if (!Number.isFinite(precioNum) || precioNum < 0) {
            setError?.('El precio debe ser un número mayor o igual a 0.');
            return;
        }
        const payload = {
            productoId: productoAEditar.id,
            nombre: nom,
            precio: precioNum,
            categorias: editCategorias
        };
        if (codigoBarras !== (productoAEditar.codigo_barras ?? '')) {
            payload.codigoBarras = codigoBarras || null;
        }
        if (productoAEditar.tipo_inventario === 'receta') {
            const insumosLimpio = editFilasReceta
                .filter((f) => f.insumoId && Number(f.cantidad) > 0)
                .map((f) => ({
                    insumoId: Number(f.insumoId),
                    cantidad: Number(f.cantidad),
                    unidadReceta: f.unidadReceta || null
                }));
            if (insumosLimpio.length === 0) {
                setError?.('Debes incluir al menos un insumo con cantidad mayor a 0 para la receta.');
                return;
            }
            if (insumosLimpio.length > 30) {
                setError?.('Límite excedido: No se pueden agregar más de 30 insumos en una receta.');
                return;
            }
            payload.insumosReceta = insumosLimpio;
        }
        try {
            setGuardandoEdicion(true);
            const res = await actualizarProductoAction(payload);
            if (!res.ok) {
                setErrorGuardado(res.error || 'Error al actualizar el producto.');
                return;
            }
            setMensaje?.(`Producto "${nom}" actualizado con éxito.`);
            await cargarTodo?.();
            onClose();
        } catch {
            setErrorGuardado('No se pudo confirmar el cambio. Revisa el catálogo antes de reintentar.');
        } finally {
            setGuardandoEdicion(false);
        }
    }

    return (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150">
                    <div role="dialog" aria-labelledby="titulo-editar-producto" className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden">
                        {/* Cabecera del Modal */}
                        <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex justify-between items-center shrink-0">
                            <div>
                                <h3 id="titulo-editar-producto" className="text-base font-bold text-slate-900 flex flex-wrap items-center gap-2 m-0">
                                    <Edit2 className="w-4 h-4 text-sky-600" />
                                    <span>Editar Producto #{productoAEditar.id}</span>
                                    <Badge variant="outline" className="text-[11px] capitalize bg-white text-slate-700">
                                        {productoAEditar.tipo_inventario === 'receta' ? 'Receta / Reventa' : productoAEditar.tipo_inventario === 'combo' ? 'Combo' : 'Libre'}
                                    </Badge>
                                </h3>
                                <p className="text-xs text-slate-500 m-0 mt-0.5">
                                    Modifica los datos del producto, precios o proporciones de insumos de su receta.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => {
                                    onClose();
                                }}
                                className="text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 rounded-md p-1.5 transition-colors cursor-pointer text-sm flex items-center justify-center"
                                title="Cerrar ventana"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        {/* Formulario de Edición */}
                        <form onSubmit={handleGuardarEdicionProducto} className="p-5 overflow-y-auto flex-1 flex flex-col gap-4 text-slate-800">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    Nombre del Producto:
                                    <Input
                                        type="text"
                                        required
                                        value={editNombre}
                                        onChange={(e) => setEditNombre(e.target.value)}
                                        className="bg-white h-9"
                                    />
                                </label>

                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    Precio de Venta al Público (Bs):
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        placeholder="Ej. 0.00 o 25.00"
                                        required
                                        value={editPrecio}
                                        onChange={(e) => setEditPrecio(e.target.value)}
                                        className="bg-white h-9"
                                    />
                                </label>
                            </div>

                            <CampoCodigoBarras valor={codigoBarras} cambiar={setCodigoBarras} guardando={guardandoEdicion} edicion />

                            {/* Categorías del Producto */}
                            <div>
                                <span className="text-xs font-bold text-slate-700 block mb-1">
                                    Categorías Asignadas:
                                </span>
                                <div className="flex gap-1.5 flex-wrap items-center p-2.5 bg-slate-50 rounded-lg border border-slate-200 min-h-[40px]">
                                    {(!datos?.categorias || datos.categorias.length === 0) ? (
                                        <div className="text-xs text-slate-400">No hay categorías registradas.</div>
                                    ) : (
                                        datos.categorias.map((cat) => {
                                            const seleccionada = editCategorias.some(
                                                (c) => c.toLowerCase() === cat.nombre?.toLowerCase()
                                            );
                                            return (
                                                <button
                                                    key={cat.id || cat.nombre}
                                                    type="button"
                                                    onClick={() => toggleCategoriaEdit(cat.nombre)}
                                                    className={`px-2.5 py-0.5 rounded-full text-xs font-bold flex items-center gap-1 transition-all ${
                                                        seleccionada
                                                            ? 'bg-sky-600 text-white shadow-sm'
                                                            : 'bg-white text-slate-700 border border-slate-300 hover:border-slate-400'
                                                    }`}
                                                >
                                                    {seleccionada ? (
                                                        <Check className="w-3 h-3" />
                                                    ) : (
                                                        <Tag className="w-3 h-3 text-slate-400" />
                                                    )}
                                                    <span>{cat.nombre}</span>
                                                </button>
                                            );
                                        })
                                    )}
                                </div>
                                {editCategorias.length > 0 && (
                                    <div className="flex justify-between items-center mt-1">
                                        <span className="text-[11px] text-sky-700 font-medium">
                                            Asignadas: <strong>{editCategorias.join(', ')}</strong>
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => setEditCategorias([])}
                                            className="text-[11px] text-slate-500 hover:text-slate-700 underline"
                                        >
                                            Limpiar selección
                                        </button>
                                    </div>
                                )}
                            </div>

                            <p className="text-xs text-slate-500">El stock de seguridad y el vencimiento informativo se editan en el insumo, desde Inventario.</p>

                            {/* Modificación de Receta */}
                            {productoAEditar.tipo_inventario === 'receta' && (
                                <div className="bg-slate-50 p-3.5 rounded-lg border border-slate-200 flex flex-col gap-2">
                                    <div className="flex justify-between items-center mb-1">
                                        <span className="text-xs font-bold text-slate-800">
                                            Insumos y Materiales de la Receta:
                                        </span>
                                        <span className={`text-xs font-bold ${editFilasReceta.length >= 30 ? 'text-red-600' : 'text-sky-700'}`}>
                                            {editFilasReceta.length} / 30 insumos
                                        </span>
                                    </div>

                                    {editFilasReceta.map((fila, index) => {
                                        const insSel = (datos?.insumos || []).find((i) => String(i.id) === String(fila.insumoId));
                                        const unidadAlm = insSel ? insSel.unidad_medida : 'unidades';
                                        const opcionesComp = obtenerUnidadesCompatibles(unidadAlm);
                                        return (
                                            <div key={index} className="grid grid-cols-[1.4fr_1fr_1fr_32px] gap-1.5 items-center">
                                                <select
                                                    required
                                                    value={fila.insumoId}
                                                    onChange={(e) => cambiarFilaRecetaEdit(index, 'insumoId', e.target.value)}
                                                    className="h-8 rounded border border-slate-300 bg-white px-1 text-xs"
                                                >
                                                    <option value="">-- Insumo --</option>
                                                    {(datos?.insumos || []).map((i) => (
                                                        <option key={i.id} value={i.id}>
                                                            {i.nombre} ({i.unidad_medida})
                                                        </option>
                                                    ))}
                                                </select>

                                                <Input
                                                    type="number"
                                                    step="0.001"
                                                    min="0.001"
                                                    required
                                                    placeholder="Cantidad"
                                                    value={fila.cantidad}
                                                    onChange={(e) => cambiarFilaRecetaEdit(index, 'cantidad', e.target.value)}
                                                    className="h-8 text-xs bg-white"
                                                />

                                                <select
                                                    value={fila.unidadReceta || unidadAlm}
                                                    onChange={(e) => cambiarFilaRecetaEdit(index, 'unidadReceta', e.target.value)}
                                                    className="h-8 rounded border border-slate-300 bg-white px-1 text-xs"
                                                >
                                                    {opcionesComp.map((o) => (
                                                        <option key={o.valor} value={o.valor}>{o.etiqueta}</option>
                                                    ))}
                                                </select>

                                                <button
                                                    type="button"
                                                    disabled={editFilasReceta.length <= 1}
                                                    onClick={() => quitarFilaRecetaEdit(index)}
                                                    className="h-8 w-8 rounded bg-red-50 text-red-600 hover:bg-red-100 flex items-center justify-center text-xs disabled:opacity-40 cursor-pointer"
                                                    title="Quitar este insumo"
                                                >
                                                    <X className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        );
                                    })}

                                    <Button
                                        type="button"
                                        variant="outline"
                                        disabled={editFilasReceta.length >= 30}
                                        onClick={agregarFilaRecetaEdit}
                                        className="w-full h-8 border-dashed text-xs text-sky-700 hover:bg-sky-50 font-bold mt-1 flex items-center justify-center gap-1"
                                    >
                                        <Plus className="w-3.5 h-3.5" />
                                        <span>Agregar otro insumo ({editFilasReceta.length}/30)</span>
                                    </Button>
                                </div>
                            )}

                            {/* Panel de cálculo en vivo de costo y margen */}
                            <div className="bg-emerald-50/60 p-3.5 rounded-lg border border-emerald-200 flex justify-around items-center text-center">
                                <div>
                                    <div className="text-[10px] text-emerald-800 uppercase font-bold">Costo Estimado</div>
                                    <div className="text-lg font-bold text-emerald-700">
                                        Bs {costoEstimadoEdit.toFixed(2)}
                                    </div>
                                </div>
                                <div className="border-l border-emerald-300 h-8" />
                                <div>
                                    <div className="text-[10px] text-emerald-800 uppercase font-bold">Ganancia Estimada</div>
                                    <div className={`text-lg font-bold ${gananciaEstimadaEdit >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                                        Bs {gananciaEstimadaEdit.toFixed(2)}
                                    </div>
                                </div>
                                <div className="border-l border-emerald-300 h-8" />
                                <div>
                                    <div className="text-[10px] text-emerald-800 uppercase font-bold">Margen Comercial</div>
                                    <div className={`text-lg font-bold ${margenPorcentajeEdit >= 0 ? 'text-sky-700' : 'text-red-700'}`}>
                                        {margenPorcentajeEdit.toFixed(1)}%
                                    </div>
                                </div>
                            </div>

                            {errorGuardado && <p role="alert" className="text-sm font-medium text-red-700">{errorGuardado}</p>}
                            {/* Botones de Acción */}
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
                                    disabled={guardandoEdicion}
                                    className="bg-blue-600 hover:bg-blue-700 text-white font-bold flex items-center gap-1.5"
                                >
                                    <Save className="w-4 h-4" />
                                    <span>{guardandoEdicion ? 'Guardando...' : 'Guardar Cambios'}</span>
                                </Button>
                            </div>
                        </form>
                    </div>
                </div>
    );
}
