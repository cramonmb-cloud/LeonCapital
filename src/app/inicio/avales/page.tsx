import { getActiveLoans } from '@/lib/firestore-data';
import {
  getCachedClients,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { AvalesClientPage } from '@/components/avales-client-page';

export default async function AvalesPage() {
  const [clients, loans, plans, plazas, localidades, promotoras] = await Promise.all([
    getCachedClients(),
    getActiveLoans(),
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras()
  ]);

  return (
    <AvalesClientPage 
      initialClients={clients} 
      initialLoans={loans} 
      initialPlans={plans} 
      initialPlazas={plazas}
      initialLocalidades={localidades}
      initialPromotoras={promotoras}
    />
  );
}

