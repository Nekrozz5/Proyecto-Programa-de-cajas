const errores = new Map([
    ['desconocido', 'Código desconocido.'],
    ['duplicado', 'Código duplicado. Revisa el catálogo.'],
    ['inactivo', 'Producto inactivo.'],
    ['fuera_de_vigencia', 'La oferta está fuera de vigencia.'],
    ['no_disponible', 'Producto sin existencias, cupo u opciones disponibles.'],
    ['sin_catalogo', 'Catálogo no disponible. Vuelve a escanear.'],
    [400, 'Código inválido. Usa de 1 a 128 caracteres ASCII visibles sin espacios.'],
    [401, 'Sesión no válida. Vuelve a ingresar a la caja.'],
    [403, 'No tienes permiso para consultar códigos.']
]);

function cotejarProducto(codigo, datos, productos) {
    const coincidencias = productos?.filter(p => p.codigo_barras === codigo);
    const producto = coincidencias?.[0];
    if (!producto || coincidencias.length !== 1 || datos.codigoBarras !== codigo ||
        datos.cantidad !== 1 || producto.id == null || String(producto.id) !== String(datos.productoId) ||
        producto.activo !== 1 || producto.esta_vigente === false ||
        datos.estado !== (producto.grupos_modificadores?.length ? 'seleccionar_opciones' : 'agregar')) {
        return null;
    }
    return producto;
}

// Cada envío ocupa un lugar, aunque tenga el mismo texto que el anterior.
// Una selección con opciones mantiene su lugar hasta confirmar o cancelar.
function crearColaLecturas({ vigente, buscar, catalogo, seleccionar, avisar, comprobarConexion }) {
    let turno = Promise.resolve();
    let generacion = 0;

    async function procesar(codigo, actual) {
        if (!actual()) return;
        avisar({ mensaje: 'Buscando código…', pendiente: true });
        try {
            const respuesta = await buscar(codigo);
            if (!actual()) return;
            const datos = respuesta?.data;
            if (!respuesta?.ok || !['agregar', 'seleccionar_opciones'].includes(datos?.estado)) {
                const causa = respuesta?.ok ? datos?.estado : respuesta?.status;
                if (causa === 401 || causa === 403) descartar();
                avisar({ error: errores.get(causa) ?? errores.get('sin_catalogo') });
                return;
            }

            const { productos } = await catalogo(actual);
            if (!actual()) return;
            const producto = cotejarProducto(codigo, datos, productos);
            if (!producto) {
                avisar({ error: 'El catálogo cambió. Revisa el producto y vuelve a escanear.' });
                return;
            }

            const resultado = await seleccionar(producto, actual);
            if (!actual()) return;
            if (resultado.agregado) avisar({ mensaje: `Agregado · ${producto.nombre}` });
            else if (resultado.cancelado) avisar({ mensaje: 'Selección cancelada.' });
            else avisar({ error: resultado.error });
        } catch {
            if (!actual()) return;
            descartar();
            avisar({ error: 'No se pudo consultar el catálogo. Comprueba la conexión y vuelve a escanear.' });
            void comprobarConexion();
        }
    }

    function descartar() {
        generacion++;
        turno = Promise.resolve();
    }

    function recibir(codigo) {
        if (!codigo || !vigente()) return;
        const origen = generacion;
        turno = turno.then(() => procesar(codigo, () => origen === generacion && vigente()));
        return turno;
    }

    return { recibir, descartar };
}

module.exports = { crearColaLecturas, cotejarProducto };
