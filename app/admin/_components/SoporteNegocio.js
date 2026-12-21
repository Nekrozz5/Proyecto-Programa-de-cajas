'use client';

import { useCallback } from 'react';
import Link from 'next/link';
import { useAdmin } from '../_context/AdminContext';
import {
    listarMisCasosSoporteAction, obtenerMiCasoSoporteAction, crearCasoSoporteAction,
    comentarCasoSoporteAction, cerrarMiCasoSoporteAction, reabrirMiCasoSoporteAction
} from '@/server/actions/soporte.actions';
import { ejecutar, enlace, tarjeta } from '../../plataforma/_lib/plataforma';
import {
    ControlSoporte, estadoCaso, FormularioSoporte, HistorialSoporte, LecturaSoporte, useLecturaSoporte
} from '../../plataforma/_lib/soporte';

const ruta = '/admin/soporte';
const rutaCaso = casoId => ruta + '?caso=' + encodeURIComponent(casoId);
const listar = datos => ejecutar(listarMisCasosSoporteAction, datos);

function MisSolicitudes() {
    const lectura = useLecturaSoporte(listar);
    return <>
        <section className={tarjeta}>
            <FormularioSoporte titulo="Nueva solicitud" etiqueta="Descripción del problema" conAsunto
                botonEnviar="Enviar solicitud" enviar={crearCasoSoporteAction}
                alCompletar={({ casoId }) => window.location.assign(rutaCaso(casoId))} />
        </section>
        <section className={tarjeta + ' space-y-2'} aria-labelledby="mis-solicitudes">
            <h2 id="mis-solicitudes" className="text-lg font-bold">Mis solicitudes</h2>
            <LecturaSoporte lectura={lectura} nombre="solicitudes">
                {({ elementos }) => elementos.length ? <ul className="divide-y divide-slate-200">
                    {elementos.map(caso => <li key={caso.casoId} className="py-2">
                        <Link className={enlace} href={rutaCaso(caso.casoId)} prefetch={false}>
                            #{caso.numero} · {caso.asunto}
                        </Link>
                        <p className="text-sm text-slate-700">{estadoCaso(caso.estado)}</p>
                    </li>)}
                </ul> : <p role="status">Todavía no tienes solicitudes.</p>}
            </LecturaSoporte>
        </section>
    </>;
}

function Seguimiento({ casoId }) {
    const consultar = useCallback(datos => ejecutar(obtenerMiCasoSoporteAction, { ...datos, casoId }), [casoId]);
    const lectura = useLecturaSoporte(consultar);
    const guardar = accion => datos => accion({ ...datos, casoId });
    const cambios = { alCompletar: lectura.actualizar, alConflicto: lectura.actualizar };
    const estado = lectura.datos?.caso.estado;
    return <>
        <Link className={enlace} href={ruta} prefetch={false}>Volver a mis solicitudes</Link>
        <section className={tarjeta + ' space-y-2'} aria-label="Conversación del caso">
            <LecturaSoporte lectura={lectura} nombre="conversación">
                {datos => <>
                    <h2 className="text-xl font-bold">#{datos.caso.numero} · {datos.caso.asunto}</h2>
                    <p className="font-medium">{estadoCaso(datos.caso.estado)}</p>
                    <HistorialSoporte datos={datos} />
                </>}
            </LecturaSoporte>
            <FormularioSoporte {...cambios} habilitado={estado === 'abierto'} titulo="Añadir mensaje" etiqueta="Mensaje"
                botonEnviar="Enviar mensaje" confirmacion="Mensaje registrado." enviar={guardar(comentarCasoSoporteAction)} />
            <ControlSoporte {...cambios} habilitado={estado === 'abierto'} etiqueta="Cerrar caso"
                confirmacion="Caso cerrado." enviar={guardar(cerrarMiCasoSoporteAction)} />
            <ControlSoporte {...cambios} habilitado={estado === 'cerrado'} etiqueta="Reabrir caso"
                confirmacion="Caso reabierto." enviar={guardar(reabrirMiCasoSoporteAction)} />
        </section>
    </>;
}

export default function SoporteNegocio({ casoId }) {
    const { adminAutenticado } = useAdmin();
    if (adminAutenticado?.rol !== 'propietario') return <p role="alert">Soporte disponible para el propietario del negocio.</p>;
    const ambito = adminAutenticado.tenantId + ':' + adminAutenticado.id;
    return <div className="mx-auto max-w-4xl space-y-4 [overflow-wrap:anywhere]">
        {casoId ? <Seguimiento key={ambito + ':' + casoId} casoId={casoId} /> : <MisSolicitudes key={ambito} />}
    </div>;
}
