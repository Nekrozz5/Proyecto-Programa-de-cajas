# Procesamiento de altas fuera de la web

**Solo laboratorio.** El [procesador](../scripts/procesar-altas.js) atiende una reserva por ejecución.
Su último cambio es `incorporacion`. El negocio sigue suspendido, con `configurado = 0`,
sin propietario, vigencia ni acceso al POS. El [titular de AdmiCash](REGLAS_NEGOCIO.md#alta-de-negocios-en-laboratorio)
autoriza por separado la invitación. El primer propietario completa el asistente y confirma la activación.

## Qué se ensaya

La revisión local usa la aplicación 3.13.3, el catálogo de plataforma en
control v3 con sus extensiones de laboratorio y el esquema operativo v30.
`control_tenants.schema_version` registra la versión operativa del negocio.
El [fixture](../tests/fixtures/migrations/index.js#L6) fija el destino del
historial común en `VERSION_VIGENTE = 30`.

| Paso | Efecto comprobable | Límite |
| --- | --- | --- |
| Reserva | Las [acciones del panel](../server/actions/alta.actions.js) revisan, confirman, consultan y permiten reanudar. El registro, la solicitud y la auditoría se confirman juntos. | La web no elige base, rol, secreto ni comando. |
| Base | El [adaptador de ensayo](../scripts/lib/recursos-alta.js) reclama una base vacía del fixture con una marca exclusiva en `ensayo_alta.base`. | Simula creación y propiedad. El procesador no crea bases ni roles. |
| Custodia | `ensayo_alta.secreto` conserva una sola referencia y un verificador bcrypt por reserva. | Doble local. La clave generada se descarta. No se lee la clave del piloto ni se obtiene una conexión de cliente. |
| Migración | La prueba unitaria usa un doble. La [integración](../tests/integration/postgres-alta.test.js#L286) aplica el historial de v1 a v30 en la base temporal e instala la extensión de invitaciones. La [recuperación de alta en Chromium](../tests/e2e/alta.spec.js#L102) y el [recorrido M58](calidad/PRUEBAS_MANUALES.md#m58) comprueban v30 en el registro de control. | Se usa solo la rama de alta de [provisionarTenant](../database/provisionar-tenant.js). Falta verificar el migrador y el rol de aplicación en destino real. |
| Entrega técnica | El perfil local `developer` recibe el verificador. Se cotejan negocio, referencia, perfil único activo, verificador y configuración inicial. | La fila sirve de recibo del doble. Nadie recibe la contraseña. Queda pendiente una custodia técnica recuperable y auditada. |
| Incorporación | Control confirma juntos la versión, el avance auditado y la primera asignación de plan. | El procesador carece de paso de activación. |
| Invitación | Tras la decisión del titular, [invitaciones](../server/repositories/invitaciones.repo.js) entrega el mensaje a un buzón privado de ensayo. La integración inyecta un receptor en memoria y pierde el acuse. | El código de un solo uso es distinto de la credencial técnica. La entrega al destinatario real sigue pendiente. |

## Contrato persistido y recuperación

La unidad de trabajo es una fila de `plataforma_altas` en control v3 con la extensión de altas.
La clave de reintento es `operacion_id` (UUID v4). El procesador comprueba la confirmación
auditada del actor y negocio, el registro suspendido, el slug y nombre lógico derivados,
la ausencia de conexión real, la versión disponible del plan y sus cupos. El intento inicial
fija `base_fisica` y `secreto_id` antes del primer efecto. El adaptador recibe únicamente
operación, negocio, slug, base temporal y referencia técnica. El navegador recibe progreso saneado.

Para un fixture desechable ya preparado, con `POSTGRES_TEST_URL` de mantenimiento en
`postgres` por socket local o bucle local, el operador puede usar estas dos formas.
El primer comando vincula la base vacía. El segundo recupera el destino persistido.

```sh
NODE_ENV=test node scripts/procesar-altas.js "$CONTROL_TEMPORAL" "$UUID_OPERACION" "$BASE_TEMPORAL"
NODE_ENV=test node scripts/procesar-altas.js "$CONTROL_TEMPORAL" "$UUID_OPERACION"
```

Los nombres deben ser distintos y pertenecer al mismo lote aleatorio `pos_f3_`.
Se rechazan destinos remotos, parámetros de redirección y argumentos adicionales.
Usar un clúster exclusivo de pruebas sin accesos a producción ni túneles a otros servidores.
Las comprobaciones locales complementan ese aislamiento. El procesador no ofrece modo productivo.

1. **Competencia.** Una conexión dedicada mantiene el bloqueo de sesión por operación.
   Un segundo proceso devuelve `en_proceso` sin contar otro intento. No forzar el desbloqueo
   de un propietario vivo. Si la sesión sigue abierta, investigar su estado.
2. **Caída.** Cuando PostgreSQL libera la sesión, repetir con la misma referencia.
   La nueva toma registra `altas.incidencia` con `sin_acuse_N` para el intento abandonado.
   La detección ocurre al retomar el trabajo. No hay vigilante ni reintento automático.
   Se cotejan los efectos aunque el último acuse se haya perdido. Cada avance exige
   la misma etapa, intento, identidad, recursos y versión del plan.
3. **Fallo capturado.** Consultar `altas.procesar` por `correlacion = operacion_id`,
   identificar el último avance y corregir el motivo en el destino original.
   El titular usa **Reanudar preparación** y el operador repite el segundo comando.
   Una marca, versión o identidad incompatible requiere investigación. Conservar los recursos
   y la suspensión. Nunca adoptar, borrar, recrear ni rotar para destrabar una reserva.
4. **Resultado incierto.** Consultar la operación antes de repetirla. En `incorporacion`
   o `activada` se devuelve el estado previo sin repetir la preparación. Si falla el acuse
   de una invitación, consultar su vigencia. Una segunda emisión se rechaza. Reenviar
   requiere decisión expresa del titular e invalida el código anterior.

## Requisitos por operación para producción

Esta tabla propone límites a verificar antes de habilitar cada operación. Los costos son posibles
rubros a presupuestar. El ensayo local no consume servicios externos. En todas las filas conservar
`operacion_id` y `tenant_id` como correlación y destino, sin credenciales, URLs privadas,
verificadores, códigos de invitación ni datos de contacto en logs o eventos.

| Operación y responsable | Permisos mínimos previstos | Verificación de destino y seguimiento adicional | Costo posible | Recuperación conservando los datos |
| --- | --- | --- | --- | --- |
| Reservar o reanudar · titular y web | Sesión central, CSRF, permisos de lectura y de alta de [Negocios](REGLAS_NEGOCIO.md#alta-de-negocios-en-laboratorio). Solo operaciones de control autorizadas | Host y origen de panel, actor, colisiones normalizadas, versión y cupos. Evento de confirmación | Consultas y auditoría | Consultar la misma solicitud y conservar su intención |
| Tomar y conciliar · ejecutor separado | Leer reserva y confirmación, bloquear, actualizar avance e insertar auditoría | Proyecto, región, control, versión de tarea y reserva. ID de ejecución, intento y etapa | Cómputo, conexiones y registros | Consultar la ejecución, conciliar marcas y recuperar al liberarse la sesión |
| Preparar base · administrador de aprovisionamiento | Creación exclusiva de la base autorizada mediante servicio restringido, sin capacidad de borrar | Instancia privada, TLS, nombre, dueño y marca de operación. ID de recurso del proveedor | Capacidad, almacenamiento y copias | Consultar propiedad y estado. Aislar cualquier colisión |
| Preparar roles · administrador SQL separado | Crear solo las identidades autorizadas y otorgar acceso limitado al destino. Separar migrador y aplicación | Contrastar base, propietarios, membresías y permisos efectivos de ambos roles. ID de rol | Conexiones y auditoría | Comparar concesiones y detener ante diferencias sin alterar roles ajenos |
| Guardar credenciales · custodio | Creación exclusiva y lectura acotada a propósito, negocio y versión. Separar conexión operativa, migración y acceso técnico | Proyecto, región, recurso, etiquetas de propiedad y versión esperada. ID de versión privado | Secretos, cifrado y solicitudes | Consultar la versión de la misma operación. Detener ante ausencia ambigua o conflicto |
| Migrar · migrador por base | Conexión y DDL sobre objetos del destino. Rol web solo con permisos de datos necesarios | TLS y CA, servidor, base y usuario efectivos de ambas conexiones, historial íntegro y permisos. Versión aplicada | Cómputo, E/S y copias | Revertir la transacción fallida y aplicar solo versiones pendientes. Probar restauración aislada |
| Configurar y entregar acceso técnico · inicializador y custodio con MFA | Escritura inicial limitada y acceso privado auditado del responsable técnico | Marca, perfil único y configuración sin activar. Recibo de custodia por versión | Gestor privado y auditoría | Conciliar el recibo y el perfil. Escalar un acuse incierto sin regenerar la clave |
| Confirmar incorporación · ejecutor de control | Actualizar versión y etapa, insertar primera asignación y auditoría en una transacción | Reserva suspendida, plan, acuses y revisión 1 | Transacción y registros | Releer la asignación y la etapa tras un corte. Conservar suspensión |
| Publicar dirección · responsable de dominio | Solo la zona y ruta autorizadas | Dominio, DNS, certificado, túnel, Host y origen. ID de cambio | Dominio, red y tráfico | Mantener cerrada la entrada afectada y recuperar la ruta validada |
| Emitir y entregar invitación · titular y canal privado | Autorización de alta y envío al destinatario aprobado, sin acceso a la custodia técnica | Origen del negocio, destinatario, vigencia de 24 h, ID de invitación y acuse del canal | Mensajes y reintentos | Consultar estado y recibo antes de revocar o reenviar |
| Activar · primer propietario y servicio del asistente | Sesión restringida, pasos y cupos validados, cierre transaccional autorizado | Canje, negocio, instalación, conexión y vigencia. Recibo final del asistente | Operación del servicio e inicio del plazo comercial | Reanudar por recibo y conservar fechas, recursos y asignación |

## Límites del piloto y pruebas pendientes

- El [stack ECS](../infra/lib/ecs-stack.js) permite al rol web leer secretos de conexión
  bajo el prefijo configurado. Mantener fuera de ese prefijo las credenciales privilegiadas.
  El stack aún inyecta `DEVELOPER_PASSWORD` en la web y en migración. Revisar su retirada
  coordinada y los permisos SQL efectivos de control. El ensayo no altera esos permisos.
  Mantener fuera de la web la creación de bases, roles y secretos y el lanzamiento de tareas.
- El [despliegue dev](../deploy/aws-dev.sh) usa la definición del servicio para
  [bootstrap](../scripts/bootstrap-tenant.js). Esa ruta usa la conexión de control para crear
  bases, admite bases existentes y puede registrar en activo. Las tareas de migración y copia
  usan credenciales de mantenimiento. Ninguna es un ejecutor de altas.
- La [migración dedicada](../scripts/bootstrap-tenant-migration.js) está limitada a
  `cafeteria` y `negocio_cafeteria`. Puede reemplazar un secreto y cambiar roles.
  El [aprovisionamiento de RDS](../scripts/provision-rds-databases.js) usa el secreto
  maestro o delega mediante SSM y toma la base del piloto por defecto. Conservar sus
  restricciones, sin reutilizar autorizaciones, credenciales ni comandos.
- **Datos y adaptadores.** Diseñar y autorizar el contrato persistente real fuera de las
  extensiones temporales. Probar creación exclusiva, pérdida de respuesta del proveedor,
  verificación de propiedad y versión, aislamiento entre dos negocios y denegaciones
  efectivas de SQL e IAM. Integrar el [resolvedor por negocio](../server/tenancy/tenant-registry.js)
  y verificar la conexión antes de abrir acceso. Conciliar inventario, respaldos y migración
  de negocios suspendidos o aún sin base. Probar restauración y confirmar retención efectiva.
- **Ejecución.** Falta una tarea independiente con identidad propia, red privada hacia la
  base, imagen identificada, disparador autorizado, límites de tiempo, alarmas y recuperación
  tras pérdida de conexión o caída del servidor. Ensayar concurrencia, caducidad de la sesión
  y rechazo de resultados tardíos con servicios reales. Revisar proyecto, región seleccionada,
  plan, presupuesto y autorizaciones según [AWS dev](AWS-DEV.md) y el
  [contrato de infraestructura](CONTRATO_INFRA_AWS.md).
- **Dominio y acceso.** Pendientes DNS y certificado comodín, Cloudflare Tunnel, preservación
  de Host, rechazo de acceso directo que suplante al proxy, origen de panel reservado,
  HTTPS y cookies seguras en dos subdominios. Probar el canal privado real, rebotes, acuse,
  caducidad, revocación, reenvío, canje único, asistente, terminal y apertura del POS.

La [prueba unitaria](../tests/unit/recursos-alta.test.js) y la
[integración PostgreSQL](../tests/integration/postgres-alta.test.js) cubren el ensayo local.
Para repetirlas con autorización, seguir la [guía de pruebas](PRUEBAS.md) y usar
`npm run test:unit` y `npm run test:postgres`.
