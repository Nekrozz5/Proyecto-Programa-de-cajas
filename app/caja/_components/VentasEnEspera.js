'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { centavosABolivianos } from '@/lib/dinero';
import { ALIAS_ESPERA, aliasEspera, totalEstimado } from '../_hooks/useVentasEnEspera';

const horaBolivia = new Intl.DateTimeFormat('es-BO', {
    timeZone: 'America/La_Paz', hour: '2-digit', minute: '2-digit', hour12: false
});
const tactil = 'min-h-11 whitespace-normal';

function tituloBorrador(fila) {
    return aliasEspera(fila.id) || `Pedido ${fila.id.slice(0, 8)}`;
}

function AliasPedido({ alias, onCambiar }) {
    return (
        <label className="grid gap-1 text-sm font-medium">
            Alias (opcional)
            <select className="min-h-11 rounded-lg border border-slate-300 bg-white px-3"
                value={alias} onChange={e => onCambiar(e.target.value)}>
                <option value="">Sin alias</option>
                {ALIAS_ESPERA.map(nombre => <option key={nombre}>{nombre}</option>)}
            </select>
        </label>
    );
}

export default function VentasEnEspera({ espera, productos, carritoOcupado, posOcupado }) {
    const [pantalla, setPantalla] = useState(null);
    const [alias, setAlias] = useState('');
    const dialogo = useRef(null);
    const titulo = useRef(null);
    const botonLista = useRef(null);
    const origenFoco = useRef(null);
    const panel = espera.revision ? 'revision' : pantalla?.tipo;
    const abierto = espera.disponible && !posOcupado && Boolean(panel);
    const activo = espera.activo?.fila;
    const catalogo = new Map(productos.map(prod => [Number(prod.id), prod]));
    const tituloDialogo = {
        guardar: 'Poner pedido en espera',
        lista: 'Ventas en espera',
        ocupado: 'El carrito tiene otro pedido',
        revision: 'Revisar pedido',
        descartar: 'Descartar borrador',
        cerrarCopia: 'Cerrar copia del pedido'
    }[panel];

    useLayoutEffect(() => {
        const elemento = dialogo.current;
        if (abierto && !elemento.open) {
            origenFoco.current ??= document.activeElement;
            elemento.showModal();
        }
        if (abierto) titulo.current?.focus();
        if (!abierto && elemento.open) {
            elemento.close();
            const anterior = origenFoco.current;
            if (anterior?.isConnected && !anterior.disabled) anterior.focus();
            else botonLista.current?.focus();
            origenFoco.current = null;
        }
    }, [abierto, panel]);

    function abrir(tipo, trigger, fila = null) {
        origenFoco.current = trigger;
        setAlias('');
        setPantalla({ tipo, fila });
        if (tipo === 'lista') void espera.refrescar();
    }

    function cerrar() {
        if (espera.ocupado) return;
        espera.cancelarRevision();
        setPantalla(null);
    }

    async function guardar() {
        if (await espera.guardar(alias)) setPantalla(null);
    }

    async function recuperar(fila, guardarPrimero = false) {
        if (await espera.preparar(fila, { guardarPrimero, alias })) setPantalla(null);
    }

    async function descartar(fila) {
        if (await espera.descartar(fila)) setPantalla({ tipo: 'lista' });
    }

    const desactivado = !espera.disponible || posOcupado || espera.ocupado;
    const vista = espera.revision?.vista;

    return (
        <div className="space-y-2" aria-label="Pedidos en espera">
            <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" className={tactil}
                    disabled={desactivado || !carritoOcupado || espera.activo?.cobrado || espera.activo?.perdido}
                    onClick={e => abrir('guardar', e.currentTarget)}>
                    Poner en espera
                </Button>
                <Button ref={botonLista} type="button" variant="outline" className={tactil}
                    disabled={desactivado} onClick={e => abrir('lista', e.currentTarget)}>
                    Ventas en espera ({espera.borradores.length})
                </Button>
                {activo && !espera.activo.cobrado && !espera.activo.perdido && (
                    <Button type="button" variant="ghost" className={`${tactil} text-rose-700`}
                        disabled={desactivado} onClick={e => abrir('descartar', e.currentTarget, activo)}>
                        Descartar pedido recuperado
                    </Button>
                )}
                {espera.activo?.perdido && (
                    <Button type="button" variant="outline" className={tactil}
                        disabled={desactivado} onClick={e => abrir('cerrarCopia', e.currentTarget)}>
                        Cerrar copia del pedido
                    </Button>
                )}
            </div>
            {!espera.disponible && <p className="text-xs text-slate-600">Las ventas en espera requieren conexión y una terminal de cajero verificada.</p>}
            {espera.activo?.perdido && <p role="alert" className="text-sm text-rose-700">Se perdió el control del borrador. Sus datos guardados siguen en Ventas en espera.</p>}
            {espera.error && !abierto && <p role="status" className="text-sm text-rose-700">{espera.error}</p>}

            <dialog ref={dialogo} aria-labelledby="titulo-ventas-espera"
                onCancel={e => { e.preventDefault(); cerrar(); }}
                className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 text-slate-900 shadow-xl backdrop:bg-slate-950/50 sm:p-6">
                {abierto && (
                    <div className="space-y-4">
                        <h2 id="titulo-ventas-espera" ref={titulo} tabIndex={-1} className="text-lg font-bold">{tituloDialogo}</h2>
                        {espera.error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{espera.error}</p>}
                        {espera.ocupado && <p role="status" className="text-sm text-slate-600">Verificando pedido…</p>}
                        <fieldset disabled={espera.ocupado} className="space-y-4">
                            {panel === 'guardar' && (
                                <>
                                    {activo ? <p className="text-sm">Se actualizará {tituloBorrador(activo)}.</p> : <AliasPedido alias={alias} onCambiar={setAlias} />}
                                    <Button type="button" className={tactil} onClick={guardar}>Guardar en espera</Button>
                                </>
                            )}
                            {panel === 'lista' && (
                                <>
                                    {espera.borradores.length === 0 && <p className="text-sm text-slate-600">Todavía no hay borradores en espera.</p>}
                                    <ul className="divide-y divide-slate-200">
                                        {espera.borradores.map(fila => {
                                            const enUso = fila.id === activo?.id || fila.control?.venceEn > Date.now();
                                            return (
                                                <li key={fila.id} className="space-y-2 py-3 text-sm">
                                                    <div className="flex flex-wrap justify-between gap-1">
                                                        <strong>{tituloBorrador(fila)}</strong>
                                                        <time dateTime={new Date(fila.creadoEn).toISOString()}>{horaBolivia.format(fila.creadoEn)}</time>
                                                    </div>
                                                    <ul className="text-slate-600">
                                                        {fila.contenido.lineas.map((linea, i) => {
                                                            const prod = catalogo.get(linea.productoId);
                                                            const opciones = prod?.grupos_modificadores?.flatMap(grupo => grupo.opciones) ?? [];
                                                            const detalle = linea.modificadores.map(({ id }) =>
                                                                opciones.find(op => Number(op.id) === id)?.nombre ?? `Opción #${id}`);
                                                            return <li key={i}>
                                                                {linea.cantidad} × {prod?.nombre ?? `Producto #${linea.productoId}`}
                                                                {detalle.length > 0 && ` · ${detalle.join(', ')}`}
                                                            </li>;
                                                        })}
                                                    </ul>
                                                    <p>Total estimado · Bs {totalEstimado(fila.contenido).toFixed(2)}</p>
                                                    {enUso ? <p className="text-slate-600">{fila.id === activo?.id ? 'En el pedido actual' : 'En uso en otra pestaña'}</p> : (
                                                        <div className="flex flex-wrap gap-2">
                                                            <Button type="button" variant="outline" className={tactil}
                                                                onClick={() => carritoOcupado || activo
                                                                    ? setPantalla({ tipo: 'ocupado', fila })
                                                                    : recuperar(fila)}>
                                                                Recuperar
                                                            </Button>
                                                            <Button type="button" variant="ghost" className={`${tactil} text-rose-700`}
                                                                onClick={() => setPantalla({ tipo: 'descartar', fila })}>
                                                                Descartar
                                                            </Button>
                                                        </div>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                    <Button type="button" variant="outline" className={tactil} onClick={espera.refrescar}>Actualizar lista</Button>
                                </>
                            )}
                            {panel === 'ocupado' && (
                                <>
                                    <p className="text-sm">Guarda el pedido actual antes de recuperar {tituloBorrador(pantalla.fila)}.</p>
                                    {!activo && <AliasPedido alias={alias} onCambiar={setAlias} />}
                                    <Button type="button" className={tactil} onClick={() => recuperar(pantalla.fila, true)}>Guardar actual y continuar</Button>
                                </>
                            )}
                            {panel === 'descartar' && (
                                <>
                                    <p className="text-sm">¿Descartar {tituloBorrador(pantalla.fila)} y sus artículos?</p>
                                    <Button type="button" variant="destructive" className={tactil} onClick={() => descartar(pantalla.fila)}>Confirmar descarte</Button>
                                </>
                            )}
                            {panel === 'cerrarCopia' && (
                                <>
                                    <p className="text-sm">Se cerrará esta copia y se perderán sus cambios sin guardar. El borrador guardado seguirá disponible.</p>
                                    <Button type="button" variant="destructive" className={tactil}
                                        onClick={() => { espera.cerrarCopia(); cerrar(); }}>Cerrar copia</Button>
                                </>
                            )}
                            {panel === 'revision' && (
                                <>
                                    <ul className="space-y-2 text-sm">
                                        {vista.articulos.map(({ nombre, cantidad, opciones }, i) => (
                                            <li key={i} className="rounded-lg border border-slate-200 p-2">
                                                <p className="font-medium">{cantidad} × {nombre}</p>
                                                {opciones.length > 0 && <p>{opciones.join(', ')}</p>}
                                                {(vista.conflictos.length > 0 || espera.revision.omitidas.length > 0) && (
                                                    <label className="flex min-h-11 items-center gap-2">
                                                        <input type="checkbox" checked={espera.revision.omitidas.includes(i)}
                                                            onChange={() => espera.cambiarOmitida(i)} />
                                                        Retirar esta línea
                                                    </label>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                    {vista.cambios.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm">{vista.cambios.map((texto, i) => <li key={i}>{texto}</li>)}</ul>}
                                    {vista.conflictos.length > 0 ? (
                                        <ul role="alert" className="list-disc space-y-1 rounded-lg bg-amber-50 p-3 pl-8 text-sm text-amber-950">
                                            {vista.conflictos.map((texto, i) => <li key={i}>{texto}</li>)}
                                        </ul>
                                    ) : (
                                        <p className="text-sm">
                                            {vista.totalAnterior !== null && vista.totalAnterior !== vista.total &&
                                                <span className="mr-3">Total anterior · Bs {centavosABolivianos(vista.totalAnterior).toFixed(2)}</span>}
                                            <strong>Total vigente · Bs {centavosABolivianos(vista.total).toFixed(2)}</strong>
                                        </p>
                                    )}
                                    <div className="flex flex-wrap gap-2">
                                        <Button type="button" className={tactil} disabled={vista.conflictos.length > 0}
                                            onClick={() => espera.aceptar()}>
                                            {espera.revision.paraCobro ? 'Aceptar cambios' : 'Aceptar y recuperar'}
                                        </Button>
                                        <Button type="button" variant="outline" className={tactil}
                                            onClick={() => espera.aceptar({ revisar: true })}>Volver a verificar</Button>
                                    </div>
                                </>
                            )}
                            <Button type="button" variant="ghost" className={tactil} onClick={cerrar}>
                                {panel === 'lista' ? 'Cerrar' : 'Cancelar'}
                            </Button>
                        </fieldset>
                    </div>
                )}
            </dialog>
        </div>
    );
}
