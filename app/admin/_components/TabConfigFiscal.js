'use client';

import { useState } from 'react';
import { useAdminContext } from '../_context/AdminContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { 
    Settings, 
    Package, 
    Calendar, 
    Boxes, 
    Coffee, 
    Receipt,
    Bike
} from 'lucide-react';
import {
    guardarConfiguracionAction,
    guardarConfiguracionContableAction,
    guardarProveedorFiscalAction,
    guardarCodigoFiscalProductoAction
} from '../../../server/actions/admin.actions';

export default function TabConfigFiscal({
    datos,
    adminAutenticado,
    onConfiguracionGuardada,
    cargarTodo,
    setMensaje,
    setError,
    limpiarAlertas
}) {
    const adminCtx = useAdminContext?.();
    const usuarioActual = adminAutenticado || adminCtx?.adminAutenticado;
    const rolActual = usuarioActual?.rol;
    const esPropietarioODeveloper = rolActual === 'propietario' || rolActual === 'developer';

    const configActual = datos?.configuracionNegocio || {};

    // Estado Modalidad del Inventario
    const [cfgNombreNegocio, setCfgNombreNegocio] = useState(configActual.nombre_negocio || 'Mi Negocio');
    const [cfgNombreCorto, setCfgNombreCorto] = useState(configActual.nombre_corto || '');
    const [cfgLogoUrl, setCfgLogoUrl] = useState(configActual.logo_url || '');
    const [cfgColorPrimario, setCfgColorPrimario] = useState(configActual.color_primario || '#0284C7');
    const [cfgColorSecundario, setCfgColorSecundario] = useState(configActual.color_secundario || '#0F172A');
    const [cfgTemaVisual, setCfgTemaVisual] = useState(configActual.tema_visual || 'claro');
    const [cfgModalidadNombre, setCfgModalidadNombre] = useState(configActual.modalidad_nombre || 'Venta de Artículos No Perecederos');
    const [cfgUsaVencimiento, setCfgUsaVencimiento] = useState(Boolean(configActual.usa_vencimiento ?? false));
    const [cfgUsaRecetas, setCfgUsaRecetas] = useState(Boolean(configActual.usa_recetas_ensamblaje ?? false));
    const [cfgHabilitaDelivery, setCfgHabilitaDelivery] = useState(Boolean(configActual.habilita_delivery ?? configActual.habilitaDelivery ?? false));

    // Estado Configuración Contable y Régimen Tributario
    const [cfgNitNegocio, setCfgNitNegocio] = useState(configActual.nit_negocio || '');
    const [cfgRegimenTributario, setCfgRegimenTributario] = useState(configActual.regimen_tributario || 'simplificado_control_interno');
    const [cfgEmiteFactura, setCfgEmiteFactura] = useState(Boolean(configActual.emite_factura));
    const [cfgIvaPorcentaje, setCfgIvaPorcentaje] = useState(String(configActual.iva_porcentaje ?? 13));
    const [cfgItPorcentaje, setCfgItPorcentaje] = useState(String(configActual.it_porcentaje ?? 3));
    const [cfgItBase, setCfgItBase] = useState(configActual.it_base || 'todas_las_ventas');
    const [cfgUsaRespaldoComprasEgresos, setCfgUsaRespaldoComprasEgresos] = useState(Boolean(configActual.usa_respaldo_compras_egresos ?? true));
    const [proveedorHabilitado, setProveedorHabilitado] = useState(Boolean(configActual.proveedor_fiscal_habilitado));
    const [modalidadAutorizada, setModalidadAutorizada] = useState(Boolean(configActual.modalidad_fiscal_autorizada));
    const [actividadSin, setActividadSin] = useState(configActual.actividad_economica_sin || '');
    const [sucursalFiscal, setSucursalFiscal] = useState(String(configActual.sucursal_fiscal ?? 0));
    const [puntoVentaFiscal, setPuntoVentaFiscal] = useState(String(configActual.punto_venta_fiscal ?? 0));
    const [productoFiscalId, setProductoFiscalId] = useState('');
    const [codigoProductoFiscal, setCodigoProductoFiscal] = useState('');
    const [codigoSin, setCodigoSin] = useState('');
    const [unidadSin, setUnidadSin] = useState('');

    function aplicarPlantillaModalidad(tipo) {
        if (tipo === 'no_perecedero') {
            setCfgModalidadNombre('Venta de Artículos No Perecederos');
            setCfgUsaVencimiento(false);
            setCfgUsaRecetas(false);
        } else if (tipo === 'perecedero') {
            setCfgModalidadNombre('Venta de Productos con Fecha de Vencimiento');
            setCfgUsaVencimiento(true);
            setCfgUsaRecetas(false);
        } else if (tipo === 'ensamblaje_no_perecedero') {
            setCfgModalidadNombre('Producción / Ensamblaje con Materiales No Perecederos');
            setCfgUsaVencimiento(false);
            setCfgUsaRecetas(true);
        } else if (tipo === 'elaboracion_perecedera') {
            setCfgModalidadNombre('Elaboración con Recetas e Insumos Perecederos');
            setCfgUsaVencimiento(true);
            setCfgUsaRecetas(true);
        }
    }

    async function handleGuardarConfiguracion(e) {
        e.preventDefault();
        limpiarAlertas?.();
        try {
            const res = await guardarConfiguracionAction({
                nombreNegocio: cfgNombreNegocio,
                nombreCorto: cfgNombreCorto,
                logoUrl: cfgLogoUrl,
                colorPrimario: cfgColorPrimario,
                colorSecundario: cfgColorSecundario,
                temaVisual: cfgTemaVisual,
                modalidadNombre: cfgModalidadNombre,
                usaStockDirecto: true,
                usaVencimiento: cfgUsaVencimiento,
                usaRecetasEnsamblaje: cfgUsaRecetas,
                habilitaDelivery: cfgHabilitaDelivery,
                habilitaAppsComida: Boolean(configActual.habilita_apps_comida ?? false)
            });

            if (!res.ok) throw new Error(res.error || 'Error al guardar configuración de modalidad.');

            setMensaje?.(`Configuración de inventario guardada (${cfgModalidadNombre}). Los módulos se adaptaron automáticamente.`);
            await cargarTodo?.();
            onConfiguracionGuardada?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleGuardarConfiguracionContable(e) {
        e.preventDefault();
        limpiarAlertas?.();
        try {
            const res = await guardarConfiguracionContableAction({
                nombreNegocio: cfgNombreNegocio,
                nitNegocio: cfgNitNegocio,
                regimenTributario: cfgRegimenTributario,
                emiteFactura: cfgEmiteFactura,
                ivaPorcentaje: Number(cfgIvaPorcentaje || 13),
                itPorcentaje: Number(cfgItPorcentaje || 3),
                itBase: cfgItBase,
                usaRespaldoComprasEgresos: cfgUsaRespaldoComprasEgresos
            });

            if (!res.ok) throw new Error(res.error || 'Error al guardar la configuración contable.');

            setMensaje?.(`Configuración contable actualizada (${cfgRegimenTributario === 'regimen_general' ? 'Régimen General con Facturación' : 'Control Interno / Régimen Simplificado'}).`);
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleGuardarProveedorFiscal(e) {
        e.preventDefault();
        limpiarAlertas?.();
        try {
            const res = await guardarProveedorFiscalAction({
                habilitado: proveedorHabilitado,
                modalidadAutorizada,
                nitNegocio: cfgNitNegocio,
                actividadEconomica: actividadSin,
                sucursal: Number(sucursalFiscal),
                puntoVenta: Number(puntoVentaFiscal)
            });
            if (!res.ok) throw new Error(res.error || 'No se pudo guardar el proveedor fiscal.');
            setMensaje?.('Configuración del proveedor fiscal guardada. Las solicitudes se mantienen pendientes hasta completar la habilitación y la validación piloto.');
            await cargarTodo?.();
        } catch (err) {
            setError?.(err.message);
        }
    }

    async function handleGuardarCodigoProducto(e) {
        e.preventDefault();
        limpiarAlertas?.();
        try {
            const res = await guardarCodigoFiscalProductoAction({ productoId: Number(productoFiscalId),
                codigoProducto: codigoProductoFiscal, codigoSin: Number(codigoSin), unidadSin: Number(unidadSin) });
            if (!res.ok) throw new Error(res.error || 'No se pudo homologar el producto.');
            setMensaje?.('Códigos fiscales del producto guardados.');
            await cargarTodo?.();
        } catch (err) { setError?.(err.message); }
    }

    return (
        <div className="flex flex-col gap-6 max-w-4xl">
            {/* ASISTENTE DE MODALIDAD DEL NEGOCIO */}
            <section className="bg-white p-5 rounded-lg border-2 border-sky-600 shadow-sm">
                <h2 className="text-xl font-bold text-slate-900 mt-0 mb-1.5 flex items-center gap-2">
                    <Settings className="w-5 h-5 text-sky-600" />
                    <span>Configurar Modalidad de Funcionamiento del Inventario</span>
                </h2>
                <p className="text-slate-600 text-sm mb-4">
                    Selecciona cómo funciona el inventario de tu negocio. El sistema activará u ocultará automáticamente los campos de <strong>Fechas de Vencimiento</strong> y de <strong>Ensamblaje / Recetas de Materiales</strong> según tu modalidad.
                </p>

                {/* 4 Plantillas por Funcionamiento */}
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 mb-5">
                    <button
                        type="button"
                        onClick={() => aplicarPlantillaModalidad('no_perecedero')}
                        className={`flex flex-col gap-1 text-left p-3.5 rounded-lg cursor-pointer transition-all border ${
                            !cfgUsaVencimiento && !cfgUsaRecetas
                                ? 'border-2 border-sky-600 bg-sky-50 shadow-sm'
                                : 'border-slate-300 bg-white hover:border-slate-400'
                        }`}
                    >
                        <div className="flex items-center gap-1.5">
                            <Package className="w-4 h-4 text-slate-700" />
                            <strong className="text-sm text-slate-900">1. Artículos No Perecederos</strong>
                        </div>
                        <span className="text-xs text-slate-600">
                            Compra y venta de artículos sin vencimiento ni elaboración.
                        </span>
                        <small className="text-sky-600 text-[11px] mt-auto font-medium">Ej: Repuestos de auto, ferretería, PC.</small>
                    </button>

                    <button
                        type="button"
                        onClick={() => aplicarPlantillaModalidad('perecedero')}
                        className={`flex flex-col gap-1 text-left p-3.5 rounded-lg cursor-pointer transition-all border ${
                            cfgUsaVencimiento && !cfgUsaRecetas
                                ? 'border-2 border-sky-600 bg-sky-50 shadow-sm'
                                : 'border-slate-300 bg-white hover:border-slate-400'
                        }`}
                    >
                        <div className="flex items-center gap-1.5">
                            <Calendar className="w-4 h-4 text-slate-700" />
                            <strong className="text-sm text-slate-900">2. Productos con Vencimiento</strong>
                        </div>
                        <span className="text-xs text-slate-600">
                            Compra y venta con fecha de vencimiento informativa.
                        </span>
                        <small className="text-sky-600 text-[11px] mt-auto font-medium">Ej: Minimarket, farmacia, supermercado.</small>
                    </button>

                    <button
                        type="button"
                        onClick={() => aplicarPlantillaModalidad('ensamblaje_no_perecedero')}
                        className={`flex flex-col gap-1 text-left p-3.5 rounded-lg cursor-pointer transition-all border ${
                            !cfgUsaVencimiento && cfgUsaRecetas
                                ? 'border-2 border-sky-600 bg-sky-50 shadow-sm'
                                : 'border-slate-300 bg-white hover:border-slate-400'
                        }`}
                    >
                        <div className="flex items-center gap-1.5">
                            <Boxes className="w-4 h-4 text-slate-700" />
                            <strong className="text-sm text-slate-900">3. Ensamblaje / Fabricación</strong>
                        </div>
                        <span className="text-xs text-slate-600">
                            Une piezas o materiales no perecederos para armar productos.
                        </span>
                        <small className="text-sky-600 text-[11px] mt-auto font-medium">Ej: Carpintería, armado de PCs, talleres.</small>
                    </button>

                    <button
                        type="button"
                        onClick={() => aplicarPlantillaModalidad('elaboracion_perecedera')}
                        className={`flex flex-col gap-1 text-left p-3.5 rounded-lg cursor-pointer transition-all border ${
                            cfgUsaVencimiento && cfgUsaRecetas
                                ? 'border-2 border-sky-600 bg-sky-50 shadow-sm'
                                : 'border-slate-300 bg-white hover:border-slate-400'
                        }`}
                    >
                        <div className="flex items-center gap-1.5">
                            <Coffee className="w-4 h-4 text-slate-700" />
                            <strong className="text-sm text-slate-900">4. Elaboración Perecedera</strong>
                        </div>
                        <span className="text-xs text-slate-600">
                            Recetas con ingredientes que tienen caducidad.
                        </span>
                        <small className="text-sky-600 text-[11px] mt-auto font-medium">Ej: Cafetería, restaurante, panadería.</small>
                    </button>
                </div>

                {/* Personalización visual reservada para una fase posterior; se conserva la lógica y la persistencia. */}
                <div className="hidden grid grid-cols-1 md:grid-cols-2 gap-4 mb-5 rounded-lg border border-slate-200 bg-slate-50 p-4">
                    <div className="md:col-span-2">
                        <h3 className="text-sm font-bold text-slate-900">Identidad visual del negocio</h3>
                        <p className="mt-1 text-xs text-slate-600">
                            Personaliza el encabezado sin cambiar la lógica del sistema. El logo podrá administrarse desde almacenamiento cloud en una fase posterior.
                        </p>
                    </div>
                    <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                        Nombre corto (opcional):
                        <Input
                            type="text"
                            maxLength={80}
                            value={cfgNombreCorto}
                            onChange={(e) => setCfgNombreCorto(e.target.value)}
                            placeholder="Ej. Café Central"
                            className="bg-white"
                        />
                    </label>
                    <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                        URL del logo (opcional):
                        <Input
                            type="url"
                            maxLength={500}
                            value={cfgLogoUrl}
                            onChange={(e) => setCfgLogoUrl(e.target.value)}
                            placeholder="https://.../logo.png"
                            className="bg-white"
                        />
                    </label>
                    <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                        Color primario:
                        <span className="flex items-center gap-3 rounded-md border border-slate-300 bg-white px-3 py-1.5">
                            <input
                                type="color"
                                aria-label="Color primario del negocio"
                                value={cfgColorPrimario}
                                onChange={(e) => setCfgColorPrimario(e.target.value.toUpperCase())}
                                className="h-9 w-14 cursor-pointer rounded border-0 bg-transparent p-0"
                            />
                            <code className="text-xs text-slate-600">{cfgColorPrimario}</code>
                        </span>
                    </label>
                    <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                        Color secundario:
                        <span className="flex items-center gap-3 rounded-md border border-slate-300 bg-white px-3 py-1.5">
                            <input
                                type="color"
                                aria-label="Color secundario del negocio"
                                value={cfgColorSecundario}
                                onChange={(e) => setCfgColorSecundario(e.target.value.toUpperCase())}
                                className="h-9 w-14 cursor-pointer rounded border-0 bg-transparent p-0"
                            />
                            <code className="text-xs text-slate-600">{cfgColorSecundario}</code>
                        </span>
                    </label>
                    <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                        Tema visual:
                        <select
                            value={cfgTemaVisual}
                            onChange={(e) => setCfgTemaVisual(e.target.value)}
                            className="h-10 w-full rounded-md border border-slate-300 bg-white px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-slate-950"
                        >
                            <option value="claro">Claro</option>
                            <option value="oscuro">Oscuro (preparado)</option>
                            <option value="sistema">Según el dispositivo (preparado)</option>
                        </select>
                    </label>
                </div>

                <form onSubmit={handleGuardarConfiguracion} className="flex flex-col gap-4 bg-slate-50 p-4 rounded-lg border border-slate-200">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                            Nombre del Negocio:
                            <Input
                                type="text"
                                required
                                value={cfgNombreNegocio}
                                onChange={(e) => setCfgNombreNegocio(e.target.value)}
                                className="bg-white"
                            />
                        </label>
                        <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                            Descripción de la Modalidad:
                            <Input
                                type="text"
                                required
                                value={cfgModalidadNombre}
                                onChange={(e) => setCfgModalidadNombre(e.target.value)}
                                className="bg-white"
                            />
                        </label>
                    </div>

                    <div className="flex flex-col gap-2.5 pt-2">
                        <strong className="text-sm text-slate-800">Interruptores de Funcionalidades de Inventario:</strong>
                        <label className="flex items-start gap-2.5 cursor-pointer text-xs text-slate-700">
                            <input
                                type="checkbox"
                                checked={cfgUsaVencimiento}
                                onChange={(e) => setCfgUsaVencimiento(e.target.checked)}
                                className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                            />
                            <span>
                                <strong>Control de Fechas de Vencimiento:</strong> Permite registrar una fecha informativa de vencimiento en insumos (desactívalo para madera, repuestos de auto, piezas de PC o ferretería).
                            </span>
                        </label>

                        <label className="flex items-start gap-2.5 cursor-pointer text-xs text-slate-700">
                            <input
                                type="checkbox"
                                checked={cfgUsaRecetas}
                                onChange={(e) => setCfgUsaRecetas(e.target.checked)}
                                className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                            />
                            <span>
                                <strong>Control de Ensamblaje / Recetas de Materiales (BOM):</strong> Habilita la bolsa de materiales/insumos para productos que se fabrican o ensamblan a partir de componentes.
                            </span>
                        </label>

                        <label className={`flex items-start gap-2.5 text-xs text-slate-700 ${!esPropietarioODeveloper ? 'cursor-not-allowed opacity-80' : 'cursor-pointer'}`}>
                            <input
                                type="checkbox"
                                checked={cfgHabilitaDelivery}
                                disabled={!esPropietarioODeveloper}
                                onChange={(e) => setCfgHabilitaDelivery(e.target.checked)}
                                className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500 disabled:opacity-50 disabled:cursor-not-allowed"
                            />
                            <div className="flex flex-col gap-0.5">
                                <div className="flex items-center gap-2 flex-wrap">
                                    <strong className="text-slate-800">Servicio de Envíos y Delivery (Mototaxi / Despachos Locales):</strong>
                                    {!esPropietarioODeveloper && (
                                        <Badge variant="outline" className="bg-amber-50 text-amber-800 border-amber-300 text-[10px] font-semibold py-0">
                                            Solo el Propietario(a) puede activar o desactivar este servicio
                                        </Badge>
                                    )}
                                </div>
                                <span className="text-slate-600">
                                    Habilita la opción de entrega por mototaxi en caja, solicitando datos del cliente, teléfono y dirección con registro de respaldo fiscal e ingreso a caja física.
                                </span>
                            </div>
                        </label>
                    </div>

                    <Button type="submit" className="self-start bg-sky-600 hover:bg-sky-700 text-white font-bold mt-2">
                        Guardar Modalidad y Continuar
                    </Button>
                </form>
            </section>

            {/* SECCIÓN CONFIGURACIÓN CONTABLE Y RÉGIMEN FISCAL */}
            <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                <div className="flex justify-between items-center mb-1 flex-wrap gap-2">
                    <h3 className="text-lg font-bold text-slate-900 m-0 flex items-center gap-2">
                        <Receipt className="w-5 h-5 text-slate-700" />
                        <span>Régimen Tributario y Configuración Fiscal (Bolivia)</span>
                    </h3>
                    <Badge
                        variant="outline"
                        className={
                            cfgRegimenTributario === 'regimen_general'
                                ? 'bg-blue-50 text-blue-800 border-blue-300 font-semibold'
                                : 'bg-amber-50 text-amber-800 border-amber-300 font-semibold'
                        }
                    >
                        {cfgRegimenTributario === 'regimen_general'
                            ? 'Régimen General (IVA / IT)'
                            : 'Régimen Simplificado (Sin IVA)'}
                    </Badge>
                </div>
                <p className="text-slate-600 text-sm mb-4">
                    Define las tasas tributarias aplicadas a los movimientos del negocio. Puedes alternar entre <strong>Control Interno (RTS)</strong> y <strong>Régimen General (IVA / IT)</strong>.
                </p>

                <form onSubmit={handleGuardarConfiguracionContable} className="flex flex-col gap-4 bg-slate-50 p-4 rounded-lg border border-slate-200">
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                        <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                            Régimen del Negocio:
                            <select
                                value={cfgRegimenTributario}
                                onChange={(e) => {
                                    const val = e.target.value;
                                    setCfgRegimenTributario(val);
                                    setCfgEmiteFactura(val === 'regimen_general');
                                }}
                                className="w-full h-9 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-slate-950"
                            >
                                <option value="simplificado_control_interno">Control Interno / Régimen Simplificado (Sin IVA)</option>
                                <option value="regimen_general">Régimen General (Facturación IVA / IT)</option>
                            </select>
                        </label>

                        <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                            NIT del Establecimiento (Opcional):
                            <Input
                                type="text"
                                placeholder="Ej. 1029384015"
                                value={cfgNitNegocio}
                                onChange={(e) => setCfgNitNegocio(e.target.value)}
                                className="bg-white"
                            />
                        </label>

                        {cfgRegimenTributario === 'regimen_general' && (
                            <>
                                <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                                    Alícuota IVA (%):
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={cfgIvaPorcentaje}
                                        onChange={(e) => setCfgIvaPorcentaje(e.target.value)}
                                        className="bg-white"
                                    />
                                </label>
                                <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                                    Alícuota IT (%):
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={cfgItPorcentaje}
                                        onChange={(e) => setCfgItPorcentaje(e.target.value)}
                                        className="bg-white"
                                    />
                                </label>
                                <label className="text-sm font-semibold text-slate-800 flex flex-col gap-1">
                                    Base Imponible del IT:
                                    <select
                                        value={cfgItBase}
                                        onChange={(e) => setCfgItBase(e.target.value)}
                                        className="w-full h-9 rounded-md border border-slate-300 bg-white px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-slate-950"
                                    >
                                        <option value="todas_las_ventas">Todas las ventas (Facturadas y no facturadas)</option>
                                        <option value="solo_facturadas">Solo ventas formalmente facturadas</option>
                                    </select>
                                </label>
                            </>
                        )}
                    </div>

                    <div className="flex flex-wrap gap-5 items-center pt-1">
                        <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                            <input
                                type="checkbox"
                                checked={cfgEmiteFactura}
                                onChange={(e) => setCfgEmiteFactura(e.target.checked)}
                                className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                            />
                            <span>Habilitar emisión de Factura Formal (con NIT/CI y Razón Social)</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                            <input
                                type="checkbox"
                                checked={cfgUsaRespaldoComprasEgresos}
                                onChange={(e) => setCfgUsaRespaldoComprasEgresos(e.target.checked)}
                                className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                            />
                            <span>Permitir registrar factura en Compras y Gastos (Crédito Fiscal)</span>
                        </label>
                    </div>

                    <Button type="submit" className="self-start bg-slate-900 hover:bg-slate-800 text-white font-bold mt-2">
                        Actualizar Configuración Contable
                    </Button>
                </form>
            </section>
            {esPropietarioODeveloper && (
                <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                    <h2 className="text-lg font-bold text-slate-900">Proveedor fiscal por negocio</h2>
                    <p className="text-sm text-slate-600 mt-1 mb-4">La clave de Factura.bo se configura en el servidor para este negocio. Nunca se muestra en el POS. La emisión requiere autorización fiscal y validación piloto.</p>
                    <form onSubmit={handleGuardarProveedorFiscal} className="grid gap-3 sm:grid-cols-2">
                        <label className="text-sm">Actividad económica SIN
                            <Input value={actividadSin} onChange={(e) => setActividadSin(e.target.value)} />
                        </label>
                        <label className="text-sm">Sucursal
                            <Input type="number" min="0" value={sucursalFiscal} onChange={(e) => setSucursalFiscal(e.target.value)} />
                        </label>
                        <label className="text-sm">Punto de venta
                            <Input type="number" min="0" value={puntoVentaFiscal} onChange={(e) => setPuntoVentaFiscal(e.target.value)} />
                        </label>
                        <div className="flex flex-col gap-2 text-sm">
                            <label><input type="checkbox" checked={modalidadAutorizada} onChange={(e) => setModalidadAutorizada(e.target.checked)} /> Modalidad en línea autorizada por el SIN</label>
                            <label><input type="checkbox" checked={proveedorHabilitado} onChange={(e) => setProveedorHabilitado(e.target.checked)} /> Habilitar Factura.bo para este negocio</label>
                        </div>
                        <Button type="submit" className="self-start">Guardar proveedor fiscal</Button>
                    </form>
                </section>
            )}
            {cfgRegimenTributario === 'regimen_general' && (
                <section className="bg-white p-5 rounded-lg border border-slate-200 shadow-sm">
                    <h2 className="text-lg font-bold text-slate-900">Homologación fiscal de productos</h2>
                    <p className="text-sm text-slate-600 mb-3">Use los códigos asignados en los catálogos SIN. Una venta con productos sin homologar queda pendiente.</p>
                    <form onSubmit={handleGuardarCodigoProducto} className="grid gap-3 sm:grid-cols-2">
                        <select className="border rounded-md p-2 text-sm" value={productoFiscalId} onChange={(e) => {
                            const id = e.target.value;
                            const producto = (datos?.productos || []).find((p) => String(p.id) === id);
                            setProductoFiscalId(id);
                            setCodigoProductoFiscal(producto?.codigo_producto_fiscal || '');
                            setCodigoSin(String(producto?.codigo_sin || ''));
                            setUnidadSin(String(producto?.unidad_medida_sin || ''));
                        }} required>
                            <option value="">Seleccione producto</option>
                            {(datos?.productos || []).map((producto) => <option key={producto.id} value={producto.id}>{producto.nombre}</option>)}
                        </select>
                        <Input placeholder="Código de producto" value={codigoProductoFiscal} onChange={(e) => setCodigoProductoFiscal(e.target.value)} required />
                        <Input type="number" min="1" placeholder="Código SIN" value={codigoSin} onChange={(e) => setCodigoSin(e.target.value)} required />
                        <Input type="number" min="1" placeholder="Unidad SIN" value={unidadSin} onChange={(e) => setUnidadSin(e.target.value)} required />
                        <Button type="submit" className="self-start">Guardar códigos fiscales</Button>
                    </form>
                </section>
            )}
        </div>
    );
}
