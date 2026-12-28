'use server';

import {
  collection,
  documentId,
  getDocs,
  query,
  where,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import {
  getCachedAppConfig,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import {
  calculateWeeklyQuota,
  doesLoanHavePenalty,
  getExtraWeekThreshold,
  getPaymentCollectionDate,
  parseEndorsement,
  parseLocalDate,
} from '@/lib/utils';
import type { Client, Loan, LoanPlan, Payment } from '@/lib/types';

export interface PaidLoanExportRow {
  loanId: string;
  plazaId: string;
  plazaName: string;
  localidadId: string;
  localidadName: string;
  promotoraId: string;
  promotoraName: string;
  startDate: string; // YYYY-MM-DD
  paidOffDate: string; // YYYY-MM-DD
  status: string;
  planName: string;
  termInWeeks: number;
  effectiveWeeks: number;
  hadPenalty: boolean;
  loanAmount: number;
  weeklyQuota: number;
  expectedTotal: number;
  totalPaid: number;
  remainingBalance: number;
  gestor: string;
  // Client full details
  clientId: string;
  clientName: string;
  clientPhone: string;
  clientEmail: string;
  clientStreet: string;
  clientNeighborhood: string;
  clientPostalCode: string;
  clientCity: string;
  clientGuarantee: string;
  // Endorsement (Aval) full parsed details
  avalName: string;
  avalPhone: string;
  avalStreet: string;
  avalNeighborhood: string;
  avalPostalCode: string;
  avalCity: string;
  avalGuarantees: string;
  avalRaw: string;
}

export interface SearchPaidLoansParams {
  plazaId: string; // 'all' or specific plazaId
  promotoraId: string; // 'all' or specific promotoraId
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  allowedPlazaIds?: string[];
  allowedLocalidadIds?: string[];
}

export interface SearchPaidLoansResult {
  success: boolean;
  message?: string;
  rows: PaidLoanExportRow[];
  meta: {
    queriedAt: string; // ISO
    startDate: string;
    endDate: string;
    totalLoans: number;
    totalGroups: number;
    totalLoanAmount: number;
    totalPaidAmount: number;
  };
}

const PAID_STATUSES = ['Paid Off', 'Pagado desde CV'] as const;
const CHUNK_SIZE = 30;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toYmdMexico(raw: any): string {
  if (!raw) return '';
  if (typeof raw === 'string') {
    const plain = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(plain)) return plain;
    const d = new Date(plain);
    if (!isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    }
    return plain.slice(0, 10);
  }
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(raw);
  }
  if (typeof raw?.toDate === 'function') {
    const d = raw.toDate();
    if (d instanceof Date && !isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    }
  }
  return '';
}

function normalizeLoanDoc(id: string, raw: any): Loan {
  const payments: Payment[] = Array.isArray(raw.payments)
    ? raw.payments.map((p: any) => ({
        ...p,
        date:
          typeof p?.date?.toDate === 'function'
            ? p.date.toDate().toISOString()
            : p?.date || '',
        amount: Number(p?.amount) || 0,
        weekNumber: Number(p?.weekNumber) || 0,
      }))
    : [];
  return {
    id,
    clientId: raw.clientId || '',
    loanPlanId: raw.loanPlanId || '',
    promotoraId: raw.promotoraId || '',
    amount: Number(raw.amount) || 0,
    startDate: toYmdMexico(raw.startDate),
    status: raw.status,
    payments,
    gestor: raw.gestor || '',
    hasPenalty: Boolean(raw.hasPenalty),
    extraWeekWaived: Boolean(raw.extraWeekWaived),
  };
}

