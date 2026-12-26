import type { AppConfig, Loan, LoanPlan } from '@/lib/types';
import { addWeeksToWeekStr, formatDateToYMD } from '@/lib/closure-utils';
import {
  doesLoanHavePenalty,
  getCurrentLoanWeekNumber,
  getExtraWeekThreshold,
  getPaymentCollectionDate,
  getSaturdayOfWeek,
} from '@/lib/utils';

export interface LoanPendingAccumulation {
  loan: Loan;
  plan: LoanPlan;
  weeklyPayment: number;
  currentWeekToFill: number;
  missingAssumedCount: number;
  unflaggedExistingCount: number;
  totalPendingCount: number;
  assumedAmount: number;
}

export interface PlazaPendingAccumulationSummary {
  pendingLoansCount: number;
  pendingPaymentsCount: number;
  pendingAssumedAmount: number;
}

export interface LoanAccumulationWalletTxInput {
  type: 'credit';
  amount: number;
  description: string;
  loanId: string;
  clientId: string;
  userId: string | null;
}

export interface ComputedLoanAccumulationUpdate {
  changed: boolean;
  payments: Loan['payments'];
  status: Loan['status'];
  hasPenalty: boolean;
  addedAmount: number;
  addedCount: number;
  walletTransactions: LoanAccumulationWalletTxInput[];
}

/**
 * Inspects whether a loan active in the collection sheet up to `cutoffSat`
 * still has unaccumulated or unrecorded base-term installments.
 * Matches the operational scope (`currentLoanWeek <= term`) and base-term fill
 * rule (`w <= Math.min(targetLoanWeek, realCurrentLoanWeek, plan.termInWeeks)`).
 */
export function inspectLoanPendingAccumulation(
  loan: Loan,
  plan: LoanPlan | undefined,
  cutoffSat: Date,
  penaltyThreshold: number,
  activePlazaSat?: Date
): LoanPendingAccumulation | null {
  if (!plan) return null;
  if (loan.status === 'Paid Off' || loan.status === 'Pagado desde CV' || loan.status === 'Condonado') return null;

  const cutoffSatDate = getSaturdayOfWeek(cutoffSat);
  const loanSat = getSaturdayOfWeek(loan.startDate);
  if (loanSat.getTime() > cutoffSatDate.getTime()) return null;

  const activeSatDate = activePlazaSat ? getSaturdayOfWeek(activePlazaSat) : cutoffSatDate;
  const targetLoanWeek = getCurrentLoanWeekNumber(loanSat, cutoffSatDate);
  const realCurrentLoanWeek = getCurrentLoanWeekNumber(loanSat, activeSatDate);
  const weeklyPayment = (Number(loan.amount || 0) / 1000) * Number(plan.weeklyPaymentRate || 0);
  const hasPenalty = doesLoanHavePenalty(loan, plan.termInWeeks, weeklyPayment, penaltyThreshold, cutoffSatDate);
  const term = plan.termInWeeks + (hasPenalty ? 1 : 0);

  if (targetLoanWeek > term || realCurrentLoanWeek > term) return null;

  const currentWeekToFill = Math.max(0, Math.min(targetLoanWeek, realCurrentLoanWeek, plan.termInWeeks));
  if (currentWeekToFill <= 0) return null;

  const activeByWeek = new Map<number, any>();
  const payments = loan.payments || [];
  for (let i = 0; i < payments.length; i++) {
    const pay = payments[i];
    if (!pay || pay.isReverted) continue;
    if (typeof pay.weekNumber === 'number' && !activeByWeek.has(pay.weekNumber)) {
      activeByWeek.set(pay.weekNumber, pay);
    }
  }

  let missingAssumedCount = 0;
  let unflaggedExistingCount = 0;
  let assumedAmount = 0;

  for (let w = 1; w <= currentWeekToFill; w++) {
    const activePay = activeByWeek.get(w);
    if (!activePay) {
      missingAssumedCount++;
      assumedAmount += weeklyPayment;
    } else if (!activePay.isAccumulated) {
      unflaggedExistingCount++;
    }
  }

  const totalPendingCount = missingAssumedCount + unflaggedExistingCount;
  if (totalPendingCount === 0) return null;

  return {
    loan,
    plan,
    weeklyPayment,
    currentWeekToFill,
    missingAssumedCount,
    unflaggedExistingCount,
    totalPendingCount,
    assumedAmount,
  };
}

export function summarizePlazaPendingAccumulation(
  loans: Loan[],
  loanPlansMap: Map<string, LoanPlan>,
  cutoffSat: Date,
  config?: AppConfig | null,
  activePlazaSat?: Date
): PlazaPendingAccumulationSummary {
  const penaltyThreshold = getExtraWeekThreshold(config);
  let pendingLoansCount = 0;
  let pendingPaymentsCount = 0;
  let pendingAssumedAmount = 0;

  for (let i = 0; i < loans.length; i++) {
    const loan = loans[i];
    const plan = loanPlansMap.get(loan.loanPlanId);
    const pending = inspectLoanPendingAccumulation(loan, plan, cutoffSat, penaltyThreshold, activePlazaSat);
    if (pending) {
      pendingLoansCount++;
      pendingPaymentsCount += pending.totalPendingCount;
      pendingAssumedAmount += pending.assumedAmount;
    }
  }

  return {
    pendingLoansCount,
    pendingPaymentsCount,
    pendingAssumedAmount,
  };
}

