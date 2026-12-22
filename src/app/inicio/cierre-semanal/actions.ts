'use server';

import { db } from '@/lib/firebase';
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  increment,
  runTransaction,
  writeBatch,
  query,
  where,
  orderBy,
  limit,
} from 'firebase/firestore';
import { revalidatePath, revalidateTag } from 'next/cache';
import { CACHE_TAG_CLOSURES } from '@/lib/server-cache';
import type {
  WeeklyClosure,
  PlazaClosureSummary,
  PromotoraSettlement,
  Precaptura,
  PrecapturaRow,
  Client,
  Loan,
  LoanPlan,
  Plaza,
  Localidad,
  Promotora,
  AppConfig,
} from '@/lib/types';
import {
  computePromotoraWeekMetrics,
  getPreviousSaturdayStr,
  groupLoansByPromotora,
  indexLoanPlans,
} from '@/lib/settlement-calculator';
import { getAppConfig } from '@/lib/firestore-data';
import { getExtraWeekThreshold, getMexicoNow, getSaturdayOfWeek } from '@/lib/utils';
import { fetchClosureContext } from '@/lib/closure-server';
import {
  addWeeksToWeekStr,
  formatWeekLabelDMY,
  getActiveOperationalWeekForPlaza,
  getLaterClosedWeeksForPlaza,
  getLaterClosedWeeksGlobal,
  getPreviousOpenWeeksForPlaza,
  getPreviousOpenWeeksGlobal,
  getWeekSaturdayDate,
  isPlazaClosedInClosure,
  toWeekStr,
} from '@/lib/closure-utils';
import {
  computeLoanAccumulationUpdate,
  inspectLoanPendingAccumulation,
  summarizePlazaPendingAccumulation,
  type PlazaPendingAccumulationSummary,
} from '@/lib/accumulation-utils';

export interface PlazaDetailPromotoraRow {
  id: string;
  name: string;
  localidadName: string;
  debeEntregar: number;
  total: number;
  falla: number;
  recuperado: number;
  venta: number;
  comicion: number;
  supervision: number;
  deuda: number;
  isFrozen: boolean;
}

export interface PlazaWeekSummaryData {
  plazaId: string;
  weekDate: string;
  totalPromotoras: number;
  totalDebeEntregar: number;
  totalCobrado: number;
  totalFalla: number;
  totalRecuperado: number;
  totalVenta: number;
  pendingAccumulation: PlazaPendingAccumulationSummary;
  detailRows: PlazaDetailPromotoraRow[];
}

export interface AccumulatePlazaResult {
  success: boolean;
  message: string;
  loansProcessed: number;
  totalPendingLoansBefore: number;
  remainingLoansCount: number;
  paymentsAccumulated: number;
  totalAccumulated: number;
  hasMore: boolean;
}

const FIRESTORE_IN_LIMIT = 30;
const WRITE_BATCH_CHUNK_SIZE = 400;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function cleanFirestoreData<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => cleanFirestoreData(item)) as unknown as T;
  }
  if (typeof obj === 'object' && !(obj instanceof Date)) {
    const clean: any = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined) {
        clean[key] = cleanFirestoreData(value);
      }
    }
    return clean as T;
  }
  return obj;
}

/**
 * Helper to commit docs in chunks of 400 in parallel to respect Firestore batch limit of 500.
 * Callers must guarantee no two operations touch the same document across batches.
 */
async function commitBatches(operations: Array<(batch: ReturnType<typeof writeBatch>) => void>) {
  if (operations.length === 0) return;
  const batches: Array<ReturnType<typeof writeBatch>> = [];
  for (let i = 0; i < operations.length; i += WRITE_BATCH_CHUNK_SIZE) {
    const chunk = operations.slice(i, i + WRITE_BATCH_CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach((op) => op(batch));
    batches.push(batch);
  }
  await Promise.all(batches.map((b) => b.commit()));
}

async function fetchLoansByPromotoraIds(promIds: string[]): Promise<Loan[]> {
  const uniquePromIds = Array.from(new Set(promIds.filter(Boolean)));
  if (uniquePromIds.length === 0) return [];
  const chunks = chunkArray(uniquePromIds, FIRESTORE_IN_LIMIT);
  const snaps = await Promise.all(
    chunks.map((chunk) =>
      getDocs(query(collection(db, 'loans'), where('promotoraId', 'in', chunk)))
    )
  );
  const loans: Loan[] = [];
  snaps.forEach((snap) => {
    snap.docs.forEach((d) => {
      loans.push({ id: d.id, ...d.data() } as Loan);
    });
  });
  return loans;
}

async function fetchPlazaPromotoras(plazaId: string): Promise<{
  plazaPromotoras: Promotora[];
  localityNamesById: Map<string, string>;
}> {
  const localidadesSnap = await getDocs(
    query(collection(db, 'localidades'), where('plazaId', '==', plazaId))
  );
  const localityNamesById = new Map<string, string>();
  const locIds: string[] = [];
  localidadesSnap.docs.forEach((d) => {
    const data = d.data() as Localidad;
    locIds.push(d.id);
    localityNamesById.set(d.id, data.name || '');
  });

  if (locIds.length === 0) {
    return { plazaPromotoras: [], localityNamesById };
  }

  const locChunks = chunkArray(locIds, FIRESTORE_IN_LIMIT);
  const promSnaps = await Promise.all(
    locChunks.map((chunk) =>
      getDocs(query(collection(db, 'promotoras'), where('localidadId', 'in', chunk)))
    )
  );
  const plazaPromotoras: Promotora[] = [];
  promSnaps.forEach((snap) => {
    snap.docs.forEach((d) => {
      plazaPromotoras.push({ id: d.id, ...d.data() } as Promotora);
    });
  });
  plazaPromotoras.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'es'));
  return { plazaPromotoras, localityNamesById };
}

async function fetchSettlementsForWeeks(
  weekDates: string[]
): Promise<Map<string, PromotoraSettlement>> {
  const uniqueWeeks = Array.from(new Set(weekDates.filter(Boolean)));
  const map = new Map<string, PromotoraSettlement>();
  if (uniqueWeeks.length === 0) return map;

  const chunks = chunkArray(uniqueWeeks, FIRESTORE_IN_LIMIT);
  const snaps = await Promise.all(
    chunks.map((chunk) =>
      getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', 'in', chunk)))
    )
  );
  snaps.forEach((snap) => {
    snap.docs.forEach((d) => {
      const data = d.data() as PromotoraSettlement;
      map.set(d.id, data);
      if (data.promotoraId && data.weekDate) {
        map.set(`${data.promotoraId}_${data.weekDate}`, data);
      }
    });
  });
  return map;
}

async function fetchPrecapturasForWeeks(weekDates: string[]): Promise<Map<string, Precaptura>> {
  const uniqueWeeks = Array.from(new Set(weekDates.filter(Boolean)));
  const map = new Map<string, Precaptura>();
  if (uniqueWeeks.length === 0) return map;

  const chunks = chunkArray(uniqueWeeks, FIRESTORE_IN_LIMIT);
  const snaps = await Promise.all(
    chunks.map((chunk) =>
      getDocs(query(collection(db, 'precapturas'), where('weekDate', 'in', chunk)))
    )
  );
  snaps.forEach((snap) => {
    snap.docs.forEach((d) => {
      const data = d.data() as Precaptura;
      map.set(d.id, { ...data, id: d.id });
    });
  });
  return map;
}

function sanitizeLivePrecapturaRow(rawPrecapturaRow?: Partial<PrecapturaRow> | null) {
  if (!rawPrecapturaRow) return undefined;
  return {
    ...rawPrecapturaRow,
    falla: undefined,
    venta:
      rawPrecapturaRow.venta !== undefined && Number(rawPrecapturaRow.venta) > 0
        ? rawPrecapturaRow.venta
        : undefined,
  };
}

function sanitizeLiveSavedSettlement(curSettlement?: PromotoraSettlement | null) {
  if (!curSettlement) return undefined;
  return {
    ...curSettlement,
    falla: undefined,
    venta:
      curSettlement.venta !== undefined && Number(curSettlement.venta) > 0
        ? curSettlement.venta
        : undefined,
  };
}

function collectPrecapturaRowFields(
  updates: Record<string, any>,
  promotoraId: string,
  settlement: PromotoraSettlement
) {
  updates[`rows.${promotoraId}.falla`] = settlement.falla;
  updates[`rows.${promotoraId}.efectivo`] = settlement.efectivo;
  updates[`rows.${promotoraId}.totalEntregar`] = settlement.total;
  updates[`rows.${promotoraId}.diferencia`] = settlement.diferencia;
  updates[`rows.${promotoraId}.venta`] = settlement.venta;
  updates[`rows.${promotoraId}.comision`] = settlement.comicion;
  updates[`rows.${promotoraId}.supervision`] = settlement.supervision;
}

