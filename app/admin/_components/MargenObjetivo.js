'use client';

import { Input } from '@/components/ui/input';
import { validarMargen } from '@/lib/rentabilidad-servicios';
import { useAdminContext } from '../_context/AdminContext';

export function useMargenObjetivo() {
    const { margenObjetivo } = useAdminContext();
    try {
        return validarMargen(margenObjetivo);
    } catch {
        return null;
    }
}

export default function MargenObjetivo() {
    const { margenObjetivo, setMargenObjetivo } = useAdminContext();
    const valido = useMargenObjetivo() !== null;
    return <label className="flex min-w-0 flex-col gap-1 text-sm font-medium text-slate-700">
        Margen objetivo (%)
        <Input type="number" min="0" max="99.99" step="0.01" required aria-invalid={!valido}
            value={margenObjetivo} onChange={e => setMargenObjetivo(e.target.value)} />
        {!valido && <span role="alert" className="text-xs text-red-700">Usa de 0 a 99,99 % con hasta dos decimales.</span>}
    </label>;
}
