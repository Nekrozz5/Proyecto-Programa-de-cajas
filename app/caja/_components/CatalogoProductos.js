'use client';

import { useState, useMemo, useEffect, useRef } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Search, Tag, LayoutGrid, Sparkles, Check, X, AlertTriangle, Calendar, Star } from 'lucide-react';
import { guardarFavoritos, leerFavoritos, normalizarIdFavorito } from '../_lib/favoritos';

// Al cobrar se desmonta el catálogo. Conservamos en esta pestaña solo las
// escrituras fallidas, separadas por negocio y operador, hasta que se guarden.
const favoritosPendientes = new Map();

function cargarFavoritos(clave) {
    const pendientes = favoritosPendientes.get(clave);
    if (pendientes) return pendientes;
    try {
        return { ids: leerFavoritos(clave), error: null };
    } catch {
        return { ids: [], error: 'lectura' };
    }
}

function persistirFavoritos(clave, ids) {
    try {
        guardarFavoritos(clave, ids);
        favoritosPendientes.delete(clave);
        return { ids, error: null };
    } catch {
        const pendientes = { ids, error: 'escritura' };
        favoritosPendientes.set(clave, pendientes);
        return pendientes;
    }
}

function obtenerEstadoVencimiento(fechaStr) {
    if (!fechaStr) return { estado: 'normal', dias: 999, clase: '', label: '' };
    try {
        const [y, m, d] = fechaStr.split('-').map(Number);
        const fecha = new Date(y, m - 1, d);
        const hoy = new Date();
        hoy.setHours(0, 0, 0, 0);
        const dias = Math.ceil((fecha.getTime() - hoy.getTime()) / (1000 * 60 * 60 * 24));
        if (dias < 0) {
            return { estado: 'vencido', dias, clase: 'bg-rose-100 text-rose-800 border-rose-300', label: 'Vencido' };
        }
        if (dias <= 30) {
            return { estado: 'proximo', dias, clase: 'bg-amber-100 text-amber-900 border-amber-300 font-bold', label: `${dias}d para vencer` };
        }
        return { estado: 'normal', dias, clase: 'bg-slate-100 text-slate-700 border-slate-200', label: `Vence ${fechaStr}` };
    } catch {
        return { estado: 'normal', dias: 999, clase: '', label: '' };
    }
}