function toDetailRow(
  promotora: Promotora,
  localityNamesById: Map<string, string>,
  settlement: PromotoraSettlement,
  isFrozen: boolean
): PlazaDetailPromotoraRow {
  return {
    id: promotora.id,
    name: promotora.name,
    localidadName: localityNamesById.get(promotora.localidadId) || '',
    debeEntregar: Number(settlement.debeEntregar) || 0,
    total: Number(settlement.total) || 0,
    falla: Number(settlement.falla) || 0,
    recuperado: Number(settlement.recuperado) || 0,
    venta: Number(settlement.venta) || 0,
    comicion: Number(settlement.comicion) || 0,
    supervision: Number(settlement.supervision) || 0,
    deuda: Number(settlement.deuda) || 0,
    isFrozen,
  };
}

function revalidateClosurePaths(includeLoansAndGastos = false) {
  revalidateTag(CACHE_TAG_CLOSURES);
  revalidatePath('/inicio/cierre-semanal');
  revalidatePath('/inicio/debes');
  revalidatePath('/inicio/precaptura');
  revalidatePath('/inicio/resumen');
  if (includeLoansAndGastos) {
    revalidatePath('/inicio/prestamos');
    revalidatePath('/inicio/gastos');
  }
}

/**
 * Fetch weekly closure metadata for a specific week
 */
export async function getWeeklyClosureAction(
  weekDate: string
): Promise<{ success: boolean; data?: WeeklyClosure; message?: string }> {
  try {
    const docRef = doc(db, 'weeklyClosures', weekDate);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      return { success: true, data: { id: snap.id, ...snap.data() } as WeeklyClosure };
    }
    return { success: true, data: undefined };
  } catch (err: any) {
    console.error('Error fetching weekly closure:', err);
    return { success: false, message: err.message };
  }
}

/**
 * Fetch all past weekly closures
 */
export async function getWeeklyClosuresListAction(): Promise<WeeklyClosure[]> {
  try {
    const colRef = collection(db, 'weeklyClosures');
    const q = query(colRef, orderBy('weekDate', 'desc'), limit(52));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as WeeklyClosure));
  } catch (err: any) {
    console.error('Error fetching closures list:', err);
    return [];
  }
}

/**
 * Computes live summary & detail rows for ONE plaza without downloading loans for other plazas
 * or sending 4,444 loan documents to the browser.
 */
export async function getOpenPlazaWeekSummaryAction({
  plazaId,
  weekDate,
}: {
  plazaId: string;
  weekDate: string;
}): Promise<{ success: boolean; data?: PlazaWeekSummaryData; message?: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);

    const [{ plazaPromotoras, localityNamesById }, plansSnap, config, precapturaSnap, settlementsMap] =
      await Promise.all([
        fetchPlazaPromotoras(plazaId),
        getDocs(collection(db, 'loanPlans')),
        getAppConfig(),
        getDoc(doc(db, 'precapturas', `${plazaId}_${normalizedWeekDate}`)),
        fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
      ]);

    const promIds = plazaPromotoras.map((p) => p.id);
    const loans = await fetchLoansByPromotoraIds(promIds);
    const loansByProm = groupLoansByPromotora(loans);
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loanPlansMap = indexLoanPlans(loanPlans);
    const precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
    const nowRef = getMexicoNow();
    const targetCutoffSat = getWeekSaturdayDate(normalizedWeekDate);
    const pendingAccumulation = summarizePlazaPendingAccumulation(
      loans,
      loanPlansMap,
      targetCutoffSat,
      config
    );

    let sumDebe = 0;
    let sumCobrado = 0;
    let sumFalla = 0;
    let sumRecuperado = 0;
    let sumVenta = 0;
    const detailRows: PlazaDetailPromotoraRow[] = [];

    for (const promotora of plazaPromotoras) {
      const pId = promotora.id;
      const saved = settlementsMap.get(`${pId}_${normalizedWeekDate}`);

      if (saved && saved.isClosed) {
        sumDebe += Number(saved.debeEntregar) || 0;
        sumCobrado += Number(saved.total) || 0;
        sumFalla += Number(saved.falla) || 0;
        sumRecuperado += Number(saved.recuperado) || 0;
        sumVenta += Number(saved.venta) || 0;
        detailRows.push(toDetailRow(promotora, localityNamesById, saved, true));
      } else {
        const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
        const precapturaRow = precapturaData?.rows?.[pId];
        const computed = computePromotoraWeekMetrics({
          promotoraId: pId,
          promotoraName: promotora.name,
          targetWeekStr: normalizedWeekDate,
          loans: [],
          loanPlans,
          promotoraLoans: loansByProm.get(pId) || [],
          loanPlansMap,
          nowRef,
          config,
          prevSettlement,
          precapturaRow,
          savedSettlement: saved,
        });

        sumDebe += computed.debeEntregar;
        sumCobrado += computed.total;
        sumFalla += computed.falla;
        sumRecuperado += computed.recuperado;
        sumVenta += computed.venta;
        detailRows.push(toDetailRow(promotora, localityNamesById, computed, false));
      }
    }

    return {
      success: true,
      data: {
        plazaId,
        weekDate: normalizedWeekDate,
        totalPromotoras: plazaPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
        pendingAccumulation,
        detailRows,
      },
    };
  } catch (err: any) {
    console.error('Error getting open plaza summary:', err);
    return { success: false, message: err.message || 'Error al cargar resumen de la plaza.' };
  }
}

/**
 * Fetches frozen settlement breakdown rows for a closed plaza.
 * Zero loans are read unless a promotora is unexpectedly missing a saved settlement doc.
 */
export async function getClosedPlazaDetailAction({
  plazaId,
  weekDate,
}: {
  plazaId: string;
  weekDate: string;
}): Promise<{ success: boolean; detailRows?: PlazaDetailPromotoraRow[]; message?: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const [{ plazaPromotoras, localityNamesById }, settlementsMap] = await Promise.all([
      fetchPlazaPromotoras(plazaId),
      fetchSettlementsForWeeks([normalizedWeekDate]),
    ]);

    const missingPromIds = plazaPromotoras
      .filter((p) => !settlementsMap.has(`${p.id}_${normalizedWeekDate}`))
      .map((p) => p.id);

    let loansByProm = new Map<string, Loan[]>();
    let loanPlans: LoanPlan[] = [];
    let loanPlansMap = new Map<string, LoanPlan>();
    let config: AppConfig | null = null;
    let precapturaData: Precaptura | null = null;
    let prevSettlementsMap = new Map<string, PromotoraSettlement>();
    let nowRef = getMexicoNow();

    if (missingPromIds.length > 0) {
      const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);
      const [missingLoans, plansSnap, cfg, precapturaSnap, prevMap] = await Promise.all([
        fetchLoansByPromotoraIds(missingPromIds),
        getDocs(collection(db, 'loanPlans')),
        getAppConfig(),
        getDoc(doc(db, 'precapturas', `${plazaId}_${normalizedWeekDate}`)),
        fetchSettlementsForWeeks([prevWeekStr]),
      ]);
      loansByProm = groupLoansByPromotora(missingLoans);
      loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
      loanPlansMap = indexLoanPlans(loanPlans);
      config = cfg;
      precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
      prevSettlementsMap = prevMap;
      nowRef = getMexicoNow();
    }

    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);
    const detailRows: PlazaDetailPromotoraRow[] = plazaPromotoras.map((promotora) => {
      const saved = settlementsMap.get(`${promotora.id}_${normalizedWeekDate}`);
      if (saved) {
        return toDetailRow(promotora, localityNamesById, saved, Boolean(saved.isClosed));
      }

      const computed = computePromotoraWeekMetrics({
        promotoraId: promotora.id,
        promotoraName: promotora.name,
        targetWeekStr: normalizedWeekDate,
        loans: [],
        loanPlans,
        promotoraLoans: loansByProm.get(promotora.id) || [],
        loanPlansMap,
        nowRef,
        config,
        prevSettlement: prevSettlementsMap.get(`${promotora.id}_${prevWeekStr}`),
        precapturaRow: precapturaData?.rows?.[promotora.id],
        savedSettlement: undefined,
      });
      return toDetailRow(promotora, localityNamesById, computed, false);
    });

    return { success: true, detailRows };
  } catch (err: any) {
    console.error('Error getting closed plaza detail:', err);
    return { success: false, message: err.message || 'Error al cargar el detalle de la plaza.' };
  }
}

/**
 * Closes and freezes financial records for a single Plaza
 */
