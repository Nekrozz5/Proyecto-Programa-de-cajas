# Fase 1B · Revisión del permiso temporal de mantenimiento

El alta puede limitarse al único secreto previsto y a una ventana de 45 minutos. Durante esa ventana, `PutSecretValue` permite escribir otra versión sobre ese mismo secreto incluso después de publicarlo. IAM no ofrece una condición de etapa o versión para esa acción. El operador debe aceptar ese alcance residual antes de adjuntar la política y retirarla al terminar la tarea. La revisión ejecutó únicamente consultas de lectura.

## Inventario comprobado

Lecturas del 7 de diciembre de 2026 en Bolivia, desde las 03:10 UTC del 8 de diciembre. WSL confirmó Docker y STS confirmó `arn:aws:iam::195920580707:user/jairo-admin`. `MigrationTaskDefinitionArn` del stack `ProgramaCajasEcsDev` apuntó a la revisión **5**, activa, con imagen `programa-cajas:v3.5.8`.

| Elemento | Resultado |
| --- | --- |
| Definición de migración vigente | `arn:aws:ecs:us-east-2:195920580707:task-definition/ProgramaCajasEcsDevTenantMigrationTaskC53214C3:5` |
| Identidad AWS del código en el contenedor | **`arn:aws:iam::195920580707:role/ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT`**. ID inmutable observado `AROAS3HOG2BRSRBHXG46S`. La confianza permite asumirlo a `ecs-tasks.amazonaws.com`. |
| Rol de ejecución ECS | `arn:aws:iam::195920580707:role/ProgramaCajasEcsDev-TenantMigrationTaskExecutionRol-njZL8vzOa1dC`. ECS usa este rol para arrancar el contenedor, incluida la inyección prevista en la definición. La política temporal se adjunta al rol de tarea, que es el que usa el SDK. |
| Otras definiciones activas en Ohio | Backup r5, Restore r5 y web r5. Se describieron las cuatro revisiones activas del proyecto. Solo la de migración referencia el rol investigado, tanto al cotejar `taskRoleArn` como `executionRoleArn`. |
| Tareas del único clúster visible | `ProgramaCajasEcsDev-ClusterEB0386A7-LWKFqMfVZRP2`. Se inspeccionaron ambos estados deseados de ECS y los overrides de la tarea activa. La única tarea no detenida era la web `4ed02f8191074a21a57e1e1124cb7385`, `RUNNING`, sin coincidencia del rol en ninguno de los dos usos. Dos tareas con estado deseado `STOPPED` estaban detenidas. |
| Diagnóstico | ECS confirmó la tarea `50879257f58b4e7fada803a2d97fc293`, migración r5, `STOPPED`, salida 0. La ausencia de `programa_cajas_restore` se conserva como **hallazgo reportado por el operador**. Esta revisión no consultó el catálogo PostgreSQL. |
| Secreto y permisos actuales | `DescribeSecret` por nombre exacto volvió a devolver `ResourceNotFoundException` como operador. El rol de tarea no tenía límite de permisos visible ni políticas administradas adjuntas. Su única inline, `TenantMigrationTaskTaskRoleDefaultPolicy851E7F60`, concede lectura de `tenants/*` con las condiciones existentes y lectura/escritura del secreto de migración de cafeteria. Ninguna de sus sentencias concede acceso al ARN de mantenimiento. |

