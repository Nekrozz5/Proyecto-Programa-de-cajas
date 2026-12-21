import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import {
    prepararIngresoPlataforma, inscribirPlataforma, iniciarSesionPlataforma,
    verificarFactorPlataforma, confirmarInscripcionPlataforma, recuperarPlataforma
} from '@/server/actions/identidad-plataforma.actions';
import { avisarCierre, boton, campo, ejecutar, enlace, tarjeta } from '../_lib/plataforma';

const pasos = {
    inicio: ['Ingreso privado', 'Continuar', iniciarSesionPlataforma],
    alta: ['Activar invitación', 'Configurar el segundo factor', inscribirPlataforma],
    ingreso: ['Verificación en dos pasos', 'Ingresar', verificarFactorPlataforma],
    reserva: ['Recuperar acceso', 'Reemplazar el factor', recuperarPlataforma],
    inscripcion: ['Configura tu autenticador', 'Confirmar código', confirmarInscripcionPlataforma],
    reinscripcion: ['Configura el nuevo autenticador', 'Confirmar código', confirmarInscripcionPlataforma],
    codigos: ['Códigos de recuperación']
};

export default function Acceso() {
    const [paso, setPaso] = useState({ fase: 'inicio' });
    const [error, setError] = useState('');
    const [ocupado, setOcupado] = useState(false);
    const [listo, setListo] = useState(false);
    const titulo = useRef(null);
    const { fase, csrf, semilla, codigos } = paso;
    const [nombre, texto, accion] = pasos[fase];
    const inicial = fase === 'inicio' || fase === 'alta';

    useEffect(() => {
        setListo(true);
        titulo.current.focus();
    }, [fase]);

    function cambiar(siguiente) {
        setError('');
        setPaso(siguiente);
    }

    async function enviar(event) {
        event.preventDefault();
        if (ocupado) return;
        const form = event.currentTarget;
        const datos = Object.fromEntries(new FormData(form));
        form.reset();
        setOcupado(true);
        setError('');
        const intento = inicial ? await ejecutar(prepararIngresoPlataforma) : null;
        const res = intento && !intento.ok ? intento :
            await ejecutar(accion, { ...datos, csrf: intento?.data.csrf ?? csrf });
        if (res.ok && fase === 'ingreso') {
            window.location.reload();
            return;
        }
        setOcupado(false);
        if (!res.ok) {
            if (res.status === 429) setError('Demasiados intentos. Espera 15 minutos antes de volver a intentar.');
            else if (res.status === 503) setError('No se pudo confirmar la operación. Comprueba tu conexión y vuelve a intentar.');
            else setError('No se pudo verificar el acceso. Revisa los datos y que el código siga vigente.');
            return;
        }
        if (fase === 'reserva') avisarCierre();
        cambiar(res.data.codigos ? { fase: 'codigos', codigos: res.data.codigos } : res.data);
    }

    return (
        <div className="mx-auto max-w-md px-4 py-10 sm:py-20">
            <div className="mb-7 flex items-center gap-3">
                <ShieldCheck aria-hidden className="h-12 w-12 rounded-xl bg-teal-800 p-2 text-white" />
                <div><strong className="text-2xl tracking-tight">AdmiCash</strong>
                    <p className="text-sm text-slate-600">Administración central de negocios</p></div>
            </div>
            <section className={tarjeta}>
                <h1 ref={titulo} tabIndex={-1} className="mb-5 text-2xl font-bold outline-none">{nombre}</h1>
                {codigos ? <>
                    <p>Guarda estos ocho códigos en un lugar privado fuera de tu dispositivo. Solo se muestran una vez.</p>
                    <ol aria-label="Reservas" className="my-4 space-y-2 font-mono text-sm">
                        {codigos.map((codigo, i) => <li key={i} className="select-all break-all rounded bg-slate-100 p-2">{codigo}</li>)}
                    </ol>
                    <p className="mb-4">Para ingresar, espera al siguiente código del autenticador.</p>
                    <button className={boton} onClick={() => cambiar({ fase: 'inicio' })}>Ya los guardé, volver al ingreso</button>
                </> : (
                    <form key={fase} method="post" onSubmit={enviar} aria-busy={ocupado}>
                        <fieldset disabled={!listo || ocupado} className="min-w-0 space-y-4 text-sm font-medium">
                            {inicial ? <>
                                <label className="block">Usuario<input className={campo} name="usuario" autoComplete="username" required /></label>
                                <label className="block">Contraseña<input className={campo} type="password" name="password" autoComplete="current-password" required /></label>
                                {fase === 'alta' && <label className="block">Invitación privada<input className={campo} type="password" name="invitacion" autoComplete="off" required /></label>}
                            </> : fase === 'reserva' ? <>
                                <p>Al continuar se invalidan las sesiones, el autenticador y las reservas anteriores. Ten listo el nuevo autenticador.</p>
                                <label className="block">Código de recuperación<input className={campo} type="password" name="codigo" autoComplete="off" required /></label>
                            </> : <>
                                {semilla && <div className="space-y-2">
                                    <p>Agrega esta clave a tu autenticador como código temporal de 6 cifras cada 30 segundos.</p>
                                    <code className="block select-all break-all rounded bg-slate-100 p-3">{semilla}</code>
                                    <p>Completa este paso en 5 minutos, sin cerrar la página.</p>
                                </div>}
                                <label className="block">Código del autenticador<input className={campo} name="codigo" inputMode="numeric"
                                    autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
                            </>}
                            {error && <p role="alert" className="text-red-800">{error}</p>}
                            <button className={boton + ' w-full'}>{ocupado ? 'Verificando…' : texto}</button>
                            {fase === 'inicio' && <button type="button" className={enlace} onClick={() => cambiar({ fase: 'alta' })}>Tengo una invitación</button>}
                            {fase === 'ingreso' && <button type="button" className={enlace} onClick={() => cambiar({ fase: 'reserva', csrf })}>Usar código de recuperación</button>}
                            {!semilla && fase !== 'inicio' && <button type="button" className={enlace + ' block w-full'} onClick={() => cambiar({ fase: 'inicio' })}>Volver al ingreso</button>}
                        </fieldset>
                    </form>
                )}
            </section>
        </div>
    );
}
