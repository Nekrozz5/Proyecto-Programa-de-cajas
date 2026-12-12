# Entorno de desarrollo WSL

El workspace autorizado del proyecto es `/home/jairo/proyectos/programa-cajas`
en WSL. Node.js, npm, Docker y los scripts de `deploy/` se ejecutan allí.

## Checkouts

Antes de editar o ejecutar scripts, comprueba con `pwd` que estás en
`/home/jairo/proyectos/programa-cajas`. El checkout de Windows no es un
workspace de trabajo para este proyecto.

## Verificación de herramientas

Desde WSL:

```bash
docker info
aws sts get-caller-identity
```

La región AWS del proyecto es `us-east-2`.

## Publicar una imagen ECR

Usar el script Bash desde la raíz del checkout:

```bash
bash deploy/push-ecr.sh vX.Y.Z
```

Sustituye `X.Y.Z` por la versión de `package.json`. Usa el CLI `aws` de WSL;
`aws.exe` es solo alternativa si ese CLI no está instalado. Antes de operar
contra AWS, confirma también la identidad con `aws sts get-caller-identity`.
