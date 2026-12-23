const escenarios = {
  recuperacion: 'e2e-recuperacion',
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
  K: 'e2e-delivery-red',
  esperaPOS: 'e2e-espera-pos',
  S: 'e2e-corte-red',
  T: 'e2e-servidor-inaccesible',
  U: 'e2e-cobro-sin-respuesta',
  V: 'e2e-pendientes-anteriores',
  W: 'e2e-multicaja',
  X: 'e2e-descuentos',
  Y: 'e2e-favoritos',
  Z: 'e2e-favoritos-otro',
  AA: 'e2e-atajos',
  AB: 'e2e-supervisor',
  AC: 'e2e-pin-propio',
  AD: 'e2e-devoluciones',
  AE: 'e2e-devolucion-fiscal',
  AF: 'e2e-mesas',
  AG: 'e2e-mesas-admin',
  AH: 'e2e-traslados',
  AI: 'e2e-traslados-destinos',
  AJ: 'e2e-division',
  AK: 'e2e-division-cantidades',
  AL: 'e2e-propinas',
  AM: 'e2e-retiro',
  AN: 'e2e-ordenes',
  AO: 'e2e-precios',
  AP: 'e2e-adjuntos',
  AQ: 'e2e-adjuntos-otro',
  AR: 'e2e-conteo',
  AS: 'e2e-conteo-venta',
  AT: 'e2e-intermedios',
  AU: 'e2e-intermedios-reintento',
  AV: 'e2e-simulador',
  AW: 'e2e-simulador-vacio',
  AX: 'e2e-comparacion',
  AY: 'e2e-comparacion-otro',
  AZ: 'e2e-margenes',
  BA: 'e2e-margenes-otro',
  BB: 'e2e-movil',
  BC: 'e2e-auditoria',
  BD: 'e2e-auditoria-otro',
  BE: 'e2e-auditoria-paginas',
  BF: 'e2e-metas',
  BG: 'e2e-metas-otro',
  BH: 'e2e-avisos',
  BI: 'e2e-avisos-otro',
  BJ: 'e2e-avisos-recuperacion',
  BK: 'e2e-reposicion',
  BL: 'e2e-reposicion-reintento',
  BM: 'e2e-vencimientos',
  BN: 'e2e-vencimientos-reintento',
  BO: 'e2e-anomalias',
  BP: 'e2e-anomalias-otro',
  BQ: 'e2e-anomalias-revision',
  anomaliasAutomaticas: 'e2e-anomalias-automaticas',
  BR: 'e2e-reporte-diario',
  BS: 'e2e-planes',
  BT: 'e2e-planes-otro',
  BU: 'e2e-suscripcion',
  BV: 'e2e-suscripcion-otro',
  BW: 'e2e-prueba',
  // Mantener el slug distinto de BW y de las etiquetas de estado comercial.
  BX: 'e2e-periodo-expirado',
  BY: 'e2e-cupos',
  BZ: 'e2e-cupos-otro',
  CA: 'e2e-asistente',
  CB: 'e2e-marca-a',
  CC: 'e2e-marca-b',
  CD: 'e2e-soporte-a',
  CE: 'e2e-soporte-b',
  CF: 'e2e-sedes-a',
  CG: 'e2e-sedes-b',
  CH: 'e2e-kardex-historial',
  diferencias: 'e2e-diferencias',
  diferenciasOtro: 'e2e-diferencias-otro',
  barras: 'e2e-catalogo-barras',
  lector: 'e2e-lector',
  lectorOtro: 'e2e-lector-otro',
  etiquetas: 'e2e-etiquetas',
  impresionEtiquetas: 'e2e-impresion-etiquetas',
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

async function consultarEstadoComercial(consultar) {
  const [estado] = await consultar(`
    SELECT
      (SELECT json_agg(m ORDER BY id)::text FROM movimientos m) AS movimientos,
      (SELECT json_agg(p ORDER BY id)::text FROM movimientos_pagos p) AS pagos,
      (SELECT json_agg(d ORDER BY id)::text FROM detalle_movimientos d) AS detalle,
      (SELECT json_agg(i ORDER BY id)::text FROM insumos i) AS stock,
      (SELECT json_agg(p ORDER BY id)::text FROM productos p) AS productos,
      (SELECT json_agg(k ORDER BY id)::text FROM movimientos_insumos k) AS kardex,
      (SELECT json_agg(c ORDER BY id)::text FROM cajas c) AS turnos,
      (SELECT json_agg(a ORDER BY id)::text FROM eventos_auditoria a) AS auditoria
  `);
  return estado;
}

module.exports = { escenarios, negocio, estacion, productos, prepararDatosComerciales, consultarEstadoComercial };
