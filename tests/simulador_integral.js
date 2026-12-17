/**
 * tests/simulador_integral.js
 * SIMULADOR INTEGRAL DE CICLO DE VIDA Y AUDITORÍA DE INVARIANTES
 *
 * Ejercita escenarios del POS en una base PostgreSQL temporal:
 *  1. Setup inicial de usuarios (developer, admin, cajeros) y autenticación.
 *  2. Configuración del negocio, régimen tributario (IVA/IT), y estaciones físicas de caja.
 *  3. Creación de catálogo: insumos métricos, reventa 1:1, recetas, modificadores y combos.
 *  4. Compras con actualización de Costo Promedio Ponderado (CPP NIC 2) y Kardex.
 *  5. Operación de turno de caja:
 *     - Apertura con fondo inicial.
 *     - Ventas en efectivo con cálculo exacto de cambio.
 *     - Ventas con QR bancario conciliado.
 *     - Ventas de combos con límites de unidades.
 *     - Ventas con modificadores de sustitución de insumos.
 *     - Ventas mixtas con descuento y prorrateo exacto sin pérdida de centavos.
 *     - Inyección de cambio (sencillo) y egresos respaldados con factura.
 *  6. Detección de casos límite y robustez (cantidades no positivas, caja cerrada, reglas de integridad).
 *  7. Anulación de ventas con restitución atómica de inventario y Kardex.
 *  8. Arqueo ciego de caja (efectivo y QR) y cierre formal de turno.
 *  9. Auditoría de consistencia: Kardex algebraico, integridad PostgreSQL y generación del libro Excel.
 *
 * Los fallos de cada escenario se registran y el ciclo continúa.
 * Los informes tests/reporte_simulacion.md y .json enumeran los escenarios
 * obligatorios sin resultado al finalizar.
 *
 * Uso:
 *   node tests/simulador_integral.js
 *   npm run simular
 */

const path = require('path');
const fs = require('fs');
const assert = require('node:assert/strict');

const { randomBytes, randomInt } = require('node:crypto');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { allQuery: allSql, getQuery: getSql, enTransaccion, runQuery,
    ejecutarConContextoTenant } = require('../server/repositories/db');
const { conBasesPostgres, contextoOperativo } = require('./postgres-fixture');
const q = require('../server/queries');
const { centavos, comprobarImportes, crearRegistro, leerHojas, validarExcelGeneral } = require('./helpers/validaciones-simulador');

const registro = crearRegistro([
    'usuario-dev', 'usuario-admin', 'usuario-cajero', 'login-invalido', 'login-valido',
    'configuracion', 'caja-principal', 'caja-secundaria',
    'cafe', 'leche', 'almendras', 'compra-cafe', 'receta', 'sustitucion', 'reventa',
    'compra-muffin', 'reposicion-muffin', 'combo', 'apertura',
    'venta-efectivo', 'venta-qr', 'venta-combo', 'venta-sustitucion', 'venta-mixta',
    'aporte', 'egreso', 'cantidad-negativa', 'cantidad-cero', 'ultima-caja',
    'anulacion', 'arqueo', 'cierre', 'venta-tras-cierre',
    'kardex', 'indices', 'claves-foraneas', 'excel-general'
]);

async function simularPaso(id, categoria, nombre, accion, opciones) {
    const evento = await registro.ejecutar(id, accion, opciones);
    Object.assign(evento, { categoria, nombre, esperaError: Boolean(opciones?.esperaError) });
    console.log(`[${evento.estado}] ${id} | ${categoria} → ${nombre} (${evento.duracionMs} ms)`);
    if (evento.estado !== 'OK') console.log(`   └─ ${evento.diagnostico}`);
}

