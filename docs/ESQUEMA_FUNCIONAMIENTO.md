# Esquema de funcionamiento

Este documento describe el código del checkout actual. La migración operativa más reciente es la **v12**. Su presencia en el código no demuestra que esté aplicada en todas las bases desplegadas ni que Factura.bo esté homologado para producción.

## Petición, negocio y sesión

```mermaid
flowchart LR
    U[Usuario en navegador] --> N[Next.js]
    N --> H[Route Handler: resolver host]
    N --> SA[Server Action: validar sesión y tenantId]
    H --> C[(PostgreSQL de control: control_tenants)]
    SA --> C
    C --> X[Contexto del tenant]
    X --> S[Validar sesión y rol en servidor]
    S --> A[Acción o consulta autorizada]
    A --> D[(PostgreSQL operativo del negocio)]
```

El host identifica el negocio en las peticiones HTTP; las Server Actions recuperan el `tenantId` de la sesión validada y consultan el registro central. `server/tenancy/tenant-context.js` conserva ese contexto durante la operación. La URL de la base operativa se resuelve en el servidor mediante el mapa local `TENANT_DATABASE_URLS_JSON` o la referencia de secreto del negocio; el navegador no la elige. Cada negocio usa el mismo código y el mismo historial de migraciones, aplicado por separado a su base.

La cookie `pos_session` contiene un JWT firmado. El servidor comprueba identidad, rol y estado de la sesión; los colaboradores usan su propio `SESSION_SECRET`, navegador y bases locales. Los permisos y la identidad del negocio no se toman de parámetros del cliente.

## Venta, inventario y factura

```mermaid
flowchart TD
    P[POS: carrito y cobro] --> V[registrarVentaAction]
    V --> R[registrarVentaCompleta]
    R --> TX[Transacción PostgreSQL del negocio]
    TX --> M[movimientos y movimientos_pagos]
    TX --> K[Consumo de insumos y Kardex]
    TX --> F{¿Se pidió factura?}
    F -- Sí --> SF[solicitudes_fiscales pendiente]
    F -- No --> RI[Recibo interno]
    SF --> COMMIT[Confirmar transacción]
    M --> COMMIT
    K --> COMMIT
    RI --> COMMIT
    COMMIT --> Q{¿Existe solicitud fiscal?}
    Q -- No --> DONE[Venta con recibo interno]
    Q -- Sí --> H{Proveedor habilitado y credencial propia válida}
    H -- No --> PE[Solicitud pendiente; venta conservada]
    H -- Sí --> API[Factura.bo: cuenta, emisión y consulta]
    API --> E{Resultado verificado}
    E -- Mock local --> SIM[simulada; sin valor fiscal]
    E -- Emisión confirmada --> EM[emitida; número y CUF auditados]
    E -- Error o respuesta incierta --> INC[incierta o rechazada; conciliación]
```

La venta, sus pagos, el consumo de stock y la solicitud fiscal se registran juntos. La llamada al proveedor ocurre **después** del commit. El adaptador usa `X-API-KEY` con una clave propia del negocio, configurada en el servidor. Antes de confirmar una factura real, se comprueban el NIT del emisor y los datos recibidos; las respuestas `mock` locales quedan como simulaciones. Los reintentos consultan el estado externo para evitar duplicar emisiones. Las notas de crédito/débito y la validación conectada al SIAT piloto siguen pendientes de cierre; consulta [Contabilidad D v12](CONTABILIDAD_D_V12.md).

## Esquema de datos y operación

| Área | Datos principales | Regla |
| --- | --- | --- |
| Registro central | `control_tenants` | Identifica negocio, base, estado y versión aplicada. |
| Acceso | `usuarios`, `sesiones_admin`, `dispositivos_pos` | Sesiones y permisos se validan en el servidor. |
| Caja | `cajas_fisicas`, `cajas`, `movimientos`, `movimientos_pagos` | Una estación admite turnos; arqueo y pagos quedan separados. |
| Catálogo e inventario | `productos`, `recetas`, `insumos`, `movimientos_insumos` | `insumos.stock_actual` es el saldo físico; el Kardex registra sus cambios. |
| Fiscal | `configuracion_negocio`, `solicitudes_fiscales`, `intentos_fiscales`, `ajustes_fiscales` | Cada negocio decide su habilitación; la respuesta externa se concilia antes de confirmar. |
| Notificaciones | `configuracion_smtp`, `notificacion_destinatarios` | Configuración y destinatarios pertenecen a la base del negocio. |

`database/migraciones-control.js` mantiene el registro central. `database/migraciones-tenant.js` define las versiones operativas comunes; `database/provisionar-tenant.js` las aplica al negocio registrado. Para negocios existentes, la migración se ejecuta una vez por base, con respaldo y verificación. El historial de versiones vive en `schema_migrations`. Los reportes se calculan desde la base del negocio y usan `America/La_Paz` para los periodos.

## Estado de despliegue

El código v12 está presente en el checkout y hubo una simulación local de `cafeteria`. El despliegue general de v12, la prueba con un NIT conectado al SIAT piloto y la emisión fiscal de producción siguen pendientes según [Contabilidad D v12](CONTABILIDAD_D_V12.md). Las comprobaciones antiguas de AWS dev están fechadas en [Evidencia RDS/ECS](EVIDENCIA_RDS_ECS_DEV.md); no equivalen a una verificación del estado cloud actual.
