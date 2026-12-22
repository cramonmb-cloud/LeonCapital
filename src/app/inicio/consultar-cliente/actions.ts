'use server';

import { collection, doc, getDoc, getDocs, query, Timestamp, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { getCachedClients, getCachedLocalidades, getCachedPromotoras } from '@/lib/server-cache';
import type { Client, Loan, Payment } from '@/lib/types';
import { parseLocalDate } from '@/lib/utils';

export interface ConsultarSearchItem {
  loan: Loan;
  client: Client;
  promotoraId?: string;
  localidadId?: string;
  plazaId?: string;
}

export interface ConsultarSearchResponse {
  success: boolean;
  items: ConsultarSearchItem[];
  tooManyNameMatches?: number;
  message?: string;
}

function serializeLoanDoc(docId: string, data: any): Loan {
  const startDate =
    data.startDate instanceof Timestamp
      ? data.startDate.toDate().toISOString()
      : data.startDate?.toDate
        ? data.startDate.toDate().toISOString()
        : data.startDate;

  const createdAt =
    data.createdAt instanceof Timestamp
      ? data.createdAt.toDate().toISOString()
      : data.createdAt?.toDate
        ? data.createdAt.toDate().toISOString()
        : data.createdAt;

  const payments: Payment[] = Array.isArray(data.payments)
    ? data.payments.map((p: any) => ({
        ...p,
        date:
          p?.date instanceof Timestamp
            ? p.date.toDate().toISOString()
            : p?.date?.toDate
              ? p.date.toDate().toISOString()
              : p?.date,
      }))
    : [];

  return {
    id: docId,
    clientId: data.clientId,
    loanPlanId: data.loanPlanId,
    promotoraId: data.promotoraId,
    amount: data.amount,
    startDate,
    status: data.status,
    payments,
    createdAt,
    gestor: data.gestor,
    hasPenalty: data.hasPenalty,
    extraWeekWaived: data.extraWeekWaived,
  };
}

function toUtcDateIso(dateInput: any): string {
  const d = parseLocalDate(dateInput);
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString();
}

export async function searchConsultarClientesAction(params: {
  searchTerm?: string;
  plazaId?: string;
  localidadId?: string;
  promotoraId?: string;
  weekIso?: string;
  isAdmin?: boolean;
  allowedLocalidadIds?: string[];
}): Promise<ConsultarSearchResponse> {
  try {
    const cleanSearch = (params.searchTerm || '').trim().toUpperCase();
    const plazaId = params.plazaId || 'all';
    const localidadId = params.localidadId || 'all';
    const promotoraId = params.promotoraId || 'all';
    const weekIso = params.weekIso || 'all';
    const isAdmin = Boolean(params.isAdmin);
    const allowedLocalidadSet = new Set(params.allowedLocalidadIds || []);

    const hasZoneFilter =
      promotoraId !== 'all' || (plazaId !== 'all' && localidadId !== 'all');

    if (!cleanSearch && !hasZoneFilter) {
      return { success: true, items: [] };
    }

    const [clientsList, promotorasList, localidadesList] = await Promise.all([
      getCachedClients(),
      getCachedPromotoras(),
      getCachedLocalidades(),
    ]);

    const clientMap = new Map<string, Client>(clientsList.map((c) => [c.id, c]));
    const promMap = new Map(promotorasList.map((p) => [p.id, p]));
    const locMap = new Map(localidadesList.map((l) => [l.id, l]));

    const allowedPromotoraIds = new Set<string>();
    if (!isAdmin) {
      for (const p of promotorasList) {
        if (allowedLocalidadSet.has(p.localidadId)) {
          allowedPromotoraIds.add(p.id);
        }
      }
      if (allowedPromotoraIds.size === 0) {
        return { success: true, items: [] };
      }
    }

    const loansCol = collection(db, 'loans');
    let rawLoans: Loan[] = [];

    if (hasZoneFilter) {
      let targetPromIds: string[] = [];
      if (promotoraId !== 'all') {
        targetPromIds = [promotoraId];
      } else {
        targetPromIds = promotorasList
          .filter((p) => p.localidadId === localidadId)
          .map((p) => p.id);
      }

      if (!isAdmin) {
        targetPromIds = targetPromIds.filter((id) => allowedPromotoraIds.has(id));
      }

      if (targetPromIds.length === 0) {
        return { success: true, items: [] };
      }

      const chunks: string[][] = [];
      for (let i = 0; i < targetPromIds.length; i += 30) {
        chunks.push(targetPromIds.slice(i, i + 30));
      }

      const snaps = await Promise.all(
        chunks.map((chunk) => getDocs(query(loansCol, where('promotoraId', 'in', chunk))))
      );
      snaps.forEach((snap) => {
        snap.docs.forEach((d) => {
          rawLoans.push(serializeLoanDoc(d.id, d.data()));
        });
      });
    } else {
      // Name search path (reads cached clients in ~1ms, then fetches strictly matching clientIds)
      const matchedClients = clientsList.filter((c) =>
        (c.name || '').toUpperCase().includes(cleanSearch)
      );

      if (matchedClients.length === 0) {
        return { success: true, items: [] };
      }

      if (matchedClients.length > 600) {
        return {
          success: true,
          items: [],
          tooManyNameMatches: matchedClients.length,
        };
      }

      const clientIds = matchedClients.map((c) => c.id);
      const chunks: string[][] = [];
      for (let i = 0; i < clientIds.length; i += 30) {
        chunks.push(clientIds.slice(i, i + 30));
      }

      const snaps = await Promise.all(
        chunks.map((chunk) => getDocs(query(loansCol, where('clientId', 'in', chunk))))
      );
      snaps.forEach((snap) => {
        snap.docs.forEach((d) => {
          rawLoans.push(serializeLoanDoc(d.id, d.data()));
        });
      });
    }

    const items: ConsultarSearchItem[] = [];
    for (const loan of rawLoans) {
      if (loan.status !== 'Active' && loan.status !== 'Overdue') continue;
      if (!isAdmin && (!loan.promotoraId || !allowedPromotoraIds.has(loan.promotoraId))) {
        continue;
      }

      const client = clientMap.get(loan.clientId);
      if (!client) continue;

      if (cleanSearch && !(client.name || '').toUpperCase().includes(cleanSearch)) {
        continue;
      }

      const prom = loan.promotoraId ? promMap.get(loan.promotoraId) : undefined;
      const loc = prom?.localidadId ? locMap.get(prom.localidadId) : undefined;
      const resolvedPlazaId = loc?.plazaId;

      if (plazaId !== 'all' && resolvedPlazaId !== plazaId) continue;
      if (localidadId !== 'all' && prom?.localidadId !== localidadId) continue;
      if (promotoraId !== 'all' && loan.promotoraId !== promotoraId) continue;
      if (weekIso !== 'all' && toUtcDateIso(loan.startDate) !== weekIso) continue;

      items.push({
        loan,
        client,
        promotoraId: loan.promotoraId,
        localidadId: prom?.localidadId,
        plazaId: resolvedPlazaId,
      });
    }

    items.sort((a, b) => (a.client.name || '').localeCompare(b.client.name || '', 'es', { sensitivity: 'base' }));

    return { success: true, items };
  } catch (err: any) {
    console.error('Error searching clients in consultar-cliente:', err);
    return {
      success: false,
      items: [],
      message: err?.message || 'Error al consultar clientes.',
    };
  }
}

export async function getConsultarLoanByIdAction(loanId: string): Promise<{
  success: boolean;
  loan: Loan | null;
}> {
  try {
    const snap = await getDoc(doc(db, 'loans', loanId));
    if (!snap.exists()) return { success: true, loan: null };
    return { success: true, loan: serializeLoanDoc(snap.id, snap.data()) };
  } catch (err) {
    console.error('Error fetching single loan:', err);
    return { success: false, loan: null };
  }
}
