'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger
} from '@/components/ui/dialog';

const TIPOS = ['image/jpeg', 'image/png'];
const MAX_BYTES = 5 * 1024 * 1024;

async function solicitarAdjuntos(url, opciones) {
    const respuesta = await fetch(url, { cache: 'no-store', ...opciones }).catch(() => {
        throw new Error('Se interrumpió la comunicación.');
    });
    const resultado = await respuesta.json().catch(() => null);
    if (!respuesta.ok || !resultado?.ok) {
        throw new Error(resultado?.error || 'El servidor no pudo procesar la solicitud.');
    }
    return resultado.data;
}

function FotoGuardada({ url, adjunto, numero }) {
    const [fallo, setFallo] = useState(false);

    return (
        <li className="min-w-0 space-y-2 rounded-md border p-2">
            {fallo ? (
                <div className="space-y-1">
                    <p role="status">No se pudo mostrar la foto {numero}.</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => setFallo(false)}>
                        Reintentar vista de foto {numero}
                    </Button>
                </div>
            ) : (
                // eslint-disable-next-line @next/next/no-img-element -- La ruta privada necesita la sesión del navegador.
                <img src={url} alt={`Foto guardada ${numero}`} width={adjunto.ancho} height={adjunto.alto}
                    loading="lazy" className="h-28 w-full rounded bg-slate-50 object-contain" onError={() => setFallo(true)} />
            )}
            <a href={url} target="_blank" rel="noreferrer" className="inline-block underline underline-offset-2">
                Abrir foto {numero} (nueva pestaña)
            </a>
        </li>
    );
}

