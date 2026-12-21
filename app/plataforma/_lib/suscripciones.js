export const estados = {
    vigente: 'Vigente', gracia: 'En gracia', vencida: 'Vencida',
    cancelada: 'Cancelada', programada: 'Programada', sin_registro: 'Sin registro'
};

export const cambios = {
    alta: 'Alta', renovar: 'Renovación', cancelar: 'Cancelación', reactivar: 'Reactivación'
};

export function dia(fecha) {
    return fecha ? fecha.split('-').reverse().join('/') : 'Sin fecha';
}

export function siguiente({ programado, proximaFecha, estado }) {
    if (!proximaFecha) return 'Sin cambios previstos';
    const causa = programado?.efectivaDesde === proximaFecha ? cambios[programado.tipo] :
        estado === 'gracia' ? 'Fin de gracia' : 'Vencimiento';
    return causa + ' el ' + dia(proximaFecha);
}

export function aviso({ estado, venceEl, finGracia, programado }) {
    const reactivacion = programado?.tipo === 'reactivar' ? '' : ' Se requiere reactivación.';
    switch (estado) {
        case 'vigente': return 'El periodo actual sigue en curso.';
        case 'gracia': return 'El periodo venció el ' + dia(venceEl) + '. La gracia termina el ' + dia(finGracia) + '.';
        case 'vencida': return 'El periodo de gracia terminó el ' + dia(finGracia) + '.' + reactivacion;
        case 'cancelada': return 'Se registró una cancelación.' + reactivacion;
        case 'programada': return 'El periodo contratado aún no comenzó.';
        default: return 'Se conservan las condiciones anteriores del negocio.';
    }
}
