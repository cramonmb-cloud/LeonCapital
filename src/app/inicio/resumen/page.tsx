import {
  getCachedAppConfig,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
  getCachedWeeklyClosures,
} from '@/lib/server-cache';
import { db } from '@/lib/firebase';
import { collection, getDocs } from 'firebase/firestore';
import { ResumenClientPage } from '@/components/resumen-client-page';
import type { PromotoraSettlement, WeeklyClosure } from '@/lib/types';

export const metadata = {
  title: 'Resumen Operativo | CrediControl',
  description: 'Auditoría y verificación consolidada de colocación, cobranza y fallas por grupo y plaza.',
};

export default async function ResumenPage() {
  const [loanPlans, plazas, localidades, promotoras, appConfig, settlementsSnap, closures] = await Promise.all([
    getCachedLoanPlans(),
    getCachedPlazas(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedAppConfig(),
    getDocs(collection(db, 'promotoraSettlements')).catch(() => null),
    getCachedWeeklyClosures().catch(() => [] as WeeklyClosure[]),
  ]);

  const settlements: PromotoraSettlement[] = settlementsSnap
    ? settlementsSnap.docs.map(d => ({ id: d.id, ...d.data() } as PromotoraSettlement))
    : [];

  return (
    <ResumenClientPage
      initialClients={[]}
      initialLoanPlans={loanPlans}
      initialPlazas={plazas}
      initialLocalidades={localidades}
      initialPromotoras={promotoras}
      initialConfig={appConfig}
      initialSettlements={settlements}
      initialClosures={closures}
    />
  );
}
