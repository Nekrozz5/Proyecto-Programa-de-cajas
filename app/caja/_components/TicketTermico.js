'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { obtenerTicketVentaAction } from '@/server/actions/tickets.actions';
import { prepararTicketTermico } from '../_lib/ticket-termico.js';
import styles from './TicketTermico.module.css';

export function VistaPreviaTicket({ movimientoId, cajaId, ejemplar = 'copia', conectado, alIntentarOriginal, alCerrar }) {
    const ejemplarActual = useRef(ejemplar);
    const [vista, setVista] = useState({ estado: 'consultando' });
    const [anchoMm, setAnchoMm] = useState(58);
    const operacion = useRef(null);
    const cerrarDialogo = useRef(null);

    useLayoutEffect(() => {
        const alTerminar = () => cerrarDialogo.current?.();
        window.addEventListener('afterprint', alTerminar);
        return () => {
            operacion.current = null;
            cerrarDialogo.current = null;
            window.removeEventListener('afterprint', alTerminar);
        };
    }, [conectado]);

    const consultar = useCallback(async (ejemplarPedido, previa, alValidar) => {
        if (operacion.current) return;
        const intento = {};
        operacion.current = intento;
        setVista({ estado: 'consultando', ticket: previa });
        try {
            if (!conectado || !navigator.onLine) throw new Error('Sin conexión. El ticket requiere una consulta al servidor.');
            let resultado;
            try {
                resultado = await obtenerTicketVentaAction(movimientoId, ejemplarPedido);
            } catch {
                throw new Error('No se pudo consultar el ticket. Comprueba la conexión y vuelve a intentar.');
            }
            if (operacion.current !== intento) return;
            if (!navigator.onLine) throw new Error('Sin conexión. El ticket requiere una consulta al servidor.');
            const ticket = resultado?.data;
            if (!resultado?.ok || !ticket || ticket.ejemplar !== ejemplarPedido ||
                String(ticket.movimientoId) !== String(movimientoId) || String(ticket.cajaId) !== String(cajaId)) {
                throw new Error('Comprobante no disponible para este turno o sesión.');
            }
            // Imprimir el ticket que ya está en el DOM. Si cambió al verificarlo, mostrarlo primero.
            if (alValidar && JSON.stringify(previa) === JSON.stringify(ticket)) {
                alValidar();
            } else {
                setVista({ estado: 'listo', ticket, mensaje: alValidar ? 'Ticket actualizado. Revisa la vista previa.' : null });
            }
        } catch (error) {
            if (operacion.current === intento) setVista({ estado: 'error', mensaje: error.message, ejemplarPedido });
        } finally {
            if (operacion.current === intento && !cerrarDialogo.current) operacion.current = null;
        }
    }, [cajaId, conectado, movimientoId]);

    useEffect(() => {
        void consultar(ejemplarActual.current);
    }, [consultar]);

    function imprimir() {
        if (vista.estado !== 'listo') return;
        const { ticket } = vista;
        void consultar(ticket.ejemplar, ticket, () => {
            if (typeof window.print !== 'function') {
                setVista({ estado: 'listo', ticket, mensaje: 'Impresión no disponible en este navegador. Comprueba el navegador y la impresora.' });
                return;
            }
            if (ticket.ejemplar === 'original') {
                ejemplarActual.current = 'copia';
                alIntentarOriginal?.();
            }
            cerrarDialogo.current = () => {
                cerrarDialogo.current = null;
                operacion.current = null;
                setVista({ estado: 'finalizado', mensaje: 'El navegador terminó el diálogo. La salida en papel se comprueba en la impresora.' });
            };
            setVista({ estado: 'dialogo', ticket });
            try {
                window.print();
            } catch {
                cerrarDialogo.current = null;
                operacion.current = null;
                setVista({ estado: 'finalizado', mensaje: 'No se pudo abrir el diálogo. Comprueba la impresora y vuelve a intentar.' });
            }
        });
    }

    const mensaje = vista.mensaje ?? {
        consultando: 'Consultando el ticket…',
        dialogo: 'Elige una impresora en el diálogo o cancela. Si el diálogo no aparece, verifica la impresora y cierra la vista previa para reintentar.'
    }[vista.estado];

    return (
        <section aria-label={`Vista previa del ticket #${movimientoId}`} className="space-y-3 rounded-lg border bg-slate-50 p-3">
            <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" autoFocus onClick={alCerrar}>Cerrar vista previa</Button>
                {vista.estado === 'error' && conectado && (
                    <Button type="button" size="sm" onClick={() => consultar(vista.ejemplarPedido)}>Reintentar consulta</Button>
                )}
                {vista.estado === 'finalizado' && conectado && (
                    <Button type="button" size="sm" onClick={() => consultar('copia')}>Preparar copia</Button>
                )}
                {vista.ticket && (
                    <>
                        <label className="flex items-center gap-1 text-xs">
                            Papel
                            <select className="rounded border bg-white p-1" value={anchoMm}
                                disabled={vista.estado !== 'listo'} onChange={e => setAnchoMm(Number(e.target.value))}>
                                <option value={58}>58 mm</option>
                                <option value={80}>80 mm</option>
                            </select>
                        </label>
                        <Button type="button" size="sm" disabled={vista.estado !== 'listo' || !conectado} onClick={imprimir}>
                            Imprimir ahora
                        </Button>
                    </>
                )}
            </div>
            {mensaje && <p role={vista.estado === 'error' ? 'alert' : 'status'} className="text-xs text-slate-700">{mensaje}</p>}
            {conectado && <TicketTermico ticket={vista.ticket} anchoMm={anchoMm} />}
        </section>
    );
}

