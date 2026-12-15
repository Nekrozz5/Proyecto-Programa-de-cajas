const fs = require('node:fs');
const path = require('node:path');
const { remark } = require('remark');
const { default: gfm } = require('remark-gfm');
const { default: GithubSlugger } = require('github-slugger');

const markdown = remark().use(gfm);
const directoriosPrivados = new Set([
    'node_modules', '.next', '.git', 'backups', 'data', 'secrets', 'coverage',
    'out', 'build', 'dist', 'cdk.out', 'test-results', 'playwright-report', 'tmp',
    '.auth', '.sessions', '.aws', '.codex', '.claude'
]);
const matriz = 'docs/calidad/MATRIZ_COBERTURA.md';

function protegido(ruta) {
    return ruta.split('/').some((parte) => directoriosPrivados.has(parte) ||
        /^\.env(?!\.(?:production\.)?example$)/.test(parte) ||
        /(?:\.(?:bak|backup|dump|sql|key|pem|p12|pfx|sqlite3?|db)|storage-state.*\.json|\.(?:session|cookies\.local)\.json|~)$/i.test(parte));
}

function* documentos(carpeta, recursivo) {
    if (!fs.existsSync(carpeta) || !fs.lstatSync(carpeta).isDirectory()) return;
    for (const entrada of fs.readdirSync(carpeta, { withFileTypes: true })) {
        const ruta = path.posix.join(carpeta, entrada.name);
        if (protegido(ruta)) continue;
        if (entrada.isFile() && /\.md$/i.test(ruta)) yield ruta;
        if (recursivo && entrada.isDirectory()) yield* documentos(ruta, true);
    }
}

function* nodos(nodo) {
    yield nodo;
    for (const hijo of nodo.children ?? []) yield* nodos(hijo);
}

function textoEncabezado(nodo) {
    if (nodo.type === 'text' || nodo.type === 'inlineCode') return nodo.value;
    if (nodo.type === 'image' || nodo.type === 'imageReference') return nodo.alt ?? '';
    return (nodo.children ?? []).map(textoEncabezado).join('');
}

function cargarMarkdown(ruta) {
    const raiz = markdown.parse(fs.readFileSync(ruta, 'utf8'));
    const encabezados = new Set();
    const definiciones = new Map();
    const slugger = new GithubSlugger();
    for (const nodo of nodos(raiz)) {
        if (nodo.type === 'heading') encabezados.add(slugger.slug(textoEncabezado(nodo)));
        if (nodo.type === 'html') {
            for (const ancla of nodo.value.matchAll(/^\s*<a\s+(?:id|name)=["']([^"']+)["']\s*>\s*(?:<\/a>)?\s*$/gm)) {
                encabezados.add(ancla[1]);
            }
        }
        if (nodo.type === 'definition' && !definiciones.has(nodo.identifier)) {
            definiciones.set(nodo.identifier, nodo.url);
        }
    }
    return { raiz, encabezados, definiciones };
}

function inspeccionarDestino(origen, url, desdeRaiz, obtenerMarkdown) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return;
    const [rutaConConsulta, fragmento = ''] = url.split(/#(.*)/s);
    let destino;
    let ancla;
    try {
        const ruta = decodeURIComponent(rutaConConsulta.split('?')[0]);
        ancla = decodeURIComponent(fragmento);
        destino = ruta
            ? path.posix.normalize(ruta.startsWith('/') || desdeRaiz
                ? ruta.replace(/^\/+/, '') : path.posix.join(path.posix.dirname(origen), ruta))
            : origen;
    } catch {
        return 'codificación inválida';
    }

    if (destino === '..' || destino.startsWith('../') || protegido(destino)) {
        return 'destino fuera de los archivos locales verificables';
    }
    if (!fs.existsSync(destino)) return `destino inexistente (ruta resuelta: ${destino})`;
    const real = fs.realpathSync(destino);
    const relativo = path.relative(process.cwd(), real);
    if (relativo === '..' || relativo.startsWith(`..${path.sep}`) || protegido(relativo)) {
        return 'destino fuera de los archivos locales verificables';
    }

    const archivo = fs.statSync(real).isFile();
    if (desdeRaiz && !archivo) return 'se esperaba un archivo de prueba';
    if (!ancla) return;
    const rango = /^L(\d+)(?:-L?(\d+))?$/.exec(ancla);
    if (rango && archivo && !/\.(?:csv|xlsx|pdf|zip|gz|png|jpe?g|webp)$/i.test(destino)) {
        const contenido = fs.readFileSync(real, 'utf8');
        const lineas = contenido ? contenido.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
        const inicio = Number(rango[1]);
        const fin = Number(rango[2] ?? rango[1]);
        if (inicio < 1 || fin < inicio || fin > lineas) {
            return `rango inválido en ${destino} (líneas disponibles: 1–${lineas})`;
        }
        return;
    }
    if (/\.md$/i.test(destino) && archivo) {
        if (!obtenerMarkdown(destino).encabezados.has(ancla)) {
            return `encabezado inexistente en ${destino}`;
        }
        return;
    }
    return `fragmento sin una referencia local verificable en ${destino}`;
}

function* comandosShell(codigo) {
    const tokens = /\\\r?\n|[\n;|&]+|(?:\\[^\r\n]|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'|[^\s"'\\;|&])+/g;
    let comando = [];
    let token;
    while ((token = tokens.exec(codigo))) {
        const palabra = token[0];
        if (palabra.startsWith('#')) {
            const fin = codigo.indexOf('\n', token.index);
            if (fin < 0) break;
            tokens.lastIndex = fin;
            continue;
        }
        if (palabra === '\\\n' || palabra === '\\\r\n') continue;
        if (/^[\n;|&]/.test(palabra)) {
            if (comando.length) yield comando;
            comando = [];
        } else {
            comando.push(token);
        }
    }
    if (comando.length) yield comando;
}