export async function executePlazaClosureAction({
  plazaId,
  weekDate,
  username,
}: {
  plazaId: string;
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const closureCtx = await fetchClosureContext();
    const openPrevious = getPreviousOpenWeeksForPlaza(
      plazaId,
      normalizedWeekDate,
      closureCtx.closures,
      closureCtx.closureStartWeek
    );
    if (openPrevious.length > 0) {
      return {
        success: false,
        message: `No se puede cerrar la semana ${formatWeekLabelDMY(normalizedWeekDate)} para esta plaza porque existe una semana anterior abierta (${formatWeekLabelDMY(openPrevious[0])}). Cierra primero las semanas anteriores en orden.`,
      };
    }

    const calendarSatStr = toWeekStr(getSaturdayOfWeek(getMexicoNow()));
    const maxClosableWeek = addWeeksToWeekStr(calendarSatStr, 1);
    if (normalizedWeekDate > maxClosableWeek) {
      return {
        success: false,
        message: `No se puede cerrar la semana futura ${formatWeekLabelDMY(normalizedWeekDate)}. Solo puedes cerrar hasta el sábado siguiente (${formatWeekLabelDMY(maxClosableWeek)}).`,
      };
    }

    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);
    const config = closureCtx.config;

    // 1. Fetch plaza structure, plans, precaptura, settlements, and plazas count in parallel
    const [
      { plazaPromotoras },
      plansSnap,
      precapturaSnap,
      settlementsMap,
      allPlazasSnap,
    ] = await Promise.all([
      fetchPlazaPromotoras(plazaId),
      getDocs(collection(db, 'loanPlans')),
      getDoc(doc(db, 'precapturas', `${plazaId}_${normalizedWeekDate}`)),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
      getDocs(collection(db, 'plazas')),
    ]);

    const promIds = plazaPromotoras.map((p) => p.id);
    const loans = await fetchLoansByPromotoraIds(promIds);
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loanPlansMap = indexLoanPlans(loanPlans);
    const targetCutoffSat = getWeekSaturdayDate(normalizedWeekDate);
    const pendingAcc = summarizePlazaPendingAccumulation(
      loans,
      loanPlansMap,
      targetCutoffSat,
      config
    );
    if (pendingAcc.pendingLoansCount > 0) {
      return {
        success: false,
        message: `No se puede cerrar la semana ${formatWeekLabelDMY(normalizedWeekDate)} para esta plaza porque aún tiene ${pendingAcc.pendingLoansCount} préstamo(s) (${pendingAcc.pendingPaymentsCount} abono(s)) sin acumular hasta esa fecha. Acumula primero los pagos de la plaza.`,
      };
    }

    const loansByProm = groupLoansByPromotora(loans);
    const precapturaRef = precapturaSnap.ref;
    const precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
    const nowRef = getMexicoNow();

    // 2. Calculate and freeze settlements in O(L)
    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    let sumDebe = 0;
    let sumCobrado = 0;
    let sumFalla = 0;
    let sumRecuperado = 0;
    let sumVenta = 0;

    for (const promotora of plazaPromotoras) {
      const pId = promotora.id;
      const precapturaRow = precapturaData?.rows?.[pId];
      const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
      const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);

      const settlement = computePromotoraWeekMetrics({
        promotoraId: pId,
        promotoraName: promotora.name,
        targetWeekStr: normalizedWeekDate,
        loans: [],
        loanPlans,
        promotoraLoans: loansByProm.get(pId) || [],
        loanPlansMap,
        nowRef,
        config,
        prevSettlement,
        precapturaRow,
        savedSettlement: curSettlement,
      });

      const frozenSettlement: PromotoraSettlement = {
        ...settlement,
        isClosed: true,
        closedAt: nowIso,
        closedBy: username,
      };

      sumDebe += frozenSettlement.debeEntregar;
      sumCobrado += frozenSettlement.total;
      sumFalla += frozenSettlement.falla;
      sumRecuperado += frozenSettlement.recuperado;
      sumVenta += frozenSettlement.venta;

      const setRef = doc(db, 'promotoraSettlements', frozenSettlement.id);
      const payload = cleanFirestoreData({ ...frozenSettlement, updatedAt: nowIso });
      batchOperations.push((batch) => {
        batch.set(setRef, payload, { merge: true });
      });
    }

    // 3. If Precaptura exists, freeze it
    if (precapturaSnap.exists()) {
      batchOperations.push((batch) => {
        batch.update(precapturaRef, {
          isClosed: true,
          updatedAt: nowIso,
          updatedBy: username,
        });
      });
    }

    // 4. Update WeeklyClosure document using fresh state
    const closureRef = doc(db, 'weeklyClosures', normalizedWeekDate);
    const existingClosure =
      closureCtx.closures.find(
        (c) => toWeekStr(c.weekDate || c.id) === normalizedWeekDate
      ) || null;

    const closedPlazaIds = Array.from(
      new Set([...(existingClosure?.closedPlazaIds || []), plazaId])
    );
    const totalCompanyPlazas = allPlazasSnap.size;
    const isGlobalClosed = closedPlazaIds.length >= totalCompanyPlazas;

    const plazaSummary: PlazaClosureSummary = {
      closedAt: nowIso,
      closedBy: username,
      totalPromotoras: plazaPromotoras.length,
      totalDebeEntregar: sumDebe,
      totalCobrado: sumCobrado,
      totalFalla: sumFalla,
      totalRecuperado: sumRecuperado,
      totalVenta: sumVenta,
    };

    const updatedPlazaClosures = {
      ...(existingClosure?.plazaClosures || {}),
      [plazaId]: plazaSummary,
    };

    const newClosureData: WeeklyClosure = {
      id: normalizedWeekDate,
      weekDate: normalizedWeekDate,
      isGlobalClosed,
      closedPlazaIds,
      plazaClosures: updatedPlazaClosures,
      updatedAt: nowIso,
      updatedBy: username,
      ...(isGlobalClosed && !existingClosure?.globalClosedAt
        ? {
            globalClosedAt: nowIso,
            globalClosedBy: username,
          }
        : {}),
      createdAt: existingClosure?.createdAt || nowIso,
    };

    batchOperations.push((batch) => {
      batch.set(closureRef, cleanFirestoreData(newClosureData), { merge: true });
    });

    await commitBatches(batchOperations);
    revalidateClosurePaths(true);

    return {
      success: true,
      message: `Plaza cerrada exitosamente. ${plazaPromotoras.length} promotoras congeladas y guardadas.`,
    };
  } catch (err: any) {
    console.error('Error executing plaza closure:', err);
    return { success: false, message: err.message || 'Error al ejecutar el cierre de plaza.' };
  }
}

/**
 * Closes and freezes all plazas across the entire company in one call
 */
export async function executeGlobalClosureAction({
  weekDate,
  username,
}: {
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const calendarSatStr = toWeekStr(getSaturdayOfWeek(getMexicoNow()));
    const maxClosableWeek = addWeeksToWeekStr(calendarSatStr, 1);
    if (normalizedWeekDate > maxClosableWeek) {
      return {
        success: false,
        message: `No se puede cerrar la semana futura ${formatWeekLabelDMY(normalizedWeekDate)} más allá de ${formatWeekLabelDMY(maxClosableWeek)}.`,
      };
    }

    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);

    // Fetch closure state + structure + settlements + precapturas in parallel
    const [
      closureCtx,
      plazasSnap,
      localidadesSnap,
      promotorasSnap,
      loansSnap,
      plansSnap,
      precapturasById,
      settlementsMap,
    ] = await Promise.all([
      fetchClosureContext(),
      getDocs(collection(db, 'plazas')),
      getDocs(collection(db, 'localidades')),
      getDocs(collection(db, 'promotoras')),
      getDocs(collection(db, 'loans')),
      getDocs(collection(db, 'loanPlans')),
      fetchPrecapturasForWeeks([normalizedWeekDate]),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
    ]);
    const config = closureCtx.config;

    const plazas = plazasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Plaza));
    const openPreviousGlobal = getPreviousOpenWeeksGlobal(
      normalizedWeekDate,
      closureCtx.closures,
      plazas.map((p) => p.id),
      closureCtx.closureStartWeek
    );
    if (openPreviousGlobal.length > 0) {
      const firstOpen = openPreviousGlobal[0];
      return {
        success: false,
        message: `No se puede cerrar globalmente la semana ${formatWeekLabelDMY(normalizedWeekDate)} porque la semana anterior ${formatWeekLabelDMY(firstOpen.weekDate)} aún tiene plazas abiertas. Cierra primero esa semana.`,
      };
    }

    const localidades = localidadesSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Localidad));
    const promotoras = promotorasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Promotora));
    const loans = loansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));

    const loansByProm = groupLoansByPromotora(loans);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const nowRef = getMexicoNow();
    const targetCutoffSat = getWeekSaturdayDate(normalizedWeekDate);

    const existingGlobalClosure =
      closureCtx.closures.find(
        (c) => toWeekStr(c.weekDate || c.id) === normalizedWeekDate
      ) || null;
    const plazasWithPendingAcc: string[] = [];
    for (const plaza of plazas) {
      if (isPlazaClosedInClosure(existingGlobalClosure, plaza.id)) continue;
      const plazaLocIds = new Set(
        localidades.filter((l) => l.plazaId === plaza.id).map((l) => l.id)
      );
      const pPromIds = new Set(
        promotoras.filter((p) => plazaLocIds.has(p.localidadId)).map((p) => p.id)
      );
      const pLoans = loans.filter((l) => l.promotoraId && pPromIds.has(l.promotoraId));
      const pendingAcc = summarizePlazaPendingAccumulation(
        pLoans,
        loanPlansMap,
        targetCutoffSat,
        config
      );
      if (pendingAcc.pendingLoansCount > 0) {
        plazasWithPendingAcc.push(`${plaza.name} (${pendingAcc.pendingLoansCount})`);
      }
    }
    if (plazasWithPendingAcc.length > 0) {
      return {
        success: false,
        message: `No se puede cerrar globalmente la semana ${formatWeekLabelDMY(normalizedWeekDate)} porque hay plazas con pagos pendientes por acumular: ${plazasWithPendingAcc.join(', ')}. Acumula primero los pagos hasta esa fecha.`,
      };
    }

    const precapturasByPlaza = new Map<string, Precaptura>();
    precapturasById.forEach((p) => {
      precapturasByPlaza.set(p.plazaId, p);
    });

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const plazaClosures: Record<string, PlazaClosureSummary> = {};

    for (const plaza of plazas) {
      const plazaLocIds = new Set(
        localidades.filter((l) => l.plazaId === plaza.id).map((l) => l.id)
      );
      const pPromotoras = promotoras.filter((p) => plazaLocIds.has(p.localidadId));
      const precaptura = precapturasByPlaza.get(plaza.id);

      let sumDebe = 0;
      let sumCobrado = 0;
      let sumFalla = 0;
      let sumRecuperado = 0;
      let sumVenta = 0;

      for (const promotora of pPromotoras) {
        const pId = promotora.id;
        const precapturaRow = precaptura?.rows?.[pId];
        const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
        const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);

        const settlement = computePromotoraWeekMetrics({
          promotoraId: pId,
          promotoraName: promotora.name,
          targetWeekStr: normalizedWeekDate,
          loans: [],
          loanPlans,
          promotoraLoans: loansByProm.get(pId) || [],
          loanPlansMap,
          nowRef,
          config,
          prevSettlement,
          precapturaRow,
          savedSettlement: curSettlement,
        });

        const frozenSettlement: PromotoraSettlement = {
          ...settlement,
          isClosed: true,
          closedAt: nowIso,
          closedBy: username,
        };

        sumDebe += frozenSettlement.debeEntregar;
        sumCobrado += frozenSettlement.total;
        sumFalla += frozenSettlement.falla;
        sumRecuperado += frozenSettlement.recuperado;
        sumVenta += frozenSettlement.venta;

        const setRef = doc(db, 'promotoraSettlements', frozenSettlement.id);
        const payload = cleanFirestoreData({ ...frozenSettlement, updatedAt: nowIso });
        batchOperations.push((batch) => {
          batch.set(setRef, payload, { merge: true });
        });
      }

      plazaClosures[plaza.id] = {
        closedAt: nowIso,
        closedBy: username,
        totalPromotoras: pPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      };

      if (precaptura) {
        const precapturaRef = doc(db, 'precapturas', precaptura.id);
        batchOperations.push((batch) => {
          batch.update(precapturaRef, {
            isClosed: true,
            updatedAt: nowIso,
            updatedBy: username,
          });
        });
      }
    }

    const closureRef = doc(db, 'weeklyClosures', normalizedWeekDate);
    const closureData: WeeklyClosure = {
      id: normalizedWeekDate,
      weekDate: normalizedWeekDate,
      isGlobalClosed: true,
      closedPlazaIds: plazas.map((p) => p.id),
      plazaClosures,
      globalClosedAt: nowIso,
      globalClosedBy: username,
      updatedAt: nowIso,
      updatedBy: username,
      createdAt: nowIso,
    };

    batchOperations.push((batch) => {
      batch.set(closureRef, cleanFirestoreData(closureData), { merge: true });
    });

    await commitBatches(batchOperations);
    revalidateClosurePaths(true);

    return {
      success: true,
      message: `Semana cerrada globalmente. ${promotoras.length} promotoras congeladas en ${plazas.length} plazas.`,
    };
  } catch (err: any) {
    console.error('Error executing global closure:', err);
    return { success: false, message: err.message || 'Error al ejecutar el cierre global.' };
  }
}

