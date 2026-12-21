'use client';

import { useCallback, useState } from 'react';
import {
    listarCasosSoportePlataforma, obtenerCasoSoportePlataforma, listarInternosSoportePlataforma,
    asignarmeCasoSoportePlataforma, anotarCasoSoportePlataforma, responderCasoSoportePlataforma,
    cerrarCasoSoportePlataforma, reabrirCasoSoportePlataforma
} from '@/server/actions/soporte.actions';
import { ejecutar, enlace, tarjeta } from '../_lib/plataforma';
import {
    ControlSoporte, estadoCaso, FormularioSoporte, HistorialSoporte, LecturaSoporte, useLecturaSoporte
} from '../_lib/soporte';

const ruta = '?vista=soporte';

function Bandeja({ central }) {
    const listar = useCallback(datos => central(listarCasosSoportePlataforma, datos), [central]);
    const lectura = useLecturaSoporte(listar);
    return <section className={tarjeta + ' space-y-2'} aria-labelledby="bandeja-soporte">
        <h2 id="bandeja-soporte" className="text-lg font-bold">Bandeja de solicitudes</h2>
        <LecturaSoporte lectura={lectura} nombre="bandeja">
            {({ elementos }) => elementos.length ? <ul className="divide-y divide-slate-200">
                {elementos.map(caso => <li key={caso.casoId} className="py-2">
                    <a className={enlace} href={ruta + '&negocio=' + encodeURIComponent(caso.tenantId) + '&id=' + encodeURIComponent(caso.casoId)}>
                        #{caso.numero} · {caso.asunto}
                    </a>
                    <p className="text-sm text-slate-700">
                        {caso.negocio} · {estadoCaso(caso.estado)} · {caso.responsable ? 'Asignado' : 'Sin asignar'}
                    </p>
                </li>)}
            </ul> : <p role="status">Todavía no hay solicitudes.</p>}
        </LecturaSoporte>
    </section>;
}

function HistorialInterno({ consultarCaso, guardar, estado, alConflicto, revision }) {
    const consultar = useCallback(datos => consultarCaso(listarInternosSoportePlataforma, datos), [consultarCaso]);
    const lectura = useLecturaSoporte(consultar, revision);
    return <div className="space-y-3">
        <LecturaSoporte lectura={lectura} nombre="actividad interna">
            {datos => <HistorialSoporte datos={datos} interno />}
        </LecturaSoporte>
        <FormularioSoporte titulo="Añadir nota interna" etiqueta="Nota interna · solo equipo de soporte"
            botonEnviar="Guardar nota interna" confirmacion="Nota interna registrada." enviar={guardar(anotarCasoSoportePlataforma)}
            habilitado={estado === 'abierto' && lectura.datos?.caso.estado === 'abierto'}
            alCompletar={lectura.actualizar} alConflicto={() => { lectura.actualizar(); alConflicto(); }} />
    </div>;
}

function FichaSoporte({ consultarCaso }) {
    const consultar = useCallback(datos => consultarCaso(obtenerCasoSoportePlataforma, datos), [consultarCaso]);
    const lectura = useLecturaSoporte(consultar);
    const [verInternos, setVerInternos] = useState(false);
    const [revision, revisarInternos] = useState(0);
    const guardar = accion => datos => consultarCaso(accion, datos);
    const caso = lectura.datos?.caso;
    const abierto = caso?.estado === 'abierto';
    function actualizar() {
        lectura.actualizar();
        revisarInternos(version => version + 1);
    }
    const cambios = { alCompletar: actualizar, alConflicto: actualizar };

    return <div className="space-y-4">
        <a className={enlace} href={ruta}>Volver a la bandeja</a>
        <section className={tarjeta + ' space-y-3'} aria-labelledby="conversacion-soporte">
            <h2 id="conversacion-soporte" className="text-lg font-bold">Conversación visible al solicitante</h2>
            <LecturaSoporte lectura={{ ...lectura, actualizar }} nombre="conversación">
                {datos => <>
                    <h3 className="text-xl font-bold">#{datos.caso.numero} · {datos.caso.asunto}</h3>
                    <p>{datos.caso.negocio} · Solicitante #{datos.caso.solicitante} · {estadoCaso(datos.caso.estado)}</p>
                    <HistorialSoporte datos={datos} />
                </>}
            </LecturaSoporte>
            <FormularioSoporte {...cambios} habilitado={abierto} titulo="Responder al solicitante" etiqueta="Respuesta visible al solicitante"
                botonEnviar="Publicar respuesta" confirmacion="Respuesta publicada." enviar={guardar(responderCasoSoportePlataforma)} />
            <ControlSoporte {...cambios} habilitado={abierto} etiqueta="Cerrar caso"
                confirmacion="Caso cerrado." enviar={guardar(cerrarCasoSoportePlataforma)} />
            <ControlSoporte {...cambios} habilitado={caso?.estado === 'cerrado'} etiqueta="Reabrir caso"
                confirmacion="Caso reabierto." enviar={guardar(reabrirCasoSoportePlataforma)} />
        </section>
        <section className={tarjeta + ' space-y-3'} aria-labelledby="actividad-soporte">
            <h2 id="actividad-soporte" className="text-lg font-bold">Gestión del caso</h2>
            {caso && <p>Responsable: {caso.responsable ?? 'Sin asignar'}</p>}
            <ControlSoporte {...cambios} habilitado={abierto && !caso.responsable} etiqueta="Asignarme caso"
                confirmacion="Caso asignado." enviar={guardar(asignarmeCasoSoportePlataforma)} />
            {caso && !verInternos && <button type="button" className={enlace} onClick={() => setVerInternos(true)}>Consultar actividad interna</button>}
            {verInternos && <HistorialInterno consultarCaso={consultarCaso} guardar={guardar}
                estado={caso?.estado} alConflicto={lectura.actualizar} revision={revision} />}
        </section>
    </div>;
}

export default function Soporte({ csrf, casoId, tenantId, bloquear, actividad }) {
    const central = useCallback(async (accion, datos) => {
        const res = await ejecutar(accion, { ...datos, csrf });
        if (res.status === 401) bloquear(true);
        if (res.ok) actividad.current = Date.now();
        return res;
    }, [csrf, bloquear, actividad]);
    const consultarCaso = useCallback((accion, datos) => central(accion, { ...datos, casoId, tenantId }),
        [central, casoId, tenantId]);
    return casoId || tenantId ? <FichaSoporte consultarCaso={consultarCaso} /> : <Bandeja central={central} />;
}
