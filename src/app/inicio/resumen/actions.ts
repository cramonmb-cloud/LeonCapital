'use server';

import { db } from '@/lib/firebase';
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  writeBatch,
  query,
  where,
} from 'firebase/firestore';
import { revalidatePath } from 'next/cache';
import type {
  WeeklyClosure,
  PlazaClosureSummary,
  PromotoraSettlement,
  Precaptura,
  Loan,
  LoanPlan,
  Plaza,
  Localidad,
  Promotora,
  Client,
  AppConfig,
} from '@/lib/types';
import {
  computePromotoraWeekMetrics,
  getPreviousSaturdayStr,
  groupLoansByPromotora,
  indexLoanPlans,
} from '@/lib/settlement-calculator';
import { getAppConfig } from '@/lib/firestore-data';
import { getMexicoNow } from '@/lib/utils';

function cleanFirestoreData<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    return obj.map(item => cleanFirestoreData(item)) as unknown as T;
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

const WRITE_BATCH_CHUNK_SIZE = 400;
const FIRESTORE_IN_LIMIT = 30;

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

async function fetchSettlementsByWeeks(weekDates: string[]): Promise<Map<string, PromotoraSettlement>> {
  const uniqueWeeks = Array.from(new Set(weekDates.filter(Boolean)));
  const map = new Map<string, PromotoraSettlement>();
  if (uniqueWeeks.length === 0) return map;

  for (let i = 0; i < uniqueWeeks.length; i += FIRESTORE_IN_LIMIT) {
    const chunk = uniqueWeeks.slice(i, i + FIRESTORE_IN_LIMIT);
    const snap = await getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', 'in', chunk)));
    snap.docs.forEach((d) => {
      const data = d.data() as PromotoraSettlement;
      map.set(d.id, data);
      if (data.promotoraId && data.weekDate) {
        map.set(`${data.promotoraId}_${data.weekDate}`, data);
      }
    });
  }
  return map;
}

/**
 * Computes live loan-derived metrics on the server in O(L) so Resumen never streams 4,444 loans to the browser.
 */
export async function getResumenComputedWeeksAction({
  weekDates,
  mode,
}: {
  weekDates: string[];
  mode: 'hybrid' | 'live';
}): Promise<{
  success: boolean;
  computedByKey?: Record<string, PromotoraSettlement>;
  settlements?: PromotoraSettlement[];
  message?: string;
}> {
  try {
    const uniqueWeeks = Array.from(new Set((weekDates || []).filter(Boolean)));
    if (uniqueWeeks.length === 0) {
      return { success: true, computedByKey: {}, settlements: [] };
    }

    const [promotorasSnap, plansSnap, config, settlementsMap] = await Promise.all([
      getDocs(collection(db, 'promotoras')),
      getDocs(collection(db, 'loanPlans')),
      getAppConfig(),
      fetchSettlementsByWeeks(uniqueWeeks),
    ]);

    const promotoras = promotorasSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Promotora));
    const settlementsList: PromotoraSettlement[] = [];
    const seenSettlementIds = new Set<string>();
    settlementsMap.forEach((s) => {
      if (!seenSettlementIds.has(s.id)) {
        seenSettlementIds.add(s.id);
        settlementsList.push(s);
      }
    });

    // If every promotora in every requested week is closed in hybrid mode, skip reading loans altogether!
    const allClosedInHybrid =
      mode === 'hybrid' &&
      uniqueWeeks.every((w) =>
        promotoras.every((p) => settlementsMap.get(`${p.id}_${w}`)?.isClosed)
      );

    if (allClosedInHybrid) {
      return {
        success: true,
        computedByKey: {},
        settlements: settlementsList,
      };
    }

    const loansSnap = await getDocs(collection(db, 'loans'));
    const loans = loansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LoanPlan));
    const loansByProm = groupLoansByPromotora(loans);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const nowRef = getMexicoNow();

    const computedByKey: Record<string, PromotoraSettlement> = {};

    for (const w of uniqueWeeks) {
      for (const promotora of promotoras) {
        const key = `${promotora.id}_${w}`;
        if (mode === 'hybrid' && settlementsMap.get(key)?.isClosed) continue;

        const computed = computePromotoraWeekMetrics({
          promotoraId: promotora.id,
          promotoraName: promotora.name,
          targetWeekStr: w,
          loans: [],
          loanPlans,
          promotoraLoans: loansByProm.get(promotora.id) || [],
          loanPlansMap,
          nowRef,
          config,
        });
        computedByKey[key] = computed;
      }
    }

    return {
      success: true,
      computedByKey,
      settlements: settlementsList,
    };
  } catch (err: any) {
    console.error('Error computing Resumen metrics on server:', err);
    return { success: false, message: err?.message || 'Error al calcular métricas en servidor.' };
  }
}

