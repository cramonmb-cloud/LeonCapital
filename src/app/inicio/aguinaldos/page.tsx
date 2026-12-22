import { getLoans } from '@/lib/firestore-data';
import {
  getCachedAppConfig,
  getCachedClients,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { db } from '@/lib/firebase';
import { collection, getDocs } from 'firebase/firestore';
import { AguinaldosClientPage } from '@/components/aguinaldos-client-page';
import type { PromotoraSettlement, Client } from '@/lib/types';

export const metadata = {
  title: 'Cálculo de Aguinaldos | CrediControl',
  description: 'Cálculo y auditoría de gratificación anual y aguinaldos a promotoras según colocación de crédito.',
};

export default async function AguinaldosPage() {
  const [loans, promotoras, localidades, plazas, clients, loanPlans, appConfig, settlementsSnap] = await Promise.all([
    getLoans().catch(() => []),
    getCachedPromotoras().catch(() => []),
    getCachedLocalidades().catch(() => []),
    getCachedPlazas().catch(() => []),
    getCachedClients().catch(() => []),
    getCachedLoanPlans().catch(() => []),
    getCachedAppConfig().catch(() => null),
    getDocs(collection(db, 'promotoraSettlements')).catch(() => null),
  ]);

  const settlements: PromotoraSettlement[] = settlementsSnap
    ? settlementsSnap.docs.map(d => ({ id: d.id, ...d.data() } as PromotoraSettlement))
    : [];

  // Lightweight client records (only id and name) to minimize network payload and client memory
  const lightClients = clients.map(c => ({
    id: c.id,
    name: c.name || 'Sin nombre',
  } as Client));

  return (
    <AguinaldosClientPage
      initialLoans={loans}
      initialPromotoras={promotoras}
      initialLocalidades={localidades}
      initialPlazas={plazas}
      initialClients={lightClients}
      initialLoanPlans={loanPlans}
      initialConfig={appConfig}
      initialSettlements={settlements}
    />
  );
}