/**
 * Reopens a closed Plaza for a specific week and recalculates metrics from live loans
 */
export async function reopenPlazaClosureAction({
  plazaId,
  weekDate,
  username,
}: {
  plazaId: string;
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const closureCtx = await fetchClosureContext();
    const laterClosed = getLaterClosedWeeksForPlaza(
      plazaId,
      normalizedWeekDate,
      closureCtx.closures
    );
    if (laterClosed.length > 0) {
      const latestClosed = laterClosed[laterClosed.length - 1];
      return {
        success: false,
        message: `No se puede reabrir la semana ${formatWeekLabelDMY(normalizedWeekDate)} porque esta plaza ya tiene semanas posteriores cerradas (${laterClosed.map(formatWeekLabelDMY).join(', ')}). Reabre primero desde la semana ${formatWeekLabelDMY(latestClosed)}.`,
      };
    }

    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);
    const config = closureCtx.config;

    const [{ plazaPromotoras }, plansSnap, precapturaSnap, settlementsMap] = await Promise.all([
      fetchPlazaPromotoras(plazaId),
      getDocs(collection(db, 'loanPlans')),
      getDoc(doc(db, 'precapturas', `${plazaId}_${normalizedWeekDate}`)),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
    ]);

    const promIds = plazaPromotoras.map((p) => p.id);
    const loans = await fetchLoansByPromotoraIds(promIds);
    const loansByProm = groupLoansByPromotora(loans);
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loanPlansMap = indexLoanPlans(loanPlans);
    const precapturaRef = precapturaSnap.ref;
    const precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
    const nowRef = getMexicoNow();

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const precapturaUpdates: Record<string, any> = {};
    let sumDebe = 0;
    let sumCobrado = 0;
    let sumFalla = 0;
    let sumRecuperado = 0;
    let sumVenta = 0;

    for (const promotora of plazaPromotoras) {
      const pId = promotora.id;
      const rawPrecapturaRow = precapturaData?.rows?.[pId];
      const precapturaRow = sanitizeLivePrecapturaRow(rawPrecapturaRow);
      const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
      const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);
      const sanitizedCurSettlement = sanitizeLiveSavedSettlement(curSettlement);

      const settlement = computePromotoraWeekMetrics({
        promotoraId: pId,
        promotoraName: promotora.name,
        targetWeekStr: normalizedWeekDate,
        loans: [],
        loanPlans,
        promotoraLoans: loansByProm.get(pId) || [],
        loanPlansMap,
        nowRef,
        config,
        prevSettlement,
        precapturaRow,
        savedSettlement: sanitizedCurSettlement,
      });

      const updatedSettlement: PromotoraSettlement = {
        ...curSettlement,
        ...settlement,
        isClosed: false,
        updatedAt: nowIso,
        updatedBy: username,
      };

      sumDebe += updatedSettlement.debeEntregar;
      sumCobrado += updatedSettlement.total;
      sumFalla += updatedSettlement.falla;
      sumRecuperado += updatedSettlement.recuperado;
      sumVenta += updatedSettlement.venta;

      const setRef = doc(db, 'promotoraSettlements', updatedSettlement.id);
      const cleanSettlement = cleanFirestoreData(updatedSettlement);
      batchOperations.push((batch) => {
        batch.set(setRef, cleanSettlement, { merge: true });
      });

      if (precapturaSnap.exists() && rawPrecapturaRow) {
        collectPrecapturaRowFields(precapturaUpdates, pId, updatedSettlement);
      }
    }

    if (precapturaSnap.exists()) {
      batchOperations.push((batch) => {
        batch.update(precapturaRef, {
          ...precapturaUpdates,
          isClosed: false,
          updatedAt: nowIso,
          updatedBy: username,
        });
      });
    }

    const closureData =
      closureCtx.closures.find(
        (c) => toWeekStr(c.weekDate || c.id) === normalizedWeekDate
      ) || null;
    if (closureData) {
      const closureRef = doc(db, 'weeklyClosures', normalizedWeekDate);
      const nextClosedPlazas = (closureData.closedPlazaIds || []).filter(
        (id) => id !== plazaId
      );
      const nextPlazaClosures = { ...(closureData.plazaClosures || {}) };

      nextPlazaClosures[plazaId] = {
        totalPromotoras: plazaPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      };

      batchOperations.push((batch) => {
        batch.set(
          closureRef,
          cleanFirestoreData({
            ...closureData,
            isGlobalClosed: false,
            closedPlazaIds: nextClosedPlazas,
            plazaClosures: nextPlazaClosures,
            updatedAt: nowIso,
            updatedBy: username,
          }),
          { merge: true }
        );
      });
    }

    await commitBatches(batchOperations);
    revalidateClosurePaths(false);

    return {
      success: true,
      message: 'Plaza reabierta y sincronizada exitosamente con los préstamos actuales.',
    };
  } catch (err: any) {
    console.error('Error reopening plaza closure:', err);
    return { success: false, message: err.message || 'Error al reabrir la plaza.' };
  }
}

/**
 * Reopens an entire week globally across all plazas and recalculates metrics from live loans
 */
