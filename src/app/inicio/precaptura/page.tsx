import { getClients, getLoanPlans, getPlazas, getLocalidades, getPromotoras, getAppConfig, getWeeklyClosures } from '@/lib/firestore-data';
import { PrecapturaClientPage } from '@/components/precaptura-client-page';

export default async function PrecapturaPage() {
  const [clients, loanPlans, plazas, localidades, promotoras, appConfig, closures] = await Promise.all([
    getClients(),
    getLoanPlans(),
    getPlazas(),
    getLocalidades(),
    getPromotoras(),
    getAppConfig(),
    getWeeklyClosures(),
  ]);

  return (
    <PrecapturaClientPage
      initialClients={clients}
      initialLoanPlans={loanPlans}
      initialPlazas={plazas}
      initialLocalidades={localidades}
      initialPromotoras={promotoras}
      initialConfig={appConfig}
      initialClosures={closures}
    />
  );
}
