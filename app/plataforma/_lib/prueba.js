import { dia } from './suscripciones';

export const estadosPrueba = { prueba: 'En prueba', vencida: 'Vencida', convertida: 'Convertida' };

export function CondicionesPrueba() {
    return <p>El plazo cuenta el día inicial y termina a las 00:00 de La Paz, sin gracia. Se aplican el plan y los permisos del negocio.
        Si vence sin contratar, se bloquean nuevos turnos y Comparación. Se conservan los datos, los cobros y la conciliación de turnos abiertos.
        La conversión requiere confirmación del titular de AdmiCash. No hay cobro automático.</p>;
}

export function DetallePrueba({ prueba }) {
    return <>
        <p className="font-semibold">Prueba gratuita · {estadosPrueba[prueba.estado]}</p>
        <p>Inicio · <time dateTime={prueba.inicio}>{dia(prueba.inicio)}</time></p>
        <p>Fecha final · <time dateTime={prueba.fin}>{dia(prueba.fin)}</time> a las 00:00 de La Paz</p>
        <p>Duración · {prueba.duracionDias} días</p>
        <p>Días restantes · {prueba.diasRestantes}</p>
    </>;
}