export async function reopenGlobalClosureAction({
  weekDate,
  username,
}: {
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const closureCtx = await fetchClosureContext();
    const laterClosed = getLaterClosedWeeksGlobal(normalizedWeekDate, closureCtx.closures);
    if (laterClosed.length > 0) {
      const latestClosed = laterClosed[laterClosed.length - 1];
      return {
        success: false,
        message: `No se puede reabrir globalmente la semana ${formatWeekLabelDMY(normalizedWeekDate)} porque existen semanas posteriores con cierres registrados (${laterClosed.map(formatWeekLabelDMY).join(', ')}). Reabre primero desde la semana ${formatWeekLabelDMY(latestClosed)}.`,
      };
    }

    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);
    const config = closureCtx.config;

    const [
      plazasSnap,
      localidadesSnap,
      promotorasSnap,
      loansSnap,
      plansSnap,
      precapturasById,
      settlementsMap,
    ] = await Promise.all([
      getDocs(collection(db, 'plazas')),
      getDocs(collection(db, 'localidades')),
      getDocs(collection(db, 'promotoras')),
      getDocs(collection(db, 'loans')),
      getDocs(collection(db, 'loanPlans')),
      fetchPrecapturasForWeeks([normalizedWeekDate]),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
    ]);

    const plazas = plazasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Plaza));
    const localidades = localidadesSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Localidad));
    const promotoras = promotorasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Promotora));
    const loans = loansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));

    const loansByProm = groupLoansByPromotora(loans);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const nowRef = getMexicoNow();
    const targetCutoffSat = getWeekSaturdayDate(normalizedWeekDate);

    const existingGlobalClosure =
      closureCtx.closures.find(
        (c) => toWeekStr(c.weekDate || c.id) === normalizedWeekDate
      ) || null;
    const plazasWithPendingAcc: string[] = [];
    for (const plaza of plazas) {
      if (isPlazaClosedInClosure(existingGlobalClosure, plaza.id)) continue;
      const plazaLocIds = new Set(
        localidades.filter((l) => l.plazaId === plaza.id).map((l) => l.id)
      );
      const pPromIds = new Set(
        promotoras.filter((p) => plazaLocIds.has(p.localidadId)).map((p) => p.id)
      );
      const pLoans = loans.filter((l) => l.promotoraId && pPromIds.has(l.promotoraId));
      const pendingAcc = summarizePlazaPendingAccumulation(
        pLoans,
        loanPlansMap,
        targetCutoffSat,
        config
      );
      if (pendingAcc.pendingLoansCount > 0) {
        plazasWithPendingAcc.push(`${plaza.name} (${pendingAcc.pendingLoansCount})`);
      }
    }
    if (plazasWithPendingAcc.length > 0) {
      return {
        success: false,
        message: `No se puede cerrar globalmente la semana ${formatWeekLabelDMY(normalizedWeekDate)} porque hay plazas con pagos pendientes por acumular: ${plazasWithPendingAcc.join(', ')}. Acumula primero los pagos hasta esa fecha.`,
      };
    }

    const precapturasByPlaza = new Map<string, Precaptura>();
    precapturasById.forEach((p) => {
      precapturasByPlaza.set(p.plazaId, p);
    });

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const plazaClosures: Record<string, PlazaClosureSummary> = {};

    for (const plaza of plazas) {
      const plazaLocIds = new Set(
        localidades.filter((l) => l.plazaId === plaza.id).map((l) => l.id)
      );
      const pPromotoras = promotoras.filter((p) => plazaLocIds.has(p.localidadId));
      const precaptura = precapturasByPlaza.get(plaza.id);
      const precapturaUpdates: Record<string, any> = {};

      let sumDebe = 0;
      let sumCobrado = 0;
      let sumFalla = 0;
      let sumRecuperado = 0;
      let sumVenta = 0;

      for (const promotora of pPromotoras) {
        const pId = promotora.id;
        const rawPrecapturaRow = precaptura?.rows?.[pId];
        const precapturaRow = sanitizeLivePrecapturaRow(rawPrecapturaRow);
        const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
        const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);
        const sanitizedCurSettlement = sanitizeLiveSavedSettlement(curSettlement);

        const settlement = computePromotoraWeekMetrics({
          promotoraId: pId,
          promotoraName: promotora.name,
          targetWeekStr: normalizedWeekDate,
          loans: [],
          loanPlans,
          promotoraLoans: loansByProm.get(pId) || [],
          loanPlansMap,
          nowRef,
          config,
          prevSettlement,
          precapturaRow,
          savedSettlement: sanitizedCurSettlement,
        });

        const updatedSettlement: PromotoraSettlement = {
          ...curSettlement,
          ...settlement,
          isClosed: false,
          updatedAt: nowIso,
          updatedBy: username,
        };

        sumDebe += updatedSettlement.debeEntregar;
        sumCobrado += updatedSettlement.total;
        sumFalla += updatedSettlement.falla;
        sumRecuperado += updatedSettlement.recuperado;
        sumVenta += updatedSettlement.venta;

        const setRef = doc(db, 'promotoraSettlements', updatedSettlement.id);
        const cleanSettlement = cleanFirestoreData(updatedSettlement);
        batchOperations.push((batch) => {
          batch.set(setRef, cleanSettlement, { merge: true });
        });

        if (precaptura && rawPrecapturaRow) {
          collectPrecapturaRowFields(precapturaUpdates, pId, updatedSettlement);
        }
      }

      plazaClosures[plaza.id] = {
        totalPromotoras: pPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      };

      if (precaptura) {
        batchOperations.push((batch) => {
          batch.update(doc(db, 'precapturas', precaptura.id), {
            ...precapturaUpdates,
            isClosed: false,
            updatedAt: nowIso,
            updatedBy: username,
          });
        });
      }
    }

    const closureRef = doc(db, 'weeklyClosures', normalizedWeekDate);
    const closureData: WeeklyClosure = {
      id: normalizedWeekDate,
      weekDate: normalizedWeekDate,
      isGlobalClosed: false,
      closedPlazaIds: [],
      plazaClosures,
      updatedAt: nowIso,
      updatedBy: username,
      createdAt: nowIso,
    };

    batchOperations.push((batch) => {
      batch.set(closureRef, cleanFirestoreData(closureData), { merge: true });
    });

    await commitBatches(batchOperations);
    revalidateClosurePaths(false);

    return {
      success: true,
      message:
        'La semana fue reabierta y sincronizada globalmente en todas las plazas con los préstamos actuales.',
    };
  } catch (err: any) {
    console.error('Error reopening global closure:', err);
    return { success: false, message: err.message || 'Error al reabrir la semana globalmente.' };
  }
}

/**
 * Recalcula y sincroniza los valores de UNA plaza para una semana desde préstamos en vivo
 * sin alterar su estado de apertura/cierre. Retorna los datos recalculados para refrescar la UI.
 */
export async function recalculatePlazaWeekAction({
  plazaId,
  weekDate,
  username,
}: {
  plazaId: string;
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string; data?: PlazaWeekSummaryData }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);

    const [
      { plazaPromotoras, localityNamesById },
      plansSnap,
      config,
      precapturaSnap,
      settlementsMap,
      closureSnap,
    ] = await Promise.all([
      fetchPlazaPromotoras(plazaId),
      getDocs(collection(db, 'loanPlans')),
      getAppConfig(),
      getDoc(doc(db, 'precapturas', `${plazaId}_${normalizedWeekDate}`)),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
      getDoc(doc(db, 'weeklyClosures', normalizedWeekDate)),
    ]);

    const promIds = plazaPromotoras.map((p) => p.id);
    const loans = await fetchLoansByPromotoraIds(promIds);
    const loansByProm = groupLoansByPromotora(loans);
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loanPlansMap = indexLoanPlans(loanPlans);
    const precapturaRef = precapturaSnap.ref;
    const precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
    const nowRef = getMexicoNow();
    const targetCutoffSat = getWeekSaturdayDate(normalizedWeekDate);
    const pendingAccumulation = summarizePlazaPendingAccumulation(
      loans,
      loanPlansMap,
      targetCutoffSat,
      config
    );

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const precapturaUpdates: Record<string, any> = {};
    const detailRows: PlazaDetailPromotoraRow[] = [];

    let sumDebe = 0;
    let sumCobrado = 0;
    let sumFalla = 0;
    let sumRecuperado = 0;
    let sumVenta = 0;

    for (const promotora of plazaPromotoras) {
      const pId = promotora.id;
      const rawPrecapturaRow = precapturaData?.rows?.[pId];
      const precapturaRow = sanitizeLivePrecapturaRow(rawPrecapturaRow);
      const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
      const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);
      const sanitizedCurSettlement = sanitizeLiveSavedSettlement(curSettlement);

      const settlement = computePromotoraWeekMetrics({
        promotoraId: pId,
        promotoraName: promotora.name,
        targetWeekStr: normalizedWeekDate,
        loans: [],
        loanPlans,
        promotoraLoans: loansByProm.get(pId) || [],
        loanPlansMap,
        nowRef,
        config,
        prevSettlement,
        precapturaRow,
        savedSettlement: sanitizedCurSettlement,
      });

      const isClosed = curSettlement?.isClosed ?? false;
      const updatedSettlement: PromotoraSettlement = {
        ...curSettlement,
        ...settlement,
        isClosed,
        updatedAt: nowIso,
        updatedBy: username,
      };

      sumDebe += updatedSettlement.debeEntregar;
      sumCobrado += updatedSettlement.total;
      sumFalla += updatedSettlement.falla;
      sumRecuperado += updatedSettlement.recuperado;
      sumVenta += updatedSettlement.venta;

      detailRows.push(toDetailRow(promotora, localityNamesById, updatedSettlement, isClosed));

      const setRef = doc(db, 'promotoraSettlements', updatedSettlement.id);
      const cleanSettlement = cleanFirestoreData(updatedSettlement);
      batchOperations.push((batch) => {
        batch.set(setRef, cleanSettlement, { merge: true });
      });

      if (precapturaSnap.exists() && rawPrecapturaRow) {
        collectPrecapturaRowFields(precapturaUpdates, pId, updatedSettlement);
      }
    }

    if (precapturaSnap.exists() && Object.keys(precapturaUpdates).length > 0) {
      batchOperations.push((batch) => {
        batch.update(precapturaRef, precapturaUpdates);
      });
    }

    if (closureSnap.exists()) {
      const existingClosure = closureSnap.data() as WeeklyClosure;
      const nextPlazaSummary: PlazaClosureSummary = {
        ...(existingClosure?.plazaClosures?.[plazaId] || {}),
        totalPromotoras: plazaPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      };
      batchOperations.push((batch) => {
        batch.set(
          closureSnap.ref,
          cleanFirestoreData({
            plazaClosures: {
              [plazaId]: nextPlazaSummary,
            },
            updatedAt: nowIso,
            updatedBy: username,
          }),
          { merge: true }
        );
      });
    }

    await commitBatches(batchOperations);
    revalidateClosurePaths(false);

    return {
      success: true,
      message: 'Plaza sincronizada exitosamente.',
      data: {
        plazaId,
        weekDate: normalizedWeekDate,
        totalPromotoras: plazaPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
        pendingAccumulation,
        detailRows,
      },
    };
  } catch (err: any) {
    console.error('Error recalculating plaza week:', err);
    return { success: false, message: err.message || 'Error al recalcular la plaza.' };
  }
}

