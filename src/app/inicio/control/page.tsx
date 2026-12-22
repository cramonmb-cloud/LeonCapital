import {
  getCachedAppConfig,
  getCachedClients,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { ControlClientPage } from '@/components/control-client-page';

export default async function ControlPage() {
    const [clients, loanPlans, plazas, localidades, promotoras, config] = await Promise.all([
        getCachedClients(),
        getCachedLoanPlans(),
        getCachedPlazas(),
        getCachedLocalidades(),
        getCachedPromotoras(),
        getCachedAppConfig(),
    ]);

    return <ControlClientPage 
                initialClients={clients} 
                initialLoanPlans={loanPlans}
                initialPlazas={plazas}
                initialLocalidades={localidades}
                initialPromotoras={promotoras}
                initialConfig={config}
            />;
}
