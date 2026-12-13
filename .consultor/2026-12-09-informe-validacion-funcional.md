# Informe de validación funcional y cierre local — 9 de diciembre de 2026

## Resultado

La suite local `npm run test:all` terminó con código 0 sobre PostgreSQL de pruebas en WSL. La simulación comercial completó 36 de 36 pasos, sin inconsistencias de lógica ni excepciones críticas. Incluyó inicio de sesión, apertura de caja, ventas en efectivo/QR/mixto, ingreso y egreso de efectivo, arqueo ciego y cierre, además de inventario, anulación, reportes y aislamiento entre tenants. Las pruebas de navegador terminaron 10 de 10, con autenticación de cajero y restricciones de acceso. La compilación de producción `npm run build` terminó con código 0 y generó las rutas de aplicación.

La validación de restauración en AWS del 9 de diciembre ya había terminado con `restauracion_verificada`, esquema v9 correcto, migraciones 1–9 y segundo tenant operativo durante el ensayo. Evidencia detallada: [diagnóstico del ensayo](diagnostico-ensayo-v9.md).

## Límite de la prueba en AWS

La aplicación desplegada no se pudo probar por HTTP desde este WSL: `curl` al ALB con `Host: cafeteria.pos.test` y `/api/health` agotó el tiempo de conexión (HTTP 000). La tarea del servicio ECS figura con `desiredCount=1`, `runningCount=1`, despliegue `COMPLETED` y revisión `:5`; esto comprueba el estado de ECS, no el flujo funcional de la aplicación. Por tanto, el login, venta y cierre **en la instancia desplegada** siguen sin verificación directa. La prueba local no se presenta como prueba HTTPS del piloto.

## Estado del repositorio

El código de restauración v9 y la versión `3.5.8` quedaron en el árbol de trabajo durante la validación. `git diff --check` pasó. Se añadió `.consultor/.*/` a `.gitignore` para excluir los diarios operativos ocultos con identificadores y tokens de ejecución; esos diarios no forman parte de la evidencia versionada.

## Pendientes separados

- Verificar el flujo de `cafeteria` en el despliegue por la ruta pública aprobada cuando sea accesible; el dominio y Cloudflare Tunnel aún no están configurados.

## Revisión de Trello antes del dominio

Se creó y completó [la tarea de cierre local](https://trello.com/c/MBxiVCf2). La tarjeta [de drift de retención RDS](https://trello.com/c/Rq3tR8Vc) se archivó como obsoleta: el stack actual nació el 6 de diciembre, su plantilla ya declara 7 días, la instancia actual tiene 7 días efectivos y un DbiResourceId distinto al del incidente antiguo. Esto no acredita que se haya conservado aquella instancia. `DriftInformation` del stack actual figura `NOT_CHECKED`, por lo que no se afirma ausencia de todo drift.

Las tarjetas abiertas restantes dependen del dominio o del túnel para cumplir sus propios criterios: [observabilidad](https://trello.com/c/yeaycAXQ), [despliegue y rollback](https://trello.com/c/RMTQhGGn), [piloto cafeteria](https://trello.com/c/Zcvqqesl), [pausar recursos](https://trello.com/c/ojGvhVei), [dominio y DNS](https://trello.com/c/mQQcXyJ2), [Cloudflare Tunnel](https://trello.com/c/2go07n6O), [red AWS](https://trello.com/c/a0afXbvi) y [requisitos de lanzamiento](https://trello.com/c/hWNOfwYC). No se marcaron como terminadas por cumplir solo una parte.
