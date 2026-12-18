'use client';

import { useState } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow
} from '@/components/ui/table';
import { Receipt, RefreshCw, Ban, Printer, FileText, CheckCircle2 } from 'lucide-react';
import { anularVentaAction } from '../../../server/actions/ventas.actions';
import { VistaPreviaTicket } from './TicketTermico';
import Devoluciones from './Devoluciones';

function esVenta(movimiento) {
    return movimiento.tipo === 'ingreso' && movimiento.categoria_contable === 'venta';
}

function permiteCopia(movimiento, caja, usuario) {
    if (!usuario || !caja || String(caja.id) !== String(movimiento.caja_id) ||
        !esVenta(movimiento) || movimiento.estado !== 'completado') return false;
    return ['admin', 'propietario'].includes(usuario.rol) ||
        (usuario.rol === 'user' && String(caja.usuario_id) === String(usuario.id) &&
            String(movimiento.usuario_id) === String(usuario.id));
}

export default function HistorialTurno({
    cajaAbierta,
    movimientos = [],
    usuarioActual,
    conectado,
    onActualizar,
    onMovimientoAnulado,
    onError,
    onLimpiarAlertas
}) {
    const [movimientoAAnularId, setMovimientoAAnularId] = useState(null);
    const [motivoAnulacionCaja, setMotivoAnulacionCaja] = useState('');
    const [anulando, setAnulando] = useState(false);
    const [ticketSeleccionadoId, setTicketSeleccionadoId] = useState(null);
    const [ventaADevolver, setVentaADevolver] = useState(null);
    const ticketSeleccionado = movimientos.find(m => m.id === ticketSeleccionadoId && permiteCopia(m, cajaAbierta, usuarioActual));
    // El listado solo expone la referencia en la descripción del egreso.
    // El servidor comprueba el vínculo real bajo bloqueo al anular.
    const ventasConDevolucion = new Set(movimientos
        .filter(m => m.categoria_contable === 'devolucion')
        .map(m => /^Devolución de venta #(\d+) · /.exec(m.descripcion || m.motivo)?.[1]));

    async function confirmarAnularMovimiento(movimientoId) {
        if (typeof onLimpiarAlertas === 'function') onLimpiarAlertas();

        if (!motivoAnulacionCaja || motivoAnulacionCaja.trim().length < 3) {
            onError?.('Debes ingresar un motivo justificado (mínimo 3 caracteres) para anular el movimiento.');
            return;
        }

        try {
            setAnulando(true);
            const res = await anularVentaAction({
                movimientoId,
                motivo: motivoAnulacionCaja.trim()
            });

            if (!res.ok) throw new Error(res.error || 'Error al anular movimiento.');

            setTicketSeleccionadoId(actual => actual === movimientoId ? null : actual);
            setMovimientoAAnularId(null);
            setMotivoAnulacionCaja('');
            onMovimientoAnulado?.(`Movimiento #${movimientoId} anulado y stock reintegrado al inventario.`);
        } catch (err) {
            onError?.(err.message);
        } finally {
            setAnulando(false);
        }
    }

    return (
        <Card className="shadow-sm border-slate-200">
            <CardHeader className="p-4 sm:p-5 pb-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <CardTitle className="text-xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
                            <Receipt className="w-5 h-5 text-slate-700" />
                            <span>Historial de Movimientos del Turno #{cajaAbierta?.id}</span>
                        </CardTitle>
                        <p className="text-xs text-slate-500 mt-1">
                            Estación: <strong>{cajaAbierta?.caja_fisica_nombre || `Estación #${cajaAbierta?.caja_fisica_id || 1}`}</strong> | Operaciones registradas en este turno.
                        </p>
                    </div>
                    <Button
                        type="button"
                        variant="outline"
                        onClick={onActualizar}
                        className="min-h-[44px] px-4 text-xs font-semibold border-slate-300 hover:bg-slate-50 self-start sm:self-auto gap-1.5"
                    >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Actualizar</span>
                    </Button>
                </div>
            </CardHeader>

            <CardContent className="p-4 sm:p-5 pt-2 space-y-3">
                {ventaADevolver && (
                    <Devoluciones
                        ventaId={ventaADevolver}
                        conectado={conectado}
                        actualizarHistorial={onActualizar}
                        alCerrar={() => setVentaADevolver(null)}
                    />
                )}
                {ticketSeleccionado && (
                    <VistaPreviaTicket
                        key={ticketSeleccionado.id}
                        movimientoId={ticketSeleccionado.id}
                        cajaId={cajaAbierta.id}
                        conectado={conectado}
                        alCerrar={() => setTicketSeleccionadoId(null)}
                    />
                )}
                {!conectado && movimientos.some(m => permiteCopia(m, cajaAbierta, usuarioActual)) && (
                    <p className="text-xs text-slate-600">Conéctate para consultar los tickets del turno.</p>
                )}
                {movimientos.length === 0 ? (
                    <div className="text-center py-10 px-4 rounded-xl border-2 border-dashed border-slate-200 bg-slate-50">
                        <p className="text-slate-500 text-sm">Aún no hay movimientos registrados en este turno.</p>
                    </div>
                ) : (
                    <div className="rounded-lg border border-slate-200 overflow-x-auto">
                        <Table className="text-xs">
                            <TableHeader className="bg-slate-50 border-b border-slate-200">
                                <TableRow>
                                    <TableHead className="font-bold text-slate-700 w-16">ID</TableHead>
                                    <TableHead className="font-bold text-slate-700">Hora</TableHead>
                                    <TableHead className="font-bold text-slate-700">Tipo</TableHead>
                                    <TableHead className="font-bold text-slate-700">Método</TableHead>
                                    <TableHead className="font-bold text-slate-700">Comprobante</TableHead>
                                    <TableHead className="font-bold text-slate-700 min-w-[180px]">Detalle / Motivo</TableHead>
                                    <TableHead className="font-bold text-slate-700 text-right">Descuento</TableHead>
                                    <TableHead className="font-bold text-slate-700 text-right">Monto Neto</TableHead>
                                    <TableHead className="font-bold text-slate-700">Operador</TableHead>
                                    <TableHead className="font-bold text-slate-700">Estado</TableHead>
                                    <TableHead className="font-bold text-slate-700">Ticket</TableHead>
                                    {usuarioActual?.rol !== 'user' && (
                                        <TableHead className="font-bold text-slate-700">Acción Admin</TableHead>
                                    )}
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {movimientos.map((m) => {
                                    const esAnulado = m.estado === 'anulado';
                                    const esDevolucion = m.categoria_contable === 'devolucion';
                                    const permiteDevolver = permiteCopia(m, cajaAbierta, usuarioActual) &&
                                        ['admin', 'propietario'].includes(usuarioActual.rol) &&
                                        m.tipo_comprobante === 'recibo' && !m.estado_emision &&
                                        ['local', 'mototaxi'].includes(m.canal_venta);
                                    return (
                                        <TableRow
                                            key={m.id}
                                            className={`${
                                                esAnulado
                                                    ? 'bg-rose-50/50 opacity-60 text-slate-500'
                                                    : 'hover:bg-slate-50/80'
                                            }`}
                                        >
                                            <TableCell className="font-bold text-slate-900">#{m.id}</TableCell>
                                            <TableCell className="whitespace-nowrap text-slate-600">
                                                {m.fecha_hora_local || m.fecha_hora}
                                            </TableCell>
                                            <TableCell>
                                                <Badge
                                                    variant="secondary"
                                                    className={`text-[10px] font-bold uppercase ${
                                                        esVenta(m)
                                                            ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                                                            : m.tipo === 'egreso'
                                                                ? 'bg-rose-100 text-rose-800 border-rose-200'
                                                                : 'bg-sky-100 text-sky-800 border-sky-200'
                                                    }`}
                                                >
                                                    {esVenta(m) ? 'Venta' : esDevolucion ? 'Devolución' : m.tipo}
                                                </Badge>
                                            </TableCell>
                                            <TableCell className="uppercase font-medium text-slate-700">
                                                <div>{m.metodo_pago}</div>
                                                {m.metodo_pago === 'mixto' && (
                                                    <div className="text-[10px] text-slate-500 font-normal lowercase">
                                                        ef: Bs {Number(m.monto_efectivo || 0).toFixed(2)} | qr: Bs {Number(m.monto_qr || 0).toFixed(2)}
                                                    </div>
                                                )}
                                            </TableCell>
                                            <TableCell>
                                                {m.tipo_comprobante === 'factura' ? (
                                                    <Badge variant="outline" className="border-blue-200 bg-blue-50 text-blue-700 font-semibold gap-1 text-[11px] py-0.5">
                                                        <FileText className="w-3 h-3 text-blue-600" />
                                                        <span>{m.tipo === 'ingreso' && !(m.fiscal_ambito?.trim() && m.fiscal_ambito.trim() !== '0' &&
                                                            m.nro_factura?.trim() && m.nro_factura.trim() !== '0' &&
                                                            m.cuf_autorizacion?.trim() && m.cuf_autorizacion.trim() !== '0')
                                                            ? m.estado_emision === 'simulada' ? 'Simulación sandbox (sin valor fiscal)'
                                                                : m.estado_emision === 'simulada_anulada' ? 'Simulación sandbox anulada'
                                                                : m.estado_emision === 'rechazada' ? 'Factura rechazada'
                                                                : m.estado_emision === 'incierta' ? 'Factura en conciliación' : 'Factura pendiente'
                                                            : m.estado_emision === 'anulada' ? 'Factura anulada fiscalmente'
                                                                : m.tipo === 'ingreso' ? 'Factura confirmada' : 'Factura de compra'} #{m.nro_factura || '-'}</span>
                                                        <span className="text-blue-500 text-[10px] font-normal">({m.cliente_nit || m.proveedor_nit || 'S/N'})</span>
                                                    </Badge>
                                                ) : (
                                                    <Badge variant="outline" className="border-slate-200 bg-slate-50 text-slate-600 font-medium gap-1 text-[11px] py-0.5">
                                                        <Receipt className="w-3 h-3 text-slate-400" />
                                                        <span className="capitalize">{m.tipo_comprobante || 'recibo'}</span>
                                                    </Badge>
                                                )}
                                            </TableCell>
                                            <TableCell>
                                                <div className="text-slate-800 break-words">{esDevolucion ? m.descripcion || m.motivo : m.motivo}</div>
                                                {esDevolucion && (
                                                    <p className="text-slate-600">
                                                        Egreso interno{Number(m.monto_qr) > 0 && ' · QR sin confirmación externa'}
                                                    </p>
                                                )}
                                                {esAnulado && m.motivo_anulacion && (
                                                    <div className="text-[11px] text-rose-700 mt-0.5">
                                                        <strong>Anulado:</strong> {m.motivo_anulacion}
                                                    </div>
                                                )}
                                            </TableCell>
                                            <TableCell className={`text-right font-medium ${
                                                Number(m.descuento_total || 0) > 0 ? 'text-rose-600' : 'text-slate-400'
                                            }`}>
                                                {Number(m.descuento_total || 0) > 0 ? `-Bs ${Number(m.descuento_total).toFixed(2)}` : '-'}
                                            </TableCell>
                                            <TableCell className={`text-right font-bold text-slate-900 ${
                                                esAnulado ? 'line-through text-slate-400' : ''
                                            }`}>
                                                Bs {Number(m.monto || 0).toFixed(2)}
                                            </TableCell>
                                            <TableCell className="text-slate-600">
                                                {m.usuario_nombre || m.operador || '-'}
                                            </TableCell>
                                            <TableCell>
                                                <Badge
                                                    variant="secondary"
                                                    className={`text-[10px] font-bold gap-1 ${
                                                        esAnulado
                                                            ? 'bg-rose-100 text-rose-800'
                                                            : 'bg-emerald-100 text-emerald-800'
                                                    }`}
                                                >
                                                    {esAnulado ? (
                                                        <>
                                                            <Ban className="w-3 h-3" />
                                                            <span>ANULADO</span>
                                                        </>
                                                    ) : (
                                                        <>
                                                            <CheckCircle2 className="w-3 h-3" />
                                                            <span>COMPLETADO</span>
                                                        </>
                                                    )}
                                                </Badge>
                                            </TableCell>
                                            <TableCell>
                                                {permiteCopia(m, cajaAbierta, usuarioActual) && (
                                                    <Button
                                                        type="button"
                                                        variant="outline"
                                                        size="sm"
                                                        disabled={!conectado || ticketSeleccionado?.id === m.id}
                                                        onClick={() => setTicketSeleccionadoId(m.id)}
                                                    >
                                                        <Printer aria-hidden="true" className="w-4 h-4" />
                                                        Reimprimir
                                                    </Button>
                                                )}
                                            </TableCell>
                                            {usuarioActual?.rol !== 'user' && (
                                                <TableCell>
                                                    {permiteDevolver && (
                                                        <Button type="button" variant="outline" size="sm"
                                                            className="mr-2 min-h-10"
                                                            disabled={!conectado || anulando}
                                                            onClick={() => {
                                                                setMovimientoAAnularId(null);
                                                                setMotivoAnulacionCaja('');
                                                                setVentaADevolver(m.id);
                                                            }}>
                                                            Devolver
                                                        </Button>
                                                    )}
                                                    {!esAnulado && !esDevolucion && !ventasConDevolucion.has(String(m.id)) && (
                                                        movimientoAAnularId === m.id ? (
                                                            <div className="flex flex-col gap-1.5 min-w-[200px]">
                                                                <Input
                                                                    type="text"
                                                                    aria-label="Motivo de anulación"
                                                                    placeholder="Motivo de anulación..."
                                                                    value={motivoAnulacionCaja}
                                                                    onChange={(e) => setMotivoAnulacionCaja(e.target.value)}
                                                                    className="h-8 text-xs bg-white"
                                                                />
                                                                <div className="flex gap-1.5">
                                                                    <Button
                                                                        type="button"
                                                                        variant="destructive"
                                                                        size="sm"
                                                                        disabled={anulando}
                                                                        onClick={() => confirmarAnularMovimiento(m.id)}
                                                                        className="h-7 text-xs font-bold px-2.5"
                                                                    >
                                                                        {anulando ? '...' : 'Confirmar'}
                                                                    </Button>
                                                                    <Button
                                                                        type="button"
                                                                        variant="outline"
                                                                        size="sm"
                                                                        onClick={() => { setMovimientoAAnularId(null); setMotivoAnulacionCaja(''); }}
                                                                        className="h-7 text-xs px-2.5"
                                                                    >
                                                                        Cancelar
                                                                    </Button>
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <Button
                                                                type="button"
                                                                variant="outline"
                                                                size="sm"
                                                                onClick={() => { setMovimientoAAnularId(m.id); setMotivoAnulacionCaja(''); }}
                                                                className="h-7 text-xs text-rose-700 border-rose-200 bg-rose-50 hover:bg-rose-100 font-semibold px-2.5 gap-1"
                                                            >
                                                                <Ban className="w-3 h-3" />
                                                                <span>Anular</span>
                                                            </Button>
                                                        )
                                                    )}
                                                </TableCell>
                                            )}
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
