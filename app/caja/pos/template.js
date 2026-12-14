'use client';

import IndicadorConectividad from '../_components/IndicadorConectividad';
import { useCajaContext } from '../_context/CajaContext';
import { useConectividad } from '../_hooks/useConectividad';
import { useOfflineSync } from '../_hooks/useOfflineSync';

export default function PosTemplate({ children }) {
    const { usuarioActual } = useCajaContext();
    const { estaOffline } = useConectividad();
    const tenantId = usuarioActual?.tenantId || usuarioActual?.tenant_id;
    const { sincronizando, progreso, totalPendientes, ultimoError } = useOfflineSync(tenantId, estaOffline);

    return (
        <>
            {usuarioActual && (
                <div className="mb-3 flex justify-end">
                    <IndicadorConectividad
                        estaOffline={estaOffline}
                        ventasPendientes={totalPendientes}
                        sincronizando={sincronizando}
                        progreso={progreso}
                        ultimoError={ultimoError}
                    />
                </div>
            )}
            {children}
        </>
    );
}