/**
 * Recalcula y sincroniza todos los valores de una semana desde los préstamos en vivo
 * sin alterar el estado de apertura/cierre de las plazas.
 */
export async function recalculateWeekAction({
  weekDate,
  username,
}: {
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);

    const [
      plazasSnap,
      localidadesSnap,
      promotorasSnap,
      loansSnap,
      plansSnap,
      config,
      closureSnap,
      precapturasById,
      settlementsMap,
    ] = await Promise.all([
      getDocs(collection(db, 'plazas')),
      getDocs(collection(db, 'localidades')),
      getDocs(collection(db, 'promotoras')),
      getDocs(collection(db, 'loans')),
      getDocs(collection(db, 'loanPlans')),
      getAppConfig(),
      getDoc(doc(db, 'weeklyClosures', normalizedWeekDate)),
      fetchPrecapturasForWeeks([normalizedWeekDate]),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
    ]);

    const plazas = plazasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Plaza));
    const localidades = localidadesSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Localidad));
    const promotoras = promotorasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Promotora));
    const loans = loansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const closureData = closureSnap.exists() ? (closureSnap.data() as WeeklyClosure) : null;

    const loansByProm = groupLoansByPromotora(loans);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const nowRef = getMexicoNow();

    const precapturasByPlaza = new Map<string, Precaptura>();
    precapturasById.forEach((p) => {
      precapturasByPlaza.set(p.plazaId, p);
    });

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const plazaClosures: Record<string, PlazaClosureSummary> = {
      ...(closureData?.plazaClosures || {}),
    };

    for (const plaza of plazas) {
      const plazaLocIds = new Set(
        localidades.filter((l) => l.plazaId === plaza.id).map((l) => l.id)
      );
      const pPromotoras = promotoras.filter((p) => plazaLocIds.has(p.localidadId));
      const precaptura = precapturasByPlaza.get(plaza.id);
      const precapturaUpdates: Record<string, any> = {};

      let sumDebe = 0;
      let sumCobrado = 0;
      let sumFalla = 0;
      let sumRecuperado = 0;
      let sumVenta = 0;

      for (const promotora of pPromotoras) {
        const pId = promotora.id;
        const rawPrecapturaRow = precaptura?.rows?.[pId];
        const precapturaRow = sanitizeLivePrecapturaRow(rawPrecapturaRow);
        const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
        const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);
        const sanitizedCurSettlement = sanitizeLiveSavedSettlement(curSettlement);

        const settlement = computePromotoraWeekMetrics({
          promotoraId: pId,
          promotoraName: promotora.name,
          targetWeekStr: normalizedWeekDate,
          loans: [],
          loanPlans,
          promotoraLoans: loansByProm.get(pId) || [],
          loanPlansMap,
          nowRef,
          config,
          prevSettlement,
          precapturaRow,
          savedSettlement: sanitizedCurSettlement,
        });

        const isClosed = curSettlement?.isClosed ?? false;
        const updatedSettlement: PromotoraSettlement = {
          ...curSettlement,
          ...settlement,
          isClosed,
          updatedAt: nowIso,
          updatedBy: username,
        };

        sumDebe += updatedSettlement.debeEntregar;
        sumCobrado += updatedSettlement.total;
        sumFalla += updatedSettlement.falla;
        sumRecuperado += updatedSettlement.recuperado;
        sumVenta += updatedSettlement.venta;

        const setRef = doc(db, 'promotoraSettlements', updatedSettlement.id);
        const cleanSettlement = cleanFirestoreData(updatedSettlement);
        batchOperations.push((batch) => {
          batch.set(setRef, cleanSettlement, { merge: true });
        });

        if (precaptura && rawPrecapturaRow) {
          collectPrecapturaRowFields(precapturaUpdates, pId, updatedSettlement);
        }
      }

      if (precaptura && Object.keys(precapturaUpdates).length > 0) {
        batchOperations.push((batch) => {
          batch.update(doc(db, 'precapturas', precaptura.id), precapturaUpdates);
        });
      }

      plazaClosures[plaza.id] = {
        ...(plazaClosures[plaza.id] || {}),
        totalPromotoras: pPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      };
    }

    if (closureSnap.exists()) {
      batchOperations.push((batch) => {
        batch.update(closureSnap.ref, {
          plazaClosures,
          updatedAt: nowIso,
          updatedBy: username,
        });
      });
    }

    await commitBatches(batchOperations);
    revalidateClosurePaths(false);

    return {
      success: true,
      message: 'Semana recalculada y sincronizada exitosamente con los préstamos actuales.',
    };
  } catch (err: any) {
    console.error('Error recalculating week:', err);
    return { success: false, message: err.message || 'Error al recalcular la semana.' };
  }
}

/**
 * Closes a single historical (plazaId, weekDate) pair strictly earlier than closureStartWeek
 * for fast progressive regularization without gateway timeouts.
 */
export async function closeHistoricalPlazaWeekAction({
  plazaId,
  weekDate,
  username,
}: {
  plazaId: string;
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const closureCtx = await fetchClosureContext();
    const anchorWeek = closureCtx.closureStartWeek;

    if (normalizedWeekDate >= anchorWeek) {
      return {
        success: false,
        message: `La semana ${formatWeekLabelDMY(normalizedWeekDate)} no es anterior al inicio de control (${formatWeekLabelDMY(anchorWeek)}).`,
      };
    }

    const existingClosure =
      closureCtx.closures.find(
        (c) => toWeekStr(c.weekDate || c.id) === normalizedWeekDate
      ) || null;
    if (
      isPlazaClosedInClosure(existingClosure, plazaId) &&
      existingClosure?.plazaClosures?.[plazaId]
    ) {
      return {
        success: true,
        message: `Semana histórica ${formatWeekLabelDMY(normalizedWeekDate)} ya estaba cerrada para esta plaza.`,
      };
    }

    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(normalizedWeekDate);
    const config = closureCtx.config;

    const [
      { plazaPromotoras },
      plansSnap,
      precapturaSnap,
      settlementsMap,
      allPlazasSnap,
    ] = await Promise.all([
      fetchPlazaPromotoras(plazaId),
      getDocs(collection(db, 'loanPlans')),
      getDoc(doc(db, 'precapturas', `${plazaId}_${normalizedWeekDate}`)),
      fetchSettlementsForWeeks([prevWeekStr, normalizedWeekDate]),
      getDocs(collection(db, 'plazas')),
    ]);

    const promIds = plazaPromotoras.map((p) => p.id);
    const loans = await fetchLoansByPromotoraIds(promIds);
    const loansByProm = groupLoansByPromotora(loans);
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loanPlansMap = indexLoanPlans(loanPlans);
    const precaptura = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
    const nowRef = getMexicoNow();

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    let sumDebe = 0;
    let sumCobrado = 0;
    let sumFalla = 0;
    let sumRecuperado = 0;
    let sumVenta = 0;

    for (const promotora of plazaPromotoras) {
      const pId = promotora.id;
      const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
      const curSettlement = settlementsMap.get(`${pId}_${normalizedWeekDate}`);
      const precapturaRow = precaptura?.rows?.[pId];

      const computed = computePromotoraWeekMetrics({
        promotoraId: pId,
        promotoraName: promotora.name,
        targetWeekStr: normalizedWeekDate,
        loans: [],
        loanPlans,
        promotoraLoans: loansByProm.get(pId) || [],
        loanPlansMap,
        nowRef,
        config,
        prevSettlement,
        precapturaRow,
        savedSettlement: curSettlement,
      });

      const frozenSettlement: PromotoraSettlement = {
        ...computed,
        isClosed: true,
        closedAt: curSettlement?.closedAt || nowIso,
        closedBy: curSettlement?.closedBy || username,
      };

      sumDebe += frozenSettlement.debeEntregar;
      sumCobrado += frozenSettlement.total;
      sumFalla += frozenSettlement.falla;
      sumRecuperado += frozenSettlement.recuperado;
      sumVenta += frozenSettlement.venta;

      const setRef = doc(db, 'promotoraSettlements', frozenSettlement.id);
      const cleanSettlement = cleanFirestoreData({ ...frozenSettlement, updatedAt: nowIso });
      batchOperations.push((batch) => {
        batch.set(setRef, cleanSettlement, { merge: true });
      });
    }

    if (precaptura && !precaptura.isClosed) {
      batchOperations.push((batch) => {
        batch.update(precapturaSnap.ref, {
          isClosed: true,
          updatedAt: nowIso,
          updatedBy: username,
        });
      });
    }

    const closedPlazaIds = Array.from(
      new Set([...(existingClosure?.closedPlazaIds || []), plazaId])
    );
    const totalCompanyPlazas = allPlazasSnap.size;
    const isGlobalClosed = closedPlazaIds.length >= totalCompanyPlazas;

    const updatedPlazaClosures: Record<string, PlazaClosureSummary> = {
      ...(existingClosure?.plazaClosures || {}),
      [plazaId]: {
        closedAt: existingClosure?.plazaClosures?.[plazaId]?.closedAt || nowIso,
        closedBy: existingClosure?.plazaClosures?.[plazaId]?.closedBy || username,
        totalPromotoras: plazaPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      },
    };

    const closureRef = doc(db, 'weeklyClosures', normalizedWeekDate);
    const updatedClosure: WeeklyClosure = {
      id: normalizedWeekDate,
      weekDate: normalizedWeekDate,
      isGlobalClosed,
      closedPlazaIds,
      plazaClosures: updatedPlazaClosures,
      ...(isGlobalClosed
        ? {
            globalClosedAt: existingClosure?.globalClosedAt || nowIso,
            globalClosedBy: existingClosure?.globalClosedBy || username,
          }
        : {}),
      updatedAt: nowIso,
      updatedBy: username,
      createdAt: existingClosure?.createdAt || nowIso,
    };

    batchOperations.push((batch) => {
      batch.set(closureRef, cleanFirestoreData(updatedClosure), { merge: true });
    });

    await commitBatches(batchOperations);
    revalidateClosurePaths(false);

    return {
      success: true,
      message: `Semana histórica ${formatWeekLabelDMY(normalizedWeekDate)} cerrada para la plaza.`,
    };
  } catch (err: any) {
    console.error('Error closing historical plaza week:', err);
    return {
      success: false,
      message: err.message || 'Error al cerrar semana histórica para la plaza.',
    };
  }
}

