# Fase 1B · Preparación de la versión 3.5.8

## Disponibilidad observada

La comprobación usó la evidencia de `docker info` aportada por el operador. Antes de editar, STS confirmó que el perfil configurado devuelve el ARN exacto exigido por `deploy/push-ecr.sh`.

Entre **2026-12-08 01:49:40 y 01:49:42 UTC** (7 de diciembre en WSL), `DescribeImages` consultó únicamente `v3.5.8` en `programa-cajas`, en el registro autorizado de `us-east-2`, con todos los estados de imagen. ECR devolvió `ImageNotFoundException`. La etiqueta estaba libre en esa consulta. El resultado no reserva la etiqueta.

## Comprobaciones locales

- Rama `review/aws-provision-migration-20261207`. El parche de `scripts/restore-postgres.js` coincide con el aprobado y el Dockerfile copia el script a la etapa final.
- Se actualizaron a `3.5.8` solo `package.json` y los dos campos de versión raíz de `package-lock.json`. Ambos JSON se leyeron correctamente. El cotejo de las tres versiones, la revisión del diff y `git diff --check` pasaron.
- La construcción, la publicación y el digest de la nueva imagen quedan **NO VERIFICADOS**. La revisión ECS y el ensayo requieren autorización posterior.

## Publicación por el operador

```bash
cd /home/jairo/proyectos/programa-cajas && bash deploy/push-ecr.sh v3.5.8
```

El script construye desde el árbol de trabajo y publica solo `v3.5.8`. La consulta final de ECR muestra `imageDetails[].imageDigest`. El almacenamiento puede generar cargos según los datos retenidos. [Precios de Amazon ECR](https://aws.amazon.com/ecr/pricing/)
