import { getActiveLoans } from '@/lib/firestore-data';
import {
  getCachedAppConfig,
  getCachedClients,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { ConsultarClientePage } from '@/components/consultar-cliente-page';

export default async function ConsultarClienteContainer() {
  const [clients, loans, loanPlans, plazas, localidades, promotoras, config] = await Promise.all([
    getCachedClients(),
    getActiveLoans(),
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
  ]);

  return <ConsultarClientePage 
            clients={clients} 
            loans={loans} 
            loanPlans={loanPlans} 
            plazas={plazas}
            localidades={localidades}
            promotoras={promotoras}
            appConfig={config}
        />;
}
