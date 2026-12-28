import type { Loan, LoanPlan, AppConfig, PromotoraSettlement, PrecapturaRow } from '@/lib/types';
import { addWeeksToWeekStr } from '@/lib/closure-utils';
import { getSaturdayOfWeek, getMexicoNow, parseLocalDate, getLoanAbonoSalienteForWeek, getLoanSemanaExtraPaidAmountForWeek, getPaymentCollectionDate, calculateLoanAdelantoEntranteForWeek, calculateLoanRecuperadoForWeek, isLoanHiddenFromSheets, shouldIncludeAbonosSalientesInDebe } from '@/lib/utils';

const MIN_LOAN_START_MS = new Date(2026, 2, 1, 0, 0, 0, 0).getTime(); // 2026-03-01 local

/**
 * Groups loans once by promotoraId (filtering >= 2026-03-01) so multi-promotora loops run in O(L) instead of O(P * L).
 */
export function groupLoansByPromotora(loans: Loan[]): Map<string, Loan[]> {
  const map = new Map<string, Loan[]>();
  for (let i = 0; i < loans.length; i++) {
    const loan = loans[i];
    if (!loan?.promotoraId) continue;
    if (parseLocalDate(loan.startDate).getTime() < MIN_LOAN_START_MS) continue;
    let list = map.get(loan.promotoraId);
    if (!list) {
      list = [];
      map.set(loan.promotoraId, list);
    }
    list.push(loan);
  }
  return map;
}

/**
 * Indexes loan plans once by ID for O(1) lookup.
 */
export function indexLoanPlans(loanPlans: LoanPlan[]): Map<string, LoanPlan> {
  const map = new Map<string, LoanPlan>();
  for (let i = 0; i < loanPlans.length; i++) {
    map.set(loanPlans[i].id, loanPlans[i]);
  }
  return map;
}

/**
 * Returns previous Saturday date string (YYYY-MM-DD)
 */
export function getPreviousSaturdayStr(weekDateStr: string): string {
  return addWeeksToWeekStr(weekDateStr, -1);
}

export interface ComputeMetricsParams {
  promotoraId: string;
  promotoraName: string;
  targetWeekStr: string;
  loans: Loan[];
  loanPlans: LoanPlan[];
  promotoraLoans?: Loan[];
  loanPlansMap?: Map<string, LoanPlan>;
  nowRef?: Date;
  config?: AppConfig | null;
  prevSettlement?: PromotoraSettlement | null;
  precapturaRow?: Partial<PrecapturaRow> | null;
  savedSettlement?: Partial<PromotoraSettlement> | null;
}

/**
 * Computes exact weekly settlement metrics for a promotora, taking into account
 * any precaptura overrides or saved adjustments, and previous week's debt.
 */
