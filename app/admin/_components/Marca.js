'use client';

import { useState } from 'react';
import { Store } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    coloresMarca, contrasteInsuficiente, estiloMarca, MARCA_PREDETERMINADA, urlLogoPermitida
} from '../_lib/marca';

function LogoAlternativo() {
    return <span data-marca-logo="alternativo" className="marca-icono" aria-hidden="true">
        <Store className="size-4" />
    </span>;
}

function LogoRemoto({ url, informar }) {
    const [estado, setEstado] = useState('cargando');

    return <>
        {estado !== 'error' && (
            <img
                src={url}
                alt=""
                aria-hidden="true"
                crossOrigin="anonymous"
                referrerPolicy="no-referrer"
                data-marca-logo="imagen"
                className={`size-7 shrink-0 rounded border border-slate-300 bg-white p-0.5 object-contain ${estado === 'cargando' ? 'hidden' : ''}`}
                onLoad={() => setEstado('listo')}
                onError={() => setEstado('error')}
            />
        )}
        {estado !== 'listo' && <LogoAlternativo />}
        {informar && <span role="status" className="text-xs text-slate-700">
            {estado === 'cargando' && 'Cargando logo…'}
            {estado === 'error' && 'No se pudo cargar el logo. Se mostrará el icono del negocio.'}
        </span>}
    </>;
}

export function LogoMarca({ valor, informar = false, intento = 0 }) {
    const url = urlLogoPermitida(valor);
    if (url) return <LogoRemoto key={`${intento}:${url}`} url={url} informar={informar} />;

    return <>
        <LogoAlternativo />
        {informar && <span role="status" className="text-xs text-slate-700">
            {valor ? 'URL del logo fuera de la política permitida.' : 'Sin logo configurado.'}
        </span>}
    </>;
}

export default function Marca({ configuracion, onGuardada }) {
    const [borrador, setBorrador] = useState(() => ({
        ...coloresMarca(configuracion),
        logo_url: configuracion?.logo_url || ''
    }));
    const [vista, setVista] = useState(borrador);
    const [intento, setIntento] = useState(0);
    const [guardando, setGuardando] = useState(false);
    const [error, setError] = useState('');
    const [mensaje, setMensaje] = useState('');

    function actualizar(campo, valor) {
        setBorrador(anterior => ({ ...anterior, [campo]: valor }));
        setError('');
        setMensaje('');
    }

    function previsualizar(datos) {
        setVista(datos);
        setIntento(i => i + 1);
    }

    function restablecer() {
        setBorrador(MARCA_PREDETERMINADA);
        previsualizar(MARCA_PREDETERMINADA);
        setError('');
        setMensaje('Valores predeterminados preparados. Guarda la marca para aplicarlos.');
    }

    async function guardar(evento) {
        evento.preventDefault();
        if (guardando) return;
        setGuardando(true);
        setError('');
        setMensaje('');
        try {
            const respuesta = await fetch('/api/configuracion', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(borrador)
            });
            const contenido = await respuesta.json().catch(() => null);
            if (!respuesta.ok || !contenido?.ok) {
                throw new Error(contenido?.error || 'No se pudo guardar la marca. Usa Guardar marca para reintentar.');
            }
            const guardada = {
                ...coloresMarca(contenido.configuracion),
                logo_url: contenido.configuracion.logo_url
            };
            setBorrador(guardada);
            previsualizar(guardada);
            const actualizado = await onGuardada?.();
            setMensaje(actualizado === false
                ? 'Marca guardada. Recarga la página para actualizar la administración.'
                : 'Marca guardada.');
        } catch (errorGuardado) {
            setError(errorGuardado instanceof TypeError
                ? 'No se pudo guardar la marca. Usa Guardar marca para reintentar.'
                : errorGuardado.message);
        } finally {
            setGuardando(false);
        }
    }

    return (
        <section aria-labelledby="marca-titulo" className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 sm:p-5">
            <h2 id="marca-titulo" className="text-lg font-bold text-slate-900">Identidad visual del negocio</h2>
            <form onSubmit={guardar} className="mt-3 space-y-4" aria-busy={guardando}>
                <fieldset disabled={guardando} className="min-w-0 space-y-4">
                    <label className="flex flex-col gap-1 text-sm font-semibold text-slate-800">
                        URL del logo (opcional)
                        <Input type="url" maxLength={500} value={borrador.logo_url}
                            onChange={e => actualizar('logo_url', e.target.value)}
                            aria-describedby="marca-url-ayuda" />
                    </label>
                    <p id="marca-url-ayuda" className="text-xs text-slate-600">
                        Usa una imagen HTTPS de confianza que permita su carga desde este sitio.
                    </p>
                    <div className="grid gap-3 sm:grid-cols-2">
                        {Object.entries({ color_primario: 'Color primario', color_secundario: 'Color secundario' })
                            .map(([campo, etiqueta]) => (
                                <label key={campo} className="flex flex-col gap-1 text-sm font-semibold text-slate-800">
                                    {etiqueta}
                                    <span className="flex items-center gap-3 rounded-md border border-slate-300 px-3">
                                        <input type="color" aria-label={etiqueta} value={borrador[campo]}
                                            onChange={e => actualizar(campo, e.target.value.toUpperCase())}
                                            className="h-11 w-14 cursor-pointer focus-visible:outline-2 focus-visible:outline-slate-800" />
                                        <code aria-hidden="true" className="text-xs text-slate-600">{borrador[campo]}</code>
                                    </span>
                                </label>
                            ))}
                    </div>
                </fieldset>
                <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" disabled={guardando} className="min-h-11" onClick={() => previsualizar(borrador)}>Previsualizar</Button>
                    <Button type="button" variant="outline" disabled={guardando} className="min-h-11" onClick={restablecer}>Restablecer valores</Button>
                    <Button type="submit" aria-disabled={guardando} className="min-h-11">
                        {guardando ? 'Guardando marca…' : 'Guardar marca'}
                    </Button>
                </div>
                <div aria-label="Vista previa de la marca" role="region" style={estiloMarca(vista)}
                    className="marca-acento space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <h3 className="text-sm font-semibold text-slate-800">Vista previa</h3>
                    <div className="flex flex-wrap items-center gap-2">
                        <LogoMarca valor={vista.logo_url} informar intento={intento} />
                        <span className="break-words text-sm font-semibold text-slate-900">{configuracion?.nombre_negocio || 'Mi Negocio'}</span>
                    </div>
                    <div className="flex flex-wrap gap-2 text-xs">
                        <span className="marca-primaria rounded-md px-3 py-2">Color primario</span>
                        <span className="marca-secundaria rounded-md px-3 py-2">Color secundario</span>
                    </div>
                    {contrasteInsuficiente(vista) && <p role="status" className="rounded bg-amber-50 p-2 text-xs text-amber-900">
                        Contraste bajo entre tus colores. El texto se muestra en negro o blanco para conservar la legibilidad.
                    </p>}
                </div>
                {error && <p role="alert" className="rounded bg-red-50 p-2 text-sm text-red-800">{error}</p>}
                {mensaje && <p role="status" className="rounded bg-emerald-50 p-2 text-sm text-emerald-800">{mensaje}</p>}
            </form>
        </section>
    );
}
