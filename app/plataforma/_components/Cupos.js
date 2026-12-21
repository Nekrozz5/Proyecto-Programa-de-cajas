'use client';

import { useEffect, useState } from 'react';
import { consultarCuposPlataformaAction } from '@/server/actions/cupos.actions';
import { ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';
import { Plazas } from '../_lib/cupos';

export default function Cupos({ negocio, csrf, bloquear, actividad }) {
    const [resultado, mostrar] = useState(null);
    const { tenantId } = negocio;
    useEffect(() => {
        if (resultado) return;
        let vigente = true;
        const envio = setTimeout(async () => {
            const res = await ejecutar(consultarCuposPlataformaAction, { tenantId, csrf });
            if (!vigente) return;
            if (res.status === 401 || (res.status === 403 && res.motivo !== 'permiso_planes')) return bloquear(true);
            if (res.ok) actividad.current = Date.now();
            mostrar(res);
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [actividad, bloquear, csrf, tenantId, resultado]);

    const datos = resultado?.data;
    return <section className={tarjeta + ' space-y-4'} aria-labelledby="negocio-cupos">
        <a className={enlace} href={'?vista=ficha&id=' + tenantId}>Volver a la ficha</a>
        <h2 id="negocio-cupos" className="text-xl font-bold">{negocio.slug}</h2>
        <div aria-live="polite">
            {!resultado ? <p role="status">Cargando cupos…</p> : datos ? <>
                <p className="mb-3 text-sm">Lectura del <time dateTime={datos.lectura}>{fecha(datos.lectura)}</time> (La Paz)</p>
                <Plazas usuarios={datos.usuarios} terminales={datos.terminales} />
            </> : <p role="alert" className="text-red-800">
                {resultado.motivo === 'permiso_planes' ? resultado.error : 'Consumo no disponible.'}
            </p>}
        </div>
        <button className={enlace} disabled={!resultado} onClick={() => mostrar(null)}>
            {resultado && !datos ? 'Reintentar consulta de cupos' : 'Actualizar cupos'}
        </button>
    </section>;
}
