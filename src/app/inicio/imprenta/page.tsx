import { ImprentaClientPage } from '@/components/imprenta-client-page';
import { getCachedAppConfig } from '@/lib/server-cache';

export default async function ImprentaPage() {
  const config = await getCachedAppConfig();
  return <ImprentaClientPage initialIframeUrl={config?.imprentaIframeUrl} />;
}
