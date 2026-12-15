# Guía de colaboración: entorno propio y bases locales

Esta guía está dirigida a quien clona el repositorio por primera vez. La aplicación es la misma para todos los negocios, pero PostgreSQL guarda **una base de control** y **una base operativa por negocio**. Tu instalación local y tus sesiones son tuyas; clonar el código no da acceso a las bases, cuentas ni claves del propietario.

| Nombre del ejemplo | Qué contiene | ¿Quién lo crea? |
| --- | --- | --- |
| `control_plane` | Registro `control_tenants`: qué negocios existen y qué versión de esquema tiene cada uno. | Tú, antes del primer arranque. |
| `negocio_demo` | Datos de ventas, usuarios, cajas e inventario del negocio `demo`. | `npm run demo:seed`, solo la primera vez. |
| `negocio_001` | Datos del negocio opcional `cafeteria`. | Tú, si decides crear `cafeteria` manualmente. |

## Primera instalación paso a paso

### 1. Clonar el código e instalar paquetes

Trabaja desde WSL con Node.js, npm, OpenSSL y PostgreSQL instalados. Usa la versión exacta de Node.js fijada en la primera línea del [Dockerfile](../Dockerfile), actualmente `22.24.0`. Los jobs de compilación y pruebas de [Quality](../.github/workflows/quality.yml) leen esa versión del Dockerfile. Comprueba `node --version` antes de instalar los paquetes.

Si todavía no tienes el proyecto:

```bash
git clone https://github.com/Nekrozz5/Proyecto-Programa-de-cajas.git
cd Proyecto-Programa-de-cajas
npm ci
```

`npm ci` usa `package-lock.json` para instalar las versiones del proyecto. Los comandos siguientes se ejecutan desde la carpeta que contiene `package.json`. Si ya tienes el repositorio, no vuelvas a clonarlo: entra en su carpeta.

### 2. Crear solo la base de control

PostgreSQL debe estar encendido. Necesitas un usuario local que pueda conectarse y crear bases (`CREATEDB`), porque el script del demo creará `negocio_demo`. Si instalaste PostgreSQL en WSL y todavía no tienes ese usuario, este ejemplo crea `pos_dev` y después `control_plane`:

```bash
sudo -u postgres createuser --createdb --pwprompt pos_dev
sudo -u postgres createdb --owner=pos_dev control_plane
```

`--pwprompt` te pide que elijas la contraseña de `pos_dev`; guárdala en tu gestor de contraseñas. Los comandos no imprimen la contraseña en el historial de la terminal. Si ya tienes un usuario PostgreSQL con `CREATEDB` y `control_plane`, usa los tuyos y omite este ejemplo. Si PostgreSQL corre en Docker, crea el usuario y la base dentro de **tu** contenedor en lugar de usar `sudo -u postgres`; el resto del procedimiento es el mismo.

Para comprobar la conexión antes de continuar, ejecuta `psql -h localhost -U pos_dev -d control_plane -c "SELECT current_database();"`. Debe mostrar `control_plane`; PostgreSQL puede pedirte la contraseña que elegiste. Si usas otro nombre de usuario, reemplaza `pos_dev` también en este comando.

### 3. Preparar `.env.local`

```bash
cp -n .env.example .env.local
nano .env.local
```

Si ya existe `.env.local`, `cp -n` lo conserva. En Nano, guarda con `Ctrl+O`, `Enter` y sal con `Ctrl+X`. Busca estas líneas y complétalas. Este ejemplo usa el usuario `pos_dev`; **sustituye todos los textos entre `<...>`** por valores tuyos antes de guardar:

```dotenv
NODE_ENV=development
PORT=3000
TENANCY_MODE=AWS_MULTI_TENANT
TENANT_HOST_SUFFIX=localhost
CONTROL_DATABASE_URL=postgresql://pos_dev:<CLAVE_POSTGRES>@localhost:5432/control_plane
TENANT_DATABASE_URLS_JSON={}
PG_SSL=false
SESSION_SECRET=<SALIDA_DE_OPENSSL_RAND_HEX_32>
SMTP_ENCRYPTION_KEY=<OTRA_SALIDA_DE_OPENSSL_RAND_HEX_32>
DEMO_SEED_PASSWORD=<CONTRASENA_PROPIA_CON_LETRAS_Y_NUMEROS>
DEMO_SEED_PIN=<PIN_PROPIO_DE_4_O_MAS_DIGITOS>
```

