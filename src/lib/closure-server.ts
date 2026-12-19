import { collection, doc, getDoc, getDocs } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import type { AppConfig, Localidad, Plaza, Promotora, WeeklyClosure } from '@/lib/types';
import { getMexicoNow } from '@/lib/utils';
import {
  formatWeekLabelDMY,
  getActiveOperationalWeekForPlaza,
  getClosureStartWeek,
  getWeekSaturdayDate,
  isWeekAllowedForPlaza,
} from '@/lib/closure-utils';

export interface ClosureContext {
  closures: WeeklyClosure[];
  config: AppConfig | null;
  closureStartWeek: string;
}

export async function fetchClosureContext(): Promise<ClosureContext> {
  const [closuresSnap, configSnap] = await Promise.all([
    getDocs(collection(db, 'weeklyClosures')),
    getDoc(doc(db, 'config', 'main')),
  ]);

  const closures = closuresSnap.docs.map((d) => ({ id: d.id, ...d.data() } as WeeklyClosure));
  const config = configSnap.exists() ? (configSnap.data() as AppConfig) : null;
  const closureStartWeek = getClosureStartWeek(config);

  return { closures, config, closureStartWeek };
}

export async function resolvePlazaIdForPromotora(promotoraId?: string): Promise<string> {
  if (!promotoraId) return '';
  try {
    const promSnap = await getDoc(doc(db, 'promotoras', promotoraId));
    if (!promSnap.exists()) return '';
    const prom = promSnap.data() as Promotora;
    if (!prom?.localidadId) return '';
    const locSnap = await getDoc(doc(db, 'localidades', prom.localidadId));
    if (!locSnap.exists()) return '';
    const loc = locSnap.data() as Localidad;
    return loc?.plazaId || '';
  } catch (err) {
    console.warn('Error resolving plazaId for promotora:', promotoraId, err);
    return '';
  }
}

export async function buildPromotoraToPlazaMap(): Promise<Map<string, string>> {
  const [promsSnap, locsSnap] = await Promise.all([
    getDocs(collection(db, 'promotoras')),
    getDocs(collection(db, 'localidades')),
  ]);
  const locToPlaza = new Map<string, string>();
  locsSnap.docs.forEach((d) => {
    const data = d.data() as Localidad;
    if (data?.plazaId) locToPlaza.set(d.id, data.plazaId);
  });
  const promToPlaza = new Map<string, string>();
  promsSnap.docs.forEach((d) => {
    const data = d.data() as Promotora;
    const plazaId = data?.localidadId ? locToPlaza.get(data.localidadId) : undefined;
    if (plazaId) promToPlaza.set(d.id, plazaId);
  });
  return promToPlaza;
}

export async function resolveActiveWeekForPlazaServer(
  plazaId: string,
  ctx?: ClosureContext
): Promise<{
  activeWeekStr: string;
  activeWeekDate: Date;
  closures: WeeklyClosure[];
  closureStartWeek: string;
}> {
  const resolvedCtx = ctx || (await fetchClosureContext());
  const activeWeekStr = getActiveOperationalWeekForPlaza(
    plazaId,
    resolvedCtx.closures,
    getMexicoNow(),
    resolvedCtx.closureStartWeek
  );
  const activeWeekDate = getWeekSaturdayDate(activeWeekStr);

  return {
    activeWeekStr,
    activeWeekDate,
    closures: resolvedCtx.closures,
    closureStartWeek: resolvedCtx.closureStartWeek,
  };
}

export async function resolveActiveWeekForPromotoraServer(
  promotoraId?: string,
  ctx?: ClosureContext
): Promise<{
  plazaId: string;
  activeWeekStr: string;
  activeWeekDate: Date;
  closures: WeeklyClosure[];
  closureStartWeek: string;
}> {
  const [plazaId, resolvedCtx] = await Promise.all([
    resolvePlazaIdForPromotora(promotoraId),
    ctx ? Promise.resolve(ctx) : fetchClosureContext(),
  ]);
  const res = await resolveActiveWeekForPlazaServer(plazaId, resolvedCtx);
  return {
    plazaId,
    ...res,
  };
}

export async function validateOperationalWeekForPlazaServer(
  plazaId: string,
  targetWeekStr: string,
  ctx?: ClosureContext
): Promise<{
  allowed: boolean;
  activeWeekStr: string;
  message?: string;
}> {
  const resolvedCtx = ctx || (await fetchClosureContext());
  const { allowed, activeWeekStr } = isWeekAllowedForPlaza(
    plazaId,
    targetWeekStr,
    resolvedCtx.closures,
    getMexicoNow(),
    resolvedCtx.closureStartWeek
  );

  if (allowed) {
    return { allowed: true, activeWeekStr };
  }

  let plazaName = '';
  if (plazaId) {
    try {
      const pSnap = await getDoc(doc(db, 'plazas', plazaId));
      if (pSnap.exists()) {
        plazaName = (pSnap.data() as Plaza)?.name || '';
      }
    } catch {
      // ignore name lookup failure
    }
  }

  const labelTarget = formatWeekLabelDMY(targetWeekStr);
  const labelActive = formatWeekLabelDMY(activeWeekStr);
  const plazaLabel = plazaName ? `la plaza ${plazaName}` : 'esta plaza';

  return {
    allowed: false,
    activeWeekStr,
    message: `La semana ${labelTarget} aún no está habilitada para ${plazaLabel}. Primero debes cerrar la semana ${labelActive} en Cierre Semanal.`,
  };
}
