import SoporteNegocio from '../_components/SoporteNegocio';

export default async function Page({ searchParams }) {
    const { caso } = await searchParams;
    return <SoporteNegocio casoId={typeof caso === 'string' ? caso : ''} />;
}
