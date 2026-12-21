import { cookies, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { canjearInvitacion, ingresarIncorporacion } from '@/server/actions/invitaciones.actions';
import { verificarSesionIncorporacion } from '@/server/lib/sesion';
import { consultarIncorporacion } from '@/server/repositories/invitaciones.repo';
import Asistente from '../admin/_components/Asistente';

export const metadata = { title: 'Configuración inicial', robots: { index: false, follow: false } };

const campo = 'mt-1 min-h-11 w-full rounded-lg border border-slate-400 px-3';
const boton = 'min-h-11 rounded-lg bg-sky-800 px-4 font-semibold text-white';
const requisitosDeClave = 'Elige una contraseña de al menos ocho caracteres, con una letra y un número.';
const mensajes = {
    password: requisitosDeClave,
    canjear: 'La invitación no está disponible o los datos no coinciden. Si ya confirmaste el canje, entra con tu contraseña.',
    ingresar: 'No se pudo iniciar la configuración. Revisa el correo y la contraseña.',
    servicio: 'El servicio no está disponible. Si ya confirmaste el canje, vuelve a entrar con tu contraseña.'
};

export default async function Activar({ searchParams }) {
    const solicitud = { method: 'GET', headers: await headers() };
    const alta = await consultarIncorporacion(solicitud).catch(() => null);
    if (!alta) notFound();
    const clave = (await searchParams).estado;
    const mensaje = typeof clave === 'string' && Object.hasOwn(mensajes, clave) ? mensajes[clave] : null;
    const abierta = alta.usuarioId && await verificarSesionIncorporacion(await cookies(), alta.contexto, alta.usuarioId);

    return <main className="mx-auto max-w-lg space-y-6 px-5 py-10 text-slate-900">
        <header>
            <h1 className="text-2xl font-bold">Configuración inicial</h1>
            <p className="mt-1 text-slate-700">{alta.negocio}</p>
        </header>
        {abierta ? <>
            <p className="rounded-lg bg-sky-50 p-3 text-sky-950">Acceso de configuración confirmado</p>
            <Asistente />
        </> : <>
            {mensaje && <p role="alert" className="rounded-lg bg-red-50 p-3 text-red-900">{mensaje}</p>}
            {!alta.usuarioId && <form action={canjearInvitacion} className="grid gap-4 rounded-xl border border-slate-300 p-4">
                <h2 className="text-lg font-semibold">Canjear invitación</h2>
                <label>Correo invitado<input name="destinatario" type="email" autoComplete="username" className={campo} maxLength={254} required /></label>
                <label>Código privado<input name="codigo" type="password" autoComplete="off" className={campo} minLength={64} maxLength={64} required /></label>
                <label>Nueva contraseña<input name="password" type="password" autoComplete="new-password"
                    className={campo} minLength={8} maxLength={72} required /></label>
                <label>Repite la contraseña<input name="repetir" type="password" autoComplete="new-password"
                    className={campo} minLength={8} maxLength={72} required /></label>
                <label className="flex items-center gap-2">
                    <input name="confirmar" type="checkbox" value="si" required />
                    Confirmo que quiero crear la cuenta de propietario
                </label>
                <button className={boton}>Confirmar canje</button>
            </form>}
            {alta.usuarioId && <form action={ingresarIncorporacion} className="grid gap-4 rounded-xl border border-slate-300 p-4">
                <h2 className="text-lg font-semibold">Volver a la configuración</h2>
                <label>Correo de la cuenta<input name="destinatario" type="email" autoComplete="username" className={campo} maxLength={254} required /></label>
                <label>Contraseña<input name="password" type="password" autoComplete="current-password" className={campo} maxLength={72} required /></label>
                <button className={boton}>Entrar a la configuración</button>
            </form>}
        </>}
    </main>;
}
