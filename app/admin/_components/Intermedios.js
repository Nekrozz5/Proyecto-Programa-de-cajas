'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    obtenerFormulaAction, guardarFormulaAction, prepararElaboracionAction,
    confirmarElaboracionAction, obtenerElaboracionAction
} from '../../../server/actions/intermedios.actions';

const selector = 'block w-full min-w-0 mt-1 rounded-md border border-slate-300 bg-white px-2 h-11 focus-visible:outline-indigo-600';
const panel = 'm-auto w-[calc(100%-2rem)] max-w-2xl max-h-[90dvh] overflow-y-auto rounded-xl p-4 sm:p-6 text-sm text-slate-800 shadow-xl backdrop:bg-slate-950/50 whitespace-normal [overflow-wrap:anywhere]';
const red = 'No se recibió respuesta. Comprueba la conexión y vuelve a intentarlo.';
const unidad = valor => String(valor).replace('.', ',');
const importe = valor => valor.toFixed(2).replace('.', ',');
const decimal = valor => String(valor).trim().replace(',', '.');
const lineaVacia = () => ({ insumoId: '', unidad: '', cantidad: '' });
const claveEnCurso = 'inventario:elaboracion-pendiente';

// Tras recargar la pestaña solo se consulta el UUID. Nunca se reenvía una
// escritura desde el almacenamiento del navegador con otra sesión.
function recordarClave(clave) {
    try {
        if (clave) sessionStorage.setItem(claveEnCurso, clave);
        else sessionStorage.removeItem(claveEnCurso);
    } catch {
        // El reintento en memoria sigue disponible con almacenamiento restringido.
    }
}

