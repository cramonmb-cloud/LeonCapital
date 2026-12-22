import {
  getCachedAppConfig,
  getCachedClients,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
  getCachedWeeklyClosures,
} from '@/lib/server-cache';
import { LoansClientPage } from '@/components/loans-client-page';

export default async function LoansPageContainer() {
  // Fetch cached metadata and client directory cleanly
  const [clients, loanPlans, plazas, localidades, promotoras, config, closures] = await Promise.all([
    getCachedClients(),
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
    getCachedWeeklyClosures(),
  ]);

  return <LoansClientPage 
            initialClients={clients} 
            initialLoanPlans={loanPlans} 
            initialPlazas={plazas} 
            initialLocalidades={localidades} 
            initialPromotoras={promotoras} 
            initialConfig={config}
            initialClosures={closures}
        />;
}
