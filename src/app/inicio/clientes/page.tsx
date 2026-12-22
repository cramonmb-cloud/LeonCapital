import { getActiveLoans } from '@/lib/firestore-data';
import {
  getCachedClients,
  getCachedLocalidades,
  getCachedPersonal,
  getCachedPromotoras,
} from '@/lib/server-cache';
import { ClientsClientPage } from '@/components/clients-client-page';

export default async function ClientsPage() {
  const [clients, loans, localidades, promotoras, personal] = await Promise.all([
    getCachedClients(),
    getActiveLoans(),
    getCachedLocalidades(),
    getCachedPromotoras(),
    getCachedPersonal(),
  ]);

  return (
    <ClientsClientPage
      initialClients={clients}
      initialLoans={loans}
      initialLocalidades={localidades}
      initialPromotoras={promotoras}
      initialPersonal={personal}
    />
  );
}
