'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { resolverCodigoBarrasAction } from '@/server/actions/catalogo.actions';
import { useCajaContext } from '../_context/CajaContext';
import { crearColaLecturas } from '../_lib/barras';

function otraCapaAbierta() {
    return Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]'))
        .some(el => !el.closest('[data-pos-modificadores], [hidden], [aria-hidden="true"]') && el.getClientRects().length);
}

export default function Barras() {
    const caja = useCajaContext();
    const { conectado, ambitoTicket, ventasEnEspera, posOcupado, opcionesDeLectura } = caja;
    const bloqueada = !conectado || !ambitoTicket || (posOcupado && !opcionesDeLectura) ||
        ventasEnEspera.ocupado || Boolean(ventasEnEspera.activo?.perdido || ventasEnEspera.activo?.cobrado ||
            ventasEnEspera.activo?.fila.intento);
    const campo = useRef(null);
    const contexto = useRef(caja);
    const captura = useRef(null);
    const reanudar = useRef(null);
    const [aviso, setAviso] = useState(null);

    useLayoutEffect(() => { contexto.current = caja; });

    useLayoutEffect(() => {
        if (bloqueada) return;
        const entrada = campo.current;
        const cola = crearColaLecturas({
            vigente: () => navigator.onLine && contexto.current.turnoVigente() &&
                !contexto.current.mesasAbiertas.current && !contexto.current.retiroAbierto.current && !otraCapaAbierta(),
            buscar: resolverCodigoBarrasAction,
            catalogo: vigente => contexto.current.verificarCatalogoLectura(vigente),
            comprobarConexion: () => contexto.current.comprobarConexion(),
            avisar: setAviso,
            async seleccionar(producto, vigente) {
                // No abrir el selector sobre una edición iniciada durante la consulta.
                const foco = document.activeElement;
                if (foco !== entrada && (producto.grupos_modificadores?.length || foco?.matches('input[type="number"]'))) {
                    setAviso({ mensaje: 'Vuelve a Escanear código para continuar.' });
                    await new Promise(resolve => { reanudar.current = resolve; });
                    if (!vigente()) return { cancelado: true };
                }
                return new Promise(resolver => {
                    const resultado = contexto.current.handleSeleccionarProducto(producto, { vigente, resolver });
                    if (!resultado.opciones) resolver(resultado);
                    else setAviso({ mensaje: 'Elige las opciones del producto.' });
                });
            }
        });
        captura.current = cola;
        function descartar() {
            cola.descartar();
            entrada.value = '';
            reanudar.current?.();
            reanudar.current = null;
            if (contexto.current.opcionesDeLectura) contexto.current.cerrarModificadores();
            setAviso(null);
        }
        window.addEventListener('offline', descartar);
        return () => {
            window.removeEventListener('offline', descartar);
            captura.current = null;
            descartar();
        };
    }, [bloqueada, ambitoTicket]);

    const enOpciones = useRef(false);
    useLayoutEffect(() => {
        if (enOpciones.current && !opcionesDeLectura && !bloqueada && !otraCapaAbierta() &&
            (document.activeElement === document.body || document.activeElement?.closest('[data-pos-modificadores]'))) {
            campo.current.focus();
        }
        enOpciones.current = opcionesDeLectura;
    }, [opcionesDeLectura, bloqueada]);

    useEffect(() => {
        if (!aviso?.mensaje || aviso.pendiente || reanudar.current || opcionesDeLectura) return;
        const timer = setTimeout(() => setAviso(null), 3500);
        return () => clearTimeout(timer);
    }, [aviso, opcionesDeLectura]);

    function enviar() {
        const entrada = campo.current;
        if (entrada.disabled || !entrada.value || otraCapaAbierta()) return;
        const codigo = entrada.value;
        entrada.value = '';
        entrada.focus();
        captura.current?.recibir(codigo);
    }

    return (
        <div className="mb-3 min-w-0">
            <label htmlFor="codigo-pos" className="mb-1 block text-sm font-semibold text-slate-800">
                Escanear código
            </label>
            <div className="flex gap-2">
                <Input id="codigo-pos" data-captura-barras ref={campo} type="text" autoComplete="off"
                    spellCheck={false} autoCapitalize="none" placeholder="Código + Enter"
                    aria-describedby="estado-lectura" disabled={bloqueada || opcionesDeLectura}
                    className="h-11 min-w-0 flex-1 bg-white font-mono text-base"
                    onFocus={() => {
                        reanudar.current?.();
                        reanudar.current = null;
                    }}
                    onPaste={evento => {
                        // Un input de texto uniría varias líneas y podría formar otro código válido.
                        if (/[\r\n]/.test(evento.clipboardData.getData('text'))) {
                            evento.preventDefault();
                            setAviso({ error: 'Pega un solo código sin saltos de línea.' });
                        }
                    }}
                    onKeyDown={evento => {
                        if (evento.key !== 'Enter' || evento.nativeEvent.isComposing || evento.keyCode === 229) return;
                        evento.preventDefault();
                        evento.stopPropagation();
                        if (!evento.repeat) enviar();
                    }}
                />
                <Button type="button" className="min-h-11" disabled={bloqueada || opcionesDeLectura}
                    onClick={enviar}>Agregar</Button>
            </div>
            <p id="estado-lectura" role="status" aria-atomic="true"
                className={`mt-1 min-h-5 break-words text-sm ${aviso?.error ? 'text-rose-800' : 'text-slate-700'}`}>
                {aviso?.error || aviso?.mensaje}
            </p>
        </div>
    );
}