export function computePromotoraWeekMetrics({
  promotoraId,
  targetWeekStr,
  loans,
  loanPlans,
  promotoraLoans,
  loanPlansMap,
  nowRef,
  config,
  prevSettlement,
  precapturaRow,
  savedSettlement,
}: ComputeMetricsParams): PromotoraSettlement {
  const targetDate = parseLocalDate(targetWeekStr);
  const weekTime = getSaturdayOfWeek(targetDate).getTime();
  const effectiveNow = nowRef || getMexicoNow();
  const planLookup = loanPlansMap || indexLoanPlans(loanPlans);

  const pLoans = promotoraLoans
    ? promotoraLoans
    : loans.filter(l =>
        l.promotoraId === promotoraId &&
        parseLocalDate(l.startDate).getTime() >= MIN_LOAN_START_MS
      );

  const includeSalientesInDebe = shouldIncludeAbonosSalientesInDebe(config);

  let realDebeEntregar = 0;
  let realGrossDebeEntregar = 0;
  let realAdelSal = 0;
  let realFalla = 0;
  let realEfectivo = 0;
  let realRecuperado = 0;
  let realAdelEnt = 0;
  let realSemExt = 0;
  let realVenta = 0;

  for (let i = 0; i < pLoans.length; i++) {
    const loan = pLoans[i];
    if (isLoanHiddenFromSheets(loan)) continue;
    if (getSaturdayOfWeek(parseLocalDate(loan.startDate)).getTime() === weekTime) {
      realVenta += Number(loan.amount) || 0;
    }

    const plan = planLookup.get(loan.loanPlanId);
    if (!plan) continue;

    const breakdown = getLoanAbonoSalienteForWeek(loan, plan, targetDate, config);
    const targetWeekNumber = breakdown.targetWeekNumber;

    const expectedForLoan = breakdown.isActive ? breakdown.netDebe : 0;
    realDebeEntregar += expectedForLoan;
    if (breakdown.isActive) {
      realGrossDebeEntregar += breakdown.expectedQuota;
      realAdelSal += breakdown.abonoSaliente;
    }

    const payments = loan.payments || [];
    let hasManualPayment = false;
    let manualPaid = 0;

    if (expectedForLoan > 0) {
      for (let j = 0; j < payments.length; j++) {
        const p = payments[j];
        if (p.isReverted || p.paymentType === 'assumed') continue;
        if (p.isAdvance || p.paymentType === 'adelanto_entrante') continue;
        const pCollectionDate = getPaymentCollectionDate(p);
        const regTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : 0;
        if (regTime !== weekTime) continue;
        if (p.weekNumber && p.weekNumber > 0 && p.weekNumber !== targetWeekNumber) continue;

        hasManualPayment = true;
        manualPaid += p.amount;
      }
    }

    // Regla de Negocio CrediControl:
    // Solo se registra Falla si se capturó MANUALMENTE un abono parcial o en $0.
    // Si el pago quedó como "asumido" (paymentType === 'assumed') o no hay captura manual de fallo,
    // se toma como pagado al 100% en efectivo ($0 de falla).
    let loanFalla = 0;
    let loanEfectivo = 0;
    let loanRecuperado = 0;

    if (expectedForLoan > 0) {
      if (hasManualPayment) {
        if (manualPaid < expectedForLoan) {
          loanFalla = expectedForLoan - manualPaid;
          loanEfectivo = manualPaid;
          loanRecuperado = 0;
        } else {
          loanFalla = 0;
          loanEfectivo = expectedForLoan;
          loanRecuperado = manualPaid - expectedForLoan;
        }
      } else {
        // Pago asumido o semana en curso sin captura manual de fallo: no es falla
        loanFalla = 0;
        loanEfectivo = expectedForLoan;
        loanRecuperado = 0;
      }
    }

    realFalla += loanFalla;
    realEfectivo += loanEfectivo;
    realRecuperado += loanRecuperado;

    // Sumar abonos de semanas anteriores marcados como recuperados cobrados en esta semana operativa
    realRecuperado += calculateLoanRecuperadoForWeek(loan, plan, targetDate, targetWeekNumber, expectedForLoan);

    // Adelantos entrantes (excluye Semana Extra > termInWeeks)
    realAdelEnt += calculateLoanAdelantoEntranteForWeek(loan, targetDate, targetWeekNumber, plan.termInWeeks);

    // Semana extra cobrada
    if (loan.status !== 'Overdue' && loan.status !== 'Paid Off' && loan.status !== 'Pagado desde CV' && loan.status !== 'Condonado') {
      realSemExt += getLoanSemanaExtraPaidAmountForWeek(loan, plan, targetDate, config, effectiveNow);
    }
  }

  const prevDebt = prevSettlement ? (Number(prevSettlement.deuda) || 0) : 0;
  const abonoSemanal = includeSalientesInDebe ? realGrossDebeEntregar : realDebeEntregar;
  const netDebeForCash = prevDebt + realDebeEntregar;

  let debeEntregar = prevDebt + abonoSemanal;
  let falla = realFalla;
  let recuperado = realRecuperado;
  let adelEnt = realAdelEnt;
  let adelSal = realAdelSal;
  let semExt = realSemExt;
  let venta = realVenta;
  let comicionPercent = 0;
  let supervisionPercent = 0;
  let comicion = 0;
  let supervision = 0;
  let efectivo = Math.max(0, netDebeForCash - falla);
  let total = efectivo + recuperado;
  let diferencia = total - netDebeForCash;
  let deuda = Math.max(0, netDebeForCash - efectivo);

  const getNetBaseForCash = (debeVal: number, salVal: number) =>
    includeSalientesInDebe ? Math.max(0, debeVal - salVal) : debeVal;

  // Apply precaptura row overrides if present
  if (precapturaRow) {
    if (precapturaRow.debeEntregar !== undefined) debeEntregar = Number(precapturaRow.debeEntregar);
    if (precapturaRow.falla !== undefined) falla = Number(precapturaRow.falla);
    if (precapturaRow.recuperado !== undefined) recuperado = Number(precapturaRow.recuperado);
    if (precapturaRow.venta !== undefined && (Number(precapturaRow.venta) > 0 || realVenta === 0)) {
      venta = Number(precapturaRow.venta);
    }
    if (precapturaRow.comicionPercent !== undefined) comicionPercent = Number(precapturaRow.comicionPercent);
    if (precapturaRow.supervisionPercent !== undefined) supervisionPercent = Number(precapturaRow.supervisionPercent);
    if (precapturaRow.comision !== undefined && Number(precapturaRow.comision) > 0) comicion = Number(precapturaRow.comision);
    else comicion = Math.round(venta * (comicionPercent / 100));
    if (precapturaRow.supervision !== undefined && Number(precapturaRow.supervision) > 0) supervision = Number(precapturaRow.supervision);
    else supervision = Math.round(venta * (supervisionPercent / 100));
    if (precapturaRow.adelantosEntrantes !== undefined) adelEnt = Number(precapturaRow.adelantosEntrantes);
    if (precapturaRow.adelantosSalientes !== undefined) adelSal = Number(precapturaRow.adelantosSalientes);
    if (precapturaRow.semanaExtra !== undefined) semExt = Number(precapturaRow.semanaExtra);

    const effNetBase = getNetBaseForCash(debeEntregar, adelSal);
    efectivo = Math.max(0, effNetBase - falla);
    total = precapturaRow.totalEntregar !== undefined ? Number(precapturaRow.totalEntregar) : (efectivo + recuperado);
    diferencia = precapturaRow.diferencia !== undefined ? Number(precapturaRow.diferencia) : (total - effNetBase);
    deuda = Math.max(0, effNetBase - efectivo);
  } else if (savedSettlement) {
    if (savedSettlement.venta !== undefined && (Number(savedSettlement.venta) > 0 || realVenta === 0)) {
      venta = Number(savedSettlement.venta);
    }
    if (savedSettlement.comicionPercent !== undefined) comicionPercent = Number(savedSettlement.comicionPercent);
    if (savedSettlement.supervisionPercent !== undefined) supervisionPercent = Number(savedSettlement.supervisionPercent);
    if (savedSettlement.comicion !== undefined && Number(savedSettlement.comicion) > 0) comicion = Number(savedSettlement.comicion);
    else comicion = Math.round(venta * (comicionPercent / 100));
    if (savedSettlement.supervision !== undefined && Number(savedSettlement.supervision) > 0) supervision = Number(savedSettlement.supervision);
    else supervision = Math.round(venta * (supervisionPercent / 100));
    
    if (savedSettlement.isClosed && savedSettlement.adelEnt !== undefined && Number(savedSettlement.adelEnt) > 0) {
      adelEnt = Number(savedSettlement.adelEnt);
    } else {
      adelEnt = realAdelEnt;
    }
    if (savedSettlement.isClosed && savedSettlement.adelSal !== undefined && Number(savedSettlement.adelSal) > 0) {
      adelSal = Number(savedSettlement.adelSal);
    } else {
      adelSal = realAdelSal;
    }

    // Respetar debeEntregar guardado si existe, o preservar prevDebt + abonoSemanal
    if (savedSettlement.debeEntregar !== undefined && savedSettlement.isClosed) {
      debeEntregar = Number(savedSettlement.debeEntregar);
    } else {
      debeEntregar = prevDebt + abonoSemanal;
    }

    const effNetBase = savedSettlement.isClosed ? getNetBaseForCash(debeEntregar, adelSal) : netDebeForCash;

    if (savedSettlement.falla !== undefined && savedSettlement.isClosed) {
      falla = Number(savedSettlement.falla);
    }
    if (savedSettlement.isClosed && savedSettlement.recuperado !== undefined && Number(savedSettlement.recuperado) > 0) {
      recuperado = Number(savedSettlement.recuperado);
    } else {
      recuperado = realRecuperado > 0 ? realRecuperado : (savedSettlement.recuperado !== undefined ? Number(savedSettlement.recuperado) : 0);
    }

    if (savedSettlement.efectivo !== undefined && savedSettlement.isClosed) {
      efectivo = Number(savedSettlement.efectivo);
    } else {
      efectivo = Math.max(0, effNetBase - falla);
    }

    if (savedSettlement.total !== undefined && savedSettlement.isClosed) {
      total = Number(savedSettlement.total);
    } else {
      total = efectivo + recuperado;
    }

    if (savedSettlement.diferencia !== undefined && savedSettlement.isClosed) {
      diferencia = Number(savedSettlement.diferencia);
    } else {
      diferencia = total - effNetBase;
    }

    if (savedSettlement.deuda !== undefined && savedSettlement.isClosed) {
      deuda = Number(savedSettlement.deuda);
    } else {
      deuda = Math.max(0, effNetBase - efectivo);
    }

    if (savedSettlement.semExt !== undefined) semExt = Number(savedSettlement.semExt);
  }

  return {
    id: `${promotoraId}_${targetWeekStr}`,
    promotoraId,
    weekDate: targetWeekStr,
    debeEntregar,
    falla,
    efectivo,
    recuperado,
    total,
    diferencia,
    deuda,
    venta,
    comicion,
    comicionPercent,
    supervision,
    supervisionPercent,
    abonoSemanal,
    adelEnt,
    adelSal,
    semExt,
  };
}