El resultado es una fotografía del inventario visible de Ohio. **NO VERIFICADO** el uso futuro mediante lanzamientos programados o overrides que todavía no tienen tarea, las revisiones inactivas sin tareas en ejecución y la posibilidad de que otros operadores habilitados lancen tareas con ese rol durante la ventana. La política alcanza todas las sesiones del rol. Conviene reservar el uso de la definición de migración durante la intervención y repetir el cotejo ECS antes de adjuntar. [Procedimiento revisado](2026-12-07-fase-1B-alta-mantenimiento.md) · [Preflight r5](2026-12-07-fase-1B-preflight-r5.md) · [Definición CDK](../infra/lib/ecs-stack.js#L111) · [ListTasks](https://docs.aws.amazon.com/cli/latest/reference/ecs/list-tasks.html)

La jerarquía visible une el proyecto directamente con la raíz `r-kjan`. Se leyeron las SCP y RCP adjuntas en ambos niveles. `AdvancedModeRegionRestrictionSecurityControlPolicy` no presenta un bloqueo de Secrets Manager en `us-east-2`. La SCP `ManagedAccountSecurityControlPolicy` protege `arn:*:iam::*:role/managed/*` frente a operaciones de adjuntar y retirar políticas, y el rol observado tiene ruta `/`. La RCP `ManagedAccountResourceControlPolicy` impone restricciones de organización y origen. Las llamadas propuestas salen de una sesión del mismo proyecto hacia su propio secreto. En los documentos leídos no se identificó una denegación aplicable a esa ruta. Los controles efectivos dependen del contexto real de la petición, la propagación de IAM, posibles cambios de políticas, controles del endpoint y, tras crear el secreto, de cualquier política de recurso aplicable. La ejecución con el rol, el acceso efectivo del operador para las mutaciones y las autorizaciones de lanzamiento continúan **NO VERIFICADOS**.

## Autorización de las llamadas del procedimiento

Las cinco acciones usan el tipo de recurso `Secret` en la referencia de autorización. La documentación de AWS usa los seis comodines individuales `??????` para el sufijo generado, incluso para un secreto que todavía no existe. La comparación del nombre de solicitud solo se usa en `CreateSecret`, que admite `secretsmanager:Name`. Las demás reciben `SecretId`, por nombre en `DescribeSecret` y por ARN completo en las llamadas a versiones. El alcance se verifica con el ARN del recurso en todas ellas. [Referencia de autorización](https://docs.aws.amazon.com/service-authorization/latest/reference/list_secretsmanager.html) · [ARN con sufijo y recurso aún inexistente](https://docs.aws.amazon.com/secretsmanager/latest/userguide/auth-and-access_iam-policies.html#auth-and-access_iam-policies-example-wildcards)

| Llamada real | Condiciones compatibles y efecto |
| --- | --- |
| `DescribeSecret(SecretId=nombre)` | ARN con sufijo. La acción no admite `secretsmanager:Name`, `VersionStage` ni `VersionId`. Autoriza metadatos en preflight, recuperación y cierre. La respuesta observada como operador acredita la ausencia actual. Si bajo el rol de tarea la primera lectura devuelve `AccessDenied` en lugar del error de inexistencia esperado, el programa se detiene antes de escribir. Ese comportamiento efectivo con la política nueva queda por comprobar. [DescribeSecret](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_DescribeSecret.html) |
| `CreateSecret(Name, Description, ClientRequestToken, SecretString)` | ARN con sufijo aún desconocido, nombre exacto y descripción `Alta mantenimiento <UUID>`. No admite condiciones por etapa, UUID de versión, token del cliente ni contenido del marcador. El `SecretString` inicial crea `AWSCURRENT` automáticamente. La acción no necesita `PutSecretValue` para crear esa primera versión. Las acciones adicionales que aparecen en la tabla de operaciones corresponden a otras opciones, como etiquetas o réplicas, ausentes de esta solicitud. [CreateSecret](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_CreateSecret.html) |
| `PutSecretValue(SecretId=ARN, ClientRequestToken=UUID, VersionStages=[RESTOREBOOTSTRAP], SecretString=...)` | ARN únicamente para delimitar el secreto. La referencia no admite `Name`, `VersionStage` ni `VersionId` para esta acción. El programa pone la candidata en `RESTOREBOOTSTRAP` y usa el UUID para que la repetición del mismo token no reemplace una versión existente. Una sesión del rol con este permiso podría usar otro token y otras etapas, incluso omitirlas y mover `AWSCURRENT` mediante una escritura nueva. [PutSecretValue](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_PutSecretValue.html) |
| `GetSecretValue(SecretId=ARN, VersionId=UUID, VersionStage=etapa)` | Las dos claves existen. Se exige el UUID de esta operación y una de las etapas explícitas `RESTOREBOOTSTRAP` o `AWSCURRENT`; AWS exige que ambas señalen la misma versión. Como la candidata conserva su etiqueta tras la publicación, cualquiera de las dos solicitudes válidas puede leer esa misma versión durante la ventana. El permiso del SDK es imprescindible para recuperar la candidata y para verificar después el valor publicado. Esta revisión no ejecutó la llamada. [GetSecretValue](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html) |
| `UpdateSecretVersionStage(SecretId=ARN, VersionStage=AWSCURRENT, MoveToVersionId=UUID, RemoveFromVersionId=inicio-UUID)` | La clave de etapa permite limitar esta acción a `AWSCURRENT`. No hay una clave de autorización para los dos IDs de movimiento y `VersionId` no está soportada por la acción. El programa comprueba el marcador y envía su ID, que AWS exige que coincida con la versión anterior. La política permitiría también mover `AWSCURRENT` a otra versión o intentar retirarla con una solicitud válida. [UpdateSecretVersionStage](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_UpdateSecretVersionStage.html) |

No se necesita añadir otro secreto ni otra acción al rol. `aws/secretsmanager` es la clave administrada del mismo proyecto y las llamadas omiten `KmsKeyId`. Si un control efectivo exige una CMK, este procedimiento se detiene. Habría que revisar los permisos `kms:GenerateDataKey` y `kms:Decrypt` sobre esa clave y su política, fuera del alcance aquí aprobado. Tampoco se necesita `ListSecrets` para el arranque, la publicación o la recuperación. La retirada afecta solo a la política temporal. El rol de ejecución de Restore r5 conserva su autorización ya declarada para inyectar el secreto. [Cifrado y uso de KMS](https://docs.aws.amazon.com/secretsmanager/latest/userguide/security-encryption.html)

## Documento de política

Este es el documento completo. El bloque de preparación sustituye únicamente `@UUID@` y `@EXPIRA@`, muestra el JSON final y deriva el nombre dedicado de ambos valores. La condición `aws:CurrentTime` deja de autorizar solicitudes al llegar a la hora UTC acordada, incluidas las de sesiones ECS ya emitidas bajo esta política. La política no se elimina por vencimiento. [Condiciones de fecha de IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html#Conditions_Date) · [Claves globales](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CreateOnlyNamedOperation",
      "Effect": "Allow",
      "Action": "secretsmanager:CreateSecret",
      "Resource": "arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/restore-admin-??????",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "us-east-2",
          "secretsmanager:Name": "programa-cajas/dev/restore-admin",
          "secretsmanager:Description": "Alta mantenimiento @UUID@"
        },
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA@"}
      }
    },
    {
      "Sid": "DescribeAndStageOnlyNamedSecret",
      "Effect": "Allow",
      "Action": ["secretsmanager:DescribeSecret", "secretsmanager:PutSecretValue"],
      "Resource": "arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/restore-admin-??????",
      "Condition": {
        "StringEquals": {"aws:RequestedRegion": "us-east-2"},
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA@"}
      }
    },
    {
      "Sid": "ReadOnlyOperationVersion",
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/restore-admin-??????",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "us-east-2",
          "secretsmanager:VersionId": "@UUID@",
          "secretsmanager:VersionStage": ["RESTOREBOOTSTRAP", "AWSCURRENT"]
        },
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA@"}
      }
    },
    {
      "Sid": "MoveOnlyCurrentStage",
      "Effect": "Allow",
      "Action": "secretsmanager:UpdateSecretVersionStage",
      "Resource": "arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/restore-admin-??????",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "us-east-2",
          "secretsmanager:VersionStage": "AWSCURRENT"
        },
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA@"}
      }
    }
  ]
}
```

La política es aditiva. Una sesión puede usar las acciones descritas apenas se propaguen y hasta el primero de vencimiento o retirada efectiva. El nombre y ARN limitan el secreto incluso en recuperación. El patrón también abarcaría un secreto recreado con ese mismo nombre durante la ventana. El rol conserva sus permisos preexistentes. Si se exige impedir cualquier nueva escritura al secreto una vez publicado mediante IAM, este rol y procedimiento no satisfacen ese requisito, pues `PutSecretValue` no admite ese filtro.

## Comandos del operador

Ejecuta los bloques en la misma sesión Bash de WSL. Conserva UUID, vencimiento, ARN e ID de la política en el registro operativo. Son metadatos. No hace falta crear archivos para aplicar los comandos. El operador que administre IAM necesita `iam:CreatePolicy`, `iam:AttachRolePolicy`, `iam:DetachRolePolicy` e `iam:DeletePolicy` para este objeto y rol, y `iam:GetRole`, `iam:GetPolicy`, `iam:GetPolicyVersion`, `iam:ListEntitiesForPolicy` e `iam:ListAttachedRolePolicies` para los cotejos. La autorización efectiva del operador para las mutaciones no fue probada. Ante una denegación, detén el paso y conserva el estado observado.

### Preparar e inspeccionar el documento

En una nueva alta, deja vacío `ALTA_ID` para generar el UUID antes de aplicar. Si retomas una operación, usa su UUID registrado. Cada ventana obtiene un nombre de política distinto. Tras preparar el documento, coteja el JSON materializado y confirma que dispones de tiempo para lanzar y cerrar antes del vencimiento.

```bash
cd /home/jairo/proyectos/programa-cajas
set +x
source /home/jairo/proyectos/programa-cajas/deploy/lib/aws-guard.sh
a() { AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true aws --profile jairo-admin --region us-east-2 --no-cli-pager "$@"; }
verificar() {
  [[ $(pwd -P) == /home/jairo/proyectos/programa-cajas ]] || return 1
  [[ $(uname -sr) == *microsoft*WSL* || $(uname -sr) == *Microsoft* ]] || return 1
  reject_exported_credentials || return 1
  docker info >/dev/null || return 1
  [[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::195920580707:user/jairo-admin ]]
}
ROLE=ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT
ROLE_ID=AROAS3HOG2BRSRBHXG46S
TD=arn:aws:ecs:us-east-2:195920580707:task-definition/ProgramaCajasEcsDevTenantMigrationTaskC53214C3:5
NOMBRE_SECRETO=programa-cajas/dev/restore-admin
preparar() {
  verificar || return 1
  ALTA_ID=${ALTA_ID:-$(node -p 'require("node:crypto").randomUUID()')}
  [[ $ALTA_ID =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 1
  EXPIRA=$(date -u -d '+45 minutes' +%FT%TZ) || return 1
  regla_nombres || return 1
  POLICY_DOC=$(python3 - "$ALTA_ID" "$EXPIRA" <<'PY'
from pathlib import Path
import json, re, sys
doc = Path('.consultor/2026-12-07-fase-1B-revision-iam.md').read_text()
template = re.search(r'^\x60\x60\x60json\n(.*?)^\x60\x60\x60$', doc, re.M | re.S)[1]
body = template.replace('@UUID@', sys.argv[1]).replace('@EXPIRA@', sys.argv[2])
print(json.dumps(json.loads(body), indent=2, ensure_ascii=True))
PY
  ) || return 1
  printf 'UUID %s\nVence %s\nARN esperado %s\n%s\n' "$ALTA_ID" "$EXPIRA" "$POLICY_ARN" "$POLICY_DOC"
}
regla_nombres() {
  local stamp
  stamp=$(date -u -d "$EXPIRA" +%Y%m%dT%H%M%SZ) || return 1
  POLICY_NAME=ProgramaCajasRestoreAdminTemporal-$ALTA_ID-$stamp
  POLICY_ARN=arn:aws:iam::195920580707:policy/$POLICY_NAME
}
ALTA_ID='' # En recuperación, pegar aquí el UUID original.
preparar
```

### Crear, adjuntar e inspeccionar

Usa `CreatePolicy` para una política administrada dedicada. IAM rechaza un nombre existente de forma atómica con `EntityAlreadyExists`, incluso ante una carrera. A diferencia de una actualización, este flujo no reutiliza un objeto homónimo ni crea nuevas versiones sobre él. El objeto se crea primero sin permisos efectivos sobre el rol. Si se pierde la respuesta de creación, consulta el ARN esperado y los eventos IAM antes de decidir qué objeto se creó. No adjuntes una política preexistente. [CreatePolicy](https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreatePolicy.html) · [AttachRolePolicy](https://docs.aws.amazon.com/IAM/latest/APIReference/API_AttachRolePolicy.html)

```bash
(
  set -euo pipefail
  verificar
  [[ $(a iam get-role --role-name "$ROLE" --query Role.RoleId --output text) == "$ROLE_ID" ]]
  revision=$(a cloudformation describe-stacks --stack-name ProgramaCajasEcsDev \
    --query "Stacks[0].Outputs[?OutputKey=='MigrationTaskDefinitionArn'].OutputValue | [0]" --output text)
  [[ $revision == "$TD" ]]
  [[ $(a ecs describe-task-definition --task-definition "$revision" \
    --query taskDefinition.taskRoleArn --output text) == "arn:aws:iam::195920580707:role/$ROLE" ]]
  (( $(date -u -d "$EXPIRA" +%s) - $(date -u +%s) >= 600 ))
  nuevo=$(a iam create-policy --policy-name "$POLICY_NAME" --policy-document "$POLICY_DOC" \
    --description "Alta restore-admin $ALTA_ID hasta $EXPIRA" \
    --query 'Policy.[Arn,PolicyId]' --output text)
  read -r arn policy_id <<<"$nuevo"
  [[ $arn == "$POLICY_ARN" && $policy_id == ANPA* ]]
  printf 'Política creada. Guardar PolicyId %s y ARN %s\n' "$policy_id" "$arn"
  a iam get-policy-version --policy-arn "$arn" --version-id v1 \
    --query PolicyVersion.Document --output json |
    python3 -c 'import json,sys; sys.exit(json.load(sys.stdin)!=json.loads(sys.argv[1]))' "$POLICY_DOC"
  (( $(date -u -d "$EXPIRA" +%s) - $(date -u +%s) >= 600 ))
  a iam attach-role-policy --role-name "$ROLE" --policy-arn "$arn"
  a iam get-policy --policy-arn "$arn" \
    --query 'Policy.{ARN:Arn,Id:PolicyId,Version:DefaultVersionId,Attachments:AttachmentCount}'
  a iam list-entities-for-policy --policy-arn "$arn" --policy-usage-filter PermissionsPolicy
  a iam list-attached-role-policies --role-name "$ROLE" \
    --query "AttachedPolicies[?PolicyArn=='$arn']"
)
```

Espera a que las lecturas de IAM muestren `v1`, el ID registrado y el rol de tarea como única entidad de permisos. Si una lectura temprana falla por propagación, repite la inspección del ARN y la lista de adjuntos. Una respuesta incierta de `AttachRolePolicy` se reconcilia por metadatos antes de lanzar. El código del alta genera un UUID nuevo por defecto. En la **copia que ejecutará** el operador, fija la variable de la primera línea de configuración `ALTA_ID='UUID aprobado'` y sustituye la asignación `ALTA_ID=$(node -p ...)` del caso `alta` por `[[ -n $ALTA_ID ]]`. Así la descripción de creación y el ID de versión enviados coinciden con la política. En `recuperar` basta introducir ese mismo UUID según el bloque existente. Si quedan menos de diez minutos, pospón el inicio y retira esa política. El preflight de WSL puede hacerse antes de abrir la ventana.

### Desadjuntar, eliminar y verificar

Retira al confirmar `cierre_ok` y `AWSCURRENT`, o después de una interrupción cuando se agote la ventana aprobada o se decida detener la operación. Conserva primero el estado mediante `DescribeSecret` y el UUID original. Para reabrir una sesión Bash, vuelve a cargar las funciones y variables comunes, fija `ALTA_ID` y `EXPIRA` a los valores originales y ejecuta `regla_nombres` sin volver a ejecutar `preparar`. Pega el ID de política emitido por `CreatePolicy`. [DetachRolePolicy](https://docs.aws.amazon.com/IAM/latest/APIReference/API_DetachRolePolicy.html) · [DeletePolicy](https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeletePolicy.html)

```bash
(
  set -euo pipefail
  verificar
  POLICY_ID='PEGAR_ID_ANPA_DE_LA_CREACION'
  [[ $POLICY_ID == ANPA* ]]
  regla_nombres
  [[ $(a iam get-policy --policy-arn "$POLICY_ARN" --query Policy.PolicyId --output text) == "$POLICY_ID" ]]
  [[ $(a iam get-role --role-name "$ROLE" --query Role.RoleId --output text) == "$ROLE_ID" ]]
  a iam list-entities-for-policy --policy-arn "$POLICY_ARN" --policy-usage-filter PermissionsPolicy --output json |
    python3 -c 'import json,sys; p=json.load(sys.stdin); sys.exit(bool(p["PolicyUsers"] or p["PolicyGroups"] or any(r["RoleName"]!=sys.argv[1] for r in p["PolicyRoles"])))' "$ROLE"
  adjuntos() {
    a iam list-attached-role-policies --role-name "$ROLE" \
      --query "length(AttachedPolicies[?PolicyArn=='$POLICY_ARN'])" --output text
  }
  if [[ $(adjuntos) == 1 ]]; then
    a iam detach-role-policy --role-name "$ROLE" --policy-arn "$POLICY_ARN"
  fi
  [[ $(adjuntos) == 0 ]]
  a iam delete-policy --policy-arn "$POLICY_ARN"
  [[ $(adjuntos) == 0 ]]
  if retirada=$(a iam get-policy --policy-arn "$POLICY_ARN" --query Policy.PolicyId --output text 2>&1); then
    printf 'La política aún es visible. Repetir el cotejo de retirada.\n' >&2
    exit 1
  fi
  [[ $retirada == *'(NoSuchEntity) when calling the GetPolicy operation'* ]]
  printf 'Retirada comprobada en IAM. %s\n' "$POLICY_ARN"
)
```

Si la ventana caduca, la tarea puede concluir con error aunque haya recibido una respuesta exitosa de PostgreSQL o de Secrets Manager antes del corte. El vencimiento no borra el marcador ni la candidata cifrada. Conserva el UUID, el ID de tarea y los metadatos; si el rol pudo quedar creado, espera a que la tarea termine y reconcilia con el modo `recuperar` del procedimiento, que vuelve a comprobar catálogo, versión y autenticación efectiva. Dentro de la misma ventana solo procede una recuperación ya cubierta por la autorización y con un estado atribuible al UUID. Después de vencer o retirar el acceso, se requiere **nueva autorización** y una política nueva con el mismo UUID y otro vencimiento, antes de relanzar. Si los metadatos ya bastan para excluir pasos, la nueva autorización puede quitar acciones sobrantes, por ejemplo limitarse a descripción y lectura si solo falta confirmar autenticación de `AWSCURRENT`. No se vuelve a generar la contraseña si existe la candidata durable. [Recuperación del procedimiento](2026-12-07-fase-1B-alta-mantenimiento.md#3-reconciliación-ante-un-fallo-o-una-respuesta-perdida)

Ante conflicto de borrado o una lectura transitoriamente desactualizada, repite solo la inspección y el paso de retirada pendiente. `NoSuchEntity` y cero adjuntos verifican la retirada de esta política, sujetos a propagación de IAM. Un objeto con otro ID, otros adjuntos o versiones ajenas requiere reconciliación por separado. Una tarea que hubiera llegado a leer su candidata puede conservarla en memoria hasta que termine. La retirada deja intacto el secreto y no revoca accesos otorgados por otras políticas. [Consistencia eventual de IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot.html#troubleshoot_general_eventual-consistency)

## Validación

Pasaron `bash -n`, el análisis del JSON materializado y comprobaciones locales de ARN ajeno, sufijo incorrecto, otra región, expiración, UUID incorrecto y etapas permitidas. IAM Access Analyzer devolvió cero hallazgos en `ValidatePolicy` para el documento con valores simulados. Esa validación comprueba el documento, no la autorización efectiva de una tarea ni el resultado de `DescribeSecret` sobre un objeto ausente bajo el rol de tarea. Durante la revisión no se llamó a `GetSecretValue`, no se cambió IAM, no se lanzó ECS ni se accedió a PostgreSQL.

## Decisión del operador

¿Autorizar una ventana de 45 minutos para adjuntar esta política al rol de tarea de migración, con el alcance residual de escritura sobre el mismo secreto hasta su retirada?