function getEffectivePaidOffDateYmd(loan: Loan, activePayments: Payment[]): string {
  let latestMs = 0;
  let latestYmd = '';

  for (const p of activePayments) {
    if ((Number(p.amount) || 0) <= 0) continue;

    // Prefer explicit YYYY-MM-DD registeredWeekDate or parsed collection date in MX
    if (p.registeredWeekDate && /^\d{4}-\d{2}-\d{2}$/.test(p.registeredWeekDate)) {
      const ms = parseLocalDate(p.registeredWeekDate).getTime();
      if (ms >= latestMs) {
        latestMs = ms;
        latestYmd = p.registeredWeekDate;
      }
      continue;
    }

    const colDate = getPaymentCollectionDate(p);
    if (colDate && !isNaN(colDate.getTime())) {
      const ymd = toYmdMexico(colDate);
      const ms = parseLocalDate(ymd).getTime();
      if (ms >= latestMs) {
        latestMs = ms;
        latestYmd = ymd;
      }
    }
  }

  return latestYmd || loan.startDate;
}

export async function searchPaidLoansAction(
  params: SearchPaidLoansParams
): Promise<SearchPaidLoansResult> {
  const startDate = (params.startDate || '').trim();
  const endDate = (params.endDate || '').trim();
  const emptyMeta = {
    queriedAt: new Date().toISOString(),
    startDate,
    endDate,
    totalLoans: 0,
    totalGroups: 0,
    totalLoanAmount: 0,
    totalPaidAmount: 0,
  };

  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return {
      success: false,
      message: 'Selecciona una fecha de inicio y una fecha final válidas.',
      rows: [],
      meta: emptyMeta,
    };
  }
  if (startDate > endDate) {
    return {
      success: false,
      message: 'La fecha de inicio no puede ser mayor que la fecha final.',
      rows: [],
      meta: emptyMeta,
    };
  }

  try {
    const [plazas, localidades, promotoras, loanPlans, config] = await Promise.all([
      getCachedPlazas(),
      getCachedLocalidades(),
      getCachedPromotoras(),
      getCachedLoanPlans(),
      getCachedAppConfig(),
    ]);

    const plazaMap = new Map(plazas.map((p) => [p.id, p]));
    const locMap = new Map(localidades.map((l) => [l.id, l]));
    const promMap = new Map(promotoras.map((p) => [p.id, p]));
    const planMap = new Map<string, LoanPlan>(loanPlans.map((lp) => [lp.id, lp]));

    const hasPlazaRestrictions =
      Array.isArray(params.allowedPlazaIds) && params.allowedPlazaIds.length > 0;
    const hasLocRestrictions =
      Array.isArray(params.allowedLocalidadIds) && params.allowedLocalidadIds.length > 0;

    // Determine target promotoras strictly within user filters and permissions
    const targetPromotoras = promotoras.filter((prom) => {
      const loc = locMap.get(prom.localidadId);
      if (hasPlazaRestrictions && (!loc || !params.allowedPlazaIds!.includes(loc.plazaId))) {
        return false;
      }
      if (hasLocRestrictions && !params.allowedLocalidadIds!.includes(prom.localidadId)) {
        return false;
      }
      if (params.plazaId !== 'all' && (!loc || loc.plazaId !== params.plazaId)) {
        return false;
      }
      if (params.promotoraId !== 'all' && prom.id !== params.promotoraId) {
        return false;
      }
      return true;
    });

    if (targetPromotoras.length === 0) {
      return {
        success: true,
        rows: [],
        meta: emptyMeta,
      };
    }

    const targetPromIdSet = new Set(targetPromotoras.map((p) => p.id));

    // Fetch ONLY the loans strictly needed (single 'in' clause per query, no composite index needed)
    let rawLoans: Loan[] = [];
    if (params.promotoraId !== 'all') {
      const snap = await getDocs(
        query(
          collection(db, 'loans'),
          where('promotoraId', '==', params.promotoraId),
          where('status', 'in', [...PAID_STATUSES])
        )
      );
      rawLoans = snap.docs.map((d) => normalizeLoanDoc(d.id, d.data()));
    } else if (params.plazaId !== 'all' || hasPlazaRestrictions || hasLocRestrictions) {
      const chunks = chunkArray(targetPromotoras.map((p) => p.id), CHUNK_SIZE);
      const snaps = await Promise.all(
        chunks.map((chunk) =>
          getDocs(query(collection(db, 'loans'), where('promotoraId', 'in', chunk)))
        )
      );
      for (const snap of snaps) {
        for (const d of snap.docs) {
          const data = d.data();
          if (data?.status === 'Paid Off' || data?.status === 'Pagado desde CV') {
            rawLoans.push(normalizeLoanDoc(d.id, data));
          }
        }
      }
    } else {
      const snap = await getDocs(
        query(collection(db, 'loans'), where('status', 'in', [...PAID_STATUSES]))
      );
      rawLoans = snap.docs.map((d) => normalizeLoanDoc(d.id, d.data()));
    }

    const threshold = getExtraWeekThreshold(config);

    // Filter strictly to paid/liquidated loans with ZERO pending balance and paidOffDate inside range
    interface QualifiedLoan {
      loan: Loan;
      plan: LoanPlan;
      paidOffDate: string;
      weeklyQuota: number;
      hadPenalty: boolean;
      effectiveWeeks: number;
      expectedTotal: number;
      totalPaid: number;
      remainingBalance: number;
    }
    const qualified: QualifiedLoan[] = [];

    for (const loan of rawLoans) {
      if (!loan.promotoraId || !targetPromIdSet.has(loan.promotoraId)) continue;
      if (loan.status !== 'Paid Off' && loan.status !== 'Pagado desde CV') continue;

      const plan = planMap.get(loan.loanPlanId);
      if (!plan) continue;

      const activePayments = (loan.payments || []).filter((p) => !p.isReverted);
      const totalPaid =
        Math.round(activePayments.reduce((s, p) => s + (Number(p.amount) || 0), 0) * 100) / 100;
      if (totalPaid <= 0) continue;

      const weeklyQuota = calculateWeeklyQuota(loan.amount, plan.weeklyPaymentRate, config);
      const hasExtraWeekPaid = activePayments.some(
        (p) =>
          typeof p.weekNumber === 'number' &&
          p.weekNumber > plan.termInWeeks &&
          p.weekNumber !== 999 &&
          (Number(p.amount) || 0) > 0
      );
      const hadPenalty =
        !loan.extraWeekWaived &&
        (Boolean(loan.hasPenalty) ||
          hasExtraWeekPaid ||
          doesLoanHavePenalty(
            { ...loan, status: 'Active' },
            plan.termInWeeks,
            weeklyQuota,
            threshold
          ));

      const effectiveWeeks = plan.termInWeeks + (hadPenalty ? 1 : 0);
      const expectedTotal = Math.round(weeklyQuota * effectiveWeeks * 100) / 100;
      const remainingBalance = Math.max(
        0,
        Math.round((expectedTotal - totalPaid) * 100) / 100
      );

      // Must have zero pending balance / zero shortfall
      if (remainingBalance > 0.01) continue;

      const paidOffDate = getEffectivePaidOffDateYmd(loan, activePayments);
      if (!paidOffDate || paidOffDate < startDate || paidOffDate > endDate) continue;

      qualified.push({
        loan,
        plan,
        paidOffDate,
        weeklyQuota,
        hadPenalty,
        effectiveWeeks,
        expectedTotal,
        totalPaid,
        remainingBalance,
      });
    }

    if (qualified.length === 0) {
      return {
        success: true,
        rows: [],
        meta: emptyMeta,
      };
    }

    // Fetch ONLY the distinct client documents matching qualified loans
    const clientIds = Array.from(new Set(qualified.map((q) => q.loan.clientId).filter(Boolean)));
    const clientMap = new Map<string, Client>();
    if (clientIds.length > 0) {
      const clientChunks = chunkArray(clientIds, CHUNK_SIZE);
      const clientSnaps = await Promise.all(
        clientChunks.map((chunk) =>
          getDocs(query(collection(db, 'clients'), where(documentId(), 'in', chunk)))
        )
      );
      for (const snap of clientSnaps) {
        for (const d of snap.docs) {
          clientMap.set(d.id, { id: d.id, ...d.data() } as Client);
        }
      }
    }

    const rows: PaidLoanExportRow[] = qualified.map((q) => {
      const prom = promMap.get(q.loan.promotoraId || '');
      const loc = prom ? locMap.get(prom.localidadId) : undefined;
      const plaza = loc ? plazaMap.get(loc.plazaId) : undefined;
      const client = clientMap.get(q.loan.clientId);
      const parsedAval = parseEndorsement(client?.endorsement || '');

      return {
        loanId: q.loan.id,
        plazaId: plaza?.id || '',
        plazaName: (plaza?.name || 'SIN PLAZA').toUpperCase(),
        localidadId: loc?.id || '',
        localidadName: (loc?.name || 'SIN LOCALIDAD').toUpperCase(),
        promotoraId: prom?.id || q.loan.promotoraId || 'sin_grupo',
        promotoraName: (prom?.name || 'SIN GRUPO').toUpperCase(),
        startDate: q.loan.startDate,
        paidOffDate: q.paidOffDate,
        status: q.loan.status === 'Pagado desde CV' ? 'Pagado desde CV' : 'Pagado',
        planName: q.plan.name || '',
        termInWeeks: q.plan.termInWeeks,
        effectiveWeeks: q.effectiveWeeks,
        hadPenalty: q.hadPenalty,
        loanAmount: q.loan.amount,
        weeklyQuota: q.weeklyQuota,
        expectedTotal: q.expectedTotal,
        totalPaid: q.totalPaid,
        remainingBalance: q.remainingBalance,
        gestor: q.loan.gestor || '',
        clientId: q.loan.clientId,
        clientName: (client?.name || 'CLIENTE NO ENCONTRADO').toUpperCase(),
        clientPhone: client?.phone || '',
        clientEmail: client?.email || '',
        clientStreet: client?.street || '',
        clientNeighborhood: client?.neighborhood || '',
        clientPostalCode: client?.postalCode || '',
        clientCity: client?.city || '',
        clientGuarantee: client?.guarantee || '',
        avalName: parsedAval.name || '',
        avalPhone: parsedAval.phone || '',
        avalStreet: parsedAval.street || '',
        avalNeighborhood: parsedAval.neighborhood || '',
        avalPostalCode: parsedAval.postalCode || '',
        avalCity: parsedAval.city || '',
        avalGuarantees: parsedAval.guarantees || '',
        avalRaw: client?.endorsement || '',
      };
    });

    rows.sort(
      (a, b) =>
        a.plazaName.localeCompare(b.plazaName) ||
        a.localidadName.localeCompare(b.localidadName) ||
        a.promotoraName.localeCompare(b.promotoraName) ||
        a.paidOffDate.localeCompare(b.paidOffDate) ||
        a.clientName.localeCompare(b.clientName)
    );

    const uniqueGroups = new Set(rows.map((r) => r.promotoraId));
    const totalLoanAmount =
      Math.round(rows.reduce((s, r) => s + r.loanAmount, 0) * 100) / 100;
    const totalPaidAmount =
      Math.round(rows.reduce((s, r) => s + r.totalPaid, 0) * 100) / 100;

    return {
      success: true,
      rows,
      meta: {
        queriedAt: new Date().toISOString(),
        startDate,
        endDate,
        totalLoans: rows.length,
        totalGroups: uniqueGroups.size,
        totalLoanAmount,
        totalPaidAmount,
      },
    };
  } catch (error: any) {
    console.error('Error en searchPaidLoansAction:', error);
    return {
      success: false,
      message: error?.message || 'Error al consultar préstamos pagados/liquidados.',
      rows: [],
      meta: emptyMeta,
    };
  }
}
