const { createHash } = require('node:crypto');

function identificador(nombre) {
    return '"' + nombre.replaceAll('"', '""') + '"';
}

// Comparar la misma vista confirmada que pg_dump, sin enviar filas ni totales a los logs.
async function inventario(cliente, control, { inmovilizar = false } = {}) {
    await cliente.query("SET LOCAL TIME ZONE 'UTC'");
    await cliente.query("SET LOCAL DateStyle = 'ISO, YMD'");
    await cliente.query("SET LOCAL IntervalStyle = 'postgres'");
    await cliente.query("SET LOCAL bytea_output = 'hex'");
    await cliente.query('SET LOCAL extra_float_digits = 3');
    await cliente.query('SET LOCAL row_security = off');
    const { rows: tablas } = await cliente.query(`
        SELECT n.nspname AS esquema, c.relname AS tabla
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
        WHERE c.relkind='r' AND n.nspname NOT IN ('information_schema','pg_catalog')
            AND n.nspname !~ '^pg_'
        ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
    `);
    const existe = nombre => tablas.some(t => t.esquema === 'public' && t.tabla === nombre);
    if (control !== existe('control_tenants') || (control && (existe('schema_migrations') || existe('usuarios')))) {
        throw new Error('La base no corresponde al tipo solicitado.');
    }
    if (inmovilizar) {
        for (const { esquema, tabla } of tablas) {
            const relacion = identificador(esquema) + '.' + identificador(tabla);
            await cliente.query(`LOCK TABLE ONLY ${relacion} IN SHARE MODE NOWAIT`);
        }
    }
    let version = control ? 'control' : 'inicial';
    if (!control && existe('schema_migrations')) {
        const { rows } = await cliente.query('SELECT version FROM public.schema_migrations ORDER BY version');
        if (rows.some((r, i) => r.version !== i + 1)) throw new Error('Historial de migraciones incompleto.');
        version = 'v' + rows.length;
    }
    const hash = createHash('sha256');
    for (const { esquema, tabla } of tablas) {
        const relacion = identificador(esquema) + '.' + identificador(tabla);
        const filas = createHash('sha256');
        // La ordenación de huellas binarias es independiente de la intercalación y del orden físico.
        await cliente.query(`DECLARE inventario_filas NO SCROLL CURSOR FOR
            SELECT sha256(convert_to(to_jsonb(f.*)::text, 'UTF8')) AS huella
            FROM ONLY ${relacion} f ORDER BY 1`);
        for (;;) {
            const { rows } = await cliente.query('FETCH FORWARD 512 FROM inventario_filas');
            for (const fila of rows) filas.update(fila.huella);
            if (rows.length < 512) break;
        }
        await cliente.query('CLOSE inventario_filas');
        hash.update(JSON.stringify([esquema, tabla, filas.digest('hex')]) + '\n');
    }
    return { version, tablas: String(tablas.length), inventario: hash.digest('hex') };
}

async function copiarAlCorte(pool, control, generar) {
    const cliente = await pool.connect();
    try {
        await cliente.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        try {
            const { rows: [inicio] } = await cliente.query(
                'SELECT pg_export_snapshot() AS snapshot, statement_timestamp() AS corte'
            );
            const resumen = await inventario(cliente, control);
            await generar(inicio.snapshot);
            return { formato: '1', corte: inicio.corte.toISOString(), ...resumen };
        } finally {
            await cliente.query('ROLLBACK');
        }
    } finally {
        cliente.release();
    }
}

async function cotejarInventario(cliente, metadata, version) {
    if (metadata?.formato !== '1' || !Number.isFinite(Date.parse(metadata.corte)) || metadata.version !== version) {
        throw new Error('El corte o la versión del respaldo no corresponden al ensayo.');
    }
    const datos = await inventario(cliente, version === 'control');
    if (datos.version !== version || datos.inventario !== metadata.inventario || datos.tablas !== metadata.tablas) {
        throw new Error('El inventario recuperado difiere del corte.');
    }
    return { corte: metadata.corte, tablas: Number(datos.tablas), coincide: true };
}

// Comparar definiciones lógicas sin OID ni propietarios. Una copia con las
// mismas filas podría haber perdido un índice único o desactivado un trigger.
async function estructuraOperativa(cliente) {
    const { rows: [fila] } = await cliente.query(`
        WITH relaciones AS (
            SELECT c.oid, c.oid::regclass::text AS tabla, c.relkind
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
              AND c.relkind IN ('r', 'p', 'v', 'm')
        ), objetos AS (
            SELECT tabla, 'columna' AS tipo, jsonb_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
                a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid)) AS detalle
            FROM relaciones r JOIN pg_attribute a ON a.attrelid = r.oid
            LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
            WHERE a.attnum > 0 AND NOT a.attisdropped
            UNION ALL
            SELECT tabla, 'restriccion', jsonb_build_array(c.conname, pg_get_constraintdef(c.oid), c.convalidated)
            FROM relaciones r JOIN pg_constraint c ON c.conrelid = r.oid
            UNION ALL
            SELECT tabla, 'indice', jsonb_build_array(pg_get_indexdef(i.indexrelid), i.indisvalid)
            FROM relaciones r JOIN pg_index i ON i.indrelid = r.oid
            UNION ALL
            SELECT tabla, 'trigger', jsonb_build_array(pg_get_triggerdef(t.oid), t.tgenabled, pg_get_functiondef(t.tgfoid))
            FROM relaciones r JOIN pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal
            UNION ALL
            SELECT tabla, 'vista', jsonb_build_array(relkind, pg_get_viewdef(oid))
            FROM relaciones WHERE relkind IN ('v', 'm')
        )
        SELECT sha256(convert_to(string_agg(definicion, E'\\n' ORDER BY definicion COLLATE "C"), 'UTF8')) AS huella
        FROM (SELECT jsonb_build_array(tabla, tipo, detalle)::text AS definicion FROM objetos) d
    `);
    return fila.huella;
}

// Las secuencias no pertenecen al snapshot MVCC del dump. Solo se cotejan
// para el cambio de base con los procesos del negocio ya detenidos.
async function inventarioParaReapertura(cliente) {
    const datos = await inventario(cliente, false, { inmovilizar: true });
    const { rows: secuencias } = await cliente.query(`
        SELECT schemaname, sequencename, start_value, min_value, max_value, increment_by, cycle, cache_size
        FROM pg_catalog.pg_sequences WHERE schemaname !~ '^pg_'
        ORDER BY schemaname COLLATE "C", sequencename COLLATE "C"
    `);
    for (const serie of secuencias) {
        const nombre = identificador(serie.schemaname) + '.' + identificador(serie.sequencename);
        const { rows: [estado] } = await cliente.query(`SELECT last_value, is_called FROM ${nombre}`);
        Object.assign(serie, estado);
    }
    return { ...datos, secuencias, estructura: await estructuraOperativa(cliente) };
}

module.exports = { copiarAlCorte, cotejarInventario, inventarioParaReapertura };
