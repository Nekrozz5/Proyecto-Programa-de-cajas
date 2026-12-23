const { readFile } = require('node:fs/promises');
const ExcelJS = require('exceljs');
const { test, expect, productos, vender, cerrarTurno, iniciarAdmin } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'I' });

async function descargar(page, control, nombre) {
  const [archivo] = await Promise.all([page.waitForEvent('download'), control.click()]);
  expect(archivo.suggestedFilename()).toBe(nombre);
  expect(await archivo.failure()).toBeNull();
  return readFile(await archivo.path());
}

function registrosExcel(hoja, primeraColumna) {
  let cabecera;
  const registros = [];
  hoja.eachRow((fila) => {
    if (fila.getCell(1).value === primeraColumna) {
      cabecera = fila.values.slice(1);
    } else if (cabecera) {
      registros.push(Object.fromEntries(cabecera.map((columna, i) => [columna, fila.getCell(i + 1).value])));
    }
  });
  return registros;
}

test('I · Excel, CSV y PDF descargan datos representativos del turno cerrado', async ({ page, paginaAdmin, turno, consultar }) => {
  test.setTimeout(90000);
  const id = await vender(page, productos.efectivo, 'efectivo', { recibido: 50, cambio: 25 });
  await cerrarTurno(page, turno, 125);
  await iniciarAdmin(paginaAdmin, 'propietario', '/admin/exportacion');
  await expect(paginaAdmin.getByRole('heading', { name: 'Centro de Exportación de Reportes' })).toBeVisible();

  // Un valor con separadores debe viajar como un único filtro en los tres enlaces.
  const operador = paginaAdmin.getByTitle('Filtrar por operador');
  const valor = 'A&B + C#1';
  await operador.evaluate((select, id) => select.add(new Option('Operador de prueba', id)), valor);
  await operador.selectOption(valor);
  await paginaAdmin.getByLabel('Margen objetivo (%)').fill('0');
  for (const [formato, name] of [
    ['xlsx', 'Descargar Excel Contable (.xlsx)'],
    ['csv', 'Descargar CSV Contable'],
    ['csv_meta', 'Descargar metadatos del CSV (.json)'],
  ]) {
    const enlace = paginaAdmin.getByRole('link', { name, exact: true });
    const url = new URL(await enlace.getAttribute('href'), paginaAdmin.url());
    expect(url.pathname).toBe('/api/reportes');
    expect(url.hash).toBe('');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      formato, usuarioId: valor, ...(formato === 'xlsx' ? { margen: '0' } : {}),
    });
  }
  await paginaAdmin.getByRole('button', { name: 'Limpiar Filtros' }).click();

  const excel = await descargar(paginaAdmin,
    paginaAdmin.getByRole('link', { name: 'Descargar Excel Contable (.xlsx)', exact: true }),
    'reporte_contable_completo.xlsx');
  expect(excel.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(excel);
  expect(libro.worksheets).toHaveLength(10);
  expect(registrosExcel(libro.getWorksheet('Detalle Ventas (CMV)'), 'ID Detalle')).toEqual([
    expect.objectContaining({
      'ID Movimiento': Number(id), 'Producto': productos.efectivo.nombre,
      'Cantidad': 1, 'Ingreso Neto (Bs)': 25, 'Costo Unit. (Bs)': 2.5,
    }),
    expect.objectContaining({ 'ID Detalle': 'TOTAL VENTAS', 'Ingreso Neto (Bs)': 25, 'Costo Total CMV (Bs)': 2.5 }),
  ]);
  const [arqueo] = await consultar('SELECT qr_real, diferencia_qr FROM cajas WHERE id = $1', [turno.id]);
  expect(arqueo).toEqual({ qr_real: null, diferencia_qr: null });
  expect(registrosExcel(libro.getWorksheet('Arqueos de Caja'), 'N° Turno')).toEqual([
    expect.objectContaining({
      'N° Turno': Number(turno.id), 'Ef. Esperado (Bs)': 125, 'Diferencia Ef. (Bs)': 0,
      'QR Esperado (Bs)': 0, 'QR Real Banco (Bs)': arqueo.qr_real, 'Diferencia QR (Bs)': arqueo.diferencia_qr,
    }),
  ]);

  const csv = await descargar(paginaAdmin,
    paginaAdmin.getByRole('link', { name: 'Descargar CSV Contable', exact: true }),
    'reporte_contable_completo.csv');
  expect(csv.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  const [cabecera, fila, ...resto] = csv.toString('utf8').slice(1).split('\r\n').map((linea) => linea.split(';'));
  expect(resto).toEqual([]);
  expect(cabecera).toHaveLength(30);
  expect(fila).toHaveLength(cabecera.length);
  expect(Object.fromEntries(cabecera.map((campo, i) => [campo, fila[i]]))).toMatchObject({
    ID_Movimiento: id, Nro_Turno: turno.id, Metodo_Pago: 'efectivo', Monto_Bs: '25.00',
    Recibido_Bs: '50.00', Cambio_Bs: '25.00', Estado: 'completado',
  });

  const pdf = await descargar(paginaAdmin,
    paginaAdmin.getByRole('button', { name: `Descargar PDF (Turno #${turno.id})`, exact: true }),
    `reporte_turno_${turno.id}.pdf`);
  // El generador actual emite literales de texto sin compresión en los streams de página.
  const documento = pdf.toString('latin1');
  expect(documento).toMatch(/^%PDF-\d\.\d/);
  expect(documento).toMatch(/\bxref\r?\n/);
  expect(documento).toMatch(/%%EOF\s*$/);
  for (const texto of [`Reporte Contable Turno #${turno.id}`, 'Bs 125.00', `(#${id}) Tj`, '(EFECTIVO) Tj', '(Bs 25.00) Tj']) {
    expect(documento).toContain(texto);
  }
  await paginaAdmin.goto('/admin/resumen');
  const panel = paginaAdmin.getByRole('region', { name: 'Costos de servicios' });
  await panel.getByRole('button', { name: '+ Alquiler' }).click();
  const mes = await panel.getByLabel('Mes de servicios').inputValue();
  await panel.getByLabel('Importe mensual (Bs)').fill('2');
  await panel.getByRole('button', { name: 'Guardar servicio' }).click();
  await expect(panel.getByRole('button', { name: 'Editar Alquiler' })).toBeVisible();
  await paginaAdmin.goto('/admin/exportacion');
  await paginaAdmin.getByLabel('Margen objetivo (%)').fill('25');
  const general = await descargar(paginaAdmin,
    paginaAdmin.getByRole('link', { name: 'Descargar Excel Contable (.xlsx)' }), 'reporte_contable_completo.xlsx');
  await paginaAdmin.getByLabel('Mes', { exact: true }).fill(mes);
  const mensual = await descargar(paginaAdmin, paginaAdmin.getByRole('button', { name: 'Descargar paquete mensual (.xlsx)' }),
    `paquete_mensual_${mes}.xlsx`);
  for (const archivo of [general, mensual]) {
    const conServicios = new ExcelJS.Workbook();
    await conServicios.xlsx.load(archivo);
    expect(conServicios.getWorksheet('Servicios').getCell('D2').value).toBe(2);
    expect(registrosExcel(conServicios.getWorksheet('Costos por producto'), 'Mes')[0]).toMatchObject({
      'Servicios por unidad (Bs)': 2, 'Costo total unitario (Bs)': 4.5,
      'Margen objetivo (%)': 25, 'Precio sugerido (Bs)': 6,
    });
  }
});
