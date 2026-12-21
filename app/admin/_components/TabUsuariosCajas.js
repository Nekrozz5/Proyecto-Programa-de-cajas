'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Badge } from '@/components/ui/badge';
import QRCode from 'qrcode';
import { Plazas } from '../../plataforma/_lib/cupos';
import {
    consultarCuposLocalesAction, listarReactivablesAction, reactivarUsuarioAction
} from '../../../server/actions/cupos.actions';
import {
    crearUsuarioAction,
    borrarUsuarioAction,
    cambiarPasswordAction,
    actualizarPermisoFiscalUsuarioAction,
    crearCajaFisicaAction,
    desactivarCajaFisicaAction,
    reactivarCajaFisicaAction,
    actualizarPermisoFiscalCajaAction,
    listarDispositivosAction,
    generarCodigoEmparejamientoAction,
    revocarDispositivoAction
} from '../../../server/actions/admin.actions';

const NIVEL_ROL = { user: 1, admin: 2, propietario: 3, developer: 4 };

export default function TabUsuariosCajas(props) {
    // Las operaciones pendientes y el PIN solo viven en la sesión de esta vista.
    const actor = props.adminAutenticado;
    return <UsuariosCajas key={JSON.stringify([actor?.tenantId, actor?.sedeId, actor?.id, actor?.rol])} {...props} />;
}

