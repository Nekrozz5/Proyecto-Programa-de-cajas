import { useState } from 'react';
import { cambiarPasswordPlataforma, cerrarTodasPlataforma } from '@/server/actions/identidad-plataforma.actions';
import { campo, boton, tarjeta } from '../_lib/plataforma';

export default function Seguridad({ terminar, ocupado }) {
    const [error, setError] = useState('');

    function cambiar(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const { nueva, repetir } = Object.fromEntries(new FormData(form));
        if (nueva !== repetir) return setError('Las contraseñas deben coincidir.');
        if ([...nueva.trim()].length < 15 || new TextEncoder().encode(nueva).length > 72) {
            return setError('Revisa la longitud de la contraseña.');
        }
        form.reset();
        setError('');
        terminar(cambiarPasswordPlataforma, { nueva });
    }

    return (
        <div className="grid gap-5 md:grid-cols-2">
            <section className={tarjeta + ' space-y-4'}>
                <h2 className="text-xl font-bold">Sesiones</h2>
                <p>Usa «Salir» para cerrar esta sesión. Si perdiste un dispositivo, cierra todas las sesiones y los intentos de ingreso pendientes.</p>
                <p className="text-sm text-slate-600">Cerrar todas o cambiar la contraseña requiere haber ingresado con el segundo factor hace menos de 5 minutos.</p>
                <button disabled={ocupado} className={boton} onClick={() => terminar(cerrarTodasPlataforma)}>Cerrar todas las sesiones</button>
            </section>
            <form method="post" onSubmit={cambiar} className={tarjeta + ' space-y-4'}>
                <h2 className="text-xl font-bold">Cambiar contraseña</h2>
                <p className="text-sm text-slate-600">Usa al menos 15 caracteres sin contar espacios extremos y hasta 72 bytes. El cambio cierra todas las sesiones.</p>
                {['Nueva contraseña', 'Repetir contraseña'].map((label, i) => (
                    <label key={label} className="block font-medium">{label}
                        <input className={campo} name={i ? 'repetir' : 'nueva'} type="password" autoComplete="new-password" required />
                    </label>
                ))}
                {error && <p role="alert" className="text-red-800">{error}</p>}
                <button className={boton} disabled={ocupado}>Guardar y cerrar sesiones</button>
            </form>
        </div>
    );
}