Ejecuta `openssl rand -hex 32` dos veces. Guarda una salida en `SESSION_SECRET` y la otra en `SMTP_ENCRYPTION_KEY`. Cada salida representa 32 bytes en 64 caracteres hexadecimales. Conserva la clave SMTP mientras tengas datos cifrados con ella. La contraseña demo debe tener al menos 8 caracteres, una letra y un número. El PIN debe contener solo dígitos y tener al menos 4. Codifica los caracteres reservados de las credenciales PostgreSQL al formar la URL, por ejemplo `@` como `%40`. Usa `TENANT_DATABASE_URLS_JSON={}` si todavía careces de negocios configurados. Si ya tienes negocios locales, conserva sus entradas.

| Variable | Para qué sirve | ¿Se comparte? |
| --- | --- | --- |
| `CONTROL_DATABASE_URL` | Conecta con **tu** `control_plane`. | No: contiene una contraseña. |
| `TENANT_DATABASE_URLS_JSON` | Indica qué base pertenece a cada negocio local. | No: contiene URLs de conexión. |
| `SESSION_SECRET` | Firma las cookies de sesión de **tu** aplicación local. | Nunca. |
| `SMTP_ENCRYPTION_KEY` | Obligatoria para ambos seeds. Cifra un valor SMTP sintético para la configuración inicial, que queda inactiva. | Nunca. |
| `DEMO_SEED_PASSWORD` y `DEMO_SEED_PIN` | Credenciales de los usuarios de prueba que creará `npm run demo:seed`. | No. |
| `CAFETERIA_SEED_PASSWORD` y `CAFETERIA_SEED_PIN` | Credenciales que usará `npm run seed` al preparar `cafeteria`. | No. |
| `DEVELOPER_PASSWORD` | Variable heredada. Déjala sin definir en una instalación nueva para que el aprovisionamiento genere una credencial técnica por negocio. | Nunca. |
| `POSTGRES_TEST_URL` | Opcional para la instalación. Configúrala para las pruebas PostgreSQL. | No. |
| `FACTURABO_*` | Credencial opcional de **tu** cuenta del proveedor fiscal. | Nunca. No hace falta para iniciar el demo. |

`.env.example` es una plantilla pública; `.env.local` contiene los valores reales y está ignorado por Git. No copies `.env.local` de otra persona ni pegues sus valores en un issue, pull request o chat.

### 4. Crear tablas y datos demo

Puedes crear `demo` al instalar por primera vez o añadirlo a una instalación local existente. Para añadirlo, conserva las conexiones y los secretos del entorno, completa las credenciales `DEMO_SEED_*` y usa la base de control local que ya preparaste. Este paso requiere que la base operativa de `demo` esté vacía o aún no exista. Para actualizar un negocio con datos, sigue el procedimiento de migración de esta guía.

Ejecuta los comandos por separado y espera a que cada uno termine sin error:

```bash
node --env-file=.env.local database/migraciones-control.js
npm run demo:seed
npm run dev
```

