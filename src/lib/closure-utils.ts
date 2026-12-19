import type { AppConfig, WeeklyClosure } from '@/lib/types';
import { getMexicoNow, getSaturdayOfWeek, parseLocalDate } from '@/lib/utils';

/**
 * Default start week (inclusive) from which strict sequential per-plaza
 * weekly closure enforcement begins. Older open weeks before this date
 * do not block closing this anchor week unless the admin changes config.closureStartWeek
 * or regularizes them in Cierre Semanal.
 */
export const DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK = '2026-12-12';

/**
 * Earliest Saturday scanned when listing historical unclosed weeks prior to closureStartWeek.
 */
export const HISTORICAL_CLOSURE_SCAN_START_WEEK = '2026-10-10';

export function formatDateToYMD(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatWeekLabelDMY(weekStr: string): string {
  if (!weekStr) return '';
  const parts = weekStr.split('T')[0].split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return weekStr;
}

export function toWeekStr(dateInput: any): string {
  if (!dateInput) {
    return formatDateToYMD(getSaturdayOfWeek(getMexicoNow()));
  }
  const d = parseLocalDate(dateInput);
  return formatDateToYMD(getSaturdayOfWeek(d));
}

export function addWeeksToWeekStr(weekStr: string, deltaWeeks: number): string {
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(weekStr) ? weekStr : toWeekStr(weekStr);
  const [y, m, d] = normalized.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaWeeks * 7));
  return dt.toISOString().slice(0, 10);
}

export function getWeekSaturdayDate(weekStr: string): Date {
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(weekStr) ? weekStr : toWeekStr(weekStr);
  return getSaturdayOfWeek(parseLocalDate(normalized));
}

export function getClosureStartWeek(config?: Pick<AppConfig, 'closureStartWeek'> | null): string {
  const raw = config?.closureStartWeek;
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return toWeekStr(raw);
  }
  return DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK;
}

export function isPlazaClosedInClosure(
  closure: Pick<WeeklyClosure, 'isGlobalClosed' | 'closedPlazaIds'> | undefined | null,
  plazaId: string
): boolean {
  if (!closure || !plazaId) return false;
  return Boolean(closure.isGlobalClosed) || (closure.closedPlazaIds || []).includes(plazaId);
}

export function buildClosureMap(closures: WeeklyClosure[] = []): Map<string, WeeklyClosure> {
  const map = new Map<string, WeeklyClosure>();
  for (const c of closures) {
    const rawKey = c?.weekDate || c?.id;
    if (!rawKey) continue;
    const key = /^\d{4}-\d{2}-\d{2}$/.test(rawKey) ? rawKey : toWeekStr(rawKey);
    map.set(key, c);
  }
  return map;
}

/**
 * Returns all unclosed weeks (ascending 'YYYY-MM-DD') strictly before `targetWeekStr`
 * starting at `startWeekStr` for a single plaza.
 * If non-empty, `targetWeekStr` MUST NOT be closed for `plazaId`.
 */
export function getPreviousOpenWeeksForPlaza(
  plazaId: string,
  targetWeekStr: string,
  closures: WeeklyClosure[] = [],
  startWeekStr: string = DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK
): string[] {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(startWeekStr) ? toWeekStr(startWeekStr) : DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK;
  const target = toWeekStr(targetWeekStr);
  if (!plazaId || target <= start) return [];

  const closureMap = buildClosureMap(closures);
  const openWeeks: string[] = [];
  let cursor = start;
  for (let i = 0; i < 520 && cursor < target; i++) {
    const closure = closureMap.get(cursor);
    if (!isPlazaClosedInClosure(closure, plazaId)) {
      openWeeks.push(cursor);
    }
    cursor = addWeeksToWeekStr(cursor, 1);
  }
  return openWeeks;
}

/**
 * Returns all weeks (ascending) strictly before `targetWeekStr` starting at `startWeekStr`
 * that are not yet globally closed across `plazaIds`.
 */
export function getPreviousOpenWeeksGlobal(
  targetWeekStr: string,
  closures: WeeklyClosure[] = [],
  plazaIds: string[] = [],
  startWeekStr: string = DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK
): Array<{ weekDate: string; openPlazaIds: string[] }> {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(startWeekStr) ? toWeekStr(startWeekStr) : DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK;
  const target = toWeekStr(targetWeekStr);
  if (target <= start) return [];

  const closureMap = buildClosureMap(closures);
  const result: Array<{ weekDate: string; openPlazaIds: string[] }> = [];
  let cursor = start;
  for (let i = 0; i < 520 && cursor < target; i++) {
    const closure = closureMap.get(cursor);
    if (!closure?.isGlobalClosed) {
      const openPlazaIds = plazaIds.filter(pid => !isPlazaClosedInClosure(closure, pid));
      if (plazaIds.length === 0 || openPlazaIds.length > 0) {
        result.push({ weekDate: cursor, openPlazaIds });
      }
    }
    cursor = addWeeksToWeekStr(cursor, 1);
  }
  return result;
}

/**
 * Returns sorted ascending weekDates > `targetWeekStr` that are already closed for `plazaId`.
 * Reopening `targetWeekStr` while any later week is closed would violate sequential order.
 */
