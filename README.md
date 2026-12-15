# Programa Cajas

Punto de venta web para cafeterías, restaurantes y comercios. Permite cobrar en
efectivo, QR o ambos, operar varias cajas, cerrar turnos con arqueo ciego,
gestionar inventario y consultar reportes. El navegador es la interfaz del
cliente. La aplicación usa Next.js y PostgreSQL.

El personal de caja usa el POS para cobrar y registrar movimientos. Los
administradores y propietarios gestionan catálogo, compras y reportes desde
el panel del negocio. [Roles y permisos](docs/REGLAS_NEGOCIO.md#roles-configuración-y-turnos)

## Estado del proyecto

Cada negocio usa la misma aplicación con una base operativa propia. El estado
del esquema se comprueba por base. El código incluye ventas sin conexión para
un POS con turno abierto y las migraciones v13 y v14 que registran su origen y
sus conflictos de inventario. [Arquitectura](docs/ARQUITECTURA.md) · [Ventas sin conexión](docs/VENTAS_OFFLINE.md)

La integración Factura.bo v12 está implementada en el repositorio y cuenta con
pruebas locales y una simulación documentada. Siguen pendientes la validación
conectada al SIAT piloto, la aplicación general de v12 y el corte público.
ECS Fargate y RDS son la plataforma prevista de producción. [Estado fiscal](docs/CONTABILIDAD_D_V12.md) · [Evidencia de AWS dev](docs/EVIDENCIA_RDS_ECS_DEV.md)

## Requisitos locales

- WSL, Node.js en la versión fijada en el Dockerfile, npm y OpenSSL. [Versión de Node.js y preparación](docs/COLABORACION.md#1-clonar-el-código-e-instalar-paquetes)
- PostgreSQL propio en ejecución y un rol con permiso `CREATEDB` para crear la demo. Los respaldos requieren `pg_dump`. [Base de control local](docs/COLABORACION.md#2-crear-solo-la-base-de-control)
- Un `.env.local` con conexiones y secretos propios. [Configuración local](docs/COLABORACION.md#3-preparar-envlocal)

## Inicio rápido para desarrollo local

1. Entra en el repositorio clonado e instala las dependencias con `npm ci`.
2. Crea la base de control y prepara `.env.local` con la [guía de colaboración](docs/COLABORACION.md#primera-instalación-paso-a-paso).
3. Sigue la [creación de la demo](docs/COLABORACION.md#4-crear-tablas-y-datos-demo) para migrar la base de control, ejecutar `npm run demo:seed` e iniciar el servidor.
4. Abre [la demo local](http://demo.localhost:3000) y sigue el [primer acceso](docs/COLABORACION.md#5-primer-acceso-como-propietario-y-cajero) para entrar como propietario y emparejar una terminal POS.

Si ya tienes datos locales, respalda y aprovisiona cada base mediante el
[procedimiento de actualización](docs/COLABORACION.md#actualizar-tus-bases-locales-cuando-llegue-una-migración).

## Comandos habituales

| Comando | Uso |
| --- | --- |
| `npm ci` | Instala las dependencias fijadas en el lockfile. |
| `npm run dev` | Inicia el servidor local de desarrollo. |
| `npm run build` | Compila la aplicación para producción. |
| `npm run start` | Inicia la compilación local en modo producción. |
| `npm test` | Ejecuta las pruebas unitarias. |
| `npm run test:all` | Ejecuta unitarias, integración PostgreSQL, simulación y E2E. [Entorno de pruebas](docs/PRUEBAS.md#pruebas-automatizadas) |
| `npm run backup -- <slug>` | Genera un respaldo del negocio. [Respaldos y restauración](docs/RESPALDOS_S3.md) |

La lista completa y la implementación de los scripts están en [package.json](package.json).

## Documentación

- Encuentra el procedimiento o la referencia que necesitas en el [índice de documentación](docs/README.md).
- Localiza los archivos por tipo de cambio en la [guía de desarrollo](GUIA_DESARROLLO.md).
- Consulta las [reglas de negocio](docs/REGLAS_NEGOCIO.md) antes de cambiar el comportamiento del POS.
- Revisa la [definición de hecho del PR](WORKFLOW_RULES.md) y los [límites de imports](CODING_STANDARDS.md) antes de integrar.
- Consulta los controles de [seguridad](docs/SEGURIDAD.md) y los procedimientos de [operación en AWS dev](docs/AWS-DEV.md).
- Las instrucciones del repositorio para asistentes comienzan en [AGENTS.md](AGENTS.md).
