# Documentación de Programa Cajas

Busca lo que necesitas hacer o comprobar. El código y las migraciones
versionadas muestran qué está implementado. Los procedimientos explican cómo
operarlo y la evidencia fechada acredita el entorno que se comprobó.

## Inicio y colaboración

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Conocer el producto y hacer el primer recorrido local | Tutorial breve | [Inicio rápido](../README.md) |
| Instalar, configurar credenciales propias, crear la demo o actualizar bases locales | Procedimiento | [Colaboración](COLABORACION.md) |
| Preparar herramientas y checkouts en WSL | Procedimiento | [Entorno WSL](ENTORNO_WSL.md) |
| Trabajar con un asistente en el repositorio | Referencia | [AGENTS.md](../AGENTS.md) y [contexto del proyecto](../.agents/PROJECT_CONTEXT.md) |

## Desarrollo

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Localizar los archivos según el cambio | Referencia | [Guía de desarrollo](../GUIA_DESARROLLO.md) |
| Revisar dependencias entre capas | Referencia | [Límites de imports](../CODING_STANDARDS.md) |
| Consultar problemas conocidos y decisiones abiertas | Referencia | [Deuda técnica](DEUDA_TECNICA.md) |

## Arquitectura

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Entender capas, transacciones y flujos de servidor | Explicación | [Arquitectura técnica](ARQUITECTURA.md) |
| Seguir visualmente una petición o una venta | Explicación | [Esquema de funcionamiento](ESQUEMA_FUNCIONAMIENTO.md) |
| Entender la separación de bases y el presupuesto de conexiones | Decisión arquitectónica | [Arquitectura multi-negocio](ARQUITECTURA_MULTI_TENANT.md) |
| Conocer la decisión de usar solo PostgreSQL | Decisión arquitectónica | [ADR-001](ADR-001-POSTGRES-ONLY.md) |

## Reglas de negocio

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Comprobar invariantes de roles, turnos, pagos, stock y fiscalidad | Referencia | [Reglas de negocio del POS](REGLAS_NEGOCIO.md) |
| Actuar ante un corte o una respuesta perdida | Procedimiento | [Conexión del POS en la nube](VENTAS_OFFLINE.md) |
| Entender el piloto, la oferta propuesta y el tablero del equipo | Explicación | [Modelo de negocio y planes](MODELO_NEGOCIO_Y_PLANES.md) |
| Consultar el estado y las condiciones de reactivación de capacidades ocultas | Material reservado | [Funciones ocultas y reservadas](FUNCIONES_OCULTAS_Y_RESERVADAS.md) |

## Pruebas y calidad

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Preparar el entorno y ejecutar las suites | Procedimiento | [Pruebas](PRUEBAS.md) |
| Localizar la prueba de una regla o una brecha | Referencia | [Matriz de cobertura](calidad/MATRIZ_COBERTURA.md) |
| Elegir el nivel de prueba y registrar evidencia | Referencia | [Estrategia de pruebas](calidad/ESTRATEGIA_PRUEBAS.md) |
| Comprobar un flujo local o con un servicio externo | Procedimiento | [Pruebas manuales](calidad/PRUEBAS_MANUALES.md) |
| Preparar o revisar un PR | Procedimiento | [Definición de hecho](../WORKFLOW_RULES.md) y [plantilla de PR](../.github/pull_request_template.md) |

## Seguridad

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Consultar controles de repositorio, sesiones, proxy y secretos | Referencia | [Seguridad](SEGURIDAD.md) |
| Interpretar los resultados fechados de los escáneres | Evidencia histórica | [Escaneos de seguridad](ESCANEOS_SEGURIDAD.md) |

## Fiscalidad

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Verificar o recuperar las migraciones de integridad v10 y v11 | Procedimiento | [Contabilidad B](CONTABILIDAD_B_V10.md) |
| Revisar estado, activación y conciliación de Factura.bo v12 | Referencia | [Contabilidad D](CONTABILIDAD_D_V12.md) |

## Operaciones

| Necesidad | Tipo | Documento |
| --- | --- | --- |
| Operar el entorno AWS dev | Procedimiento | [AWS dev](AWS-DEV.md) |
| Respaldar, restaurar y auditar por negocio | Procedimiento | [Respaldos en S3](RESPALDOS_S3.md) |
| Construir la imagen y configurar el servicio en ECS | Procedimiento | [Docker y ECS Fargate](DOCKER_ECS_FARGATE.md) |
| Consultar parámetros de VPC, subredes y grupos de seguridad | Referencia | [Contrato de red AWS](RED_AWS_VPC_SUBREDES_SG.md) |
| Integrar cambios entre componentes de infraestructura | Referencia | [Contrato de infraestructura AWS](CONTRATO_INFRA_AWS.md) |
| Entender la secuencia y decisiones previstas de despliegue | Explicación | [Plan AWS](PLAN_AWS.md) |

## Documentación histórica

| Evidencia histórica | Contexto |
| --- | --- |
| [Auditoría contable y tributaria](archive/AUDITORIA_CONTABLE_BOLIVIA.md) | Diagnóstico de fase A con corte al 10 de diciembre de 2026. |
| [Revisión de seguridad](archive/REVISION_SEGURIDAD.md) | Revisión de endurecimiento del 23 de noviembre de 2026. |
| [Diseño de inventario v2](archive/diseno-inventario-v2.md) | Propuesta anterior a las migraciones 8 y 9. |
| [Estado de la migración cloud](ESTADO_MIGRACION_CLOUD.md) | Registro del 10 de diciembre de 2026. |
| [Verificaciones RDS y ECS](EVIDENCIA_RDS_ECS_DEV.md) | Ensayos fechados de despliegue, migración y respaldo en AWS dev. |

Los documentos de [.consultor/](../.consultor/) también son evidencia histórica.
Sus propuestas y comandos pertenecen a los ensayos documentados.

- Ensayo de restauración: [fase 1A](../.consultor/2026-12-07-fase-1A.md), [preparación](../.consultor/2026-12-07-fase-1B-preparacion.md), [preflight de RestoreTask](../.consultor/2026-12-07-fase-1B-preflight-r5.md) y [diagnóstico v9](../.consultor/diagnostico-ensayo-v9.md).
- Mantenimiento: [plan de corrección](../.consultor/2026-12-07-fase-1B-plan-correccion.md), [revisión IAM](../.consultor/2026-12-07-fase-1B-revision-iam.md), [alta de acceso](../.consultor/2026-12-07-fase-1B-alta-mantenimiento.md) y [recuperación](../.consultor/2026-12-08-fase-1B-recuperacion-mantenimiento.md).
- Verificación y cierre: [aplicación local](../.consultor/2026-12-07-fase-1B-aplicacion.md), [preparación de versión](../.consultor/2026-12-07-fase-1B-version.md), [revisión previa al despliegue](../.consultor/2026-12-07-fase-1B-diff.md) e [informe de validación funcional](../.consultor/2026-12-09-informe-validacion-funcional.md).
