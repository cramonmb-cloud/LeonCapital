import { getClients, getLoanPlans, getPlazas, getLocalidades, getPromotoras, getAppConfig, getWeeklyClosures } from '@/lib/firestore-data';
import { DebesClientPage } from '@/components/debes-client-page';

export default async function DebesPageContainer() {
  const [clients, loanPlans, plazas, localidades, promotoras, appConfig, closures] = await Promise.all([
    getClients(),
    getLoanPlans(),
    getPlazas(),
    getLocalidades(),
    getPromotoras(),
    getAppConfig(),
    getWeeklyClosures(),
  ]);

  return <DebesClientPage 
            initialClients={clients} 
            initialLoanPlans={loanPlans} 
            initialPlazas={plazas} 
            initialLocalidades={localidades} 
            initialPromotoras={promotoras} 
            initialConfig={appConfig}
            initialClosures={closures}
        />;
}
