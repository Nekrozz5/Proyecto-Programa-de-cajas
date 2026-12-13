# Colaboración sin compartir cuentas ni sesiones

## Preparar un entorno propio

1. Clona el repositorio en tu propio equipo y crea una rama para cada cambio. Usa tu propia cuenta de GitHub; solicita al propietario acceso de colaborador si el repositorio es privado.
2. Crea bases PostgreSQL **locales y vacías** para el registro de control y el negocio de prueba. No reutilices URLs, respaldos ni bases de otro colaborador o de producción.
3. Ejecuta `npm ci`, copia `.env.example` a `.env.local` y completa `CONTROL_DATABASE_URL` y `TENANT_DATABASE_URLS_JSON` con tus URLs locales. Genera tu propio `SESSION_SECRET` con `openssl rand -hex 32`. `.env.local` está ignorado por Git.
4. Sigue el [inicio rápido](../README.md#inicio-rápido-para-desarrollo-local) para crear el esquema y aprovisionar el negocio. La contraseña `developer` se genera al aprovisionar y se muestra una sola vez: guárdala en tu gestor de contraseñas. No configures `DEVELOPER_PASSWORD` compartida.
5. Inicia sesión en la aplicación con **tu usuario local**. Las cookies y sesiones pertenecen a tu navegador y a tu base local; no compartas perfiles de navegador, capturas con tokens, archivos de estado de Playwright ni el `SESSION_SECRET`.

## Probar Factura.bo

Cada persona debe obtener acceso propio al proveedor y crear su **propia clave de API para sandbox**. La integración autentica cada petición con `X-API-KEY`; no usa la sesión de navegador del propietario del repositorio. Guarda la clave solo en tu `.env.local` o en tu gestor de secretos local. No la pongas en GitHub Secrets para una prueba personal, en tickets, comentarios, capturas o logs.

- Para el negocio local de ejemplo `cafeteria`, puedes definir `FACTURABO_SANDBOX_API_KEY` y `FACTURABO_MOCK_LOCAL_ENABLED=1` en tu `.env.local`. Esta vía solo se admite con `TENANT_HOST_SUFFIX=localhost` y PostgreSQL de control local. El proveedor puede responder con una cuenta `mock`; el resultado `simulada` **no es una factura fiscal**.
- Para otro negocio, consulta su UUID en **tu** base de control: `SELECT tenant_id, slug FROM control_tenants;`. Configura `FACTURABO_TENANTS_JSON` en tu `.env.local` como un JSON indexado por ese UUID, con `apiKey` propia y `entorno` `sandbox`. La estructura sin credenciales está en [Contabilidad D v12](CONTABILIDAD_D_V12.md#estado-y-activación). No copies la clave ni el UUID de otra persona.
- Configura el NIT y los datos fiscales que correspondan a **tu cuenta de prueba**. La aplicación comprueba que el NIT devuelto por `/v1/cuenta` coincida con el del negocio. Si no cuentas con credencial propia o con datos válidos, deja deshabilitada la emisión fiscal y prueba el resto del POS con recibos internos.

La habilitación de producción requiere validación fiscal adicional documentada en [Contabilidad D v12](CONTABILIDAD_D_V12.md). Una prueba local con `mock` no la sustituye.

## Cambios y pull requests

Abre una rama, realiza cambios acotados y crea un pull request hacia `main`. Describe qué cambiaste, cómo lo verificaste y cualquier migración aplicable a **todos los negocios**. Los escaneos de seguridad del repositorio revisan los cambios; resuelve sus hallazgos antes de integrar.

Antes de publicar, revisa `git status --short` y `git diff --cached --name-only`. No agregues `.env.local`, respaldos, bases, exportaciones, claves, cookies ni reportes con datos reales. Si una credencial o sesión llega a un commit, revócala y reemplázala de inmediato: borrarla del archivo o añadirla a `.gitignore` no elimina su copia del historial.