/**
 * Fetches loans and client names ONLY for a single promotora when opening the detail modal in Resumen.
 */
export async function getResumenPromotoraLoansAction({
  promotoraId,
}: {
  promotoraId: string;
}): Promise<{
  success: boolean;
  loans?: Loan[];
  clientNamesById?: Record<string, string>;
  message?: string;
}> {
  try {
    if (!promotoraId) return { success: true, loans: [], clientNamesById: {} };

    const loansSnap = await getDocs(
      query(collection(db, 'loans'), where('promotoraId', '==', promotoraId))
    );
    const loans = loansSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Loan));

    const clientIds = Array.from(new Set(loans.map((l) => l.clientId).filter(Boolean)));
    const clientNamesById: Record<string, string> = {};

    for (let i = 0; i < clientIds.length; i += FIRESTORE_IN_LIMIT) {
      const chunk = clientIds.slice(i, i + FIRESTORE_IN_LIMIT);
      const clientSnap = await getDocs(
        query(collection(db, 'clients'), where(documentId(), 'in', chunk))
      );
      clientSnap.docs.forEach((d) => {
        const data = d.data() as Client;
        clientNamesById[d.id] = data?.name || 'Cliente';
      });
    }

    return {
      success: true,
      loans,
      clientNamesById,
    };
  } catch (err: any) {
    console.error('Error fetching promotora detail loans for Resumen:', err);
    return { success: false, message: err?.message || 'Error al cargar préstamos del grupo.' };
  }
}

/**
 * Recalculates and synchronizes all promotora settlement metrics for a specific week from live loans.
 * Updates promotoraSettlements, precapturas, and weeklyClosures in Firestore.
 */