export function getLaterClosedWeeksForPlaza(
  plazaId: string,
  targetWeekStr: string,
  closures: WeeklyClosure[] = []
): string[] {
  if (!plazaId) return [];
  const target = toWeekStr(targetWeekStr);
  const result: string[] = [];
  for (const c of closures) {
    const key = /^\d{4}-\d{2}-\d{2}$/.test(c?.weekDate || c?.id || '')
      ? (c.weekDate || c.id)
      : toWeekStr(c.weekDate || c.id);
    if (key > target && isPlazaClosedInClosure(c, plazaId)) {
      result.push(key);
    }
  }
  return Array.from(new Set(result)).sort();
}

/**
 * Returns sorted ascending weekDates > `targetWeekStr` where global closure or any plaza closure exists.
 */
export function getLaterClosedWeeksGlobal(
  targetWeekStr: string,
  closures: WeeklyClosure[] = []
): string[] {
  const target = toWeekStr(targetWeekStr);
  const result: string[] = [];
  for (const c of closures) {
    const key = /^\d{4}-\d{2}-\d{2}$/.test(c?.weekDate || c?.id || '')
      ? (c.weekDate || c.id)
      : toWeekStr(c.weekDate || c.id);
    const hasAnyClosure = Boolean(c.isGlobalClosed) || ((c.closedPlazaIds || []).length > 0);
    if (key > target && hasAnyClosure) {
      result.push(key);
    }
  }
  return Array.from(new Set(result)).sort();
}

/**
 * Computes the single active operational week ('YYYY-MM-DD', Saturday) for a plaza.
 * - Starts at `startWeekStr` (default '2026-12-12').
 * - Advances week-by-week ONLY while the plaza has closed each preceding week.
 * - Caps at `calendarSat + 1 week` (cannot jump infinitely into the future).
 *
 * Example: On Saturday 2026-12-19, if Perla has NOT closed 2026-12-12, Perla's active
 * week stays '2026-12-12'. Once Perla closes 2026-12-12, it advances to '2026-12-19'.
 */
export function getActiveOperationalWeekForPlaza(
  plazaId: string,
  closures: WeeklyClosure[] = [],
  referenceNow: Date = getMexicoNow(),
  startWeekStr: string = DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK
): string {
  const calendarSatStr = toWeekStr(getSaturdayOfWeek(referenceNow));
  const maxCapWeekStr = addWeeksToWeekStr(calendarSatStr, 1);
  const start = /^\d{4}-\d{2}-\d{2}$/.test(startWeekStr) ? toWeekStr(startWeekStr) : DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK;

  if (start > maxCapWeekStr) {
    return calendarSatStr;
  }
  if (!plazaId) {
    return start <= calendarSatStr ? start : calendarSatStr;
  }

  const closureMap = buildClosureMap(closures);
  let cursor = start;
  for (let i = 0; i < 520 && cursor < maxCapWeekStr; i++) {
    const closure = closureMap.get(cursor);
    if (!isPlazaClosedInClosure(closure, plazaId)) {
      return cursor;
    }
    cursor = addWeeksToWeekStr(cursor, 1);
  }
  return cursor;
}

/**
 * Returns the maximum active operational week unlocked across the provided plazas.
 * Useful as an upper bound when a selector shows "Todas las plazas" or no plaza yet.
 */
export function getMaxActiveOperationalWeekAcrossPlazas(
  plazaIds: string[],
  closures: WeeklyClosure[] = [],
  referenceNow: Date = getMexicoNow(),
  startWeekStr: string = DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK
): string {
  if (!plazaIds || plazaIds.length === 0) {
    return getActiveOperationalWeekForPlaza('', closures, referenceNow, startWeekStr);
  }
  let maxWeek = '';
  for (const pid of plazaIds) {
    const w = getActiveOperationalWeekForPlaza(pid, closures, referenceNow, startWeekStr);
    if (!maxWeek || w > maxWeek) {
      maxWeek = w;
    }
  }
  return maxWeek;
}

/**
 * Returns whether `targetWeekStr` is unlocked for operations/selection in `plazaId`.
 */
export function isWeekAllowedForPlaza(
  plazaId: string,
  targetWeekStr: string,
  closures: WeeklyClosure[] = [],
  referenceNow: Date = getMexicoNow(),
  startWeekStr: string = DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK
): { allowed: boolean; activeWeekStr: string } {
  const activeWeekStr = getActiveOperationalWeekForPlaza(plazaId, closures, referenceNow, startWeekStr);
  const target = toWeekStr(targetWeekStr);
  return {
    allowed: target <= activeWeekStr,
    activeWeekStr,
  };
}

/**
 * Finds historical weeks strictly prior to `upToBeforeWeekStr` (starting from `scanFromWeekStr`)
 * that are not yet closed globally or for every plaza in `plazaIds`.
 */
export function listPendingHistoricalWeeksBeforeStart(
  closures: WeeklyClosure[] = [],
  plazaIds: string[] = [],
  upToBeforeWeekStr: string = DEFAULT_SEQUENTIAL_CLOSURE_START_WEEK,
  scanFromWeekStr: string = HISTORICAL_CLOSURE_SCAN_START_WEEK
): Array<{ weekDate: string; openPlazaIds: string[] }> {
  return getPreviousOpenWeeksGlobal(upToBeforeWeekStr, closures, plazaIds, scanFromWeekStr);
}