El primero crea las tablas de `control_plane` y termina con «Migraciones del control plane completadas». El segundo crea `negocio_demo`, registra el negocio `demo`, aplica todas las migraciones operativas disponibles y carga el fixture. Al final debe decir «Base demo cargada». Además, modifica **tu** `.env.local` para añadir la conexión de `demo` al mapa `TENANT_DATABASE_URLS_JSON`. El tercero inicia la web; ábrela en [http://demo.localhost:3000](http://demo.localhost:3000).

Después del seed, el mapa contiene la entrada `demo` junto a las entradas que ya tenías. En una instalación nueva queda así, con **tu** contraseña en lugar del marcador: `{"demo":"postgresql://pos_dev:<CLAVE_POSTGRES>@localhost:5432/negocio_demo"}`.

Si la web ya estaba abierta antes del seed, reiníciala para cargar el mapa de bases actualizado.

### 5. Primer acceso como propietario y cajero

1. Abre [http://demo.localhost:3000/admin](http://demo.localhost:3000/admin). Entra como `carlos` (propietario) con `DEMO_SEED_PASSWORD`. El fixture también crea a `sofia` (administradora) con esa contraseña.
2. En **Usuarios y Roles** → **Terminales POS emparejadas**, pulsa **Generar código / QR de emparejamiento**. Copia el código, que tiene una vigencia de 10 minutos.
3. Cierra la sesión administrativa o usa otro perfil de navegador para la caja. En ese navegador abre [http://demo.localhost:3000/caja](http://demo.localhost:3000/caja) y pulsa **Emparejar terminal**. Introduce el código y un nombre para la terminal y pulsa **Activar terminal**.
4. Cuando aparezca «Terminal emparejada y lista para iniciar sesión», elige `lucia` o `marcos`, introduce `DEMO_SEED_PIN` en **PIN / Contraseña** y pulsa **Ingresar a Caja**. Usa el mismo perfil de navegador y el mismo subdominio para conservar la credencial de la terminal.

**Ejemplo de separación:** Ana usa su `control_plane`, su `negocio_demo`, su `SESSION_SECRET` y su navegador. Luis clona el mismo código, pero crea otras bases y otro secreto en su equipo. Los tickets y sesiones de Ana no aparecen en la instalación de Luis.

## Crear `cafeteria` manualmente

Este recorrido es opcional. Úsalo solo si quieres un segundo negocio local de prueba. Si `cafeteria` ya tiene usuarios, productos o ventas, **no** repitas su seed.

1. Crea una base vacía `negocio_001` en tu PostgreSQL, por ejemplo `sudo -u postgres createdb --owner=pos_dev negocio_001`. Si todavía no existe `control_plane`, créala y ejecuta primero `node --env-file=.env.local database/migraciones-control.js`.
2. En `.env.local`, añade `cafeteria` al mapa sin borrar `demo`. Ejemplo de **estructura**; reemplaza `<CLAVE_POSTGRES>` por tu valor y conserva cualquier otra entrada que ya exista:

   ```dotenv
   TENANT_DATABASE_URLS_JSON={"demo":"postgresql://pos_dev:<CLAVE_POSTGRES>@localhost:5432/negocio_demo","cafeteria":"postgresql://pos_dev:<CLAVE_POSTGRES>@localhost:5432/negocio_001"}
   CAFETERIA_SEED_PASSWORD=<CONTRASENA_PROPIA_CON_LETRAS_Y_NUMEROS>
   CAFETERIA_SEED_PIN=<PIN_PROPIO_DE_4_O_MAS_DIGITOS>
   ```

   Conserva `SMTP_ENCRYPTION_KEY` si ya la configuraste. Si es tu primer seed, genérala como se indica en el paso 3 de la instalación.

3. Registra el negocio en la base de control con `psql -h localhost -U pos_dev -d control_plane`. PostgreSQL pedirá la contraseña si tu instalación lo requiere. Dentro de `psql`, ejecuta:

   ```sql
   INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
   VALUES (gen_random_uuid(), 'Cafetería local', 'cafeteria', 'negocio_001')
   ON CONFLICT (slug) DO NOTHING;
   ```

   Escribe `\q` para salir. Comprueba que el registro `cafeteria` realmente apunte a `negocio_001` si ya existía; `ON CONFLICT` no cambia un registro previo.
4. Aplica las migraciones y, **solo si la base sigue vacía y sin configurar**, carga el fixture:

   ```bash
   node --env-file=.env.local database/provisionar-tenant.js cafeteria
   npm run seed
   ```

   El aprovisionamiento manual muestra la contraseña `developer` generada una sola vez; guárdala en tu gestor. `npm run seed` crea usuarios de prueba usando `CAFETERIA_SEED_PASSWORD` y `CAFETERIA_SEED_PIN`. Si ves «La semilla requiere un tenant piloto vacío y sin configurar», no borres la base ni fuerces el seed: ya hay datos o configuración.

## Actualizar tus bases locales cuando llegue una migración

`git pull` trae código nuevo, pero no ejecuta SQL en tus bases. Por ejemplo: el repositorio incorpora la migración 13, mientras `demo` y `cafeteria` están en la 12. Debes ejecutar el aprovisionamiento una vez para **cada** negocio local existente. Una instalación nueva aplica todas las versiones durante `demo:seed`; esta sección es para instalaciones que ya tienen datos.

1. Detén `npm run dev`. Guarda o confirma tus cambios de código locales y ejecuta `git pull origin main`. Si cambió `package-lock.json`, ejecuta `npm ci`. Lee la documentación de la migración antes de aplicarla: algunas versiones requieren pasos operativos adicionales.
2. Respalda cada negocio que quieras conservar. `pg_dump` debe estar instalado. Por ejemplo:

   ```bash
   npm run backup -- demo
   npm run backup -- cafeteria
   ```

   Ejecuta la segunda línea solo si tienes `cafeteria`. Comprueba que se generó un archivo nuevo por negocio en `backups/`; esa carpeta no se sube a Git. Si el respaldo falla, detente antes de migrar.
3. Actualiza el registro central una vez y cada base operativa por separado:

   ```bash
   node --env-file=.env.local database/migraciones-control.js
   node --env-file=.env.local database/provisionar-tenant.js demo
   node --env-file=.env.local database/provisionar-tenant.js cafeteria
   ```

   Omite la última línea si no tienes `cafeteria`. Para otro negocio sustituye el nombre final por su `slug`. `provisionar-tenant.js` aplica solo versiones pendientes en `schema_migrations` y actualiza `control_tenants.schema_version`. Repetir el comando sin versiones nuevas no vuelve a cargar datos y no cambia la contraseña `developer` existente, salvo que se pida explícitamente `--rotar-developer`.
4. Verifica las versiones y vuelve a iniciar la web. La consulta de control muestra la versión de cada negocio; la consulta operativa muestra la última migración realmente aplicada:

   ```bash
   psql -h localhost -U pos_dev -d control_plane -c "SELECT slug, database_name, schema_version FROM control_tenants ORDER BY slug;"
   psql -h localhost -U pos_dev -d negocio_demo -c "SELECT MAX(version) AS version_aplicada FROM schema_migrations;"
   ```

   Para `cafeteria`, cambia `negocio_demo` por `negocio_001`. Las dos versiones del mismo negocio deben coincidir. Después ejecuta `npm run dev` y abre sus subdominios. **No ejecutes `npm run seed` ni `npm run demo:seed` para actualizar una base que ya tiene datos.** Si la migración falla, conserva el respaldo y comparte solo el error sin secretos; no borres ni recrees la base por intuición.

   Ejemplo: si `control_tenants.schema_version` de `demo` muestra `13`, `MAX(version)` en `negocio_demo` también debe mostrar `13`. Si tienes `cafeteria`, revisa su fila y su base por separado. Esto confirma la versión registrada; después comprueba los flujos de la aplicación afectados por la migración.

## Problemas frecuentes

| Mensaje o síntoma | Causa habitual | Qué hacer |
| --- | --- | --- |
| «La semilla requiere un tenant piloto vacío y sin configurar» | Ya hay configuración, usuarios, catálogo o movimientos. | Conserva la base. Usa otro demo vacío o sigue el flujo de migración si querías actualizarla. |
| «permission denied to create database» | El usuario de `CONTROL_DATABASE_URL` no tiene `CREATEDB`. | Dale ese permiso en tu PostgreSQL local o usa un usuario local que lo tenga. |
| «password authentication failed» | Usuario o contraseña PostgreSQL distintos de los de `.env.local`. | Corrige `CONTROL_DATABASE_URL`; no compartas la contraseña para pedir ayuda. |
| «relation control_tenants does not exist» | Falta la migración del registro central. | Ejecuta `node --env-file=.env.local database/migraciones-control.js` antes de `demo:seed`. |
| El seed indica que falta `SMTP_ENCRYPTION_KEY` o que tiene una longitud inválida | Falta la clave que cifra la contraseña SMTP del fixture. | En una instalación nueva, genera una clave de 32 bytes con `openssl rand -hex 32` y ponla en `.env.local`. Si ya tienes datos SMTP cifrados, conserva la clave con que se guardaron. |
| El seed cargó los datos, pero falló al guardar el mapa | `.env.local` puede carecer de permisos de escritura. | Corrige el acceso al archivo y ejecuta `npm run demo:seed -- --configure-only` para guardar el resolver de `demo`. |
| «No hay resolver de conexión configurado» | Falta el negocio en `TENANT_DATABASE_URLS_JSON` o el servidor no releyó `.env.local`. | Comprueba el mapa y reinicia el servidor. |
| «Aprovisiona el tenant ... antes de sembrar» | La versión de control no coincide con la base operativa. | Ejecuta `node --env-file=.env.local database/provisionar-tenant.js <slug>` y revisa el resultado. |

## Pruebas PostgreSQL en un entorno separado

`POSTGRES_TEST_URL` debe apuntar a la base de mantenimiento `postgres` en un clúster exclusivo para pruebas. El fixture rechaza cualquier otro nombre de base. El rol necesita permiso `CREATEDB` para que el fixture cree y retire sus bases temporales. La estructura de la URL es `postgresql://<USUARIO_PRUEBAS>@localhost:<PUERTO_PRUEBAS>/postgres`. Usa la autenticación de tu servidor de pruebas.

Con esa variable exportada en la terminal, puedes ejecutar solo las pruebas de sembrado.

```bash
node --test tests/integration/postgres-seed-demo.test.js
```

El archivo usa credenciales sintéticas y un `.env.local` temporal. Para preparar un clúster aislado en WSL, sigue el [procedimiento de pruebas con PostgreSQL temporal](PRUEBAS.md#pruebas-de-sesión-en-wsl) y sustituye los archivos de prueba del bloque por `tests/integration/postgres-seed-demo.test.js`.

## Probar Factura.bo con tu propia cuenta

El primer arranque **no necesita Factura.bo**. La integración autentica cada petición al proveedor con `X-API-KEY`, tomada del entorno del servidor; no utiliza la sesión de navegador del propietario del repo. Si necesitas probarla, obtén tu propio acceso y clave de sandbox y guárdala solo en `.env.local` o en tu gestor de secretos local.

- Para `cafeteria` local, `FACTURABO_SANDBOX_API_KEY` junto con `FACTURABO_MOCK_LOCAL_ENABLED=1` habilita la vía de prueba solo con `TENANT_HOST_SUFFIX=localhost` y PostgreSQL de control local. Una respuesta `mock` queda `simulada`: **no es una factura fiscal**.
- Para `demo` u otro negocio, consulta su UUID en **tu** `control_plane` con `psql -h localhost -U pos_dev -d control_plane -c "SELECT tenant_id, slug FROM control_tenants;"`. Configura `FACTURABO_TENANTS_JSON` en `.env.local` como JSON indexado por ese UUID, con `apiKey` propia y `entorno` `sandbox`. La forma del valor es `{"<UUID_DE_TU_NEGOCIO>":{"apiKey":"<TU_CLAVE_SANDBOX>","entorno":"sandbox","pilotoValidado":false}}`: sustituye ambos marcadores, sin copiar claves de otra persona. Si tu cuenta de sandbox es `mock`, `FACTURABO_MOCK_LOCAL_ENABLED=1` permite la simulación solo en el entorno local admitido. El NIT devuelto por `/v1/cuenta` debe coincidir con el configurado en ese negocio. Consulta [Contabilidad D v12](CONTABILIDAD_D_V12.md#activación) antes de intentar emisión.
- Si no tienes una cuenta y datos fiscales de prueba válidos, deja deshabilitada la emisión y prueba el POS con recibos internos. La validación de producción requiere los pasos pendientes de [Contabilidad D v12](CONTABILIDAD_D_V12.md).

Nunca publiques claves, sesiones, cookies, respaldos, URLs con contraseña, respuestas con datos de clientes ni `.env.local`. Si una credencial llega a un commit, revócala o rótala: eliminarla del archivo actual no la borra del historial Git.

## Enviar cambios al proyecto

Abre una rama o un fork y prepara un PR hacia `main` con la
[definición de hecho](../WORKFLOW_RULES.md) y la
[plantilla del proyecto](../.github/pull_request_template.md). Antes de
publicar, revisa `git status --short` y `git diff --cached --name-only` para
confirmar que los cambios excluyen datos locales y credenciales.