function UsuariosCajas({
    datos,
    adminAutenticado,
    cargarTodo,
    setMensaje,
    setError,
    limpiarAlertas
}) {
    // Estado Nuevo Usuario
    const [nuevoUsuarioNombre, setNuevoUsuarioNombre] = useState('');
    const [nuevoUsuarioPin, setNuevoUsuarioPin] = useState('');
    const [nuevoUsuarioRol, setNuevoUsuarioRol] = useState('user');
    const [pendiente, setPendiente] = useState(null);
    const [enviando, setEnviando] = useState(false);
    const [rechazo, setRechazo] = useState('');
    const [cupos, setCupos] = useState(null);
    const [reactivables, setReactivables] = useState([]);
    const lectura = useRef(0);
    const verCupos = ['propietario', 'admin'].includes(adminAutenticado?.rol);

    // Estado Cambio de PIN
    const [usuarioCambioPin, setUsuarioCambioPin] = useState(null);
    const [pinActualInput, setPinActualInput] = useState('');
    const [nuevoPinInput, setNuevoPinInput] = useState('');

    // Estado Estaciones Físicas de Caja
    const [nuevaCajaFisicaNombre, setNuevaCajaFisicaNombre] = useState('');
    const [dispositivos, setDispositivos] = useState(null);
    const [desafioEmparejamiento, setDesafioEmparejamiento] = useState(null);
    const [qrEmparejamiento, setQrEmparejamiento] = useState('');
    const [cargandoDispositivos, setCargandoDispositivos] = useState(true);

    async function cargarDispositivos() {
        setCargandoDispositivos(true);
        try {
            const res = await listarDispositivosAction();
            if (!res.ok) throw new Error(res.error || 'No se pudieron cargar las terminales.');
            setDispositivos(res.data || []);
        } catch {
            setDispositivos(null);
        } finally {
            setCargandoDispositivos(false);
        }
    }

    async function cargarCupos() {
        if (!verCupos) return;
        const turno = ++lectura.current;
        setCupos(null);
        const res = await consultarCuposLocalesAction().catch(() => null);
        if (turno !== lectura.current) return;
        setCupos(res?.ok ? res.data : false);
        if (!res?.ok) return setReactivables([]);
        const lista = await listarReactivablesAction().catch(() => null);
        if (turno === lectura.current) setReactivables(lista?.ok ? lista.data : null);
    }

    function actualizarPlazas() {
        cargarCupos();
        cargarDispositivos();
    }

    useEffect(() => {
        if (!adminAutenticado) return;
        actualizarPlazas();
        window.addEventListener('focus', actualizarPlazas);
        return () => {
            lectura.current++;
            window.removeEventListener('focus', actualizarPlazas);
        };
    }, [adminAutenticado?.id, adminAutenticado?.rol]);

    // El canje puede ocurrir en otra terminal mientras se muestra el QR.
    useEffect(() => {
        if (!desafioEmparejamiento) return;
        const reloj = setInterval(() => {
            if (!document.hidden) actualizarPlazas();
        }, 15000);
        const fin = setTimeout(() => setDesafioEmparejamiento(null), 600000);
        return () => { clearInterval(reloj); clearTimeout(fin); };
    }, [desafioEmparejamiento]);

    useEffect(() => {
        let cancelado = false;
        if (!desafioEmparejamiento?.codigo) {
            setQrEmparejamiento('');
            return undefined;
        }
        QRCode.toDataURL(JSON.stringify({ codigo: desafioEmparejamiento.codigo }), {
            width: 220,
            margin: 1,
            errorCorrectionLevel: 'M'
        }).then((url) => {
            if (!cancelado) setQrEmparejamiento(url);
        }).catch(() => {
            if (!cancelado) setQrEmparejamiento('');
        });
        return () => { cancelado = true; };
    }, [desafioEmparejamiento]);


    async function generarCodigo() {
        limpiarAlertas?.();
        try {
            const res = await generarCodigoEmparejamientoAction();
            if (!res.ok) throw new Error(res.error || 'No se pudo generar el código.');
            setDesafioEmparejamiento(res.data.desafio);
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function revocarTerminal(dispositivo) {
        if (!confirm(`¿Revocar inmediatamente la terminal "${dispositivo.nombre}"? Se cerrarán sus sesiones activas.`)) return;
        limpiarAlertas?.();
        try {
            const res = await revocarDispositivoAction({ dispositivoId: dispositivo.id });
            if (!res.ok) throw new Error(res.error || 'No se pudo revocar la terminal.');
            setMensaje?.(`Terminal "${dispositivo.nombre}" revocada inmediatamente.`);
        } catch (err) {
            setError?.(err.message);
        } finally {
            actualizarPlazas();
        }
    }

    async function confirmarUsuario(datos) {
        if (enviando) return;
        setEnviando(true);
        setRechazo('');
        limpiarAlertas?.();
        const reactivar = datos.usuarioId != null;
        try {
            const accion = reactivar ? reactivarUsuarioAction : crearUsuarioAction;
            const res = await accion(datos).catch(() => null);
            if (!res || res.status === 503) {
                setPendiente(datos);
                return;
            }
            setPendiente(null);
            if (!res.ok) {
                setRechazo(res.error || 'No se pudo confirmar el cambio.');
                // La recarga general desmonta el formulario y oculta el rechazo.
                // El bloque finally actualiza los cupos y la lista de bajas.
                return;
            }
            if (!reactivar) {
                setNuevoUsuarioNombre('');
                setNuevoUsuarioPin('');
            }
            setMensaje?.(reactivar ? 'Reactivación registrada. Consulta el estado actual en el directorio.'
                : `Usuario "${datos.nombre}" creado correctamente.`);
            await cargarTodo?.();
        } finally {
            setEnviando(false);
            cargarCupos();
        }
    }

    function handleCrearUsuario(e) {
        e.preventDefault();
        if (pendiente) return;
        confirmarUsuario({
            nombre: nuevoUsuarioNombre.trim(), pin: nuevoUsuarioPin.trim(),
            rol: nuevoUsuarioRol, operacionId: crypto.randomUUID()
        });
    }

    async function handleBorrarUsuario(idBorrar) {
        if (!confirm(`¿Estás seguro de dar de baja lógica al usuario #${idBorrar}?`)) return;
        limpiarAlertas?.();
        try {
            const res = await borrarUsuarioAction(idBorrar);
            if (!res.ok) throw new Error(res.error || 'Error al dar de baja al usuario.');
            setMensaje?.(`Usuario #${idBorrar} dado de baja lógica.`);
            setRechazo('');
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        } finally {
            cargarCupos();
        }
    }

    async function confirmarCambioPassword(e) {
        e.preventDefault();
        if (!usuarioCambioPin) return;
        limpiarAlertas?.();
        try {
            const res = await cambiarPasswordAction({
                usuarioObjetivoId: usuarioCambioPin.id,
                nuevoPin: nuevoPinInput,
                pinActual: Number(usuarioCambioPin.id) === Number(adminAutenticado?.id) ? pinActualInput : null
            });
            if (!res.ok) throw new Error(res.error || 'Error al cambiar la contraseña/PIN.');
            setMensaje?.(`Contraseña / PIN de "${usuarioCambioPin.nombre}" actualizada correctamente.`);
            setUsuarioCambioPin(null);
            setPinActualInput('');
            setNuevoPinInput('');
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleTogglePermisoFiscalUsuario(usuarioObjetivoId, actualHabilitado, nombre) {
        const nuevo = !actualHabilitado;
        limpiarAlertas?.();
        try {
            const res = await actualizarPermisoFiscalUsuarioAction({
                usuarioObjetivoId,
                habilitado: nuevo
            });
            if (!res.ok) throw new Error(res.error || 'Error al actualizar permiso fiscal del usuario.');
            setMensaje?.(`Permiso de registro de respaldo fiscal para "${nombre}" ${nuevo ? 'HABILITADO' : 'DESHABILITADO'}.`);
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleCrearCajaFisica(e) {
        e.preventDefault();
        const nom = nuevaCajaFisicaNombre.trim();
        if (!nom) return;
        limpiarAlertas?.();
        try {
            const res = await crearCajaFisicaAction({ nombre: nom });
            if (!res.ok) throw new Error(res.error || 'Error al crear la estación física.');
            setMensaje?.(`Estación de caja "${nom}" creada exitosamente.`);
            setNuevaCajaFisicaNombre('');
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleDesactivarCajaFisica(cajaFisicaId, nombre) {
        if (!confirm(`¿Estás seguro de desactivar la estación "${nombre}"? Sus turnos y arqueos históricos se conservarán.`)) return;
        limpiarAlertas?.();
        try {
            const res = await desactivarCajaFisicaAction({ cajaFisicaId });
            if (!res.ok) throw new Error(res.error || 'Error al desactivar la estación.');
            setMensaje?.(`Estación "${nombre}" desactivada.`);
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleReactivarCajaFisica(cajaFisicaId, nombre) {
        limpiarAlertas?.();
        try {
            const res = await reactivarCajaFisicaAction({ cajaFisicaId });
            if (!res.ok) throw new Error(res.error || 'Error al reactivar la estación.');
            setMensaje?.(`Estación "${nombre}" reactivada exitosamente.`);
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleTogglePermisoFiscalCaja(cajaFisicaId, actualHabilitado, nombre) {
        const nuevo = !actualHabilitado;
        limpiarAlertas?.();
        try {
            const res = await actualizarPermisoFiscalCajaAction({
                cajaFisicaId,
                habilitado: nuevo
            });
            if (!res.ok) throw new Error(res.error || 'Error al actualizar permiso fiscal de la estación.');
            setMensaje?.(`Respaldo fiscal en "${nombre}" ${nuevo ? 'HABILITADO' : 'DESHABILITADO'}.`);
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    return (
        <div className="flex min-w-0 flex-col gap-6 [overflow-wrap:anywhere]">
            {verCupos && <section className="space-y-3 rounded-lg border border-slate-200 bg-white p-5 shadow-sm"
                aria-labelledby="plazas-locales">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 id="plazas-locales" className="text-lg font-bold text-slate-900">Plazas de este negocio</h3>
                    <Button type="button" variant="outline" disabled={cupos === null} onClick={actualizarPlazas}>
                        {cupos === false ? 'Reintentar consulta de plazas' : 'Actualizar plazas'}
                    </Button>
                </div>
                <div aria-live="polite">
                    {cupos === null ? <p role="status">Cargando plazas…</p> : cupos ?
                        <Plazas usuarios={cupos.usuarios} terminales={cupos.terminales} /> :
                        <p role="alert">Consumo no disponible. Vuelve a consultar.</p>}
                </div>
                <p className="text-sm text-slate-600">El servidor comprueba las plazas al confirmar cada operación.</p>
            </section>}
            {rechazo && <p role="alert" className="text-sm font-semibold text-red-800">{rechazo}</p>}
            {pendiente && <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-4">
                <p role="alert">No se recibió la confirmación. Reintenta la misma operación antes de hacer otra.</p>
                <Button type="button" disabled={enviando} onClick={() => confirmarUsuario(pendiente)}>Reintentar operación</Button>
            </div>}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
                {/* REGISTRAR NUEVO USUARIO */}
                <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                    <h3 className="text-lg font-bold text-slate-900 mt-0 mb-1">Registrar Nuevo Usuario</h3>
                    <p className="text-xs text-slate-600 mb-4">
                        Jerarquía activa: <strong>Propietario(a)</strong> &gt; <strong>Administrador</strong> &gt; <strong>Cajero</strong>.
                    </p>
                    <form onSubmit={handleCrearUsuario}>
                      <fieldset disabled={enviando || !!pendiente} className="flex min-w-0 flex-col gap-3">
                        <Input
                            aria-label="Nombre completo o usuario"
                            placeholder="Nombre completo o usuario"
                            required
                            value={nuevoUsuarioNombre}
                            onChange={(e) => setNuevoUsuarioNombre(e.target.value)}
                            className="bg-white"
                        />
                        <PasswordInput
                            aria-label="PIN o Contraseña inicial"
                            placeholder="PIN o Contraseña inicial"
                            required
                            value={nuevoUsuarioPin}
                            onChange={(e) => setNuevoUsuarioPin(e.target.value)}
                            className="bg-white"
                        />
                        <select
                            aria-label="Rol del nuevo usuario"
                            value={nuevoUsuarioRol}
                            onChange={(e) => setNuevoUsuarioRol(e.target.value)}
                            className="w-full h-9 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-slate-950"
                        >
                            <option value="user">Cajero</option>
                            {(adminAutenticado?.rol === 'propietario' || adminAutenticado?.rol === 'developer') && (
                                <option value="admin">Administrador — Exclusivo Propietario(a)</option>
                            )}
                            {adminAutenticado?.rol === 'developer' && (
                                <option value="propietario">Propietario(a) — Exclusivo Desarrollador</option>
                            )}
                        </select>
                        <Button type="submit" className="bg-blue-600 hover:bg-blue-700 text-white font-bold mt-1">
                            Crear Usuario
                        </Button>
                      </fieldset>
                    </form>
                    {reactivables === null && <p role="alert">No se pudieron consultar las bajas. Actualiza las plazas.</p>}
                    {reactivables?.length > 0 && <div className="mt-5 space-y-2 border-t pt-3">
                        <h4 className="font-semibold">Usuarios de baja</h4>
                        <p className="text-sm">Reactiva solo a la misma persona. Conserva su rol y su credencial.</p>
                        {reactivables.map(u => <div key={u.id} className="flex flex-wrap items-center justify-between gap-2">
                            <span>{u.nombre} · {u.rol === 'admin' ? 'Administrador' : 'Cajero'}</span>
                            <Button type="button" variant="outline" disabled={enviando || !!pendiente}
                                aria-label={'Reactivar a ' + u.nombre} onClick={() => {
                                    if (confirm(`¿Reactivar a ${u.nombre} con su credencial anterior?`)) {
                                        confirmarUsuario({ usuarioId: u.id, operacionId: crypto.randomUUID() });
                                    }
                                }}>Reactivar</Button>
                        </div>)}
                    </div>}
                </section>

                {/* DIRECTORIO DE USUARIOS */}
                <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                    <div className="flex justify-between items-center flex-wrap gap-2 mb-3">
                        <h3 className="text-lg font-bold text-slate-900 m-0">Directorio de Usuarios y Control de PIN</h3>
                        {adminAutenticado?.rol === 'developer' && (
                            <Button
                                type="button"
                                size="sm"
                                onClick={() => {
                                    setUsuarioCambioPin(adminAutenticado);
                                    setPinActualInput('');
                                    setNuevoPinInput('');
                                }}
                                className="h-8 bg-slate-900 hover:bg-slate-800 text-amber-400 border border-slate-700 font-bold text-xs"
                            >
                                Cambiar mi PIN (Desarrollador)
                            </Button>
                        )}
                    </div>
                    <ul className="list-none p-0 m-0 divide-y divide-slate-100">
                        {(datos?.usuarios || []).map((u) => {
                            const esMismoUsuario = Number(u.id) === Number(adminAutenticado?.id);
                            const esInferior = NIVEL_ROL[adminAutenticado?.rol || 'user'] > NIVEL_ROL[u.rol || 'user'];
                            const rolBadge = u.rol === 'propietario' ? (
                                <Badge className="bg-amber-100 text-amber-900 border border-amber-300 hover:bg-amber-100 font-bold text-[11px]">
                                    PROPIETARIO(A)
                                </Badge>
                            ) : u.rol === 'admin' ? (
                                <Badge className="bg-blue-100 text-blue-800 border border-blue-300 hover:bg-blue-100 font-bold text-[11px]">
                                    ADMINISTRADOR
                                </Badge>
                            ) : u.rol === 'developer' ? (
                                <Badge className="bg-slate-900 text-amber-400 border border-slate-700 hover:bg-slate-900 font-bold text-[11px]">
                                    DESARROLLADOR
                                </Badge>
                            ) : (
                                <Badge variant="secondary" className="bg-slate-100 text-slate-700 border border-slate-200 font-bold text-[11px]">
                                    CAJERO
                                </Badge>
                            );

                            return (
                                <li key={u.id} className="flex justify-between items-center py-3 flex-wrap gap-2">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <strong className="text-sm text-slate-900">{u.nombre}</strong>
                                        {rolBadge}
                                        <small className="text-slate-400 text-xs">ID #{u.id}</small>
                                    </div>
                                    <div className="flex gap-1.5 items-center flex-wrap">
                                        <button
                                            type="button"
                                            onClick={() => handleTogglePermisoFiscalUsuario(u.id, Number(u.puede_registrar_respaldo_fiscal ?? 1) === 1, u.nombre)}
                                            className={`px-2 py-1 rounded text-xs font-semibold border transition-colors ${
                                                Number(u.puede_registrar_respaldo_fiscal ?? 1) === 1
                                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100'
                                                    : 'bg-slate-100 text-slate-600 border-slate-300 hover:bg-slate-200'
                                            }`}
                                            title="Habilitar o deshabilitar que este usuario pueda registrar datos de factura/respaldo en ventas y egresos"
                                        >
                                            Respaldo: {Number(u.puede_registrar_respaldo_fiscal ?? 1) === 1 ? 'SÍ' : 'NO'}
                                        </button>
                                        {(esMismoUsuario || esInferior) ? (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                onClick={() => {
                                                    setUsuarioCambioPin(u);
                                                    setPinActualInput('');
                                                    setNuevoPinInput('');
                                                }}
                                                className="h-7 text-xs border-sky-300 text-sky-700 hover:bg-sky-50"
                                            >
                                                {esMismoUsuario ? 'Cambiar mi PIN' : 'Cambiar PIN'}
                                            </Button>
                                        ) : (
                                            <span className="text-xs text-slate-400 italic">
                                                Rango igual o superior
                                            </span>
                                        )}
                                        {esInferior && (
                                            <Button
                                                type="button"
                                                size="sm"
                                                onClick={() => handleBorrarUsuario(u.id)}
                                                className="h-7 text-xs bg-red-600 hover:bg-red-700 text-white font-medium px-2.5 shadow-sm transition-colors"
                                            >
                                                Dar de baja
                                            </Button>
                                        )}
                                    </div>
                                </li>
                            );
                        })}
                    </ul>

                    {/* FORMULARIO DE CAMBIO DE PIN */}
                    {usuarioCambioPin && (
                        <form onSubmit={confirmarCambioPassword} className="mt-4 p-4 bg-slate-50 rounded-lg border border-slate-300 flex flex-col gap-2.5">
                            <strong className="text-xs text-slate-800">Cambiar PIN / Contraseña de: {usuarioCambioPin.nombre}</strong>
                            {Number(usuarioCambioPin.id) === Number(adminAutenticado?.id) && (
                                <PasswordInput
                                    placeholder="Tu PIN / Contraseña actual"
                                    required
                                    value={pinActualInput}
                                    onChange={(e) => setPinActualInput(e.target.value)}
                                    className="bg-white h-9"
                                />
                            )}
                            <PasswordInput
                                placeholder="Nuevo PIN / Contraseña"
                                required
                                value={nuevoPinInput}
                                onChange={(e) => setNuevoPinInput(e.target.value)}
                                className="bg-white h-9"
                            />
                            <div className="flex gap-2 mt-1">
                                <Button type="submit" size="sm" className="bg-blue-600 hover:bg-blue-700 text-white font-bold">
                                    Guardar Nuevo PIN
                                </Button>
                                <Button type="button" size="sm" variant="secondary" onClick={() => setUsuarioCambioPin(null)}>
                                    Cancelar
                                </Button>
                            </div>
                        </form>
                    )}
                </section>
            </div>

            {/* SECCIÓN ESTACIONES FÍSICAS DE CAJA */}
            <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                <div className="flex justify-between items-center flex-wrap gap-3 mb-3">
                    <div>
                        <h3 className="text-lg font-bold text-slate-900 m-0">Estaciones Físicas de Caja (Puntos de Venta)</h3>
                        <p className="text-xs text-slate-500 m-0 mt-0.5">
                            Gestiona las estaciones de cobro del local. Se requiere al menos una caja física activa para operar.
                        </p>
                    </div>
                    <form onSubmit={handleCrearCajaFisica} className="flex flex-wrap gap-2 items-center sm:flex-nowrap">
                        <Input
                            type="text"
                            value={nuevaCajaFisicaNombre}
                            onChange={(e) => setNuevaCajaFisicaNombre(e.target.value)}
                            placeholder="ej. Caja 2 - Barra"
                            className="h-8 text-xs min-w-[170px] bg-white"
                        />
                        <Button type="submit" size="sm" className="h-8 text-xs bg-blue-600 hover:bg-blue-700 text-white font-bold">
                            + Crear Caja
                        </Button>
                    </form>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                    {(datos?.cajasFisicas || []).map((cf) => {
                        const esActiva = Number(cf.activa) === 1;
                        const totalActivas = (datos?.cajasFisicas || []).filter((c) => Number(c.activa) === 1).length;
                        const tieneTurno = Boolean(cf.turno_abierto_id);

                        return (
                            <div
                                key={cf.id}
                                className={`rounded-lg p-3.5 flex flex-col gap-2 border transition-all ${
                                    esActiva ? 'bg-white border-slate-200 shadow-sm' : 'bg-slate-100 border-slate-300 opacity-70'
                                }`}
                            >
                                <div className="flex justify-between items-center">
                                    <strong className="text-sm text-slate-900">{cf.nombre}</strong>
                                    {esActiva ? (
                                        <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100 border border-emerald-200 text-[10px] font-bold">
                                            ACTIVA
                                        </Badge>
                                    ) : (
                                        <Badge variant="secondary" className="text-[10px] font-bold">
                                            INACTIVA
                                        </Badge>
                                    )}
                                </div>
                                <div className="text-xs text-slate-600">
                                    {tieneTurno ? (
                                        <span className="text-emerald-700 font-semibold inline-flex items-center">
                                            <span className="h-2 w-2 rounded-full bg-emerald-500 inline-block mr-1.5" />
                                            Turno #{cf.turno_abierto_id} en curso ({cf.operador_abierto || 'Cajero'})
                                        </span>
                                    ) : (
                                        <span className="inline-flex items-center text-slate-500">
                                            <span className="h-2 w-2 rounded-full bg-slate-300 inline-block mr-1.5" />
                                            Sin turno abierto actualmente
                                        </span>
                                    )}
                                </div>
                                <div className="mt-1 flex gap-1.5 flex-wrap">
                                    <button
                                        type="button"
                                        onClick={() => handleTogglePermisoFiscalCaja(cf.id, Number(cf.habilita_respaldo_fiscal ?? 1) === 1, cf.nombre)}
                                        className={`text-[11px] px-2 py-1 rounded font-semibold border transition-colors ${
                                            Number(cf.habilita_respaldo_fiscal ?? 1) === 1
                                                ? 'bg-sky-50 text-sky-800 border-sky-300 hover:bg-sky-100'
                                                : 'bg-slate-100 text-slate-600 border-slate-300 hover:bg-slate-200'
                                        }`}
                                        title="Habilitar o deshabilitar el registro de factura/respaldo en ventas y egresos de esta estación"
                                    >
                                        Respaldo: {Number(cf.habilita_respaldo_fiscal ?? 1) === 1 ? 'SÍ' : 'NO'}
                                    </button>
                                    {esActiva ? (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="destructive"
                                            disabled={totalActivas <= 1 || tieneTurno}
                                            onClick={() => handleDesactivarCajaFisica(cf.id, cf.nombre)}
                                            title={totalActivas <= 1 ? 'El sistema debe mantener al menos 1 caja activa' : tieneTurno ? 'Cierra el turno antes de desactivarla' : 'Desactivar esta caja'}
                                            className="h-6 text-[11px] px-2 bg-red-100 text-red-800 border border-red-200 hover:bg-red-200 disabled:opacity-50"
                                        >
                                            {totalActivas <= 1 ? 'Mínimo 1' : tieneTurno ? 'En curso' : 'Desactivar'}
                                        </Button>
                                    ) : (
                                        <Button
                                            type="button"
                                            size="sm"
                                            onClick={() => handleReactivarCajaFisica(cf.id, cf.nombre)}
                                            className="h-6 text-[11px] px-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold"
                                        >
                                            Reactivar
                                        </Button>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </section>

            <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                <div className="flex justify-between items-start flex-wrap gap-3 mb-4">
                    <div>
                        <h3 className="text-lg font-bold text-slate-900 m-0">Terminales POS emparejadas</h3>
                        <p className="text-xs text-slate-500 mt-1 mb-0">
                            Controla los dispositivos de este negocio. Revocar una terminal invalida sus sesiones de cajero.
                        </p>
                    </div>
                    <Button type="button" size="sm" onClick={generarCodigo} className="h-auto min-h-10 whitespace-normal bg-slate-900 hover:bg-slate-800 text-white font-bold">
                        Generar código / QR de emparejamiento
                    </Button>
                </div>

                {desafioEmparejamiento && (
                    <div className="mb-4 rounded-lg border border-sky-200 bg-sky-50 p-4 flex flex-col sm:flex-row gap-4 items-center">
                        {qrEmparejamiento ? (
                            <img
                                className="h-36 w-36 rounded bg-white p-2 border border-sky-100"
                                alt="QR de emparejamiento"
                                src={qrEmparejamiento}
                            />
                        ) : (
                            <div className="h-36 w-36 rounded bg-white border border-sky-100 flex items-center justify-center text-xs text-slate-500">
                                Generando QR...
                            </div>
                        )}
                        <div className="text-center sm:text-left">
                            <p className="text-xs font-semibold text-sky-900 mb-1">Código temporal / QR (válido por 10 minutos)</p>
                            <p className="text-3xl tracking-[0.35em] font-mono font-bold text-slate-900">{desafioEmparejamiento.codigo}</p>
                            <p className="text-[11px] text-slate-600 mt-2">Escanea el QR desde la terminal nueva o introduce el código manualmente.</p>
                            <Button type="button" size="sm" variant="outline" className="mt-2 h-7 text-xs" onClick={() => setDesafioEmparejamiento(null)}>
                                Ocultar código
                            </Button>
                        </div>
                    </div>
                )}

                {cargandoDispositivos ? (
                    <p className="text-sm text-slate-500">Cargando terminales...</p>
                ) : !dispositivos ? (
                    <div>
                        <p role="alert">No se pudieron consultar las terminales.</p>
                        <Button type="button" variant="outline" onClick={cargarDispositivos}>Reintentar terminales</Button>
                    </div>
                ) : dispositivos.length === 0 ? (
                    <p className="text-sm text-slate-500 rounded-lg bg-slate-50 border border-dashed border-slate-300 p-4">Todavía no hay terminales emparejadas.</p>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {dispositivos.map((dispositivo) => {
                            const estado = {
                                activo: ['ACTIVO', 'bg-emerald-100 text-emerald-800 border-emerald-200'],
                                pendiente: ['PENDIENTE', 'bg-amber-100 text-amber-800 border-amber-200'],
                                revocado: ['REVOCADO', 'bg-red-100 text-red-800 border-red-200']
                            }[dispositivo.estado] || ['DESCONOCIDO', 'bg-slate-100 text-slate-700 border-slate-200'];
                            return (
                                <div key={dispositivo.id} className="rounded-lg border border-slate-200 p-3.5 flex justify-between gap-3">
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <strong className="text-sm text-slate-900 truncate">{dispositivo.nombre}</strong>
                                            <Badge className={`text-[10px] font-bold border ${estado[1]}`}>{estado[0]}</Badge>
                                        </div>
                                        <p className="text-[11px] text-slate-500 mt-1 mb-0">ID #{dispositivo.id}</p>
                                        <p className="text-[11px] text-slate-500 mt-0.5 mb-0">
                                            Último acceso: {dispositivo.ultimoAcceso ? new Date(dispositivo.ultimoAcceso).toLocaleString() : 'Nunca'}
                                        </p>
                                    </div>
                                    {dispositivo.estado !== 'revocado' && (
                                        <Button type="button" size="sm" variant="destructive" onClick={() => revocarTerminal(dispositivo)} className="h-7 text-[11px] shrink-0">
                                            Revocar
                                        </Button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </section>
        </div>
    );
}