/**
 * Computes the exact immutable loan update (payments, status, hasPenalty, wallet credit entries)
 * to formalize all missing or unflagged installments up to `cutoffSat` (never exceeding `activePlazaSat` or `plan.termInWeeks`).
 */
export function computeLoanAccumulationUpdate({
  loan,
  plan,
  cutoffSat,
  activePlazaSat,
  penaltyThreshold,
  clientName,
  userId,
  nowIso = new Date().toISOString(),
}: {
  loan: Loan;
  plan: LoanPlan;
  cutoffSat: Date;
  activePlazaSat: Date;
  penaltyThreshold: number;
  clientName?: string;
  userId?: string;
  nowIso?: string;
}): ComputedLoanAccumulationUpdate {
  const cutoffSatDate = getSaturdayOfWeek(cutoffSat);
  const activeSatDate = getSaturdayOfWeek(activePlazaSat);
  const loanStartSat = getSaturdayOfWeek(loan.startDate);

  const realCurrentLoanWeek = getCurrentLoanWeekNumber(loanStartSat, activeSatDate);
  const targetLoanWeek = getCurrentLoanWeekNumber(loanStartSat, cutoffSatDate);
  const currentWeekToFill = Math.max(0, Math.min(targetLoanWeek, realCurrentLoanWeek, plan.termInWeeks));
  const weeklyPayment = (Number(loan.amount || 0) / 1000) * Number(plan.weeklyPaymentRate || 0);

  const currentPayments = loan.payments || [];
  let hasChanges = false;
  const loanStartWeekStr = formatDateToYMD(loanStartSat);
  const newPayments = currentPayments.map((p) => {
    if (p.isReverted) return p;
    const isAssumedOrRecovered = Boolean(
      p.paymentType === 'assumed' ||
      p.paymentType === 'recovered' ||
      p.isRecovered
    );
    const weekSatMs = loanStartSat.getTime() + p.weekNumber * 7 * 24 * 3600 * 1000;
    const pCollectionDate = getPaymentCollectionDate(p);
    const regTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : weekSatMs;
    const isAdv = !isAssumedOrRecovered && Boolean(p.isAdvance || p.paymentType === 'adelanto_entrante' || regTime < weekSatMs);

    if (p.weekNumber <= currentWeekToFill && !p.isAccumulated) {
      hasChanges = true;
      return {
        ...p,
        isAccumulated: true,
        isAdvance: isAdv,
        paymentType: isAdv ? ('adelanto_entrante' as const) : (p.paymentType || ('regular' as const)),
      };
    }
    if (isAdv && (!p.isAdvance || p.paymentType !== 'adelanto_entrante')) {
      hasChanges = true;
      return {
        ...p,
        isAdvance: true,
        paymentType: 'adelanto_entrante' as const,
      };
    }
    return p;
  });

  let addedAmount = 0;
  let addedCount = 0;
  const walletTransactions: LoanAccumulationWalletTxInput[] = [];

  for (let w = 1; w <= currentWeekToFill; w++) {
    const activeIndex = newPayments.findIndex((p) => p.weekNumber === w && !p.isReverted);
    if (activeIndex < 0) {
      const assumedDueDateIso = `${addWeeksToWeekStr(loanStartWeekStr, w)}T00:00:00.000Z`;
      const assumedPayment = {
        date: assumedDueDateIso,
        amount: weeklyPayment,
        weekNumber: w,
        isAccumulated: true,
        paymentType: 'assumed' as const,
      };
      const revertedIndex = newPayments.findIndex((p) => p.weekNumber === w && p.isReverted);
      if (revertedIndex >= 0) {
        newPayments[revertedIndex] = assumedPayment;
      } else {
        newPayments.push(assumedPayment);
      }

      addedAmount += weeklyPayment;
      addedCount++;
      hasChanges = true;

      walletTransactions.push({
        type: 'credit',
        amount: weeklyPayment,
        description: `Abono asumido (Hoja) de ${clientName || 'N/A'} - Sem ${w}`,
        loanId: loan.id,
        clientId: loan.clientId,
        userId: userId || null,
      });
    }
  }

  const baseTerm = plan.termInWeeks;
  const hasPenalty = doesLoanHavePenalty(
    { ...loan, payments: newPayments },
    baseTerm,
    weeklyPayment,
    penaltyThreshold,
    activeSatDate
  );

  const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
  const totalExpected = totalTerm * weeklyPayment;
  const newTotalPaid = newPayments.reduce(
    (acc, p) => acc + (p.isReverted ? 0 : Number(p.amount) || 0),
    0
  );
  const balance = Math.max(0, totalExpected - newTotalPaid);

  const isExpired = realCurrentLoanWeek > baseTerm + 1;
  const totalPaidInBaseTerm = newPayments
    .filter((p) => p.weekNumber >= 1 && p.weekNumber <= baseTerm && !p.isReverted)
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  let newStatus: Loan['status'] = loan.status;
  if (balance <= 0) {
    newStatus = isExpired && totalPaidInBaseTerm < baseTerm * weeklyPayment ? 'Pagado desde CV' : 'Paid Off';
  } else {
    newStatus = isExpired || realCurrentLoanWeek > totalTerm + 1 ? 'Overdue' : 'Active';
  }

  const penaltyChanged = Boolean(hasPenalty) !== Boolean(loan.hasPenalty);

  return {
    changed: hasChanges || newStatus !== loan.status || penaltyChanged,
    payments: newPayments,
    status: newStatus,
    hasPenalty: Boolean(hasPenalty),
    addedAmount,
    addedCount,
    walletTransactions,
  };
}
