'use client';

import { useState } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { centavosABolivianos } from '@/lib/dinero';
import { cantidadInvalida, subtotalLineaCentavos } from '../_hooks/useCarrito';
import { VistaPreviaTicket } from './TicketTermico';
import {
    ShoppingCart,
    Trash2,
    CreditCard,
    ShoppingBag,
    Plus,
    Minus,
    Tag,
    CheckCircle2,
    Banknote,
    QrCode,
    Calendar,
    Printer
} from 'lucide-react';

function obtenerEstadoVencimiento(fechaStr) {
    if (!fechaStr) return { estado: 'normal', dias: 999 };
    try {
        const [y, m, d] = fechaStr.split('-').map(Number);
        const fecha = new Date(y, m - 1, d);
        const hoy = new Date();
        hoy.setHours(0, 0, 0, 0);
        const dias = Math.ceil((fecha.getTime() - hoy.getTime()) / (1000 * 60 * 60 * 24));
        if (dias < 0) return { estado: 'vencido', dias, label: 'Vencido' };
        if (dias <= 30) return { estado: 'proximo', dias, label: `${dias}d para vencer` };
        return { estado: 'normal', dias, label: `Vence ${fechaStr}` };
    } catch {
        return { estado: 'normal', dias: 999 };
    }
}

function UltimoTicket({ ticket, conectado, cajaId, marcarIntentoOriginal }) {
    const [mostrarVista, setMostrarVista] = useState(false);
    const confirmado = Boolean(ticket.movimientoId);
    const mostrarImportes = !ticket.local || !confirmado;
    const referencia = confirmado ? ticket.movimientoId : `offline-${ticket.claveVenta?.slice(0, 8)}`;
    const cobrado = mostrarImportes && ticket.montoTotal != null
        ? `: Cobrado Bs ${Number(ticket.montoTotal).toFixed(2)} (${ticket.metodoPago?.toUpperCase()})`
        : '';
    const avisoLocal = {
        con_error: 'Guardada localmente — sincronización en revisión.',
        sincronizada: 'Guardada localmente — falta identificar el movimiento confirmado. Revisa el historial.',
        sin_verificar: 'Guardada localmente — confirmación sin verificar.',
        pendiente: 'Guardada localmente — pendiente de confirmación del servidor.'
    }[ticket.estadoLocal];

    return (
        <div className={`p-3.5 rounded-xl text-xs space-y-1.5 ${confirmado ? 'bg-emerald-50 border border-emerald-200 text-emerald-950' : 'bg-amber-50 border border-amber-200 text-amber-950'}`}>
            <div className="font-semibold flex items-center gap-1.5">
                {confirmado && <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />}
                <span>{confirmado || ticket.local ? `Último Ticket #${referencia}${cobrado}` : 'Movimiento sin identificar. Revisa el historial.'}</span>
                {mostrarImportes && Number(ticket.descuentoTotal) > 0 && (
                    <span className="text-rose-600 font-bold">(-Bs {Number(ticket.descuentoTotal).toFixed(2)})</span>
                )}
            </div>
            {ticket.local && !confirmado && (
                <p role="status">{avisoLocal ?? avisoLocal.pendiente}</p>
            )}
            {mostrarImportes && ticket.metodoPago === 'mixto' && ticket.montoEfectivo != null && ticket.montoQr != null && (
                <div className="text-slate-600 flex items-center gap-2 flex-wrap text-[11px]">
                    <span>Desglose Mixto:</span>
                    <span className="inline-flex items-center gap-1 font-medium text-slate-700 bg-emerald-100/60 px-1.5 py-0.5 rounded">
                        <Banknote className="w-3.5 h-3.5 text-emerald-700" />
                        Efectivo Bs {Number(ticket.montoEfectivo).toFixed(2)}
                    </span>
                    <span>+</span>
                    <span className="inline-flex items-center gap-1 font-medium text-slate-700 bg-sky-100/60 px-1.5 py-0.5 rounded">
                        <QrCode className="w-3.5 h-3.5 text-sky-700" />
                        QR Bs {Number(ticket.montoQr).toFixed(2)}
                    </span>
                </div>
            )}
            {mostrarImportes && (ticket.metodoPago === 'efectivo' || ticket.metodoPago === 'mixto') && (
                <div className="flex flex-wrap gap-x-2 text-slate-600">
                    {ticket.recibido != null && <span>Entregó cliente: Bs {Number(ticket.recibido).toFixed(2)}</span>}
                    {ticket.cambio != null && <strong className="text-emerald-700">Cambio entregado: Bs {Number(ticket.cambio).toFixed(2)}</strong>}
                </div>
            )}
            {confirmado && !mostrarVista && (
                <Button type="button" variant="outline" size="sm" disabled={!conectado} onClick={() => setMostrarVista(true)}>
                    <Printer aria-hidden="true" className="w-4 h-4" />
                    Imprimir
                </Button>
            )}
            {confirmado && !conectado && !mostrarVista && <p>Conéctate para consultar el ticket.</p>}
            {confirmado && mostrarVista && (
                <VistaPreviaTicket
                    movimientoId={ticket.movimientoId}
                    cajaId={cajaId}
                    ejemplar={ticket.ejemplar}
                    conectado={conectado}
                    alIntentarOriginal={() => marcarIntentoOriginal(ticket.secuencia)}
                    alCerrar={() => setMostrarVista(false)}
                />
            )}
        </div>
    );
}

