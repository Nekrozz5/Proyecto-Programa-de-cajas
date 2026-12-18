'use client';

import { useAdminContext } from '../_context/AdminContext';
import Conteo from '../_components/Conteo';
import TabKardex from '../_components/TabKardex';

export default function InsumosPage() {
    const {
        datos,
        cargarTodo,
        setMensaje,
        setError,
        limpiarAlertas
    } = useAdminContext();

    return (
        <Conteo cargarTodo={cargarTodo}>
            <TabKardex
                datos={datos}
                cargarTodo={cargarTodo}
                setMensaje={setMensaje}
                setError={setError}
                limpiarAlertas={limpiarAlertas}
            />
        </Conteo>
    );
}