function validarDocumento(archivo, obtenerMarkdown, scripts, registrar) {
    const { raiz, definiciones } = obtenerMarkdown(archivo);
    const npm = /\bnpm[ \t]+(?:run(?:-script)?[ \t]+['"]?([\w:-]+(?:\.[\w:-]+)*)|(test|start|stop|restart)\b)/g;
    const rutaPrueba = /(?:^|[\s(])((?:\.\.?\/)*tests\/[\p{L}\p{N}_%./-]+\.[cm]?[jt]sx?(?:#L\d+(?:-L?\d+)?)?)(?=$|[\s),;])/gu;
    const shell = new Set(['bash', 'sh', 'shell', 'zsh', 'console', 'shell-session']);

    function comprobarScript(script, linea) {
        if (!Object.hasOwn(scripts, script)) {
            registrar(archivo, linea, 'script npm inexistente', `package.json#scripts.${script}`);
        }
    }

    function comprobarTexto(nodo, valor, comandos) {
        const linea = (indice) => nodo.position.start.line + valor.slice(0, indice).split('\n').length - 1;
        if (comandos) {
            for (const coincidencia of valor.matchAll(npm)) {
                comprobarScript(coincidencia[1] ?? coincidencia[2], linea(coincidencia.index));
            }
        }
        if (archivo === matriz && nodo.type !== 'code') {
            for (const coincidencia of valor.matchAll(rutaPrueba)) {
                const ruta = coincidencia[1];
                comprobarEnlace(ruta, linea(coincidencia.index), ruta.startsWith('tests/'));
            }
        }
    }

    function comprobarEnlace(url, linea, desdeRaiz = false) {
        const problema = inspeccionarDestino(archivo, url, desdeRaiz, obtenerMarkdown);
        if (problema) registrar(archivo, linea, problema, url);
    }

    function recorrer(padre, historico) {
        const secciones = [];
        let marca;
        for (const nodo of padre.children ?? []) {
            if (nodo.type === 'heading') {
                while (secciones.at(-1)?.profundidad >= nodo.depth) secciones.pop();
                const titulo = textoEncabezado(nodo);
                if (/^(?:hist[oó]ric[oa]s?|futur[oa]s?|ejemplos? (?:ilustrativ[oa]s?|fictici[oa]s?))(?:\s|:|$)/i.test(titulo)) {
                    secciones.push({ profundidad: nodo.depth, ejemplo: /^ejemplo/i.test(titulo) });
                }
            }

            const comentario = nodo.type === 'html' &&
                /^<!--\s*docs-check: (historical|future|example)\s*-->$/.exec(nodo.value.trim());
            if (comentario) {
                marca = comentario[1];
                continue;
            }
            const ejemplo = marca === 'example' || secciones.some((seccion) => seccion.ejemplo);
            const omitirComandos = historico || Boolean(marca) || secciones.length > 0;
            marca = undefined;
            if (ejemplo) continue;

            const url = ['link', 'image'].includes(nodo.type) ? nodo.url : definiciones.get(nodo.identifier);
            if (url !== undefined && nodo.type !== 'definition') {
                comprobarEnlace(url, nodo.position.start.line);
                continue;
            }
            if (nodo.type === 'text' || nodo.type === 'inlineCode') {
                comprobarTexto(nodo, nodo.value, !omitirComandos);
            }
            if (nodo.type === 'code' && shell.has(nodo.lang) && !omitirComandos) {
                const consola = ['console', 'shell-session'].includes(nodo.lang);
                const codigo = consola
                    ? nodo.value.split('\n').map((linea) => /^\s*\$\s/.test(linea) ? linea : '').join('\n')
                    : nodo.value;
                for (const tokens of comandosShell(codigo)) {
                    const inicio = tokens.findIndex(([token]) => !/^(?:\$|[\w]+=[\s\S]*|if|then|do|elif|while|until)$/.test(token));
                    const [ejecutable, accion, nombre] = tokens.slice(inicio < 0 ? tokens.length : inicio);
                    if (ejecutable?.[0] !== 'npm' || !accion) continue;
                    const subcomando = accion[0];
                    const script = ['run', 'run-script'].includes(subcomando)
                        ? nombre?.[0].replace(/^(['"])(.*)\1$/, '$2')
                        : /^(?:test|start|stop|restart)$/.test(subcomando) ? subcomando : null;
                    if (script && /^[\w:.-]+$/.test(script) && !script.startsWith('-')) {
                        comprobarScript(script, nodo.position.start.line + codigo.slice(0, ejecutable.index).split('\n').length);
                    }
                }
            }
            recorrer(nodo, omitirComandos);
        }
    }

    recorrer(raiz, archivo.startsWith('docs/archive/'));
}

function main() {
    const { scripts = {} } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const archivos = [...documentos('.', false), ...documentos('docs', true)];
    const plantilla = '.github/pull_request_template.md';
    if (fs.existsSync(plantilla) && fs.lstatSync(plantilla).isFile()) archivos.push(plantilla);
    const cache = new Map();
    const obtenerMarkdown = (archivo) => {
        if (!cache.has(archivo)) cache.set(archivo, cargarMarkdown(archivo));
        return cache.get(archivo);
    };
    let errores = 0;
    for (const archivo of archivos.sort()) {
        validarDocumento(archivo, obtenerMarkdown, scripts, (origen, linea, problema, destino) => {
            console.error(`${origen}:${linea}: ${problema} → ${destino}`);
            errores++;
        });
    }
    console.log(`Documentación: ${archivos.length} archivos, ${errores} errores.`);
    process.exitCode = errores ? 1 : 0;
}

if (require.main === module) main();