// =====================================================================
// FUNCIÓN PRINCIPAL DEL SIMULADOR
// =====================================================================
async function ejecutarSimulador(base) {
    console.log('\n\x1b[1m\x1b[36m========================================================================\x1b[0m');
    console.log('\x1b[1m\x1b[36m   INICIANDO SIMULADOR INTEGRAL Y AUDITORÍA DE INVARIANTES   \x1b[0m');
    console.log('\x1b[1m\x1b[36m========================================================================\x1b[0m');
    console.log(`Base de datos temporal: ${base}`);
    console.log(`Verificación sobre una base temporal\n`);

    const ctx = {};
    const clave = 'A1' + randomBytes(12).toString('hex');
    const pin = String(randomInt(1000, 10000));

    // -----------------------------------------------------------------
    // FASE 1: USUARIOS Y AUTENTICACIÓN
    // -----------------------------------------------------------------
    await simularPaso('usuario-dev', 'AUTH', 'Crear usuario Developer técnico', async () => {
        return await q.crearUsuario('developer_sim', clave, 'developer');
    }, {
        validar: async (id) => {
            ctx.devId = id;
            const u = await getSql('SELECT * FROM usuarios WHERE id = $1', [id]);
            return {
                ok: !!u && u.rol === 'developer' && u.activo === 1,
                motivo: u ? `Usuario dev ID ${u.id} activo.` : 'No se encontró en base de datos.'
            };
        }
    });

    await simularPaso('usuario-admin', 'AUTH', 'Crear usuario Administrador', async () => {
        return await q.crearUsuario('admin_principal', clave, 'admin');
    }, {
        validar: async (id) => {
            ctx.adminId = id;
            const u = await getSql('SELECT * FROM usuarios WHERE id = $1', [id]);
            return { ok: !!u && u.rol === 'admin', motivo: `Administrador creado con ID ${id}` };
        }
    });

    await simularPaso('usuario-cajero', 'AUTH', 'Crear usuario Cajero Operativo', async () => {
        return await q.crearUsuario('cajero_maria', pin, 'user');
    }, {
        validar: async (id) => {
            ctx.cajeroId = id;
            const u = await getSql('SELECT * FROM usuarios WHERE id = $1', [id]);
            return { ok: !!u && u.rol === 'user', motivo: `Cajero creado (ID ${id})` };
        }
    });

    await simularPaso('login-invalido', 'AUTH', 'Intento de login con clave errónea (debe fallar)', async () => {
        return await q.verificarUsuario('cajero_maria', '0000');
    }, {
        validar: async (res) => {
            return {
                ok: res === undefined,
                motivo: !res ? 'Rechazo exitoso ante clave incorrecta.' : 'Inseguridad: el sistema aceptó clave errónea.'
            };
        }
    });

    await simularPaso('login-valido', 'AUTH', 'Autenticación legítima de Cajero', async () => {
        return await q.verificarUsuario('cajero_maria', pin);
    }, {
        validar: async (usuario) => {
            return {
                ok: !!usuario && usuario.id === ctx.cajeroId,
                motivo: `Sesión resuelta correctamente para ${usuario?.nombre}.`
            };
        }
    });

    // -----------------------------------------------------------------
    // FASE 2: CONFIGURACIÓN FISCAL Y ESTACIONES FÍSICAS DE CAJA
    // -----------------------------------------------------------------
    await simularPaso('configuracion', 'CONFIG', 'Configurar Negocio en Régimen General (IVA 13%, IT 3%) y Estado Instalado', async () => {
        // 1. Configuración de modalidades de inventario y flags de negocio por rol técnico/developer
        await q.guardarConfiguracionNegocio(ctx.devId, {
            nombreNegocio: 'Café & Bistro París',
            modalidadNombre: 'Elaboración con Recetas y Vencimiento Informativo',
            usaStockDirecto: false,
            usaVencimiento: true,
            usaRecetasEnsamblaje: true,
            habilitaAppsComida: true,
            nitNegocio: '1092837465',
            regimenTributario: 'regimen_general',
            emiteFactura: true,
            ivaPorcentaje: 13.0,
            itPorcentaje: 3.0,
            itBase: 'todas_las_ventas',
            usaRespaldoComprasEgresos: true
        });

        // 2. Parámetros contables por rol administrador
        await q.guardarConfiguracionContable(ctx.adminId, {
            nombreNegocio: 'Café & Bistro París',
            nitNegocio: '1092837465',
            regimenTributario: 'regimen_general',
            ivaPorcentaje: 13.0,
            itPorcentaje: 3.0,
            itBase: 'todas_las_ventas',
            emiteFactura: true,
            usaRespaldoComprasEgresos: true
        });
    }, {
        validar: async () => {
            const conf = await getSql('SELECT * FROM configuracion_negocio WHERE id = 1');
            const estaInstalado = await q.sistemaEstaInstalado(conf);
            return {
                ok: Number(conf.configurado) === 1 && estaInstalado && conf.regimen_tributario === 'regimen_general'
                    && conf.iva_porcentaje === 13 && conf.it_porcentaje === 3,
                motivo: `Sistema formalmente INSTALADO (configurado = 1, sistemaEstaInstalado = true).`
            };
        }
    });

    await simularPaso('caja-principal', 'CONFIG', 'Crear Terminal de Caja Física Principal', async () => {
        return await q.crearCajaFisica('Caja Principal Mostrador', ctx.adminId);
    }, {
        validar: async (id) => {
            ctx.cajaFisicaPrincipalId = id;
            const cf = await getSql('SELECT * FROM cajas_fisicas WHERE id = $1', [id]);
            return { ok: !!cf && cf.activa === 1, motivo: `Caja física activa creada (ID ${id})` };
        }
    });

    await simularPaso('caja-secundaria', 'CONFIG', 'Crear Terminal de Caja Física Terraza', async () => {
        return await q.crearCajaFisica('Caja Secundaria Terraza', ctx.adminId);
    }, {
        validar: async (id) => {
            ctx.cajaFisicaSecundariaId = id;
            const cf = await getSql('SELECT * FROM cajas_fisicas WHERE id = $1', [id]);
            return { ok: !!cf && cf.activa === 1, motivo: `Caja secundaria creada (ID ${id})` };
        }
    });

    // -----------------------------------------------------------------
    // FASE 3: CATÁLOGO, INSUMOS, RECETAS, VENCIMIENTO INFORMATIVO Y COMBOS
    // -----------------------------------------------------------------
    await simularPaso('cafe', 'CATALOGO', 'Crear Insumo: Café de Grano Especial (g)', async () => {
        return await q.crearInsumo('Café de Grano Especial', 'g', 1000, 0.05, 200, 2, null, 'Proveedor Los Yungas', ctx.adminId);
    }, {
        validar: async (id) => {
            ctx.insumoCafeId = id;
            const ins = await getSql('SELECT * FROM insumos WHERE id = $1', [id]);
            return { ok: !!ins && Number(ins.stock_actual) === 1000, motivo: `Insumo Café creado con 1000g a Bs ${ins.costo_por_unidad}/g` };
        }
    });

    await simularPaso('leche', 'CATALOGO', 'Crear Insumo: Leche Entera (ml)', async () => {
        return await q.crearInsumo('Leche Entera', 'ml', 5000, 0.008, 1000, 1, null, 'PIL', ctx.adminId);
    }, {
        validar: async (id) => {
            ctx.insumoLecheId = id;
            const leche = await getSql('SELECT * FROM insumos WHERE id = $1', [id]);
            assert.equal(leche.costo_por_unidad, 0.008);
            return { ok: !!id, motivo: `Insumo Leche creado (ID ${id})` };
        }
    });

    await simularPaso('almendras', 'CATALOGO', 'Crear Insumo Sustituto: Leche de Almendras (ml)', async () => {
        return await q.crearInsumo('Leche de Almendras', 'ml', 2000, 0.02, 500, 2, null, 'BioAlimentos', ctx.adminId);
    }, {
        validar: async (id) => {
            ctx.insumoAlmendrasId = id;
            return { ok: !!id, motivo: `Insumo Leche Almendras creado (ID ${id})` };
        }
    });

    await simularPaso('compra-cafe', 'CATALOGO', 'Compra de reposición de Café con Factura y cálculo CPP', async () => {
        // Compramos 1000g más por Bs 70.00 (Bs 0.07/g)
        // CPP nuevo = (1000 * 0.05 + 70) / 2000 = 120 / 2000 = Bs 0.06/g
        return await q.registrarCompraInsumo(ctx.insumoCafeId, 1000, 70.0, 'Compra de reposición', 'Distribuidora Yungas', {
            conFactura: true,
            nroFacturaCompra: 'F-9021',
            proveedorNit: '908273645'
        });
    }, {
        validar: async () => {
            const ins = await getSql('SELECT * FROM insumos WHERE id = $1', [ctx.insumoCafeId]);
            const kardex = await getSql('SELECT * FROM movimientos_insumos WHERE insumo_id = $1 ORDER BY id DESC LIMIT 1', [ctx.insumoCafeId]);
            const stockOk = Number(ins.stock_actual) === 2000;
            const cppOk = ins.costo_por_unidad === 0.06 && kardex.costo_promedio_resultante === 0.06;
            assert.equal(kardex.cantidad, 1000);
            comprobarImportes(kardex, { monto_total_compra: 70 });
            return {
                ok: stockOk && cppOk && kardex.tipo === 'compra',
                motivo: `Stock insumo: ${ins.stock_actual}g | CPP actualizado: Bs ${ins.costo_por_unidad}/g | Kardex registrado.`
            };
        }
    });

    await simularPaso('receta', 'CATALOGO', 'Crear Producto Receta: Cappuccino Italiano', async () => {
        // Requiere: 18g de café (18 * 0.06 = 1.08) + 150ml de leche (150 * 0.008 = 1.20) = Costo Bs 2.28
        return await q.crearProductoConInsumos({
            nombre: 'Cappuccino Italiano 200ml',
            precio: 18.0,
            categoria: 'Cafetería',
            tipoComposicion: 'receta',
            insumosReceta: [
                { insumoId: ctx.insumoCafeId, cantidad: 18, unidadMedida: 'g' },
                { insumoId: ctx.insumoLecheId, cantidad: 150, unidadMedida: 'ml' }
            ]
        });
    }, {
        validar: async (prod) => {
            ctx.prodCappuccinoId = prod.id;
            const p = await getSql('SELECT * FROM productos WHERE id = $1', [prod.id]);
            comprobarImportes(p, { costo: 2.28 });
            return {
                ok: !!p && p.tipo_inventario === 'receta',
                motivo: `Producto receta creado (ID ${p.id}) con costo calculado de Bs ${p.costo}`
            };
        }
    });

    await simularPaso('sustitucion', 'CATALOGO', 'Crear Grupo de Modificadores (Sustitución de Leche)', async () => {
        const grupoId = await q.crearGrupoModificadores({
            nombre: 'Tipo de Leche',
            tipoSeleccion: 'unica',
            esObligatorio: false,
            opciones: [
                {
                    nombre: 'Leche de Almendras (Vegana)',
                    precioAdicional: 4.0,
                    insumoReemplazadoId: ctx.insumoLecheId,
                    insumoId: ctx.insumoAlmendrasId,
                    cantidadInsumo: 150
                }
            ]
        }, ctx.adminId);

        ctx.grupoModsId = grupoId;
        await q.asignarModificadoresAProducto(ctx.prodCappuccinoId, [grupoId], ctx.adminId);
        return grupoId;
    }, {
        validar: async (grupoId) => {
            const opc = await getSql('SELECT * FROM modificadores_opciones WHERE grupo_id = $1', [grupoId]);
            comprobarImportes(opc, { precio_adicional: 4 });
            ctx.modAlmendrasId = opc.id;
            return {
                ok: opc.insumo_id === ctx.insumoAlmendrasId && opc.insumo_reemplazado_id === ctx.insumoLecheId,
                motivo: `Modificador configurado: ID ${opc.id} (+Bs ${opc.precio_adicional}) con reemplazo de insumo asignado a Cappuccino.`
            };
        }
    });

    await simularPaso('reventa', 'CATALOGO', 'Crear reventa Muffin Gourmet 1:1', async () => {
        const prod = await q.crearProductoConInsumos({
            nombre: 'Muffin Gourmet de Chocolate', precio: 12, categoria: 'Pastelería',
            tipoComposicion: 'unitario',
            usuarioId: ctx.adminId,
            insumoNuevo: { nombre: 'Muffin físico', unidadMedida: 'unidades', stockInicial: 0, costoPorUnidad: 5, stockSeguridad: 5 }
        });
        ctx.prodMuffinId = prod.id;
        ctx.insMuffinId = (await getSql('SELECT insumo_id FROM recetas WHERE producto_id = $1', [prod.id])).insumo_id;
        return prod.id;
    }, {
        validar: async (id) => {
            const p = await getSql('SELECT * FROM productos WHERE id = $1', [id]);
            return { ok: !!p && p.tipo_inventario === 'receta', motivo: `Reventa creada (ID ${id})` };
        }
    });

    await simularPaso('compra-muffin', 'CATALOGO', 'Compra de Muffin con fecha informativa (10 unidades)', async () => {
        const fechaCercana = new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0];
        ctx.fechaVencimientoA = fechaCercana;
        return await q.registrarCompraInsumo(ctx.insMuffinId, 10, 50.0, 'Compra muffin', null, {
            conFactura: true,
            nroFacturaCompra: 'F-VENC-A'
        }, fechaCercana);
    }, {
        validar: async () => {
            const insumo = await getSql('SELECT stock_actual, fecha_vencimiento FROM insumos WHERE id = $1', [ctx.insMuffinId]);
            return {
                ok: !!insumo && Number(insumo.stock_actual) === 10 && insumo.fecha_vencimiento === ctx.fechaVencimientoA,
                motivo: `Saldo de 10 unidades con fecha informativa ${ctx.fechaVencimientoA}.`
            };
        }
    });

    await simularPaso('reposicion-muffin', 'CATALOGO', 'Reposición de Muffin con fecha posterior (20 unidades)', async () => {
        const fechaLejana = new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];
        ctx.fechaVencimientoB = fechaLejana;
        return await q.registrarCompraInsumo(ctx.insMuffinId, 20, 100.0, 'Reposición muffin', null, {
            conFactura: true,
            nroFacturaCompra: 'F-VENC-B'
        }, fechaLejana);
    }, {
        validar: async () => {
            const insumo = await getSql('SELECT stock_actual, fecha_vencimiento FROM insumos WHERE id = $1', [ctx.insMuffinId]);
            return {
                ok: Number(insumo.stock_actual) === 30 && insumo.fecha_vencimiento === ctx.fechaVencimientoA,
                motivo: `Stock consolidado: ${insumo.stock_actual} unidades; fecha más próxima ${insumo.fecha_vencimiento}.`
            };
        }
    });

    await simularPaso('combo', 'CATALOGO', 'Crear Combo Promocional: "Dúo París" con Límite de 5 unidades', async () => {
        return await q.crearProductoConInsumos({
            nombre: 'Combo Dúo París (Cappuccino + Muffin)',
            precio: 25.0, // Descuento vs 18+12=30
            categoria: 'Promociones',
            tipoComposicion: 'combo',
            limiteMaximoActivo: true,
            limiteUnidadesTotal: 5,
            componentesCombo: [
                { productoId: ctx.prodCappuccinoId, cantidad: 1 },
                { productoId: ctx.prodMuffinId, cantidad: 1 }
            ]
        });
    }, {
        validar: async (combo) => {
            ctx.comboDuoId = combo.id;
            const c = await getSql('SELECT * FROM productos WHERE id = $1', [combo.id]);
            return {
                ok: c.tipo_inventario === 'combo' && Number(c.limite_unidades_restante) === 5,
                motivo: `Combo creado (ID ${c.id}) con límite restante de 5 unidades.`
            };
        }
    });

    // -----------------------------------------------------------------
    // FASE 4: OPERACIÓN DE TURNO DE CAJA
    // -----------------------------------------------------------------
    await simularPaso('apertura', 'CAJA', 'Apertura de Turno #1 en Terminal Principal con Bs 100 de fondo', async () => {
        return await q.abrirCaja(ctx.cajeroId, 100.0, ctx.cajaFisicaPrincipalId);
    }, {
        validar: async (caja) => {
            ctx.cajaId = typeof caja === 'object' ? (caja.id || caja.cajaId) : caja;
            const c = await getSql('SELECT * FROM cajas WHERE id = $1', [ctx.cajaId]);
            comprobarImportes(c, { monto_inicial: 100 });
            return {
                ok: c.estado === 'abierta',
                motivo: `Turno ID ${c.id} ABIERTO. Fondo inicial: Bs ${c.monto_inicial}`
            };
        }
    });

    await simularPaso('venta-efectivo', 'VENTAS', 'Venta 1: Efectivo con cálculo de cambio (1 Cappuccino = Bs 18, paga Bs 50)', async () => {
        return await q.registrarVentaCompleta(
            ctx.cajaId,
            [{ productoId: ctx.prodCappuccinoId, cantidad: 1 }],
            'efectivo',
            50.0,
            'Venta 1 Mostrador',
            ctx.cajeroId
        );
    }, {
        validar: async (v) => {
            ctx.venta1Id = v.movimientoId || v.id;
            comprobarImportes(v, { cambio: 32 });
            const mov = await getSql('SELECT * FROM movimientos WHERE id = $1', [ctx.venta1Id]);
            const pago = await getSql('SELECT * FROM movimientos_pagos WHERE movimiento_id = $1', [ctx.venta1Id]);
            const kardexCafe = await getSql('SELECT * FROM movimientos_insumos WHERE insumo_id = $1 ORDER BY id DESC LIMIT 1', [ctx.insumoCafeId]);

            comprobarImportes(mov, { monto: 18, cambio: 32 });
            comprobarImportes(pago, { monto: 18 });
            assert.equal(kardexCafe.cantidad, 18);
            const ok = pago.metodo_pago === 'efectivo' && kardexCafe.tipo === 'consumo_venta';
            return {
                ok,
                motivo: `Venta registrada: Monto Bs 18.00 | Cambio devuelto: Bs ${v.cambio} | Descuento en Kardex insumos verificado.`
            };
        }
    });

    await simularPaso('venta-qr', 'VENTAS', 'Venta 2: Pago por QR bancario (1 Muffin = Bs 12)', async () => {
        return await q.registrarVentaCompleta(
            ctx.cajaId,
            [{ productoId: ctx.prodMuffinId, cantidad: 1 }],
            'qr',
            12.0,
            'Venta 2 QR',
            ctx.cajeroId
        );
    }, {
        validar: async (v) => {
            ctx.venta2Id = v.movimientoId || v.id;
            const insumo = await getSql('SELECT stock_actual FROM insumos WHERE id = $1', [ctx.insMuffinId]);
            const movPago = await getSql('SELECT * FROM movimientos_pagos WHERE movimiento_id = $1', [ctx.venta2Id]);

            const saldoOk = Number(insumo.stock_actual) === 29;
            comprobarImportes(movPago, { monto: 12 });
            const qrOk = movPago.metodo_pago === 'qr';
            return {
                ok: saldoOk && qrOk,
                motivo: `Venta QR de Bs 12.00; saldo de Muffin: ${insumo.stock_actual} unidades.`
            };
        }
    });

    await simularPaso('venta-combo', 'VENTAS', 'Venta 3: Venta de Combo Promocional con control regresivo', async () => {
        return await q.registrarVentaCompleta(
            ctx.cajaId,
            [{ productoId: ctx.comboDuoId, cantidad: 1 }],
            'efectivo',
            25.0,
            'Venta 3 Combo',
            ctx.cajeroId
        );
    }, {
        validar: async () => {
            const combo = await getSql('SELECT limite_unidades_restante FROM productos WHERE id = $1', [ctx.comboDuoId]);
            return {
                ok: Number(combo.limite_unidades_restante) === 4,
                motivo: `Combo vendido: límite restante decrementado exactamente a ${combo.limite_unidades_restante} unidades.`
            };
        }
    });

    await simularPaso('venta-sustitucion', 'VENTAS', 'Venta 4: Venta con Modificador de Sustitución (+Bs 4 Leche Almendras)', async () => {
        // Cappuccino (Bs 18) + Leche de almendras (+Bs 4) = Bs 22.00
        return await q.registrarVentaCompleta(
            ctx.cajaId,
            [{
                productoId: ctx.prodCappuccinoId,
                cantidad: 1,
                modificadores: [ctx.modAlmendrasId]
            }],
            'efectivo',
            22.0,
            'Venta 4 Modificador',
            ctx.cajeroId
        );
    }, {
        validar: async (v) => {
            const movId = v.movimientoId || v.id;
            const mov = await getSql('SELECT monto FROM movimientos WHERE id = $1', [movId]);
            const modHist = await getSql(
                `SELECT dmm.* FROM detalle_movimientos_modificadores dmm
                 JOIN detalle_movimientos dm ON dmm.detalle_movimiento_id = dm.id
                 WHERE dm.movimiento_id = $1`,
                [movId]
            );
            comprobarImportes(mov, { monto: 22 });
            comprobarImportes(modHist, { precio_adicional: 4 });
            assert.equal(modHist.costo_adicional, 1.8);
            assert.equal(modHist.cantidad_insumo, 150);
            assert.equal(modHist.insumo_id, ctx.insumoAlmendrasId);
            assert.equal(modHist.insumo_reemplazado_id, ctx.insumoLecheId);
            return {
                ok: !!modHist,
                motivo: `Venta con sustitución registrada a Bs ${mov.monto} con trazabilidad atómica del modificador.`
            };
        }
    });

    await simularPaso('venta-mixta', 'VENTAS', 'Venta 5: Pago Mixto (Efectivo Bs 10 + QR Bs 20) con Descuento Comercial (Autorizado Admin)', async () => {
        // 2 Muffins (Bs 24) + 1 Cappuccino (Bs 18) = Bs 42.00
        // Descuento global Bs 12.00 -> Total a pagar Bs 30.00 (Autorizado por Administrador)
        return await q.registrarVentaCompleta(
            ctx.cajaId,
            [
                { productoId: ctx.prodMuffinId, cantidad: 2 },
                { productoId: ctx.prodCappuccinoId, cantidad: 1 }
            ],
            'mixto',
            10.0, // recibido en efectivo
            'Venta 5 Mixta con Descuento Autorizado',
            ctx.adminId,
            0,
            {
                descuentoTotal: 12.0,
                montoEfectivo: 10.0,
                montoQr: 20.0
            }
        );
    }, {
        validar: async (v) => {
            const movId = v.movimientoId || v.id;
            const mov = await getSql('SELECT * FROM movimientos WHERE id = $1', [movId]);
            const pagos = await allSql('SELECT * FROM movimientos_pagos WHERE movimiento_id = $1', [movId]);
            const lineas = await allSql('SELECT * FROM detalle_movimientos WHERE movimiento_id = $1', [movId]);

            ctx.ventaMixtaId = Number(movId);
            comprobarImportes(mov, { subtotal_bruto: 42, descuento_total: 12, monto: 30 });
            assert.equal(pagos.length, 2);
            assert.equal(centavos(pagos.find((p) => p.metodo_pago === 'efectivo')?.monto, 'efectivo'), 1000);
            assert.equal(centavos(pagos.find((p) => p.metodo_pago === 'qr')?.monto, 'QR'), 2000);
            assert.equal(pagos.reduce((suma, p) => suma + centavos(p.monto), 0), 3000);
            assert.equal(lineas.length, 2);
            const bruto = lineas.reduce((suma, l) => suma + centavos(l.subtotal), 0);
            assert.equal(bruto - centavos(mov.descuento_total), 3000);
            return { ok: true, motivo: 'Bs 42 menos Bs 12 de descuento, cobrados en efectivo (Bs 10) y QR (Bs 20).' };
        }
    });

    await simularPaso('aporte', 'CAJA', 'Inyección de Efectivo (Aporte de Sencillo de Bs 50)', async () => {
        return await q.registrarIngresoEfectivo(ctx.cajaId, 50.0, 'Sencillo para cambio', ctx.adminId);
    }, {
        validar: async (movId) => {
            ctx.inyeccionId = movId;
            const mov = await getSql('SELECT * FROM movimientos WHERE id = $1', [movId]);
            comprobarImportes(mov, { monto: 50 });
            return {
                ok: mov.tipo === 'ingreso' && mov.categoria_contable === 'aporte_cambio',
                motivo: 'Aporte de efectivo registrado. Incrementa dinero físico sin inflar ventas operativas.'
            };
        }
    });

    await simularPaso('egreso', 'CAJA', 'Registro de Egreso Menor con Factura (Crédito Fiscal IVA)', async () => {
        return await q.registrarEgreso(ctx.cajaId, 15.0, 'Compra urgente de servilletas', 'efectivo', ctx.cajeroId, {
            conFactura: true,
            nroFactura: 'FAC-SERV-01',
            proveedorNit: '88776655'
        });
    }, {
        validar: async (movId) => {
            ctx.egresoId = movId;
            const mov = await getSql('SELECT * FROM movimientos WHERE id = $1', [movId]);
            // Con 13% IVA, crédito fiscal = 15 * 0.13 = Bs 1.95
            comprobarImportes(mov, { monto: 15, iva_monto: 1.95 });
            return {
                ok: mov.tipo === 'egreso',
                motivo: `Egreso registrado: Bs 15.00 | Crédito Fiscal IVA congelado en snapshot: Bs ${mov.iva_monto}`
            };
        }
    });

    // -----------------------------------------------------------------
    // FASE 5: REGLAS DE NEGOCIO Y CASOS LÍMITE (ROBUSTEZ)
    // -----------------------------------------------------------------
    const venderCantidad = (cantidad) => q.registrarVentaCompleta(
        ctx.cajaId, [{ productoId: ctx.prodCappuccinoId, cantidad }],
        'efectivo', 20, 'Venta con cantidad inválida', ctx.cajeroId
    );
    await simularPaso('cantidad-negativa', 'ROBUSTEZ', 'Rechazo de cantidad negativa', () => venderCantidad(-2),
        { esperaError: /cantidad.+debe ser al menos 0\.0001/i });
    await simularPaso('cantidad-cero', 'ROBUSTEZ', 'Rechazo de cantidad cero', () => venderCantidad(0),
        { esperaError: /cantidad.+debe ser al menos 0\.0001/i });

    await simularPaso('ultima-caja', 'ROBUSTEZ', 'Rechazo: Intentar desactivar la única caja física activa restante', async () => {
        await assert.rejects(q.desactivarCajaFisica(ctx.cajaFisicaPrincipalId, ctx.adminId), /turno.+abierto/i);
        await q.desactivarCajaFisica(ctx.cajaFisicaSecundariaId, ctx.adminId);
        await assert.rejects(q.desactivarCajaFisica(ctx.cajaFisicaPrincipalId, ctx.adminId), /única caja física|al menos una caja física/i);
        return allSql('SELECT id FROM cajas_fisicas WHERE activa = 1');
    }, {
        validar: (activas) => {
            assert.deepEqual(activas, [{ id: ctx.cajaFisicaPrincipalId }]);
            return { ok: true, motivo: 'Solo la estación principal con turno abierto sigue activa.' };
        }
    });

    // -----------------------------------------------------------------
    // FASE 6: ANULACIÓN DE VENTA AUDITADA
    // -----------------------------------------------------------------
    await simularPaso('anulacion', 'ANULACIONES', 'Anulación Auditada de la Venta 1 con Restitución de Insumos', async () => {
        return await q.anularMovimientoConPermiso(ctx.adminId, ctx.venta1Id, 'Error de digitación en mostrador');
    }, {
        validar: async () => {
            const mov = await getSql('SELECT * FROM movimientos WHERE id = $1', [ctx.venta1Id]);
            const reingresoKardex = await getSql(
                'SELECT * FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = $2 ORDER BY id DESC LIMIT 1',
                [ctx.insumoCafeId, 'reingreso_anulacion']
            );
            return {
                ok: mov.estado === 'anulado' && !!reingresoKardex && Number(reingresoKardex.cantidad) === 18,
                motivo: 'Venta anulada: marcado en estado anulado y reingreso de 18g de café asentado en Kardex.'
            };
        }
    });

    // -----------------------------------------------------------------
    // FASE 7: ARQUEO CIEGO Y CIERRE DE TURNO
    // -----------------------------------------------------------------
    await simularPaso('arqueo', 'ARQUEO', 'Obtención de Datos de Arqueo Ciego del Turno', () => q.obtenerResumenCaja(ctx.cajaId), {
        validar: (datos) => {
            // Efectivo: 100 + 25 + 22 + 10 + 50 - 15. QR: 12 + 20. La primera venta fue anulada.
            comprobarImportes(datos, {
                efectivo_esperado: 192, qr_esperado: 32, total_ventas: 89, total_descuentos: 12,
                ventas_efectivo: 57, ventas_qr: 32, reposiciones_efectivo: 50, total_egresos: 15
            });
            return { ok: true, motivo: 'Efectivo esperado Bs 192 y QR esperado Bs 32.' };
        }
    });

    await simularPaso('cierre', 'CAJA', 'Cierre Formal de Turno con Declaración Física Cuadrada', async () => {
        // El cajero cuenta y declara Bs 192.00 en efectivo y Bs 32.00 en QR
        return await q.cerrarCaja(ctx.cajaId, 192.0, ctx.cajeroId, 32.0, 'Turno concluido en orden sin novedades');
    }, {
        validar: async () => {
            const c = await getSql('SELECT * FROM cajas WHERE id = $1', [ctx.cajaId]);
            comprobarImportes(c, {
                efectivo_esperado: 192, efectivo_real: 192, diferencia_efectivo: 0,
                qr_esperado: 32, qr_real: 32, diferencia_qr: 0
            });
            return {
                ok: c.estado === 'cerrada',
                motivo: `Turno cerrado con éxito. Diferencia Efectivo: Bs ${c.diferencia_efectivo} | Diferencia QR: Bs ${c.diferencia_qr}`
            };
        }
    });

    await simularPaso('venta-tras-cierre', 'ROBUSTEZ', 'Rechazo: Intentar vender en una caja que ya está cerrada', async () => {
        return await q.registrarVentaCompleta(
            ctx.cajaId,
            [{ productoId: ctx.prodCappuccinoId, cantidad: 1 }],
            'efectivo',
            18.0,
            'Venta tras cierre',
            ctx.cajeroId
        );
    }, { esperaError: /caja.+no está abierta/i });

    // -----------------------------------------------------------------
    // FASE 8: AUDITORÍA DE INVARIANTES CONTABLES Y POSTGRESQL
    // -----------------------------------------------------------------
    await simularPaso('kardex', 'AUDITORIA', 'Verificar Integridad Algebraica de Kardex de Insumos', async () => {
        return await q.verificarIntegridadKardexInsumos();
    }, {
        validar: async (diagnosticos) => {
            return {
                ok: diagnosticos.integridadOk === true && diagnosticos.totalDescuadres === 0,
                motivo: `Descuadres detectados: ${diagnosticos.totalDescuadres}.`
            };
        }
    });

    await simularPaso('indices', 'AUDITORIA', 'Verificar lectura de tablas y validez de índices PostgreSQL', async () => {
        const tablas = await allSql(`
            SELECT c.relname AS nombre, pg_relation_size(c.oid) >= 0 AS legible
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relkind = 'r'
        `);
        for (const { nombre } of tablas) {
            await getSql(`SELECT COUNT(*) FROM "${nombre.replaceAll('"', '""')}"`);
        }
        const { invalidos } = await getSql(`
            SELECT COUNT(*)::int AS invalidos FROM pg_index i
            JOIN pg_class c ON c.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND NOT i.indisvalid
        `);
        return { tablas, invalidos };
    }, {
        validar: ({ tablas, invalidos }) => ({
            ok: tablas.some(({ nombre }) => nombre === 'movimientos')
                && tablas.every(({ legible }) => legible) && invalidos === 0,
            motivo: `${tablas.length} tablas consultadas e índices inválidos: ${invalidos}.`
        })
    });

    await simularPaso('claves-foraneas', 'AUDITORIA', 'Verificar integridad referencial de claves foráneas', async () => {
        const { total, noValidadas } = await getSql(`
            SELECT COUNT(*)::int AS total,
                   COUNT(*) FILTER (WHERE NOT convalidated)::int AS "noValidadas"
            FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace
        `);
        const codigo = await enTransaccion(() => runQuery(
            'INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (-1, $1, 1)',
            [ctx.insumoCafeId]
        )).then(() => null, (error) => error.code);
        return { total, noValidadas, codigo };
    }, {
        validar: ({ total, noValidadas, codigo }) => ({
            ok: total > 0 && noValidadas === 0 && codigo === '23503',
            motivo: `${total} claves foráneas, ${noValidadas} sin validar y rechazo de fila huérfana (${codigo}).`
        })
    });

    await simularPaso('excel-general', 'REPORTES', 'Excel general del turno', () => q.generarReporteExcel(ctx.cajaId), {
        validar: async (buffer) => {
            const hojas = await leerHojas(buffer);
            // CMV de las cuatro ventas vigentes: 5 + 7.28 + 4.08 + 12.28.
            validarExcelGeneral(hojas, {
                mixta: [42, 12, 30, 10, 20], ventas: [101, 12, 89, 57, 32],
                cmv: 28.64, utilidad: 60.36, resultado: 45.36,
                arqueo: [100, 192, 192, 0, 32, 32, 0],
                producto: 'Muffin Gourmet de Chocolate', rentabilidad: [3, 36, 6.86, 29.14, 15, 14.14],
                insumo: 'Café de Grano Especial', compra: [1000, 0.07, 70, 0], inventario: [1946, 0.06, 116.76],
                reingreso: ['Café de Grano Especial', 18, 1946],
                anulacion: [18, 18, 0, 'admin_principal', 'Error de digitación en mostrador'],
                pendientes: [[`EGR-${ctx.egresoId}`, 'fecha de factura real, nombre del proveedor, autorización/CUF']]
            });
            const leches = hojas['Inventario Kardex'].filter((f) => f[1]?.startsWith('Leche'));
            assert.deepEqual(Object.fromEntries(leches.map((f) => [f[1], f.slice(4, 6)])), {
                'Leche Entera': [4700, 0.008], 'Leche de Almendras': [1850, 0.02]
            });
            const lineas = hojas['Detalle Ventas (CMV)'].filter((fila) => fila[1] === ctx.ventaMixtaId);
            assert.equal(lineas.length, 2);
            // Por producto: cantidad, precio, bruto, descuento, neto, costo unitario y CMV.
            assert.deepEqual(Object.fromEntries(lineas.map((f) => [f[5], f.slice(9, 16)])), {
                'Muffin Gourmet de Chocolate': [2, 12, 24, 6.86, 17.14, 5, 10],
                'Cappuccino Italiano 200ml': [1, 18, 18, 5.14, 12.86, 2.28, 2.28]
            });
            assert.equal(lineas.reduce((suma, f) => suma + centavos(f[12]), 0), 1200);
            assert.equal(lineas.reduce((suma, f) => suma + centavos(f[13]), 0), 3000);
            return { ok: true, motivo: 'Diez hojas con encabezados y datos contrastados, incluido el prorrateo por línea.' };
        }
    });
}