function Detalle({ lote }) {
    const { unidadSalida: u, clave } = lote;
    return (
        <section className="grid gap-3 tabular-nums" aria-label={clave ? 'Lote registrado' : 'Revisión del lote'}>
            <header>
                <h3 className="text-base font-bold">{lote.nombre} · Fórmula v{lote.version}</h3>
                {clave && <p className="text-xs">Entrada #{lote.entradaId} · Usuario #{lote.usuarioId} · {new Date(lote.fecha).toLocaleString('es-BO', { timeZone: 'America/La_Paz' })} (La Paz)<br />{clave}</p>}
            </header>
            <div className="grid gap-1 rounded-lg bg-slate-100 p-3">
                <strong>Rendimiento real {unidad(lote.rendimientoReal)} {u} · Merma {unidad(lote.merma)} {u}</strong>
                <span>Esperado {unidad(lote.rendimientoEsperado)} {u} · Saldo {unidad(lote.stockAnterior)} → {unidad(lote.stockResultante)} {u}</span>
                <strong>Costo del lote Bs {importe(lote.costoTotal)} · Bs {unidad(lote.costoUnitario)}/{u}</strong>
                <span>CPP anterior Bs {unidad(lote.cpp)} · CPP resultante Bs {unidad(lote.cppResultante)}/{u}</span>
            </div>
            <ul className="divide-y divide-slate-200">
                {lote.componentes.map(c => (
                    <li className="py-2" key={c.insumoId}>
                        <strong>{c.nombre} · {unidad(c.cantidad)} {c.unidad} · Bs {importe(c.importe)}</strong>
                        {c.movimientoId && <span> · Salida #{c.movimientoId}</span>}
                        <p>CPP Bs {unidad(c.cpp)} · Saldo {unidad(c.stockAnterior)} → {unidad(c.stockResultante)} {c.unidad}</p>
                        {c.faltante > 0 && <strong className="text-red-800">Faltan {unidad(c.faltante)} {c.unidad} de {c.nombre}</strong>}
                    </li>
                ))}
            </ul>
        </section>
    );
}

export function VerElaboracion({ clave, entradaId }) {
    const dialogo = useRef(null);
    const [lote, setLote] = useState(null);
    const [error, setError] = useState('');

    async function consultar() {
        dialogo.current.showModal();
        setError('');
        if (lote) return;
        try {
            const r = await obtenerElaboracionAction(clave);
            if (r.data?.elaboracion) setLote(r.data.elaboracion);
            else setError(r.error || 'No se encontró la elaboración.');
        } catch {
            setError(red);
        }
    }

    return (
        <>
            <Button type="button" variant="outline" onClick={consultar}>Ver lote #{entradaId}</Button>
            <dialog ref={dialogo} aria-label="Detalle de elaboración" className={panel}>
                {lote ? <Detalle lote={lote} /> : error ? (
                    <div><p role="alert">{error}</p><Button onClick={consultar}>Reintentar consulta</Button></div>
                ) : <p role="status">Consultando lote…</p>}
                <Button className="mt-3" variant="outline" onClick={() => dialogo.current.close()}>Cerrar detalle</Button>
            </dialog>
        </>
    );
}

function Cantidad({ titulo, valor, cambiar }) {
    return (
        <label className="block min-w-0 font-medium">{titulo}
            <Input required inputMode="decimal" className="mt-1 h-11 text-base" value={valor}
                onChange={e => cambiar(e.target.value)} />
        </label>
    );
}

function Editor({ formula, insumos, cambiar, guardar }) {
    const { componentes, salidaId } = formula;
    const bases = insumos.filter(i => Number(i.id) !== salidaId);
    const usados = new Set(componentes.map(c => Number(c.insumoId)));
    function actualizar(indice, linea) {
        cambiar({ ...formula, componentes: componentes.map((c, n) => n === indice ? linea : c) });
    }
    return (
        <form className="grid gap-3" onSubmit={guardar}>
            <p>{formula.version ? 'Editar fórmula v' + formula.version : 'Sin fórmula guardada. Define una tanda.'} Usa hasta cuatro decimales en la unidad indicada.</p>
            <Cantidad titulo={`Rendimiento esperado (${formula.unidadSalida})`} valor={formula.rendimientoEsperado}
                cambiar={valor => cambiar({ ...formula, rendimientoEsperado: valor })} />
            {componentes.map((c, n) => (
                <div key={n} className="grid gap-2 rounded-lg bg-slate-50 p-3 sm:grid-cols-[1fr_10rem_auto] sm:items-end">
                    <label className="min-w-0 font-medium">Componente {n + 1}
                        <select required className={selector} value={c.insumoId} onChange={e => {
                            const base = bases.find(i => Number(i.id) === Number(e.target.value));
                            actualizar(n, { ...lineaVacia(), insumoId: base.id, unidad: base.unidad_medida });
                        }}>
                            <option value="" disabled>Elige un insumo</option>
                            {bases.map(i => <option key={i.id} value={i.id} disabled={usados.has(Number(i.id)) && Number(i.id) !== Number(c.insumoId)}>
                                {i.nombre} ({i.unidad_medida})
                            </option>)}
                        </select>
                    </label>
                    <Cantidad titulo={`Cantidad ${n + 1} (${c.unidad || 'base'})`} valor={c.cantidad}
                        cambiar={cantidad => actualizar(n, { ...c, cantidad })} />
                    <Button type="button" variant="outline" aria-label={`Quitar componente ${n + 1}`} disabled={componentes.length === 1}
                        onClick={() => cambiar({ ...formula, componentes: componentes.filter((_, i) => i !== n) })}>Quitar</Button>
                </div>
            ))}
            <Button type="button" variant="outline" disabled={componentes.length >= bases.length}
                onClick={() => cambiar({ ...formula, componentes: [...componentes, lineaVacia()] })}>Añadir componente</Button>
            <Button type="submit">Guardar fórmula</Button>
        </form>
    );
}

export default function Intermedios({ insumos, cargarTodo }) {
    const dialogo = useRef(null);
    const [salida, setSalida] = useState('');
    const [formula, setFormula] = useState(null);
    const [borrador, setBorrador] = useState(null);
    const [real, setReal] = useState('');
    const [vista, setVista] = useState(null);
    const [pendiente, setPendiente] = useState(null);
    const [lote, setLote] = useState(null);
    const [actividad, setActividad] = useState('');
    const [error, setError] = useState('');
    const ficha = insumos.find(i => Number(i.id) === Number(salida));

    async function ejecutar(mensaje, operacion) {
        if (actividad) return;
        setActividad(mensaje);
        setError('');
        try {
            await operacion();
        } catch {
            setError(red);
        } finally {
            setActividad('');
        }
    }

    function usarFormula(f) {
        setBorrador(null);
        setFormula(f);
        setVista(null);
        setReal(String(f.rendimientoEsperado));
    }

    function abrir() {
        dialogo.current.showModal();
        if (actividad || pendiente || lote) return;
        let clave;
        try {
            clave = sessionStorage.getItem(claveEnCurso);
        } catch {
            return;
        }
        if (clave) {
            setPendiente({ clave });
            recuperar(clave);
        }
    }

    function recuperar(clave) {
        ejecutar('Consultando elaboración pendiente…', async () => {
            const r = await obtenerElaboracionAction(clave);
            if (!r.ok) return setError(r.error);
            if (r.data.elaboracion) return mostrarLote(r.data.elaboracion);
            recordarClave(null);
            setPendiente(null);
            setError('No se encontró el lote ' + clave + '. Revisa el Kardex antes de preparar otra tanda.');
        });
    }

    function mostrarLote(resultado) {
        setLote(resultado);
        recordarClave(null);
        setPendiente(null);
        setVista(null);
    }

    async function cerrar() {
        if (!lote) return;
        // La actualización del panel desmonta la vista de Insumos. Esperar
        // hasta que el responsable haya podido leer el comprobante.
        setLote(null);
        setSalida('');
        setFormula(null);
        setError('');
        try {
            await cargarTodo();
        } catch {
            setError('Lote registrado. Recarga Insumos para actualizar los saldos.');
        }
        document.getElementById('abrir-produccion')?.focus();
    }

    function consultar(id) {
        setSalida(id);
        setFormula(null);
        setBorrador(null);
        setVista(null);
        setLote(null);
        ejecutar('Cargando fórmula…', async () => {
            const r = await obtenerFormulaAction(id);
            if (!r.ok) return setError(r.error);
            if (r.data.formula) return usarFormula(r.data.formula);
            const seleccion = insumos.find(i => Number(i.id) === Number(id));
            setBorrador({ salidaId: Number(id), version: 0, unidadSalida: seleccion.unidad_medida,
                rendimientoEsperado: '', componentes: [lineaVacia()] });
        });
    }

    function editar() {
        // No reinterpretar cantidades antiguas si cambió una unidad del catálogo.
        setBorrador({ ...formula, unidadSalida: ficha.unidad_medida,
            rendimientoEsperado: ficha.unidad_medida === formula.unidadSalida ? formula.rendimientoEsperado : '',
            componentes: formula.componentes.map(c => insumos.some(i =>
                Number(i.id) === c.insumoId && i.unidad_medida === c.unidad) ? c : lineaVacia()) });
        setError('');
        setVista(null);
    }

    function guardar(e) {
        e.preventDefault();
        ejecutar('Guardando fórmula…', async () => {
            const r = await guardarFormulaAction({ ...borrador, rendimientoEsperado: decimal(borrador.rendimientoEsperado),
                componentes: borrador.componentes.map(c => ({ ...c, cantidad: decimal(c.cantidad) })) });
            if (!r.ok) return setError(r.error);
            usarFormula(r.data.formula);
        });
    }

    async function revisar() {
        setVista(null);
        const r = await prepararElaboracionAction({ salidaId: formula.salidaId, version: formula.version, rendimientoReal: decimal(real) });
        if (r.ok) setVista(r.data.vista);
        else setError(r.error);
    }

    function confirmar() {
        ejecutar('Confirmando elaboración…', async () => {
            const solicitud = pendiente || {
                salidaId: vista.salidaId, version: vista.version, rendimientoReal: vista.rendimientoReal, clave: crypto.randomUUID()
            };
            // Mantener la solicitud intacta incluso si la respuesta se pierde después del commit.
            setPendiente(solicitud);
            recordarClave(solicitud.clave);
            const r = await confirmarElaboracionAction(solicitud);
            if (!r.ok) {
                setError(r.error);
                if (r.status === 400 || r.status === 409) {
                    if (r.status === 409) {
                        const original = await obtenerElaboracionAction(solicitud.clave);
                        if (!original.ok) return setError(original.error);
                        if (original.data.elaboracion) return mostrarLote(original.data.elaboracion);
                    }
                    recordarClave(null);
                    setPendiente(null);
                    setVista(null);
                    if (r.status === 409) await revisar();
                }
                return;
            }
            mostrarLote(r.data.elaboracion);
        });
    }

    return (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
            <div>
                <h2 className="text-lg font-bold">Producción de insumos intermedios</h2>
                <p className="text-sm text-slate-600">Prepara jarabes, masas o mezclas a partir de tus insumos.</p>
            </div>
            <Button id="abrir-produccion" type="button" onClick={abrir}>
                {pendiente ? 'Recuperar elaboración' : 'Preparar elaboración'}
            </Button>
            <dialog ref={dialogo} className={panel} aria-label="Producción de insumos intermedios"
                onClose={cerrar} onCancel={e => { if (actividad) e.preventDefault(); }}>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                    <h2 className="font-bold text-lg">Producción de insumos</h2>
                    <Button variant="outline" type="button" disabled={!!actividad} onClick={() => dialogo.current.close()}>Cerrar</Button>
                </div>
                {actividad && <p role="status">{actividad}</p>}
                {error && <p role="alert" className="mb-3 text-red-800">{error}</p>}
                <fieldset className="grid min-w-0 gap-4" disabled={!!actividad}>
                    {lote ? (
                        <>
                            <strong role="status" className="text-emerald-800">Elaboración registrada</strong>
                            <Detalle lote={lote} />
                            <Button onClick={() => dialogo.current.close()}>Volver a Insumos</Button>
                        </>
                    ) : pendiente ? (
                        <div className="grid gap-3">
                            <p>Confirma el resultado con la misma clave antes de iniciar otra tanda. {pendiente.clave}</p>
                            {pendiente.salidaId
                                ? <Button onClick={confirmar}>Reintentar confirmación</Button>
                                : <Button onClick={() => recuperar(pendiente.clave)}>Reintentar consulta</Button>}
                        </div>
                    ) : insumos.length < 2 ? (
                        <p>Registra primero el insumo de salida y al menos un componente activo en Insumos.</p>
                    ) : (
                        <>
                            <label className="font-semibold min-w-0">Insumo de salida
                                <select required className={selector} value={salida} onChange={e => consultar(e.target.value)}>
                                    <option value="" disabled>Elige qué vas a elaborar</option>
                                    {insumos.map(i => <option key={i.id} value={i.id}>{i.nombre} ({i.unidad_medida})</option>)}
                                </select>
                            </label>
                            {borrador ? (
                                <Editor formula={borrador} insumos={insumos} cambiar={setBorrador} guardar={guardar} />
                            ) : formula && (
                                <>
                                    <p>Fórmula v{formula.version} · Rendimiento esperado {unidad(formula.rendimientoEsperado)} {formula.unidadSalida}. La cantidad de componentes es fija por tanda.</p>
                                    <Button variant="outline" disabled={!ficha} onClick={editar}>Editar fórmula</Button>
                                    <Cantidad titulo={`Rendimiento real (${formula.unidadSalida})`} valor={real}
                                        cambiar={valor => { setReal(valor); setVista(null); setError(''); }} />
                                    <Button variant="outline" disabled={!real} onClick={() => ejecutar('Revisando existencias…', revisar)}>Revisar elaboración</Button>
                                    {vista && <>
                                        <Detalle lote={vista} />
                                        {vista.disponible
                                            ? <p>La revisión no reserva stock. Se aplicarán los saldos y costos vigentes al confirmar.</p>
                                            : <p role="alert">Stock insuficiente. Repón los faltantes y vuelve a revisar.</p>}
                                        <Button disabled={!vista.disponible} onClick={confirmar}>Confirmar elaboración</Button>
                                    </>}
                                </>
                            )}
                            {salida && (error || borrador?.version > 0) && (
                                <Button variant="outline" onClick={() => consultar(salida)}>{!formula && !borrador ? 'Reintentar consulta' : 'Recargar fórmula guardada'}</Button>
                            )}
                        </>
                    )}
                </fieldset>
            </dialog>
        </section>
    );
}