export default function CatalogoProductos({
    productos = [],
    categorias = [],
    carrito = [],
    claveFavoritos,
    catalogoConfirmado,
    captura,
    onSeleccionarProducto
}) {
    const [busquedaPOS, setBusquedaPOS] = useState('');
    const [categoriasSeleccionadas, setCategoriasSeleccionadas] = useState([]);
    const [favoritos, setFavoritos] = useState(null);
    const [soloFavoritos, setSoloFavoritos] = useState(false);
    const filtroFavoritos = useRef(null);
    const favoritosCargados = Boolean(claveFavoritos && favoritos && favoritos.error !== 'lectura');

    useEffect(() => {
        if (claveFavoritos) setFavoritos(cargarFavoritos(claveFavoritos));
    }, [claveFavoritos]);

    const idsFavoritos = useMemo(() => new Set(favoritos?.ids), [favoritos]);
    const idsActivos = useMemo(() => new Set(productos.map(p => normalizarIdFavorito(p.id))), [productos]);

    useEffect(() => {
        if (!favoritosCargados || !catalogoConfirmado) return;
        const depurados = favoritos.ids.filter(id => idsActivos.has(id));
        if (depurados.length !== favoritos.ids.length) {
            setFavoritos(persistirFavoritos(claveFavoritos, depurados));
        }
    }, [catalogoConfirmado, claveFavoritos, favoritos, favoritosCargados, idsActivos]);

    function alternarFavorito(id, marcado) {
        if (!favoritosCargados || !idsActivos.has(id)) return;
        const ids = marcado ? favoritos.ids.filter(actual => actual !== id) : [...favoritos.ids, id];
        if (soloFavoritos && marcado) filtroFavoritos.current?.focus();
        setFavoritos(persistirFavoritos(claveFavoritos, ids));
    }

    function toggleFiltroCategoria(nombreCat) {
        const nomLower = nombreCat.toLowerCase();
        setCategoriasSeleccionadas((prev) => {
            const existe = prev.some((c) => c.toLowerCase() === nomLower);
            if (existe) {
                return prev.filter((c) => c.toLowerCase() !== nomLower);
            } else {
                return [...prev, nombreCat];
            }
        });
    }

    function resetearFiltroCategorias() {
        setCategoriasSeleccionadas([]);
    }

    const listaCategoriasDisponibles = useMemo(() => {
        const catsMap = new Map();
        (categorias || []).forEach((c) => {
            if (c.nombre && c.nombre.trim()) {
                const nomLimpio = c.nombre.trim();
                catsMap.set(nomLimpio.toLowerCase(), nomLimpio);
            }
        });
        (productos || []).forEach((p) => {
            if (p.categoria && typeof p.categoria === 'string') {
                p.categoria.split(',').forEach((c) => {
                    const nomLimpio = c.trim();
                    if (nomLimpio && nomLimpio.toLowerCase() !== 'todas') {
                        if (!catsMap.has(nomLimpio.toLowerCase())) {
                            catsMap.set(nomLimpio.toLowerCase(), nomLimpio);
                        }
                    }
                });
            }
        });
        return Array.from(catsMap.values()).sort((a, b) => a.localeCompare(b));
    }, [categorias, productos]);

    const productosSinCategoria = useMemo(() => {
        return productos.filter((p) => !p.categoria || p.categoria.trim() === '');
    }, [productos]);

    const productosFiltrados = useMemo(() => {
        return productos.filter((p) => {
            // Si es un combo con vigencia y no está vigente, no mostrarlo en el mostrador del POS
            if (p.tipo_inventario === 'combo' && p.esta_vigente === false) {
                return false;
            }

            if (soloFavoritos && !idsFavoritos.has(normalizarIdFavorito(p.id))) return false;

            if (busquedaPOS.trim()) {
                const termino = busquedaPOS.toLowerCase();
                const coincideNombre = (p.nombre || '').toLowerCase().includes(termino);
                const coincideCat = (p.categoria || '').toLowerCase().includes(termino);
                if (!coincideNombre && !coincideCat) return false;
            }

            if (categoriasSeleccionadas.length === 0) return true;
            const catsProd = (p.categoria || '')
                .split(',')
                .map((c) => c.trim().toLowerCase())
                .filter(Boolean);

            return categoriasSeleccionadas.some((catSel) => {
                const catSelLower = catSel.toLowerCase();
                if (catSelLower === 'sin categoría' || catSelLower === 'sin categoria') {
                    return catsProd.length === 0;
                }
                return catsProd.includes(catSelLower);
            });
        });
    }, [productos, busquedaPOS, categoriasSeleccionadas, idsFavoritos, soloFavoritos]);

    function contarProductosEnCategoria(catNombre) {
        const catLower = catNombre.toLowerCase();
        return productos.filter((p) => {
            const cats = (p.categoria || '').split(',').map((c) => c.trim().toLowerCase());
            return cats.includes(catLower);
        }).length;
    }

    const cantidadesEnCarritoMap = useMemo(() => {
        const mapa = new Map();
        (carrito || []).forEach((item) => {
            if (item && item.productoId) {
                const actual = mapa.get(item.productoId) || 0;
                mapa.set(item.productoId, actual + (Number(item.cantidad) || 0));
            }
        });
        return mapa;
    }, [carrito]);

    return (
        <Card className="shadow-sm border-slate-200">
            <CardHeader className="p-4 sm:p-5 pb-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <CardTitle className="text-xl font-bold text-slate-900 tracking-tight">
                            Catálogo de Productos
                        </CardTitle>
                        <p className="text-xs text-slate-500 mt-0.5">
                            {productosFiltrados.length} de {productos.length} producto(s) visible(s)
                        </p>
                    </div>

                    {/* Buscador Rápido en POS */}
                    <div className="relative w-full sm:w-64">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <Input
                            data-pos-buscar
                            type="text"
                            aria-label="Buscar producto"
                            placeholder="Buscar producto..."
                            value={busquedaPOS}
                            onChange={(e) => setBusquedaPOS(e.target.value)}
                            className="h-10 pl-9 pr-8 text-sm bg-white border-slate-300 rounded-lg focus-visible:ring-sky-500"
                        />
                        {busquedaPOS && (
                            <button
                                type="button"
                                onClick={() => setBusquedaPOS('')}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1 rounded-full text-xs min-h-[28px] min-w-[28px] flex items-center justify-center transition-colors"
                                title="Limpiar búsqueda"
                            >
                                <X className="w-3.5 h-3.5" />
                            </button>
                        )}
                    </div>
                </div>
            </CardHeader>

            <CardContent className="p-4 sm:p-5 pt-0">
                {captura}
                {claveFavoritos && (
                    <div className="mb-3 flex flex-wrap items-center gap-2">
                        <Button
                            ref={filtroFavoritos}
                            type="button"
                            variant={soloFavoritos ? 'default' : 'outline'}
                            aria-pressed={soloFavoritos}
                            disabled={!favoritosCargados}
                            onClick={() => setSoloFavoritos(activo => !activo)}
                            className="min-h-[44px] gap-2"
                        >
                            <Star aria-hidden="true" className={soloFavoritos ? 'fill-current' : ''} />
                            Favoritos
                        </Button>
                        {!favoritos && <p role="status" className="text-sm text-slate-600">Cargando favoritos…</p>}
                        {favoritos?.error && (
                            <>
                                <p role="status" className="text-sm text-amber-800">
                                    {favoritos.error === 'lectura'
                                        ? 'No se pudieron cargar tus favoritos de este navegador. Puedes seguir vendiendo.'
                                        : 'No se guardaron tus favoritos en este navegador. Los cambios pueden perderse al salir.'}
                                </p>
                                <Button
                                    type="button"
                                    variant="outline"
                                    className="min-h-[44px]"
                                    onClick={() => setFavoritos(favoritos.error === 'lectura'
                                        ? cargarFavoritos(claveFavoritos)
                                        : persistirFavoritos(claveFavoritos, favoritos.ids))}
                                >
                                    Reintentar favoritos
                                </Button>
                            </>
                        )}
                    </div>
                )}
                {/* Barra de Categorías */}
                {(listaCategoriasDisponibles.length > 0 || productosSinCategoria.length > 0) && (
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 mb-4 space-y-2">
                        <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="flex items-center gap-2">
                                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                                    <Tag className="w-3.5 h-3.5 text-slate-500" />
                                    <span>Categorías:</span>
                                </div>
                                {categoriasSeleccionadas.length > 0 && (
                                    <Badge variant="secondary" className="bg-sky-100 text-sky-800 border-sky-200 text-[11px] font-semibold">
                                        {categoriasSeleccionadas.length} seleccionada{categoriasSeleccionadas.length > 1 ? 's' : ''}
                                    </Badge>
                                )}
                            </div>
                            {categoriasSeleccionadas.length > 0 && (
                                <button
                                    type="button"
                                    onClick={resetearFiltroCategorias}
                                    className="text-xs font-semibold text-rose-600 hover:text-rose-700 underline cursor-pointer min-h-[36px] px-2 flex items-center"
                                >
                                    Restablecer a todas
                                </button>
                            )}
                        </div>

                        <div className="flex gap-1.5 flex-wrap items-center">
                            <Button
                                type="button"
                                variant={categoriasSeleccionadas.length === 0 ? "default" : "outline"}
                                size="sm"
                                onClick={resetearFiltroCategorias}
                                className={`min-h-[40px] px-3.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    categoriasSeleccionadas.length === 0
                                        ? 'bg-sky-600 hover:bg-sky-700 text-white shadow-sm'
                                        : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                                }`}
                            >
                                <LayoutGrid className="w-3.5 h-3.5" />
                                <span>Todas ({productos.length})</span>
                            </Button>

                            {listaCategoriasDisponibles.map((catNombre) => {
                                const estaSeleccionada = categoriasSeleccionadas.some(
                                    (c) => c.toLowerCase() === catNombre.toLowerCase()
                                );
                                const cantidadEnCat = contarProductosEnCategoria(catNombre);

                                return (
                                    <Button
                                        key={catNombre}
                                        type="button"
                                        variant={estaSeleccionada ? "default" : "outline"}
                                        size="sm"
                                        onClick={() => toggleFiltroCategoria(catNombre)}
                                        className={`min-h-[40px] px-3.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                            estaSeleccionada
                                                ? 'bg-sky-600 hover:bg-sky-700 text-white shadow-sm'
                                                : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                                        }`}
                                    >
                                        {estaSeleccionada && <Check className="w-3.5 h-3.5 text-white" />}
                                        <span>{catNombre}</span>
                                        <span className={`text-[11px] px-1.5 py-0.5 rounded-full ${
                                            estaSeleccionada ? 'bg-sky-700/60 text-white' : 'bg-slate-100 text-slate-600'
                                        }`}>
                                            {cantidadEnCat}
                                        </span>
                                    </Button>
                                );
                            })}

                            {productosSinCategoria.length > 0 && (() => {
                                const estaSeleccionada = categoriasSeleccionadas.some(
                                    (c) => c.toLowerCase() === 'sin categoría' || c.toLowerCase() === 'sin categoria'
                                );
                                return (
                                    <Button
                                        type="button"
                                        variant={estaSeleccionada ? "default" : "outline"}
                                        size="sm"
                                        onClick={() => toggleFiltroCategoria('Sin categoría')}
                                        className={`min-h-[40px] px-3.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                            estaSeleccionada
                                                ? 'bg-sky-600 hover:bg-sky-700 text-white shadow-sm'
                                                : 'bg-white hover:bg-slate-100 text-slate-600 border-slate-300'
                                        }`}
                                    >
                                        {estaSeleccionada && <Check className="w-3.5 h-3.5 text-white" />}
                                        <span>Sin categoría</span>
                                        <span className={`text-[11px] px-1.5 py-0.5 rounded-full ${
                                            estaSeleccionada ? 'bg-sky-700/60 text-white' : 'bg-slate-100 text-slate-600'
                                        }`}>
                                            {productosSinCategoria.length}
                                        </span>
                                    </Button>
                                );
                            })()}
                        </div>
                    </div>
                )}

                {productos.length === 0 && !soloFavoritos ? (
                    <div className="text-center py-12 px-4 rounded-xl border-2 border-dashed border-slate-200 bg-slate-50">
                        <p className="text-slate-500 text-sm">No hay productos registrados. Créalos desde el Panel Admin.</p>
                    </div>
                ) : productosFiltrados.length === 0 ? (
                    <div className="text-center py-10 px-4 rounded-xl border-2 border-dashed border-slate-200 bg-slate-50">
                        <p className="text-slate-600 text-sm mb-3">
                            {soloFavoritos
                                ? idsFavoritos.size === 0
                                    ? 'Aún no tienes productos favoritos.'
                                    : 'No hay favoritos que coincidan con los filtros actuales.'
                                : busquedaPOS
                                ? <>No hay productos que coincidan con &ldquo;<strong>{busquedaPOS}</strong>&rdquo;.</>
                                : 'No hay productos registrados que coincidan con las categorías seleccionadas.'}
                        </p>
                        <Button
                            type="button"
                            variant="secondary"
                            onClick={() => {
                                setBusquedaPOS('');
                                resetearFiltroCategorias();
                                setSoloFavoritos(false);
                            }}
                            className="min-h-[44px] px-4 font-semibold text-xs"
                        >
                            Mostrar todos los productos
                        </Button>
                    </div>
                ) : (
                    /* Contenedor con Scroll Propio para Selección de Productos */
                    <div className="max-h-[620px] overflow-y-auto pr-1 pb-2">
                        <div className="grid grid-cols-1 min-[400px]:grid-cols-2 md:grid-cols-3 2xl:grid-cols-4 gap-3">
                            {productosFiltrados.map((p) => {
                                const cantidadEnCarrito = cantidadesEnCarritoMap.get(p.id) || 0;
                                const esLibre = p.tipo_inventario === 'libre' || p.unidades_disponibles === null || p.unidades_disponibles === Infinity;
                                const disponiblesRestantes = esLibre ? Infinity : Math.max(0, p.unidades_disponibles - cantidadEnCarrito);
                                const sinStock = !esLibre && disponiblesRestantes <= 0;
                                const tieneModificadores = p.grupos_modificadores && p.grupos_modificadores.length > 0;
                                const idFavorito = normalizarIdFavorito(p.id);
                                const esFavorito = idsFavoritos.has(idFavorito);

                                return (
                                    <div key={p.id} className="flex min-w-0 flex-col">
                                        <div
                                            role="button"
                                            aria-label={p.nombre}
                                            aria-disabled={sinStock}
                                            tabIndex={sinStock ? -1 : 0}
                                            onClick={() => !sinStock && onSeleccionarProducto && onSeleccionarProducto(p)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault();
                                                    if (!e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229 && !sinStock) {
                                                        onSeleccionarProducto?.(p);
                                                    }
                                                }
                                            }}
                                            className={`group relative flex flex-1 flex-col justify-between text-left p-3.5 rounded-xl border transition-all duration-150 min-h-[140px] select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-600 ${
                                                sinStock
                                                    ? 'bg-slate-50 border-slate-200 opacity-60 cursor-not-allowed'
                                                    : cantidadEnCarrito > 0
                                                        ? 'bg-sky-50/70 border-sky-500 ring-2 ring-sky-500/20 shadow-sm cursor-pointer hover:border-sky-400 hover:shadow-md active:scale-[0.99]'
                                                        : 'bg-white border-slate-200 hover:border-sky-300 hover:shadow-md shadow-sm cursor-pointer active:scale-[0.99]'
                                            }`}
                                        >
                                            {cantidadEnCarrito > 0 && (
                                                <Badge className="absolute top-2.5 right-2.5 bg-sky-600 hover:bg-sky-600 text-white font-bold text-[11px] px-2 py-0.5 shadow-sm pointer-events-none">
                                                    {cantidadEnCarrito} en pedido
                                                </Badge>
                                            )}

                                            {/* Contenido principal del producto */}
                                            <div className="w-full pointer-events-none">
                                                <div className="flex items-center gap-1.5 flex-wrap pr-14 mb-1">
                                                    <Badge variant="outline" className="text-[10px] text-slate-600 bg-slate-50 border-slate-200 px-1.5 py-0 font-medium max-w-[130px] truncate">
                                                        {(p.categoria && p.categoria.trim()) ? p.categoria : 'Sin categoría'}
                                                    </Badge>
                                                    <Badge variant="secondary" className="text-[10px] text-slate-500 bg-slate-100 border-0 px-1.5 py-0 font-normal capitalize">
                                                        {p.tipo_inventario}
                                                    </Badge>
                                                </div>

                                                {tieneModificadores && (
                                                    <div className="mt-1">
                                                        <Badge variant="outline" className="text-[10px] text-sky-700 bg-sky-50 border-sky-200 font-semibold px-1.5 py-0 inline-flex items-center gap-1">
                                                            <Sparkles className="w-2.5 h-2.5 text-sky-600" />
                                                            <span>Con opciones</span>
                                                        </Badge>
                                                    </div>
                                                )}

                                                {p.fecha_vencimiento && (() => {
                                                    const estadoV = obtenerEstadoVencimiento(p.fecha_vencimiento);
                                                    return (
                                                        <div className="mt-1">
                                                            <Badge
                                                                variant="outline"
                                                                className={`text-[10px] font-semibold px-1.5 py-0 inline-flex items-center gap-1 ${
                                                                    estadoV.estado === 'proximo'
                                                                        ? 'bg-amber-100 text-amber-900 border-amber-300 font-bold'
                                                                        : estadoV.estado === 'vencido'
                                                                            ? 'bg-rose-100 text-rose-800 border-rose-300 font-bold'
                                                                            : 'bg-slate-50 text-slate-700 border-slate-200'
                                                                }`}
                                                            >
                                                                <Calendar className="w-2.5 h-2.5" />
                                                                <span>Vencimiento informativo: {p.fecha_vencimiento}</span>
                                                                {(estadoV.estado === 'proximo' || estadoV.estado === 'vencido') && (
                                                                    <span className="font-bold underline ml-0.5">({estadoV.label})</span>
                                                                )}
                                                            </Badge>
                                                    </div>
                                                );
                                            })()}

                                            <div className="font-bold text-sm lg:text-base text-slate-900 mt-1.5 line-clamp-2 leading-tight group-hover:text-sky-700 transition-colors">
                                                {p.nombre}
                                            </div>

                                            <div className="mt-2 text-base lg:text-lg font-bold text-sky-600 leading-none">
                                                Bs {Number(p.precio).toFixed(2)}
                                            </div>
                                        </div>

                                        <div className="mt-3 pt-2 border-t border-slate-100 flex flex-col gap-1 pointer-events-none">
                                                <div className="text-[11px] font-medium">
                                                    {esLibre ? (
                                                        <span className="text-emerald-700 font-medium">{p.tipo_inventario === 'libre' ? 'Disponible (Libre)' : 'Disponible'}</span>
                                                    ) : sinStock ? (
                                                        <span className="text-rose-600 font-medium flex items-center gap-1">
                                                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-500" />
                                                            <span>{p.insumo_limitante ? p.insumo_limitante : 'Sin stock disponible'} {cantidadEnCarrito > 0 ? `(${cantidadEnCarrito} en pedido)` : ''}</span>
                                                        </span>
                                                    ) : (
                                                        <span className="text-slate-600">
                                                            Stock: <strong className="text-slate-800 font-semibold">{disponiblesRestantes}</strong> disp.
                                                            {p.tipo_inventario === 'combo' && Number(p.limite_maximo_activo) === 1 && (
                                                                <span className="text-sky-700 ml-1">
                                                                    ({p.limite_unidades_restante} rest.)
                                                                </span>
                                                            )}
                                                            {cantidadEnCarrito > 0 && (
                                                                <span className="text-sky-700 ml-1">
                                                                    (de {p.unidades_disponibles})
                                                                </span>
                                                            )}
                                                        </span>
                                                    )}
                                                </div>
                                        </div>
                                    </div>
                                    {favoritosCargados && idFavorito && (
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            className="mt-1 size-11 self-end text-slate-600 aria-pressed:text-amber-800"
                                            aria-label={`Favorito: ${p.nombre}`}
                                            aria-pressed={esFavorito}
                                            title={esFavorito ? 'Quitar de favoritos' : 'Marcar como favorito'}
                                            onClick={() => alternarFavorito(idFavorito, esFavorito)}
                                        >
                                            <Star aria-hidden="true" className={esFavorito ? 'fill-amber-300' : ''} />
                                        </Button>
                                    )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
