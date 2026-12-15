const escenarios = {
  A: 'e2e-efectivo',
  B: 'e2e-qr',
  C: 'e2e-mixto',
  D: 'e2e-stock',
  E: 'e2e-anulaciones',
  F: 'e2e-cuadre',
  G: 'e2e-arqueo-ciego',
  H: 'e2e-permisos',
  I: 'e2e-exportaciones',
  J: 'e2e-delivery',
  K: 'e2e-delivery-offline',
};

const negocio = 'Negocio Comercial E2E';
const estacion = 'Estacion Comercial E2E';
const productos = {
  efectivo: { nombre: 'Cafe E2E', precio: 25, insumo: 'Insumo Cafe E2E', stock: 10 },
  qr: { nombre: 'Jugo E2E', precio: 20, insumo: 'Insumo Jugo E2E', stock: 1 },
  mixto: { nombre: 'Sandwich E2E', precio: 30, insumo: 'Insumo Sandwich E2E', stock: 10 },
};

async function prepararDatosComerciales(pool) {
  await pool.query(`
    INSERT INTO configuracion_negocio (id, nombre_negocio, configurado, emite_factura)
    VALUES (1, $1, 1, 0)
  `, [negocio]);
  await pool.query('INSERT INTO cajas_fisicas (nombre) VALUES ($1)', [estacion]);

  for (const { nombre, precio, insumo, stock } of Object.values(productos)) {
    const { rows: [material] } = await pool.query(`
      INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad)
      VALUES ($1, 'unidades', $2, 2.50) RETURNING id
    `, [insumo, stock]);
    const { rows: [producto] } = await pool.query(`
      INSERT INTO productos (nombre, precio, costo, tipo_inventario)
      VALUES ($1, $2, 2.50, 'receta') RETURNING id
    `, [nombre, precio]);
    await pool.query(`
      INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES ($1, $2, 1)
    `, [producto.id, material.id]);
    await pool.query(`
      INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante)
      VALUES ($1, 'inventario_inicial', $2, $2, 2.50, 2.50)
    `, [material.id, stock]);
  }
}

module.exports = { escenarios, negocio, estacion, productos, prepararDatosComerciales };
