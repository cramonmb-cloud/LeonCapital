import {
  getCachedAppConfig,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
  getCachedWeeklyClosures,
} from '@/lib/server-cache';
import { DebesClientPage } from '@/components/debes-client-page';

export default async function DebesPageContainer() {
  const [loanPlans, plazas, localidades, promotoras, appConfig, closures] = await Promise.all([
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
    getCachedWeeklyClosures(),
  ]);

  return <DebesClientPage 
            initialClients={[]} 
            initialLoanPlans={loanPlans} 
            initialPlazas={plazas} 
            initialLocalidades={localidades} 
            initialPromotoras={promotoras} 
            initialConfig={appConfig}
            initialClosures={closures}
        />;
}
