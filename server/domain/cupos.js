// Matriz provisional de laboratorio. Versionar precio o Comparación no altera estos topes.
const limites = {
    basico: { usuarios: 3, terminales: 1 },
    estandar: { usuarios: 10, terminales: 3 },
    premium: { usuarios: 30, terminales: 10 }
};

function limitesDePlan(codigo) {
    if (codigo == null) return { usuarios: null, terminales: null };
    if (!Object.hasOwn(limites, codigo)) throw new Error('Plan sin política de cupos.');
    return { ...limites[codigo] };
}

function consumo(usados, limite) {
    return {
        usados, limite,
        disponibles: limite === null ? null : Math.max(0, limite - usados),
        exceso: limite === null ? 0 : Math.max(0, usados - limite),
        permiteAlta: limite === null || usados < limite
    };
}

function resumenCupos(plan, cantidades) {
    return {
        revisionPlan: plan.revision,
        usuarios: consumo(cantidades.usuarios, plan.usuarios),
        terminales: consumo(cantidades.terminales, plan.terminales)
    };
}

module.exports = { limitesDePlan, resumenCupos };
