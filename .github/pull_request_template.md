<!-- Consulta los criterios de integración y el ejemplo en WORKFLOW_RULES.md. -->

## Cambio

<!-- Describe el cambio y el negocio o flujo afectado. -->

**Imports entre capas** <!-- Origen → destino según CODING_STANDARDS.md, o «sin cambios». -->

## Verificación

**Reglas afectadas** <!-- Indica los IDs de docs/calidad/MATRIZ_COBERTURA.md y la evidencia de cada uno. Actualiza la matriz si cambian las reglas, sus pruebas de cobertura o sus brechas. Para un cambio exclusivamente cosmético indica «No aplica». -->

**Pruebas cambiadas** <!-- Archivos y casos añadidos, modificados o retirados. Indica el motivo si las pruebas siguen iguales. -->

**Evidencia** <!-- Enlace al check del último commit o comando/pasos y resultado. Marca «sin ejecutar» donde corresponda. -->

<!-- Si cambió el esquema, indica la verificación en bases aisladas y el alcance para todos los negocios. -->

**Excepción** <!-- «Ninguna» o detalle según WORKFLOW_RULES.md. -->

## Datos sensibles

- [ ] Revisé los archivos incluidos: no hay credenciales, sesiones, cookies, bases, respaldos ni datos reales de clientes.
- [ ] Si ejecuté pruebas conectadas a Factura.bo, usé una cuenta y clave propias. Excluí claves y respuestas con datos sensibles.