function ContenidoAdjuntos({ compraId }) {
    const url = `/api/adjuntos?compraId=${compraId}`;
    const [consulta, setConsulta] = useState({ estado: 'cargando' });
    const [revision, setRevision] = useState(0);
    const [seleccion, setSeleccion] = useState(null);
    const [vista, setVista] = useState('cargando');
    const [envio, setEnvio] = useState({ estado: 'inicial' });

    useEffect(() => {
        const controlador = new AbortController();
        solicitarAdjuntos(url, {
            signal: AbortSignal.any([controlador.signal, AbortSignal.timeout(30_000)])
        }).then(({ adjuntos }) => {
            if (!controlador.signal.aborted) setConsulta({ estado: 'lista', adjuntos });
        }).catch(error => {
            if (!controlador.signal.aborted) setConsulta({ estado: 'error', error: error.message });
        });
        return () => controlador.abort();
    }, [url, revision]);

    useEffect(() => () => {
        if (seleccion) URL.revokeObjectURL(seleccion.url);
    }, [seleccion]);

    function elegirFoto(evento) {
        const archivo = evento.target.files?.[0];
        evento.target.value = '';
        if (!archivo) return;

        if (!TIPOS.includes(archivo.type) || !archivo.size || archivo.size > MAX_BYTES) {
            setSeleccion(null);
            setEnvio({ estado: 'rechazada', mensaje: 'Selecciona una foto JPEG o PNG de hasta 5 MiB.' });
            return;
        }

        setVista('cargando');
        setEnvio({ estado: 'inicial' });
        setSeleccion({ archivo, url: URL.createObjectURL(archivo) });
    }

    async function guardarFoto() {
        if (!seleccion || vista !== 'lista' || envio.estado === 'guardando') return;
        setEnvio({ estado: 'guardando', mensaje: 'Guardando foto…' });
        try {
            const { adjunto, repetido } = await solicitarAdjuntos(url, {
                method: 'POST',
                headers: { 'Content-Type': seleccion.archivo.type, 'X-Adjunto-Compra': '1' },
                body: seleccion.archivo,
                signal: AbortSignal.timeout(30_000)
            });
            setConsulta(({ adjuntos }) => ({
                estado: 'lista',
                adjuntos: adjuntos.some(foto => foto.id === adjunto.id) ? adjuntos : [...adjuntos, adjunto]
            }));
            setSeleccion(null);
            setEnvio({ estado: 'guardado', mensaje: repetido ? 'La foto ya estaba guardada.' : 'Foto guardada.' });
        } catch (error) {
            setEnvio({ estado: 'error', mensaje: `${error.message} La compra sigue guardada. Puedes reintentar la foto.` });
        }
    }

    const guardando = envio.estado === 'guardando';

    return (
        <>
            <section aria-label="Fotos guardadas" className="min-w-0 space-y-2 text-sm">
                {consulta.estado === 'cargando' && <p role="status">Cargando fotos…</p>}
                {consulta.estado === 'error' && (
                    <>
                        <p role="alert">No se pudieron consultar las fotos. {consulta.error}</p>
                        <Button type="button" variant="outline" onClick={() => {
                            setConsulta({ estado: 'cargando' });
                            setRevision(numero => numero + 1);
                        }}>Reintentar consulta</Button>
                    </>
                )}
                {consulta.adjuntos?.length === 0 && <p role="status">Esta compra todavía no tiene fotos.</p>}
                {consulta.adjuntos?.length > 0 && (
                    <ul className="grid gap-2 sm:grid-cols-2">
                        {consulta.adjuntos.map((adjunto, indice) => (
                            <FotoGuardada key={adjunto.id} url={`${url}&id=${adjunto.id}`} adjunto={adjunto} numero={indice + 1} />
                        ))}
                    </ul>
                )}
            </section>
            <fieldset className="grid min-w-0 gap-3 text-sm" disabled={guardando}>
                <legend className="mb-2 font-semibold">Añadir una foto</legend>
                <label className="grid min-w-0 gap-1">
                    Seleccionar foto
                    <Input type="file" accept={TIPOS.join(',')} onChange={elegirFoto} />
                </label>
                <label className="grid min-w-0 gap-1">
                    Tomar foto
                    <Input type="file" accept={TIPOS.join(',')} capture="environment" onChange={elegirFoto} />
                </label>
                {seleccion && (
                    <div className="space-y-2">
                        {vista === 'error' ? <p role="alert">No se pudo previsualizar la foto. Selecciona otra imagen.</p> : (
                            // eslint-disable-next-line @next/next/no-img-element -- La vista previa usa un objeto local del navegador.
                            <img key={seleccion.url} src={seleccion.url} alt="Vista previa de la foto"
                                className="max-h-48 w-full rounded bg-slate-50 object-contain"
                                onLoad={() => setVista('lista')} onError={() => setVista('error')} />
                        )}
                        <Button type="button" onClick={guardarFoto}
                            disabled={vista !== 'lista' || consulta.estado !== 'lista'}>
                            {envio.estado === 'error' ? 'Reintentar foto' : 'Guardar foto'}
                        </Button>
                    </div>
                )}
            </fieldset>
            {envio.mensaje && (
                <p className="text-sm" role={['error', 'rechazada'].includes(envio.estado) ? 'alert' : 'status'}>
                    {envio.mensaje}
                </p>
            )}
        </>
    );
}

export default function Adjuntos({ compraId, className, children = 'Fotos de la compra' }) {
    return (
        <Dialog>
            <DialogTrigger render={<Button type="button" variant="outline" size="sm" className={className} />}>
                {children}
            </DialogTrigger>
            <DialogContent showClose={false} className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto p-4 sm:p-6">
                <DialogHeader>
                    <DialogTitle>Fotos de la compra #{compraId}</DialogTitle>
                    <DialogDescription>JPEG o PNG, hasta 5 MiB. Los datos fiscales se registran en la compra.</DialogDescription>
                </DialogHeader>
                <ContenidoAdjuntos key={compraId} compraId={compraId} />
                <DialogClose render={<Button type="button" variant="outline" className="justify-self-end" />}>
                    Cerrar fotos
                </DialogClose>
            </DialogContent>
        </Dialog>
    );
}