function FilaImporte({ etiqueta, valor, destacado = false }) {
    if (valor == null) return null;

    return (
        <div className={destacado ? `${styles.fila} ${styles.total}` : styles.fila}>
            <dt>{etiqueta}</dt>
            <dd className={styles.importe}>{valor}</dd>
        </div>
    );
}

/**
 * Recibe data de obtenerTicketVentaAction. Montar un solo ticket imprimible
 * y colocar los controles fuera del artículo.
 */
export default function TicketTermico({
    ticket,
    anchoMm = 58,
    margenIzquierdoMm,
    margenDerechoMm,
    nombreNegocioActual
}) {
    if (!ticket) return null;

    const vista = prepararTicketTermico(ticket, nombreNegocioActual);
    const ancho = anchoMm === 80 ? 80 : 58;
    const margenPredeterminado = ancho === 80 ? 4 : 5;
    const izquierdo = margenIzquierdoMm ?? margenPredeterminado;
    const derecho = margenDerechoMm ?? margenPredeterminado;
    const margenesValidos = Number.isFinite(izquierdo) && izquierdo >= 0
        && Number.isFinite(derecho) && derecho >= 0 && izquierdo + derecho < ancho;
    const medidas = {
        '--margen-izquierdo': `${margenesValidos ? izquierdo : margenPredeterminado}mm`,
        '--margen-derecho': `${margenesValidos ? derecho : margenPredeterminado}mm`
    };

    return (
        <article
            aria-label="Recibo interno"
            className={ancho === 80 ? `${styles.ticket} ${styles.ancho80}` : styles.ticket}
            style={medidas}
        >
            <header className={styles.cabecera}>
                {vista.copia && <p className={styles.copia}>COPIA</p>}
                <h2>Recibo interno</h2>
                <p>Sin valor fiscal</p>
                {vista.negocio && <p className={styles.negocio}>Negocio actual: {vista.negocio}</p>}
            </header>

            <div className={styles.referencias}>
                {vista.recibo && <strong>{vista.recibo}</strong>}
                <span>{vista.movimiento}</span>
                <time dateTime={vista.fechaHora}>{vista.fechaLocal} · La Paz</time>
                {vista.turno && <span>{vista.turno}</span>}
                {vista.estacion && <span>{vista.estacion}</span>}
                {vista.operador && <span>{vista.operador}</span>}
                {vista.canal && <span>{vista.canal}</span>}
            </div>

            <ul className={styles.lineas} aria-label="Conceptos">
                {vista.lineas.map(linea => (
                    <li key={linea.id} className={styles.linea}>
                        <div className={styles.cabeceraLinea}>
                            <strong>{linea.concepto}</strong>
                            <div className={styles.fila}>
                                <span>{linea.cantidad} × {linea.precioUnitario}</span>
                                <strong className={styles.importe}>{linea.subtotal}</strong>
                            </div>
                        </div>
                        {linea.modificadores.length > 0 && (
                            <ul className={styles.modificadores} aria-label="Modificadores incluidos">
                                {linea.modificadores.map((opcion, indice) => (
                                    <li key={indice} className={styles.fila}>
                                        <span>{opcion.nombre}</span>
                                        <span className={styles.importe}>{opcion.adicional}</span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </li>
                ))}
            </ul>

            <dl className={styles.bloque} aria-label="Importes en bolivianos">
                <FilaImporte etiqueta="Subtotal" valor={vista.bruto} />
                <FilaImporte etiqueta="Descuento" valor={vista.descuento} />
                <FilaImporte etiqueta="Total Bs" valor={vista.total} destacado />
            </dl>

            <dl className={styles.bloque} aria-label="Pagos en bolivianos">
                <FilaImporte etiqueta="Efectivo aplicado" valor={vista.efectivo} />
                <FilaImporte etiqueta="QR" valor={vista.qr} />
                <FilaImporte etiqueta="Recibido" valor={vista.recibido} />
                <FilaImporte etiqueta="Cambio" valor={vista.cambio} />
            </dl>
        </article>
    );
}
