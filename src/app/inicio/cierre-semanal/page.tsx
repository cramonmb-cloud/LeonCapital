import {
  getCachedAppConfig,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedOldestLoan,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { getWeeklyClosuresListAction } from './actions';
import { CierreSemanalClientPage } from '@/components/cierre-semanal-client-page';

export const metadata = {
  title: 'Cierre Semanal | CrediControl',
  description: 'Cierre y congelamiento definitivo de liquidaciones semanales por plaza o empresa.',
};

export default async function CierreSemanalPage() {
  const [loanPlans, plazas, localidades, promotoras, appConfig, closures, oldestLoan] = await Promise.all([
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
    getWeeklyClosuresListAction(),
    getCachedOldestLoan(),
  ]);

  return (
    <CierreSemanalClientPage
      initialLoanPlans={loanPlans}
      initialPlazas={plazas}
      initialLocalidades={localidades}
      initialPromotoras={promotoras}
      initialConfig={appConfig}
      initialClosures={closures}
      oldestLoanStartDate={oldestLoan?.startDate}
    />
  );
}
