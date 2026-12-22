import { AvisosClientPage } from '@/components/avisos-client-page';
import { getCachedAppConfig } from '@/lib/server-cache';

export default async function AvisosPage() {
  const config = await getCachedAppConfig();
  return <AvisosClientPage imgbbApiKey={config?.imgbbApiKey} />;
}