/**
 * Batch-closes pending historical weeks strictly earlier than closureStartWeek
 * so old open weeks can be regularized cleanly in Cierre Semanal.
 */
export async function closeHistoricalWeeksBatchAction({
  weekDates,
  username,
}: {
  weekDates: string[];
  username: string;
}): Promise<{ success: boolean; message: string; closedWeeksCount?: number }> {
  try {
    const closureCtx = await fetchClosureContext();
    const anchorWeek = closureCtx.closureStartWeek;
    const targetWeeks = Array.from(
      new Set((weekDates || []).map((w) => toWeekStr(w)).filter((w) => w < anchorWeek))
    ).sort();

    if (targetWeeks.length === 0) {
      return {
        success: false,
        message: 'No hay semanas históricas anteriores al inicio de control por cerrar.',
      };
    }

    const allSettlementWeeks = Array.from(
      new Set(targetWeeks.flatMap((w) => [w, getPreviousSaturdayStr(w)]))
    );

    const nowIso = new Date().toISOString();
    const [
      plazasSnap,
      localidadesSnap,
      promotorasSnap,
      loansSnap,
      plansSnap,
      precapturaByKey,
      settlementsMap,
    ] = await Promise.all([
      getDocs(collection(db, 'plazas')),
      getDocs(collection(db, 'localidades')),
      getDocs(collection(db, 'promotoras')),
      getDocs(collection(db, 'loans')),
      getDocs(collection(db, 'loanPlans')),
      fetchPrecapturasForWeeks(targetWeeks),
      fetchSettlementsForWeeks(allSettlementWeeks),
    ]);

    const plazas = plazasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Plaza));
    const localidades = localidadesSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Localidad));
    const promotoras = promotorasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Promotora));
    const loans = loansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const config = closureCtx.config;

    const loansByProm = groupLoansByPromotora(loans);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const nowRef = getMexicoNow();

    const existingClosuresByWeek = new Map<string, WeeklyClosure>();
    closureCtx.closures.forEach((c) => {
      existingClosuresByWeek.set(toWeekStr(c.weekDate || c.id), c);
    });

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

    for (const wDate of targetWeeks) {
      const prevW = getPreviousSaturdayStr(wDate);
      const existingClosure = existingClosuresByWeek.get(wDate);
      const nextPlazaClosures: Record<string, PlazaClosureSummary> = {
        ...(existingClosure?.plazaClosures || {}),
      };

      for (const plaza of plazas) {
        const alreadyClosedPlaza = isPlazaClosedInClosure(existingClosure, plaza.id);
        if (alreadyClosedPlaza && existingClosure?.plazaClosures?.[plaza.id]) {
          continue;
        }

        const plazaLocIds = new Set(
          localidades.filter((l) => l.plazaId === plaza.id).map((l) => l.id)
        );
        const pPromotoras = promotoras.filter((p) => plazaLocIds.has(p.localidadId));
        const precaptura = precapturaByKey.get(`${plaza.id}_${wDate}`);

        let sumDebe = 0;
        let sumCobrado = 0;
        let sumFalla = 0;
        let sumRecuperado = 0;
        let sumVenta = 0;

        for (const promotora of pPromotoras) {
          const pId = promotora.id;
          const prevSettlement = settlementsMap.get(`${pId}_${prevW}`);
          const curSettlement = settlementsMap.get(`${pId}_${wDate}`);
          const precapturaRow = precaptura?.rows?.[pId];

          const computed = computePromotoraWeekMetrics({
            promotoraId: pId,
            promotoraName: promotora.name,
            targetWeekStr: wDate,
            loans: [],
            loanPlans,
            promotoraLoans: loansByProm.get(pId) || [],
            loanPlansMap,
            nowRef,
            config,
            prevSettlement,
            precapturaRow,
            savedSettlement: curSettlement,
          });

          const frozenSettlement: PromotoraSettlement = {
            ...computed,
            isClosed: true,
            closedAt: curSettlement?.closedAt || nowIso,
            closedBy: curSettlement?.closedBy || username,
          };
          settlementsMap.set(frozenSettlement.id, frozenSettlement);

          sumDebe += frozenSettlement.debeEntregar;
          sumCobrado += frozenSettlement.total;
          sumFalla += frozenSettlement.falla;
          sumRecuperado += frozenSettlement.recuperado;
          sumVenta += frozenSettlement.venta;

          const setRef = doc(db, 'promotoraSettlements', frozenSettlement.id);
          const cleanSettlement = cleanFirestoreData({
            ...frozenSettlement,
            updatedAt: nowIso,
          });
          batchOperations.push((batch) => {
            batch.set(setRef, cleanSettlement, { merge: true });
          });
        }

        nextPlazaClosures[plaza.id] = {
          closedAt: existingClosure?.plazaClosures?.[plaza.id]?.closedAt || nowIso,
          closedBy: existingClosure?.plazaClosures?.[plaza.id]?.closedBy || username,
          totalPromotoras: pPromotoras.length,
          totalDebeEntregar: sumDebe,
          totalCobrado: sumCobrado,
          totalFalla: sumFalla,
          totalRecuperado: sumRecuperado,
          totalVenta: sumVenta,
        };

        if (precaptura && !precaptura.isClosed) {
          batchOperations.push((batch) => {
            batch.update(doc(db, 'precapturas', precaptura.id), {
              isClosed: true,
              updatedAt: nowIso,
              updatedBy: username,
            });
          });
        }
      }

      const closureRef = doc(db, 'weeklyClosures', wDate);
      const updatedClosure: WeeklyClosure = {
        id: wDate,
        weekDate: wDate,
        isGlobalClosed: true,
        closedPlazaIds: plazas.map((p) => p.id),
        plazaClosures: nextPlazaClosures,
        globalClosedAt: existingClosure?.globalClosedAt || nowIso,
        globalClosedBy: existingClosure?.globalClosedBy || username,
        updatedAt: nowIso,
        updatedBy: username,
        createdAt: existingClosure?.createdAt || nowIso,
      };

      batchOperations.push((batch) => {
        batch.set(closureRef, cleanFirestoreData(updatedClosure), { merge: true });
      });
    }

    await commitBatches(batchOperations);
    revalidateClosurePaths(false);

    return {
      success: true,
      closedWeeksCount: targetWeeks.length,
      message: `Se regularizaron y cerraron ${targetWeeks.length} semanas históricas anteriores al ${formatWeekLabelDMY(anchorWeek)}.`,
    };
  } catch (err: any) {
    console.error('Error closing historical weeks batch:', err);
    return { success: false, message: err.message || 'Error al cerrar semanas históricas.' };
  }
}

