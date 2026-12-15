const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { isBuiltin } = require('node:module');
const path = require('node:path').posix;
const { parse } = require('@babel/parser');
const { default: traverse } = require('@babel/traverse');

const extensiones = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];
const directoriosExcluidos = new Set([
    'node_modules', '.next', 'backups', 'data', 'secrets', 'coverage', 'out', 'build', 'dist',
    'cdk.out', 'test-results', 'playwright-report', '.auth', '.sessions', '.aws', '.codex'
]);
const modulosPurosNode = new Set(['assert', 'assert/strict', 'buffer', 'path', 'path/posix',
    'path/win32', 'querystring', 'string_decoder', 'url', 'util', 'util/types']);

const git = (...args) => execFileSync('git', args, {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
});

function archivosGit(base) {
    if (base) {
        return git('ls-tree', '-r', '-z', '--full-tree', base).split('\0')
            .filter((entrada) => /^100(?:644|755) blob /.test(entrada))
            .map((entrada) => entrada.slice(entrada.indexOf('\t') + 1));
    }
    return git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')
        .filter((archivo) => archivo && fs.lstatSync(archivo, { throwIfNoEntry: false })?.isFile());
}

function resolver(origen, pedido, archivos, opciones) {
    if (isBuiltin(pedido)) return { destino: pedido, local: false };
    const ruta = pedido.replace(/[?#].*$/, '');
    let candidatos = [];
    if (/^\.\.?\//.test(ruta)) {
        candidatos = [path.join(path.dirname(origen), ruta)];
    } else {
        const aliases = Object.keys(opciones.paths ?? {});
        const exacto = aliases.find((alias) => alias === ruta && !alias.includes('*'));
        const comodin = aliases.filter((alias) => alias.includes('*')).map((alias) => {
            const [prefijo, sufijo] = alias.split('*');
            return { alias, prefijo, sufijo };
        }).filter(({ prefijo, sufijo }) => ruta.length >= prefijo.length + sufijo.length &&
            ruta.startsWith(prefijo) && ruta.endsWith(sufijo))
            .sort((a, b) => b.prefijo.length - a.prefijo.length)[0];
        if (exacto || comodin) {
            const reemplazo = exacto ? '' : ruta.slice(comodin.prefijo.length, ruta.length - comodin.sufijo.length);
            candidatos = opciones.paths[exacto ?? comodin.alias].map((valor) =>
                path.join(opciones.baseUrl ?? '.', valor.replace('*', reemplazo)));
        } else if (opciones.baseUrl) {
            candidatos = [path.join(opciones.baseUrl, ruta)];
        }
        if (!exacto && !comodin && !candidatos.some((valor) => existeModulo(valor, archivos))) {
            return { destino: pedido, local: false };
        }
    }
    for (const candidato of candidatos) {
        const encontrado = existeModulo(candidato, archivos);
        if (encontrado) return { destino: encontrado, local: true };
    }
    return { destino: candidatos[0] ?? pedido, local: true };
}

function existeModulo(ruta, archivos) {
    return [ruta, ...extensiones.map((ext) => ruta + ext), ruta + '.json',
        ...extensiones.map((ext) => path.join(ruta, 'index' + ext)), path.join(ruta, 'index.json')]
        .find((archivo) => archivos.has(archivo));
}

function analizarModulo(archivo, codigo, archivos, opciones, revision) {
    const extension = path.extname(archivo);
    const plugins = extension.startsWith('.ts') || /\.[mc]ts$/.test(extension)
        ? (extension === '.tsx' ? ['typescript', 'jsx'] : ['typescript'])
        : ['jsx'];
    let ast;
    try {
        ast = parse(codigo, { sourceType: 'unambiguous', createImportExpressions: true, plugins });
    } catch (error) {
        throw new Error(`${archivo}:${error.loc?.line ?? 1}: error de análisis en ${revision}: ${error.message}`);
    }
    const directivas = new Set(ast.program.directives.map((directiva) => directiva.value.value));
    const dependencias = new Map();

    function guardar(nodo, fuente) {
        let pedido;
        if (fuente?.type === 'StringLiteral') pedido = fuente.value;
        if (fuente?.type === 'TemplateLiteral' && fuente.expressions.length === 0) {
            pedido = fuente.quasis[0].value.cooked;
        }
        if (!pedido) return;
        const { destino, local } = resolver(archivo, pedido, archivos, opciones);
        const clave = JSON.stringify([archivo, destino, local]);
        if (!dependencias.has(clave)) {
            dependencias.set(clave, { clave, archivo, destino, local, linea: nodo.loc.start.line });
        }
    }

    traverse(ast, {
        'ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration'({ node }) {
            if (node.importKind !== 'type' && node.exportKind !== 'type') guardar(node, node.source);
        },
        ImportExpression({ node }) {
            guardar(node, node.source);
        },
        CallExpression({ node, scope }) {
            const { callee } = node;
            const requireGlobal = callee.type === 'Identifier' && callee.name === 'require' &&
                !scope.getBinding('require');
            const moduleRequire = callee.type === 'MemberExpression' && !callee.computed &&
                callee.object.type === 'Identifier' && callee.object.name === 'module' &&
                callee.property.name === 'require' && !scope.getBinding('module');
            if (requireGlobal || moduleRequire) guardar(node, node.arguments[0]);
        }
    });

    return { directivas, dependencias };
}

function leerGrafo(base) {
    const archivos = new Set(archivosGit(base).filter((archivo) =>
        archivo && !archivo.split('/').some((parte) => directoriosExcluidos.has(parte) || /^\.env/.test(parte))));
    const leer = (archivo) => base ? git('show', `${base}:${archivo}`) : fs.readFileSync(archivo, 'utf8');
    // Ambos árboles resuelven dependencias con su propia configuración y sus propios archivos.
    const opciones = archivos.has('jsconfig.json')
        ? JSON.parse(leer('jsconfig.json')).compilerOptions ?? {} : {};
    const grafo = new Map();
    for (const archivo of [...archivos].sort()) {
        if (!extensiones.includes(path.extname(archivo)) || archivo.endsWith('.d.ts')) continue;
        grafo.set(archivo, analizarModulo(archivo, leer(archivo), archivos, opciones, base ?? 'árbol de trabajo'));
    }
    return grafo;
}

const accesoPostgres = ({ destino, local }) => local
    ? destino.startsWith('database/') : /^pg(?:\/|$)/.test(destino);

function reglaDirecta(arista, modulo) {
    const { archivo, destino, local } = arista;
    const entradaServidor = archivo.startsWith('server/actions/') || archivo.startsWith('app/api/') ||
        ((archivo.startsWith('app/') || archivo.startsWith('components/')) && !modulo.directivas.has('use client'));
    if (entradaServidor && accesoPostgres(arista)) {
        return 'entrada de servidor: usa server/queries.js o server/repositories/';
    }
    if (archivo.startsWith('server/repositories/') && local &&
        /^(?:app\/|components\/|server\/actions\/|server\/queries(?:\.js)?$)/.test(destino)) {
        return 'repositorio: depende del dominio y del acceso a datos';
    }
}

function accionPublica(grafo, destino) {
    return /^server\/actions\/[^/]+\.actions\.js$/.test(destino) &&
        grafo.get(destino)?.directivas.has('use server');
}

function limiteCliente(arista, grafo) {
    const { local, destino } = arista;
    if (accesoPostgres(arista) || (!local && destino === 'server-only') ||
        (local && (destino.startsWith('app/api/') ||
            (destino.startsWith('server/') && !accionPublica(grafo, destino))))) {
        return 'cliente: de server/ solo puede usar acciones públicas con use server';
    }
}

function limiteDominio({ local, destino }, grafo) {
    if (!local && !modulosPurosNode.has(destino.replace(/^node:/, ''))) {
        return 'dominio: usa módulos del dominio o utilidades de pureza verificable';
    }
    if (local && (/^(?:app|components|database)\//.test(destino) ||
        /^server\/(?!domain\/|lib\/)/.test(destino) ||
        /^server\/lib\/sesion(?:\.|$)/.test(destino) ||
        grafo.get(destino)?.directivas.has('use client') || grafo.get(destino)?.directivas.has('use server'))) {
        return 'dominio: usa módulos del dominio o utilidades sin dependencias de interfaz, sesión ni E/S';
    }
}

function infracciones(grafo, base = new Map()) {
    const hallazgos = new Map();
    function registrar(regla, camino, nuevo) {
        const arista = camino.at(-1);
        const clave = JSON.stringify([regla, camino[0].archivo, arista.clave]);
        if (!hallazgos.has(clave) || (nuevo && !hallazgos.get(clave).nuevo)) {
            hallazgos.set(clave, { regla, camino, nuevo });
        }
    }

    for (const [archivo, modulo] of grafo) {
        for (const arista of modulo.dependencias.values()) {
            const regla = reglaDirecta(arista, modulo);
            if (regla) registrar(regla, [arista], false);
        }
        const limite = modulo.directivas.has('use client') ? limiteCliente
            : archivo.startsWith('server/domain/') ? limiteDominio : null;
        if (!limite) continue;

        const pendientes = [{ origen: archivo, camino: [], nuevo: false }];
        const vistos = new Set();
        for (const { origen, camino, nuevo } of pendientes) {
            const estado = JSON.stringify([origen, nuevo]);
            if (vistos.has(estado)) continue;
            vistos.add(estado);
            for (const arista of grafo.get(origen)?.dependencias.values() ?? []) {
                const { clave, destino, local } = arista;
                const nuevaRuta = [...camino, arista];
                const ampliado = nuevo || !base.get(origen)?.dependencias.has(clave) ||
                    (limite === limiteCliente && local && accionPublica(base, origen));
                const regla = limite(arista, grafo);
                if (regla) {
                    registrar(regla, nuevaRuta, ampliado);
                } else if (local && !(limite === limiteCliente && accionPublica(grafo, destino)) &&
                    !nuevaRuta.some((paso) => paso.archivo === destino)) {
                    pendientes.push({ origen: destino, camino: nuevaRuta, nuevo: ampliado });
                }
            }
        }
    }
    return hallazgos;
}

function main() {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--base')) {
        throw new Error('Uso: npm run imports:check -- [--base <revisión>]');
    }
    const revision = args[1] ?? 'HEAD';
    const base = /^0{40}$/.test(revision) ? new Map() : leerGrafo(
        git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).trim()
    );
    const deuda = infracciones(base);
    const actuales = infracciones(leerGrafo(), base);
    let regresiones = 0;
    let previas = 0;
    for (const [clave, { regla, camino, nuevo }] of actuales) {
        const arista = camino.at(-1);
        const ruta = [camino[0].archivo, ...camino.map(({ destino }) => destino)].join(' → ');
        const previa = deuda.has(clave) && !nuevo;
        const mensaje = `${arista.archivo}:${arista.linea}: ${previa ? 'deuda previa' : 'regresión'}: ${regla}. ${ruta}`;
        if (previa) {
            console.log(mensaje);
            previas++;
        } else {
            console.error(mensaje);
            regresiones++;
        }
    }
    console.log(`Imports contra ${revision}: ${regresiones} regresiones, ${previas} cruces previos.`);
    process.exitCode = regresiones ? 1 : 0;
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
