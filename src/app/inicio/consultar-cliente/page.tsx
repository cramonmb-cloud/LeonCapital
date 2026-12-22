import {
  getCachedAppConfig,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { ConsultarClientePage } from '@/components/consultar-cliente-page';

export default async function ConsultarClienteContainer() {
  // Carga ultrarrápida: solo catálogos pequeños en caché (<40 KB).
  // Los clientes y préstamos se consultan bajo demanda al buscar o filtrar.
  const [loanPlans, plazas, localidades, promotoras, config] = await Promise.all([
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
  ]);

  return (
    <ConsultarClientePage
      loanPlans={loanPlans}
      plazas={plazas}
      localidades={localidades}
      promotoras={promotoras}
      appConfig={config}
    />
  );
}
