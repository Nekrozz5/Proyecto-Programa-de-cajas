// Hook de arranque de Next.js: register() se ejecuta una vez al iniciar el servidor
// (`next start` / `next dev`), no por cada petición.
// Valida los secretos de producción para fallar al arrancar con un error claro,
// sin afectar a `next build` (que también corre con NODE_ENV=production).
export async function register() {
    if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
        const modulo = await import('./server/lib/secretos.js');
        // Interop CommonJS: las funciones pueden llegar como export nombrado o dentro de default
        const validarOAbortarArranque = modulo.validarOAbortarArranque
            || (modulo.default && modulo.default.validarOAbortarArranque);
        if (typeof validarOAbortarArranque === 'function') {
            validarOAbortarArranque();
        }

        const secretosCloud = await import('./server/tenancy/aws-secrets-manager.js');
        const configurarResolver = secretosCloud.configurarResolverSecretsManagerDesdeEntorno
            || (secretosCloud.default && secretosCloud.default.configurarResolverSecretsManagerDesdeEntorno);
        if (typeof configurarResolver === 'function') {
            configurarResolver();
        }

        const correos = await import('./server/lib/procesador-correos-cierre.js');
        const iniciarProcesador = correos.iniciarProcesadorCorreosCierre
            || correos.default.iniciarProcesadorCorreosCierre;
        iniciarProcesador();

        const anomalias = await import('./server/lib/procesador-anomalias.js');
        const iniciarAnomalias = anomalias.iniciarProcesadorAnomalias
            || anomalias.default.iniciarProcesadorAnomalias;
        iniciarAnomalias();

        const diario = await import('./server/lib/procesador-reporte-diario.js');
        const iniciarDiario = diario.iniciarProcesadorReporteDiario
            || diario.default.iniciarProcesadorReporteDiario;
        iniciarDiario();
    }
}