function informar(base) {
    const { bitacora } = registro;
    const { ejecutados, aprobados, fallidos, omitidos } = registro.resumen();
    const contadores = { ejecutados, aprobados, fallidos, omitidos: omitidos.length };
    const fecha = new Date().toISOString();
    const resumen = `Escenarios ejecutados: ${ejecutados} | Aprobados: ${aprobados} | Fallidos: ${fallidos} | Omitidos: ${omitidos.length}`;
    console.log(`\n${resumen}`);
    if (omitidos.length) console.log('Sin ejecutar:', omitidos.join(', '));
    if (fallidos || omitidos.length) process.exitCode = 1;

    let md = `# Simulación integral del POS\n\n${fecha} · Base temporal ${base}\n\n${resumen}\n\n`;
    if (omitidos.length) md += `Sin ejecutar: ${omitidos.join(', ')}\n\n`;
    md += '| # | ID | Categoría | Escenario | Estado | Duración | Diagnóstico |\n';
    md += '|---|---|---|---|---|---|---|\n';
    for (const e of bitacora) {
        const detalle = e.diagnostico.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
        md += `| ${e.paso} | ${e.id} | ${e.categoria} | ${e.nombre} | ${e.estado} | ${e.duracionMs} ms | ${detalle} |\n`;
    }
    const archivo = path.join(__dirname, 'reporte_simulacion');
    fs.writeFileSync(`${archivo}.md`, md);
    fs.writeFileSync(`${archivo}.json`, JSON.stringify({ fecha, base, contadores, omitidos, bitacora }, null, 2));
    console.log(`Informes de la simulación en ${archivo}.md y ${archivo}.json`);
}

conBasesPostgres(['operativa'], async ({ operativa }, plan) => {
    const base = plan.operativa.base;
    try {
        await ejecutarMigracionesEnPool(operativa);
        await ejecutarConContextoTenant(contextoOperativo(operativa), () => ejecutarSimulador(base));
    } finally {
        informar(base);
    }
}).catch((error) => {
    const detalle = error.code ? ` (${error.code})` : '';
    console.error(`Fallo estructural del simulador PostgreSQL${detalle}.`);
    process.exitCode = 1;
});