export default function CarritoVenta({
    carrito = [],
    productos = [],
    cambiarCantidad,
    handleInputCantidad,
    finalizarEdicionCantidad,
    eliminarDelCarrito,
    vaciarCarrito,
    subtotalBrutoCarrito = 0,
    descuentoAplicadoNum = 0,
    descuentoInvalido = false,
    totalCarrito = 0,
    onAbrirCobro,
    accionesEspera,
    bloqueado,
    pedidoRecuperado,
    ultimoTicket,
    conectado,
    cajaId,
    marcarIntentoOriginal
}) {
    const hayCantidadInvalida = carrito.some(cantidadInvalida);

    return (
        <Card className="shadow-sm border-slate-200">
            <CardHeader className="p-4 sm:p-5 pb-3 border-b border-slate-100">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <CardTitle data-pos-carrito tabIndex={-1} role="heading" aria-level={2}
                            className="text-lg font-bold text-slate-900 tracking-tight flex items-center gap-2 focus-visible:outline-2 focus-visible:outline-sky-600">
                            <ShoppingCart className="w-5 h-5 text-sky-600" />
                            <span>Detalle del Pedido</span>
                        </CardTitle>
                        <Badge variant="secondary" className="bg-slate-100 text-slate-700 font-semibold text-xs">
                            {carrito.length} {carrito.length === 1 ? 'ítem' : 'ítems'}
                        </Badge>
                    </div>

                    {carrito.length > 0 && !pedidoRecuperado && (
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={vaciarCarrito}
                            disabled={bloqueado}
                            className="text-xs text-rose-600 hover:text-rose-700 hover:bg-rose-50 font-semibold min-h-[36px] px-2.5 cursor-pointer flex items-center gap-1.5"
                        >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Vaciar pedido</span>
                        </Button>
                    )}
                </div>
            </CardHeader>

            <CardContent className="p-4 sm:p-5 space-y-4">
                {accionesEspera}
                {/* Lista de productos en el pedido */}
                {carrito.length === 0 ? (
                    <div className="text-center py-12 px-4 rounded-xl border-2 border-dashed border-slate-200 bg-slate-50">
                        <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-2 text-slate-400">
                            <ShoppingBag className="w-6 h-6 text-slate-400" />
                        </div>
                        <p className="text-slate-600 text-sm font-medium">El carrito está vacío</p>
                        <p className="text-slate-400 text-xs mt-1">
                            Selecciona productos del catálogo para agregarlos al pedido.
                        </p>
                    </div>
                ) : (
                    <div className="flex flex-col divide-y divide-slate-100 max-h-[380px] overflow-y-auto pr-1">
                        {carrito.map((item) => {
                            const itemClave = item.itemKey || String(item.productoId);
                            const precioNum = Number(item.precio) || 0;
                            const cantidadNum = Number(item.cantidad) || 0;
                            const subtotalCentavos = subtotalLineaCentavos(item);
                            const subtotalItem = subtotalCentavos === null ? '—' : centavosABolivianos(subtotalCentavos).toFixed(2);
                            const tieneErrorCantidad = cantidadInvalida(item);

                            return (
                                <div
                                    key={itemClave}
                                    className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                                >
                                    <div className="flex-1 min-w-0">
                                        <div className="font-bold text-slate-900 text-sm leading-snug line-clamp-2">
                                            {item.nombre}
                                        </div>

                                        {/* Vencimiento informativo del insumo asociado */}
                                        {item.fechaVencimiento && (() => {
                                            const estadoV = obtenerEstadoVencimiento(item.fechaVencimiento);
                                            return (
                                                <div className="mt-1 flex items-center gap-1.5">
                                                    <span
                                                        className={`inline-flex items-center gap-1 text-[11px] border rounded px-1.5 py-0.5 font-semibold ${
                                                            estadoV.estado === 'vencido'
                                                                ? 'bg-rose-50 text-rose-800 border-rose-300'
                                                                : estadoV.estado === 'proximo'
                                                                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                                                                    : 'bg-slate-50 text-slate-700 border-slate-200'
                                                        }`}
                                                    >
                                                        <Calendar className="w-3 h-3 text-slate-500" />
                                                        <span>Vencimiento informativo: {item.fechaVencimiento}</span>
                                                        {estadoV.estado === 'proximo' && (
                                                            <span className="text-[10px] text-amber-700 font-bold">({estadoV.label})</span>
                                                        )}
                                                    </span>
                                                </div>
                                            );
                                        })()}

                                        {/* Modificadores / Adicionales seleccionados */}
                                        {item.modificadores && item.modificadores.length > 0 && (
                                            <div className="mt-1 flex flex-wrap gap-1">
                                                {item.modificadores.map((m, idx) => (
                                                    <span
                                                        key={idx}
                                                        className="inline-flex items-center text-[11px] bg-sky-50 text-sky-700 border border-sky-200/80 rounded px-1.5 py-0.5 font-medium"
                                                    >
                                                        {m.nombre} {Number(m.precio_adicional || 0) > 0 ? `(+Bs ${Number(m.precio_adicional).toFixed(2)})` : ''}
                                                    </span>
                                                ))}
                                            </div>
                                        )}

                                        <div className="text-xs text-slate-500 mt-1">
                                            Bs {precioNum.toFixed(2)} × {cantidadNum} = <strong className="text-slate-900 font-bold">Bs {subtotalItem}</strong>
                                        </div>

                                        {item.maximoDisponible !== null && item.maximoDisponible !== Infinity && (
                                            <div className="text-[11px] text-sky-700 font-medium mt-0.5">
                                                Máx. disponible: {item.maximoDisponible} u.
                                            </div>
                                        )}
                                    </div>

                                    {/* Controles de cantidad táctiles */}
                                    <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                                        <button
                                            type="button"
                                            onClick={() => cambiarCantidad && cambiarCantidad(itemClave, -1, productos)}
                                            disabled={bloqueado}
                                            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold transition-colors active:scale-95 cursor-pointer"
                                            title="Restar 1 unidad"
                                        >
                                            <Minus className="w-4 h-4" />
                                        </button>

                                        <input
                                            type="number"
                                            disabled={bloqueado}
                                            min="1"
                                            max={item.maximoDisponible !== Infinity ? item.maximoDisponible : undefined}
                                            value={item.cantidadTexto ?? item.cantidad ?? ''}
                                            onChange={(e) => handleInputCantidad && handleInputCantidad(itemClave, e.target.value, productos)}
                                            onBlur={(e) => finalizarEdicionCantidad && finalizarEdicionCantidad(itemClave, e.target.value, productos)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                                    e.preventDefault();
                                                    if (!e.repeat) e.target.blur();
                                                }
                                            }}
                                            onFocus={(e) => e.target.select()}
                                            className={`w-14 h-10 text-center font-bold text-sm rounded-lg border outline-none transition-colors ${
                                                tieneErrorCantidad
                                                    ? 'border-amber-400 bg-amber-50 text-amber-900 ring-2 ring-amber-400/30'
                                                    : 'border-slate-300 bg-white text-slate-900 focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20'
                                            }`}
                                            title="Escribe la cantidad deseada desde el teclado"
                                            aria-label={`Cantidad de ${item.nombre}`}
                                            placeholder="Cant"
                                        />

                                        <button
                                            type="button"
                                            onClick={() => cambiarCantidad && cambiarCantidad(itemClave, 1, productos)}
                                            disabled={bloqueado}
                                            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold transition-colors active:scale-95 cursor-pointer"
                                            title="Sumar 1 unidad"
                                        >
                                            <Plus className="w-4 h-4" />
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => eliminarDelCarrito && eliminarDelCarrito(itemClave)}
                                            disabled={bloqueado}
                                            className="min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                                            title="Eliminar del pedido"
                                        >
                                            <Trash2 className="w-4 h-4" />
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}

                {/* Resumen monetario y botón principal de cobro */}
                <div className="pt-3 border-t-2 border-slate-100 space-y-2">
                    <div className="flex justify-between items-center text-sm text-slate-600">
                        <span>Subtotal Bruto:</span>
                        <span className="font-semibold text-slate-900">Bs {subtotalBrutoCarrito.toFixed(2)}</span>
                    </div>

                    {descuentoAplicadoNum > 0 && !descuentoInvalido && (
                        <div className="flex justify-between items-center text-sm text-rose-600">
                            <span>Descuento aplicado:</span>
                            <span className="font-bold">-Bs {descuentoAplicadoNum.toFixed(2)}</span>
                        </div>
                    )}

                    {/* Caja de Total a Cobrar */}
                    <div className="flex justify-between items-center p-4 bg-sky-50 border-2 border-sky-200 rounded-xl my-3">
                        <span className="font-bold text-sky-900 text-sm sm:text-base">TOTAL A COBRAR:</span>
                        <span className="font-black text-sky-950 text-xl sm:text-2xl tracking-tight">
                            Bs {totalCarrito.toFixed(2)}
                        </span>
                    </div>

                    <Button
                        type="button"
                        data-pos-abrir-cobro
                        onClick={onAbrirCobro}
                        disabled={bloqueado || carrito.length === 0 || hayCantidadInvalida ||
                            pedidoRecuperado?.perdido || pedidoRecuperado?.cobrado}
                        className="w-full min-h-[50px] text-base font-bold bg-emerald-600 hover:bg-emerald-500 text-white shadow-md transition-all active:scale-[0.99] flex items-center justify-center gap-2 rounded-xl"
                    >
                        <CreditCard className="w-5 h-5" />
                        <span>Proceder al Cobro (Bs {totalCarrito.toFixed(2)})</span>
                    </Button>
                </div>

                {ultimoTicket && (
                    <UltimoTicket
                        key={ultimoTicket.secuencia}
                        ticket={ultimoTicket}
                        conectado={conectado}
                        cajaId={cajaId}
                        marcarIntentoOriginal={marcarIntentoOriginal}
                    />
                )}
            </CardContent>
        </Card>
    );
}
