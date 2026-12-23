import { desplazarDia, hoyBolivia } from './comparacion';

export function filtrosInicialesDiferencias() {
    const hasta = hoyBolivia();
    return { desde: desplazarDia(hasta, -29), hasta, operadorId: '', cajaFisicaId: '', tipo: 'todos', medio: 'todos' };
}

export function agruparCierresPorOperador({ porOperador, cierres }) {
    const grupos = new Map(porOperador.map(resumen => [resumen.operadorId, {
        operadorId: resumen.operadorId, nombre: resumen.operadorNombre, resumen, cierres: []
    }]));
    for (const cierre of cierres) {
        if (!grupos.has(cierre.operadorId)) {
            grupos.set(cierre.operadorId, {
                operadorId: cierre.operadorId, nombre: cierre.operadorNombre, resumen: null, cierres: []
            });
        }
        grupos.get(cierre.operadorId).cierres.push(cierre);
    }
    return Array.from(grupos.values());
}
