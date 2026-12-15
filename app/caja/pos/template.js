'use client';

import IndicadorConectividad from '../_components/IndicadorConectividad';
import { useCajaContext } from '../_context/CajaContext';

export default function PosTemplate({ children }) {
    const { cajaAbierta } = useCajaContext();
    return (
        <>
            {cajaAbierta && <IndicadorConectividad />}
            {children}
        </>
    );
}