export async function syncResumenWeekAction({
  weekDate,
  username
}: {
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(weekDate);

    const [plazasSnap, localidadesSnap, promotorasSnap, loansSnap, plansSnap, config, closureSnap, settlementsMap] = await Promise.all([
      getDocs(collection(db, 'plazas')),
      getDocs(collection(db, 'localidades')),
      getDocs(collection(db, 'promotoras')),
      getDocs(collection(db, 'loans')),
      getDocs(collection(db, 'loanPlans')),
      getAppConfig(),
      getDoc(doc(db, 'weeklyClosures', weekDate)),
      fetchSettlementsByWeeks([prevWeekStr, weekDate]),
    ]);

    const plazas = plazasSnap.docs.map(d => ({ id: d.id, ...d.data() } as Plaza));
    const localidades = localidadesSnap.docs.map(d => ({ id: d.id, ...d.data() } as Localidad));
    const promotoras = promotorasSnap.docs.map(d => ({ id: d.id, ...d.data() } as Promotora));
    const loans = loansSnap.docs.map(d => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map(d => ({ id: d.id, ...d.data() } as LoanPlan));
    const loansByProm = groupLoansByPromotora(loans);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const nowRef = getMexicoNow();
    const closureData = closureSnap.exists() ? (closureSnap.data() as WeeklyClosure) : null;

    const precapturasSnap = await getDocs(query(collection(db, 'precapturas'), where('weekDate', '==', weekDate)));
    const precapturasByPlaza: Record<string, Precaptura> = {};
    precapturasSnap.docs.forEach(d => {
      const data = d.data() as Precaptura;
      precapturasByPlaza[data.plazaId] = { ...data, id: d.id };
    });

    const batchOperations: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const precapturaUpdates: Record<string, Record<string, any>> = {};
    const plazaClosures: Record<string, PlazaClosureSummary> = { ...(closureData?.plazaClosures || {}) };

    plazas.forEach(plaza => {
      const plazaLocIds = new Set(localidades.filter(l => l.plazaId === plaza.id).map(l => l.id));
      const pPromotoras = promotoras.filter(p => plazaLocIds.has(p.localidadId));
      const precaptura = precapturasByPlaza[plaza.id];

      let sumDebe = 0;
      let sumCobrado = 0;
      let sumFalla = 0;
      let sumRecuperado = 0;
      let sumVenta = 0;

      pPromotoras.forEach(promotora => {
        const pId = promotora.id;
        const rawPrecapturaRow = precaptura?.rows?.[pId];
        const precapturaRow = rawPrecapturaRow ? {
          ...rawPrecapturaRow,
          falla: undefined,
          debeEntregar: undefined, // Recalcular cobranza esperada a partir de los préstamos actuales
          venta: undefined, // Recalcular venta a partir de los préstamos capturados
          comision: undefined,
          supervision: undefined,
        } : undefined;

        const prevSettlement = settlementsMap.get(`${pId}_${prevWeekStr}`);
        const curSettlement = settlementsMap.get(`${pId}_${weekDate}`);
        const sanitizedCurSettlement = curSettlement ? {
          ...curSettlement,
          venta: undefined,
          comicion: undefined,
          supervision: undefined,
        } : undefined;

        const settlement = computePromotoraWeekMetrics({
          promotoraId: pId,
          promotoraName: promotora.name,
          targetWeekStr: weekDate,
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
        batchOperations.push((batch) => {
          batch.set(setRef, cleanFirestoreData(updatedSettlement), { merge: true });
        });

        if (precaptura && rawPrecapturaRow) {
          if (!precapturaUpdates[precaptura.id]) {
            precapturaUpdates[precaptura.id] = {};
          }
          precapturaUpdates[precaptura.id][`rows.${pId}.falla`] = updatedSettlement.falla;
          precapturaUpdates[precaptura.id][`rows.${pId}.efectivo`] = updatedSettlement.efectivo;
          precapturaUpdates[precaptura.id][`rows.${pId}.totalEntregar`] = updatedSettlement.total;
          precapturaUpdates[precaptura.id][`rows.${pId}.diferencia`] = updatedSettlement.diferencia;
          precapturaUpdates[precaptura.id][`rows.${pId}.venta`] = updatedSettlement.venta;
          precapturaUpdates[precaptura.id][`rows.${pId}.comision`] = updatedSettlement.comicion;
          precapturaUpdates[precaptura.id][`rows.${pId}.supervision`] = updatedSettlement.supervision;
        }
      });

      plazaClosures[plaza.id] = {
        ...(plazaClosures[plaza.id] || {}),
        totalPromotoras: pPromotoras.length,
        totalDebeEntregar: sumDebe,
        totalCobrado: sumCobrado,
        totalFalla: sumFalla,
        totalRecuperado: sumRecuperado,
        totalVenta: sumVenta,
      };
    });

    // Batch update precapturas (one update per precaptura doc)
    Object.entries(precapturaUpdates).forEach(([precId, updates]) => {
      batchOperations.push((batch) => {
        batch.update(doc(db, 'precapturas', precId), updates);
      });
    });

    // Create or update WeeklyClosure document
    const closureRef = doc(db, 'weeklyClosures', weekDate);
    const updatedClosure: WeeklyClosure = {
      id: weekDate,
      weekDate,
      isGlobalClosed: closureData?.isGlobalClosed ?? false,
      closedPlazaIds: closureData?.closedPlazaIds || [],
      plazaClosures,
      updatedAt: nowIso,
      updatedBy: username,
      createdAt: closureData?.createdAt || nowIso,
    };

    batchOperations.push((batch) => {
      batch.set(closureRef, cleanFirestoreData(updatedClosure), { merge: true });
    });

    await commitBatches(batchOperations);

    try {
      revalidatePath('/inicio/resumen');
      revalidatePath('/inicio/cierre-semanal');
      revalidatePath('/inicio/debes');
      revalidatePath('/inicio/precaptura');
    } catch {
      // Ignore when running outside Next.js request context
    }

    return { 
      success: true, 
      message: `Semana ${weekDate} sincronizada exitosamente con los préstamos actuales.` 
    };
  } catch (err: any) {
    console.error('Error synchronizing week in Resumen:', err);
    return { success: false, message: err.message || 'Error al sincronizar la semana.' };
  }
}

/**
 * Recalculates and synchronizes multiple weeks in range order (oldest to newest)
 */
export async function syncResumenWeeksRangeAction({
  weekDates,
  username
}: {
  weekDates: string[];
  username: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    if (!weekDates || weekDates.length === 0) {
      return { success: false, message: 'No hay semanas seleccionadas para sincronizar.' };
    }

    const sortedWeeks = [...weekDates].sort((a, b) => a.localeCompare(b));
    let count = 0;

    for (const w of sortedWeeks) {
      const res = await syncResumenWeekAction({ weekDate: w, username });
      if (res.success) count++;
    }

    return {
      success: true,
      message: `${count} semana(s) sincronizada(s) exitosamente.`
    };
  } catch (err: any) {
    console.error('Error synchronizing weeks range in Resumen:', err);
    return { success: false, message: err.message || 'Error al sincronizar el rango de semanas.' };
  }
}

/**
 * Recalculates and updates a single promotora settlement for a specific week
 */
export async function syncSinglePromotoraInResumenAction({
  promotoraId,
  weekDate,
  username
}: {
  promotoraId: string;
  weekDate: string;
  username: string;
}): Promise<{ success: boolean; message: string; settlement?: PromotoraSettlement }> {
  try {
    const nowIso = new Date().toISOString();
    const prevWeekStr = getPreviousSaturdayStr(weekDate);

    const [promSnap, loansSnap, plansSnap, config, prevDocSnap, curDocSnap] = await Promise.all([
      getDoc(doc(db, 'promotoras', promotoraId)),
      getDocs(query(collection(db, 'loans'), where('promotoraId', '==', promotoraId))),
      getDocs(collection(db, 'loanPlans')),
      getAppConfig(),
      getDoc(doc(db, 'promotoraSettlements', `${promotoraId}_${prevWeekStr}`)),
      getDoc(doc(db, 'promotoraSettlements', `${promotoraId}_${weekDate}`))
    ]);

    if (!promSnap.exists()) {
      return { success: false, message: 'No se encontró la promotora.' };
    }

    const promotora = { id: promSnap.id, ...promSnap.data() } as Promotora;
    const loans = loansSnap.docs.map(d => ({ id: d.id, ...d.data() } as Loan));
    const loanPlans = plansSnap.docs.map(d => ({ id: d.id, ...d.data() } as LoanPlan));
    const prevSettlement = prevDocSnap.exists() ? (prevDocSnap.data() as PromotoraSettlement) : null;
    const curSettlement = curDocSnap.exists() ? (curDocSnap.data() as PromotoraSettlement) : null;

    const sanitizedCurSettlement = curSettlement ? {
      ...curSettlement,
      venta: undefined,
      comicion: undefined,
      supervision: undefined,
    } : undefined;

    const settlement = computePromotoraWeekMetrics({
      promotoraId,
      promotoraName: promotora.name,
      targetWeekStr: weekDate,
      loans,
      loanPlans,
      config,
      prevSettlement,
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

    const setRef = doc(db, 'promotoraSettlements', updatedSettlement.id);
    const batch = writeBatch(db);
    batch.set(setRef, cleanFirestoreData(updatedSettlement), { merge: true });

    // Also update in precaptura if present
    if (promotora.localidadId) {
      const locSnap = await getDoc(doc(db, 'localidades', promotora.localidadId));
      if (locSnap.exists()) {
        const plazaId = locSnap.data().plazaId;
        if (plazaId) {
          const precapturaQ = query(
            collection(db, 'precapturas'),
            where('weekDate', '==', weekDate),
            where('plazaId', '==', plazaId)
          );
          const precSnap = await getDocs(precapturaQ);
          if (!precSnap.empty) {
            const precDoc = precSnap.docs[0];
            const precData = precDoc.data();
            if (precData.rows?.[promotoraId]) {
              batch.update(doc(db, 'precapturas', precDoc.id), {
                [`rows.${promotoraId}.falla`]: updatedSettlement.falla,
                [`rows.${promotoraId}.efectivo`]: updatedSettlement.efectivo,
                [`rows.${promotoraId}.totalEntregar`]: updatedSettlement.total,
                [`rows.${promotoraId}.diferencia`]: updatedSettlement.diferencia,
                [`rows.${promotoraId}.venta`]: updatedSettlement.venta,
                [`rows.${promotoraId}.comision`]: updatedSettlement.comicion,
                [`rows.${promotoraId}.supervision`]: updatedSettlement.supervision,
              });
            }
          }
        }
      }
    }

    await batch.commit();

    try {
      revalidatePath('/inicio/resumen');
      revalidatePath('/inicio/cierre-semanal');
      revalidatePath('/inicio/debes');
    } catch {
      // Ignore when running outside Next.js request context
    }

    return {
      success: true,
      message: `Grupo ${promotora.name} sincronizado correctamente.`,
      settlement: updatedSettlement
    };
  } catch (err: any) {
    console.error('Error synchronizing single promotora:', err);
    return { success: false, message: err.message || 'Error al sincronizar el grupo.' };
  }
}
