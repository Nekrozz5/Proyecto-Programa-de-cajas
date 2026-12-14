# Límites de imports

Aplica estos límites a las dependencias que el PR añade o redirige entre las
[capas del sistema](docs/ARQUITECTURA.md#2-arquitectura-de-capas-y-estructura-de-carpetas).

| Origen | Límite |
| --- | --- |
| Cliente (`'use client'` y sus dependencias) | De `server/` solo puede importar acciones públicas de `server/actions/*.actions.js` con `'use server'` a nivel de archivo. Quedan fuera `app/api/`, `database/` y `pg`. |
| Componentes de servidor, `app/api/` y `server/actions/` | Para acceder a datos usa `server/queries.js` o `server/repositories/`. No importes `database/` ni `pg` directamente. |
| `server/domain/` | Solo puede depender de otros módulos del dominio y utilidades puras, sin acceso a red, archivos, sesión, base de datos ni dependencias de React o Next.js. |
| `server/repositories/` | Puede usar el dominio. No puede importar `app/`, `components/`, `server/actions/` ni la fachada `server/queries.js` que lo reexporta. |

En el diff, resuelve alias y rutas relativas hasta el archivo de destino.
Incluye `require()`, `import()` y reexportaciones. Para el cliente, sigue también
las dependencias indirectas hasta la acción pública, donde termina la revisión
del lado cliente. Por ejemplo, `useCarrito.js → lib/ayuda.js → server/queries.js`
viola el límite aunque el hook solo importe el archivo intermedio.
