import {
  getCachedAppConfig,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
  getCachedWeeklyClosures,
} from '@/lib/server-cache';
import { PrecapturaClientPage } from '@/components/precaptura-client-page';

export default async function PrecapturaPage() {
  const [loanPlans, plazas, localidades, promotoras, appConfig, closures] = await Promise.all([
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
    getCachedWeeklyClosures(),
  ]);

  return (
    <PrecapturaClientPage
      initialClients={[]}
      initialLoanPlans={loanPlans}
      initialPlazas={plazas}
      initialLocalidades={localidades}
      initialPromotoras={promotoras}
      initialConfig={appConfig}
      initialClosures={closures}
    />
  );
}
