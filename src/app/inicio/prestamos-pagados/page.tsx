import {
  getCachedAppConfig,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { PrestamosPagadosClientPage } from '@/components/prestamos-pagados-client-page';

export const metadata = {
  title: 'Prestamos Pag/Liq | CrediControl',
  description:
    'Consulta y exportación a Excel y PDF de préstamos pagados o liquidados sin fallas ni saldo pendiente.',
};

/**
 * Intentionally loads ONLY lightweight catalog metadata (plazas, localidades, promotoras, config).
 * Zero `loans` or `clients` are queried until the user explicitly clicks "Buscar y Exportar".
 */
export default async function PrestamosPagadosPage() {
  const [plazas, localidades, promotoras, appConfig] = await Promise.all([
    getCachedPlazas().catch(() => []),
    getCachedLocalidades().catch(() => []),
    getCachedPromotoras().catch(() => []),
    getCachedAppConfig().catch(() => null),
  ]);

  return (
    <PrestamosPagadosClientPage
      plazas={plazas}
      localidades={localidades}
      promotoras={promotoras}
      config={appConfig}
    />
  );
}
