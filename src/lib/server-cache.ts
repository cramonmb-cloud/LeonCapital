import { unstable_cache } from 'next/cache';
import {
  getAppConfig,
  getClients,
  getLoanPlans,
  getLocalidades,
  getOldestLoan,
  getPersonal,
  getPlazas,
  getPromotoras,
  getUsers,
  getWeeklyClosures,
} from '@/lib/firestore-data';

export const CACHE_TAG_METADATA = 'metadata';
export const CACHE_TAG_CLIENTS = 'clients';
export const CACHE_TAG_CLOSURES = 'weeklyClosures';

const CACHE_PROJECT_SCOPE = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'default';

function withSafeCache<T>(
  fn: () => Promise<T>,
  keyParts: string[],
  options: { revalidate: number; tags: string[] }
): () => Promise<T> {
  const scopedKeys = [CACHE_PROJECT_SCOPE, ...keyParts];
  const cachedFn = unstable_cache(fn, scopedKeys, options);
  return async () => {
    try {
      return await cachedFn();
    } catch (err: any) {
      if (err?.message?.includes('incrementalCache missing')) {
        return await fn();
      }
      throw err;
    }
  };
}

export const getCachedAppConfig = withSafeCache(
  async () => getAppConfig(),
  ['server-app-config'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedPlazas = withSafeCache(
  async () => getPlazas(),
  ['server-plazas'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedLocalidades = withSafeCache(
  async () => getLocalidades(),
  ['server-localidades'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedPromotoras = withSafeCache(
  async () => getPromotoras(),
  ['server-promotoras'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedLoanPlans = withSafeCache(
  async () => getLoanPlans(),
  ['server-loan-plans'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedPersonal = withSafeCache(
  async () => getPersonal(),
  ['server-personal'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedUsers = withSafeCache(
  async () => getUsers(),
  ['server-users'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedWeeklyClosures = withSafeCache(
  async () => getWeeklyClosures(),
  ['server-weekly-closures'],
  { revalidate: 30, tags: [CACHE_TAG_METADATA, CACHE_TAG_CLOSURES] }
);

export const getCachedOldestLoan = withSafeCache(
  async () => getOldestLoan(),
  ['server-oldest-loan'],
  { revalidate: 300, tags: [CACHE_TAG_METADATA] }
);

export const getCachedClients = withSafeCache(
  async () => getClients(),
  ['server-clients'],
  { revalidate: 180, tags: [CACHE_TAG_CLIENTS] }
);