/**
 * Accumulates pending/unflagged payments for a single complete Plaza up to `weekDate`.
 * Processes in bounded chunks (`maxLoansPerCall`) so large plazas progress reliably with a UI progress bar and never hit gateway timeouts.
 */
export async function accumulatePlazaPaymentsUntilWeekAction({
  plazaId,
  weekDate,
  userId,
  maxLoansPerCall = 160,
}: {
  plazaId: string;
  weekDate: string;
  userId?: string;
  maxLoansPerCall?: number;
}): Promise<AccumulatePlazaResult> {
  try {
    const normalizedWeekDate = toWeekStr(weekDate);
    const mexicoNow = getMexicoNow();
    const calendarSatStr = toWeekStr(getSaturdayOfWeek(mexicoNow));
    const maxClosableWeek = addWeeksToWeekStr(calendarSatStr, 1);

    if (normalizedWeekDate > maxClosableWeek) {
      return {
        success: false,
        message: `No se pueden acumular pagos para la semana futura ${formatWeekLabelDMY(normalizedWeekDate)} más allá del ${formatWeekLabelDMY(maxClosableWeek)}.`,
        loansProcessed: 0,
        totalPendingLoansBefore: 0,
        remainingLoansCount: 0,
        paymentsAccumulated: 0,
        totalAccumulated: 0,
        hasMore: false,
      };
    }

    const closureCtx = await fetchClosureContext();
    const plazaActiveWeekStr = getActiveOperationalWeekForPlaza(
      plazaId,
      closureCtx.closures,
      mexicoNow,
      closureCtx.closureStartWeek
    );

    if (normalizedWeekDate > plazaActiveWeekStr) {
      return {
        success: false,
        message: `La semana ${formatWeekLabelDMY(normalizedWeekDate)} aún no está habilitada para esta plaza. Primero debes cerrar la semana ${formatWeekLabelDMY(plazaActiveWeekStr)} en Cierre Semanal.`,
        loansProcessed: 0,
        totalPendingLoansBefore: 0,
        remainingLoansCount: 0,
        paymentsAccumulated: 0,
        totalAccumulated: 0,
        hasMore: false,
      };
    }

    const [{ plazaPromotoras }, plansSnap] = await Promise.all([
      fetchPlazaPromotoras(plazaId),
      getDocs(collection(db, 'loanPlans')),
    ]);

    const promIds = plazaPromotoras.map((p) => p.id);
    const loans = await fetchLoansByPromotoraIds(promIds);
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loanPlansMap = indexLoanPlans(loanPlans);
    const penaltyThreshold = getExtraWeekThreshold(closureCtx.config);

    const cutoffSat = getWeekSaturdayDate(normalizedWeekDate);
    const activePlazaSat = getWeekSaturdayDate(plazaActiveWeekStr);

    const pendingItems = [];
    for (const loan of loans) {
      const plan = loanPlansMap.get(loan.loanPlanId);
      const pending = inspectLoanPendingAccumulation(
        loan,
        plan,
        cutoffSat,
        penaltyThreshold,
        activePlazaSat
      );
      if (pending) {
        pendingItems.push(pending);
      }
    }

    const totalPendingLoansBefore = pendingItems.length;
    if (totalPendingLoansBefore === 0) {
      return {
        success: true,
        message: `Todos los pagos hasta el ${formatWeekLabelDMY(normalizedWeekDate)} ya estaban acumulados.`,
        loansProcessed: 0,
        totalPendingLoansBefore: 0,
        remainingLoansCount: 0,
        paymentsAccumulated: 0,
        totalAccumulated: 0,
        hasMore: false,
      };
    }

    const batchItems = pendingItems.slice(0, Math.max(1, maxLoansPerCall));
    const remainingLoansCount = Math.max(0, totalPendingLoansBefore - batchItems.length);
    const hasMore = remainingLoansCount > 0;

    // Fetch ONLY client names referenced in this batch
    const clientIds = Array.from(
      new Set(batchItems.map((item) => item.loan.clientId).filter(Boolean))
    );
    const clientNamesById = new Map<string, string>();
    if (clientIds.length > 0) {
      const clientChunks = chunkArray(clientIds, FIRESTORE_IN_LIMIT);
      const clientSnaps = await Promise.all(
        clientChunks.map((chunk) =>
          getDocs(query(collection(db, 'clients'), where(documentId(), 'in', chunk)))
        )
      );
      clientSnaps.forEach((snap) => {
        snap.docs.forEach((d) => {
          const data = d.data() as Client;
          clientNamesById.set(d.id, data?.name || 'N/A');
        });
      });
    }

    // Dynamic Firestore transaction chunks: <= 35 loans & <= 350 ops per transaction (safely below 500 write limit)
    const txChunks: typeof batchItems[] = [];
    let currentChunk: typeof batchItems = [];
    let currentEstimatedOps = 1; // wallet update

    for (const item of batchItems) {
      const estOpsForLoan = 1 + item.missingAssumedCount;
      if (
        currentChunk.length >= 35 ||
        (currentChunk.length > 0 && currentEstimatedOps + estOpsForLoan > 350)
      ) {
        txChunks.push(currentChunk);
        currentChunk = [];
        currentEstimatedOps = 1;
      }
      currentChunk.push(item);
      currentEstimatedOps += estOpsForLoan;
    }
    if (currentChunk.length > 0) {
      txChunks.push(currentChunk);
    }

    let totalAccumulated = 0;
    let paymentsAccumulated = 0;
    let loansProcessed = 0;
    const nowIso = new Date().toISOString();

    for (const txChunk of txChunks) {
      const result = await runTransaction(db, async (transaction) => {
        const walletRef = doc(db, 'wallet', 'main');
        const [walletSnap, ...loanSnaps] = await Promise.all([
          transaction.get(walletRef),
          ...txChunk.map((item) => transaction.get(doc(db, 'loans', item.loan.id))),
        ]);

        let chunkAccumulated = 0;
        let chunkCount = 0;
        let chunkLoansChanged = 0;
        const updateOps: Array<{ ref: ReturnType<typeof doc>; data: Record<string, any> }> = [];
        const txOps: Array<Record<string, any>> = [];

        for (let i = 0; i < loanSnaps.length; i++) {
          const loanSnap = loanSnaps[i];
          if (!loanSnap.exists()) continue;

          const liveLoan = { id: loanSnap.id, ...(loanSnap.data() as Omit<Loan, 'id'>) } as Loan;
          const plan = loanPlansMap.get(liveLoan.loanPlanId);
          if (!plan) continue;

          const clientName = clientNamesById.get(liveLoan.clientId) || 'N/A';
          const computed = computeLoanAccumulationUpdate({
            loan: liveLoan,
            plan,
            cutoffSat,
            activePlazaSat,
            penaltyThreshold,
            clientName,
            userId,
            nowIso,
          });

          if (computed.changed) {
            updateOps.push({
              ref: loanSnap.ref,
              data: cleanFirestoreData({
                payments: computed.payments,
                status: computed.status,
                hasPenalty: computed.hasPenalty,
              }),
            });
            chunkLoansChanged++;
          }

          if (computed.addedCount > 0) {
            chunkAccumulated += computed.addedAmount;
            chunkCount += computed.addedCount;
            computed.walletTransactions.forEach((wt) => {
              txOps.push({
                ...wt,
                date: new Date(),
              });
            });
          }
        }

        updateOps.forEach((op) => transaction.update(op.ref, op.data));
        txOps.forEach((txData) => {
          const txRef = doc(collection(db, 'walletTransactions'));
          transaction.set(txRef, txData);
        });

        if (chunkAccumulated > 0) {
          if (walletSnap.exists()) {
            transaction.update(walletRef, { balance: increment(chunkAccumulated) });
          } else {
            transaction.set(walletRef, { balance: chunkAccumulated }, { merge: true });
          }
        }

        return { chunkAccumulated, chunkCount, chunkLoansChanged: Math.max(chunkLoansChanged, txChunk.length) };
      });

      totalAccumulated += result.chunkAccumulated;
      paymentsAccumulated += result.chunkCount;
      loansProcessed += result.chunkLoansChanged;
    }

    if (!hasMore) {
      revalidateClosurePaths(true);
    }

    const formattedAmt = new Intl.NumberFormat('es-MX', {
      style: 'currency',
      currency: 'MXN',
    }).format(totalAccumulated);

    return {
      success: true,
      message: hasMore
        ? `Procesados ${loansProcessed} de ${totalPendingLoansBefore} préstamos (${formattedAmt}).`
        : `Se acumularon ${paymentsAccumulated} abono(s) hasta el ${formatWeekLabelDMY(normalizedWeekDate)} por ${formattedAmt}.`,
      loansProcessed,
      totalPendingLoansBefore,
      remainingLoansCount,
      paymentsAccumulated,
      totalAccumulated,
      hasMore,
    };
  } catch (err: any) {
    console.error('Error accumulating plaza payments until week:', err);
    return {
      success: false,
      message: err?.message || 'Error al acumular pagos de la plaza.',
      loansProcessed: 0,
      totalPendingLoansBefore: 0,
      remainingLoansCount: 0,
      paymentsAccumulated: 0,
      totalAccumulated: 0,
      hasMore: false,
    };
  }
}
