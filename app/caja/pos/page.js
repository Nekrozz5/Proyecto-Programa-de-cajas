'use client';

import { useCajaContext } from '../_context/CajaContext';
import CatalogoProductos from '../_components/CatalogoProductos';
import Barras from '../_components/Barras';
import CarritoVenta from '../_components/CarritoVenta';
import AperturaTurno from '../_components/AperturaTurno';
import VentasEnEspera from '../_components/VentasEnEspera';
import Mesas from '../_components/Mesas';
import Retiro from '../_components/Retiro';

export default function PosPage() {
    const {
        cajaAbierta,
        usuarioActual,
        cajasFisicas,
        handleTurnoAbierto,
        setError,
        limpiarAlertas,
        productos,
        catalogoConfirmado,
        claveFavoritos,
        categorias,
        carrito,
        handleSeleccionarProducto,
        cambiarCantidad,
        handleInputCantidad,
        finalizarEdicionCantidad,
        eliminarDelCarrito,
        vaciarCarrito,
        subtotalBrutoCarrito,
        descuentoAplicadoNum,
        descuentoInvalido,
        totalCarrito,
        abrirModalCobro,
        ultimoTicket,
        ambitoTicket,
        conectado,
        ventasEnEspera,
        posOcupado,
        marcarIntentoOriginal
    } = useCajaContext();

    if (!cajaAbierta) {
        return (
            <div className="space-y-4">
                <AperturaTurno
                    usuarioActual={usuarioActual}
                    cajasFisicas={cajasFisicas}
                    onTurnoAbierto={handleTurnoAbierto}
                    onError={setError}
                    onLimpiarAlertas={limpiarAlertas}
                />
            </div>
        );
    }

    return (
        <div data-pos className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
            {ambitoTicket && ['user', 'admin', 'propietario'].includes(usuarioActual.rol) && (
                <div key={ambitoTicket} className="xl:col-span-12 flex flex-wrap gap-2">
                    <Mesas />
                    <Retiro />
                </div>
            )}
            <div className="min-w-0 xl:col-span-7 2xl:col-span-8" inert={ventasEnEspera.ocupado || posOcupado}>
                <CatalogoProductos
                    key={claveFavoritos}
                    claveFavoritos={claveFavoritos}
                    catalogoConfirmado={catalogoConfirmado}
                    captura={<Barras key={ambitoTicket} />}
                    productos={productos}
                    categorias={categorias}
                    carrito={carrito}
                    onSeleccionarProducto={handleSeleccionarProducto}
                />
            </div>

            <div className="xl:col-span-5 2xl:col-span-4 sticky top-4">
                <CarritoVenta
                    key={ambitoTicket}
                    carrito={carrito}
                    productos={productos}
                    cambiarCantidad={cambiarCantidad}
                    handleInputCantidad={handleInputCantidad}
                    finalizarEdicionCantidad={finalizarEdicionCantidad}
                    eliminarDelCarrito={eliminarDelCarrito}
                    vaciarCarrito={vaciarCarrito}
                    subtotalBrutoCarrito={subtotalBrutoCarrito}
                    descuentoAplicadoNum={descuentoAplicadoNum}
                    descuentoInvalido={descuentoInvalido}
                    totalCarrito={totalCarrito}
                    onAbrirCobro={abrirModalCobro}
                    bloqueado={ventasEnEspera.ocupado || posOcupado ||
                        Boolean(ventasEnEspera.activo?.perdido || ventasEnEspera.activo?.cobrado)}
                    pedidoRecuperado={ventasEnEspera.activo}
                    accionesEspera={<VentasEnEspera
                        key={ambitoTicket}
                        espera={ventasEnEspera}
                        productos={productos}
                        carritoOcupado={carrito.length > 0}
                        posOcupado={posOcupado}
                    />}
                    ultimoTicket={ultimoTicket}
                    conectado={conectado}
                    cajaId={cajaAbierta.id}
                    marcarIntentoOriginal={marcarIntentoOriginal}
                />
            </div>
        </div>
    );
}
