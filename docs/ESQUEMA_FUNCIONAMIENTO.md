# Esquema de funcionamiento

Estos diagramas muestran el recorrido de una petición y de una venta.
Consulta [Arquitectura](ARQUITECTURA.md) para las responsabilidades de cada
capa, las transacciones y el versionado del esquema.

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

## Venta, inventario y factura

```mermaid
flowchart TD
    P[POS: carrito y cobro] -->|Servidor disponible| V[registrarVentaAction]
    P -->|Sin conexión| I[Pausa hasta recuperar conexión]
    V -->|Respuesta perdida| D[Comprobar el cobro]
    D -->|Reintento manual con la misma clave| V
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

Consulta [Cortes y recuperación](VENTAS_OFFLINE.md) para revisar un cobro
incierto y [Contabilidad D v12](CONTABILIDAD_D_V12.md) para la conciliación
fiscal y su estado de activación.

## Esquema de datos y operación

| Área | Datos principales | Regla |
| --- | --- | --- |
| Registro central | `control_tenants` | Identifica negocio, base, estado y versión aplicada. |
| Acceso | `usuarios`, `sesiones_admin`, `dispositivos_pos` | Sesiones y permisos se validan en el servidor. |
| Caja | `cajas_fisicas`, `cajas`, `movimientos`, `movimientos_pagos` | Una estación admite turnos; arqueo y pagos quedan separados. |
| Catálogo e inventario | `productos`, `recetas`, `insumos`, `movimientos_insumos` | `insumos.stock_actual` es el saldo físico; el Kardex registra sus cambios. |
| Fiscal | `configuracion_negocio`, `solicitudes_fiscales`, `intentos_fiscales`, `ajustes_fiscales` | Cada negocio decide su habilitación; la respuesta externa se concilia antes de confirmar. |
| Notificaciones | `configuracion_smtp`, `notificacion_destinatarios` | Configuración y destinatarios pertenecen a la base del negocio. |
