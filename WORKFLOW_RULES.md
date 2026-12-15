# Definición de hecho de un PR

Antes de integrar, contrasta la [descripción del PR](.github/pull_request_template.md)
con el último diff. El PR está listo cuando cumple estos criterios.

1. **Cobertura.** Identifica por archivo y caso las pruebas añadidas, modificadas o retiradas. Para cambios de comportamiento, identifica los IDs afectados de la [matriz de cobertura](docs/calidad/MATRIZ_COBERTURA.md) y enlaza la evidencia por ID. Actualiza la matriz si cambia la regla, su cobertura o su brecha. Si las pruebas siguen iguales, explica el motivo y cita el caso existente cuando corresponda. Un cambio exclusivamente cosmético puede marcar las reglas como «No aplica» y prescindir de actualizar la matriz.
2. **Evidencia.** Si cambió el esquema, indica el alcance común a todos los negocios y la verificación en bases operativas aisladas. Para cada [verificación aplicable](docs/PRUEBAS.md), enlaza el check del último commit o registra el resultado observado junto con el comando o los pasos manuales. Marca lo pendiente como «sin ejecutar». Un fallo sin resolver o un check obligatorio pendiente bloquea la integración.
3. **Imports.** Comprueba los [límites de imports](CODING_STANDARDS.md) e identifica los cruces entre capas que cambian en el PR.
4. **Excepciones.** Solo se puede aplazar una verificación no obligatoria si el revisor acepta la excepción en el PR. Documenta motivo, riesgo, control alternativo, responsable y plazo. Si el riesgo ya figura en la [deuda técnica](docs/DEUDA_TECNICA.md), enlaza la entrada.

## PR de ejemplo

Ejemplo ficticio con resultados ilustrativos.

- **Cambio.** Corrijo el reparto de un centavo de descuento entre tres líneas de venta.
- **Regla y prueba.** VENTA-005. Añadí «descuento de un centavo» en `tests/unit/costos-prorrateo.test.js`. Comprueba que el neto de tres líneas de 1 Bs sume 2,99 Bs.
- **Evidencia.** `node --test tests/unit/costos-prorrateo.test.js` pasó en el último commit. El caso nuevo dio 2,99 Bs. La revisión manual del Excel quedó sin ejecutar.
- **Imports.** Sin cruces nuevos entre capas.
- **Excepción.** El revisor aceptó aplazar la apertura del Excel porque el equipo de prueba carece de visor. Podría pasar inadvertido un error de formato. Comprobé el importe en el XML del libro. Ana revisará la hoja en LibreOffice antes de publicar la versión.
