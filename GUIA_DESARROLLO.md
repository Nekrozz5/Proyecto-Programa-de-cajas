# Guía de desarrollo

Busca el flujo que quieres cambiar y empieza por los archivos de esa fila.
Para preparar el entorno, sigue la [guía de colaboración](docs/COLABORACION.md).

## Interfaz

| Cambio | Dónde empezar |
| --- | --- |
| Catálogo, carrito, cobro o entrega en el POS | [Pantalla POS](app/caja/pos/page.js), [componentes de caja](app/caja/_components/) y [hook del carrito](app/caja/_hooks/useCarrito.js). El formulario de cobro está en [ModalCobro](app/caja/_components/ModalCobro.js). |
| Turno, arqueo, movimientos o historial de caja | [Pantalla de movimientos](app/caja/movimientos/page.js) y [componentes de caja](app/caja/_components/). |
| Estado compartido del POS y cortes de conexión | [Conexión al servidor](components/ConexionServidor.js), [CajaContext](app/caja/_context/CajaContext.js) y [borradores sin cobrar](app/caja/_lib/espera-db.js). Consulta [Cortes y recuperación](docs/VENTAS_OFFLINE.md). |
| Catálogo, insumos, usuarios, arqueos o configuración administrativa | [Subrutas de administración](app/admin/) y [componentes de administración](app/admin/_components/). |
| Estilos globales o componentes reutilizables | [Estilos globales](app/globals.css) y [componentes UI](components/ui/). |

## Servidor y datos

| Cambio | Dónde empezar |
| --- | --- |
| Cobro, pagos, consumo de insumos o anulación | [Acciones de ventas](server/actions/ventas.actions.js), [repositorio de ventas](server/repositories/ventas.repo.js) y [planificación de consumo](server/domain/consumo.js). |
| Apertura, cierre o reapertura de turno | [Acciones de turnos](server/actions/turnos.actions.js) y [repositorio de cajas](server/repositories/cajas.repo.js). |
| Recetas, combos, presentaciones, compras o mermas | [Acciones de catálogo](server/actions/catalogo.actions.js), [repositorio de catálogo](server/repositories/catalogo.repo.js), [acciones de inventario](server/actions/inventario.actions.js) y [repositorio de inventario](server/repositories/inventario.repo.js). |
| Consultas de reportes, archivos descargables y PDF | [Ruta HTTP de reportes](app/api/reportes/route.js), [repositorio de reportes](server/repositories/reportes.repo.js), [libro Excel](server/reportes/excel-workbook.js) y [exportación PDF de turno](app/admin/exportarPDF.js). |
| Emisión, conciliación o anulación fiscal | [Módulo del proveedor fiscal](server/fiscal/) y [configuración fiscal en administración](app/admin/_components/TabConfigFiscal.js). Consulta [Contabilidad D v12](docs/CONTABILIDAD_D_V12.md). |
| Credenciales, sesiones o autenticación del POS | [Sesión](server/lib/sesion.js), [repositorio de autenticación](server/repositories/auth.repo.js) y [ruta de autenticación](app/api/auth/route.js). Consulta [Seguridad](docs/SEGURIDAD.md#controles-de-aplicación-y-despliegue). |
| Correo de cierre y destinatarios | [Acciones de turnos](server/actions/turnos.actions.js), [acciones de notificaciones](server/actions/notificaciones.actions.js), [procesador de cierres](server/lib/procesador-correos-cierre.js) y [servicio SMTP](server/lib/mailer.js). |
| Nuevo campo o índice en una base operativa | [Migraciones del tenant](database/migraciones-tenant.js). Verifica la versión nueva en bases de prueba aisladas. |
| Cambio al registro central o al aprovisionamiento | [Migraciones de control](database/migraciones-control.js) y [aprovisionamiento](database/provisionar-tenant.js). |

## Antes de integrar

- Para cambios de comportamiento, consulta las [reglas de negocio](docs/REGLAS_NEGOCIO.md).
- Para cambios en transacciones o dependencias, consulta [Arquitectura](docs/ARQUITECTURA.md) y los [límites de imports](CODING_STANDARDS.md).
- Para elegir qué ejecutar y cómo registrar la evidencia, consulta [Pruebas](docs/PRUEBAS.md) y la [definición de hecho del PR](WORKFLOW_RULES.md).
