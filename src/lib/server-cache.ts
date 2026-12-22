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

export const getCachedAppConfig = unstable_cache(
  async () => getAppConfig(),
  ['server-app-config'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedPlazas = unstable_cache(
  async () => getPlazas(),
  ['server-plazas'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedLocalidades = unstable_cache(
  async () => getLocalidades(),
  ['server-localidades'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedPromotoras = unstable_cache(
  async () => getPromotoras(),
  ['server-promotoras'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedLoanPlans = unstable_cache(
  async () => getLoanPlans(),
  ['server-loan-plans'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedPersonal = unstable_cache(
  async () => getPersonal(),
  ['server-personal'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedUsers = unstable_cache(
  async () => getUsers(),
  ['server-users'],
  { revalidate: 60, tags: [CACHE_TAG_METADATA] }
);

export const getCachedWeeklyClosures = unstable_cache(
  async () => getWeeklyClosures(),
  ['server-weekly-closures'],
  { revalidate: 30, tags: [CACHE_TAG_METADATA, CACHE_TAG_CLOSURES] }
);

export const getCachedOldestLoan = unstable_cache(
  async () => getOldestLoan(),
  ['server-oldest-loan'],
  { revalidate: 300, tags: [CACHE_TAG_METADATA] }
);

export const getCachedClients = unstable_cache(
  async () => getClients(),
  ['server-clients'],
  { revalidate: 60, tags: [CACHE_TAG_CLIENTS] }
);
