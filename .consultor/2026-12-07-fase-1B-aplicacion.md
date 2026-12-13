# Fase 1B · Aplicación local de la comprobación v9

## Evidencia aportada por el operador

En PostgreSQL 16.13, el operador observó que `pg_get_expr` devolvió exactamente `(tipo_inventario = ANY (ARRAY['libre'::text, 'receta'::text, 'combo'::text]))` para `productos_tipo_inventario_ck` y reportó `coincide_con_diff = t`. El diff conserva ese literal y la comparación exacta con `COLLATE "C"`. Esta observación documenta la representación del CHECK en la sesión del operador.

## Comprobaciones locales

- `node --check scripts/restore-postgres.js` terminó con código 0.
- `git diff --check -- scripts/restore-postgres.js` terminó con código 0.
- El diff coincide con el aprobado. Por revisión de código, comprueba el nombre y OID de la temporal, el historial exacto 1–9 y el esquema v9. Emite `esquema_v9_verificado`, libera el cliente en `finally` y registra el OID en `temporal_eliminada` tras el borrado. Conserva la lectura solapada con la misma transacción de `pg_restore` y las protecciones de limpieza.

## NO VERIFICADO

Siguen pendientes la ejecución de la RestoreTask, el esquema del dump real en la temporal, los permisos efectivos y la continuidad de `verificacion-rds` durante el ensayo. La construcción y publicación de una imagen nueva, el despliegue y el ensayo quedan pendientes de autorización.
