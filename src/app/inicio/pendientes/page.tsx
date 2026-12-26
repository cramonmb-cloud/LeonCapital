import { getActiveLoans } from '@/lib/firestore-data';
import {
  getCachedAppConfig,
  getCachedClients,
  getCachedLoanPlans,
  getCachedLocalidades,
  getCachedPlazas,
  getCachedPromotoras,
} from '@/lib/server-cache';
import type { OverdueLoanDetails } from '../cartera-vencida/page';
import { OverduePortfolioClientPage } from '@/components/overdue-portfolio-client-page';
import { getCurrentLoanWeekNumber, getExtraWeekThreshold, doesLoanHavePenalty, isWeekMissedOrRecovered } from '@/lib/utils';

export default async function OverduePortfolioPage() {
    const [loans, clients, loanPlans, plazas, localidades, promotoras, config] = await Promise.all([
        getActiveLoans(),
        getCachedClients(),
        getCachedLoanPlans(),
        getCachedPlazas(),
        getCachedLocalidades(),
        getCachedPromotoras(),
        getCachedAppConfig(),
    ]);

    const penaltyThreshold = getExtraWeekThreshold(config);
    const clientMap = new Map(clients.map(c => [c.id, c]));
    const planMap = new Map(loanPlans.map(p => [p.id, p]));
    const promMap = new Map(promotoras.map(p => [p.id, p]));
    const locMap = new Map(localidades.map(l => [l.id, l]));
    const plazaMap = new Map(plazas.map(p => [p.id, p]));

    const overdueLoansDetails: OverdueLoanDetails[] = loans
        .filter(loan => loan.status !== 'Paid Off' && loan.status !== 'Pagado desde CV' && loan.status !== 'Condonado')
        .map(loan => {
            const client = clientMap.get(loan.clientId);
            const loanPlan = planMap.get(loan.loanPlanId);
            const promotora = loan.promotoraId ? promMap.get(loan.promotoraId) : undefined;
            const localidad = promotora?.localidadId ? locMap.get(promotora.localidadId) : undefined;
            const plaza = localidad?.plazaId ? plazaMap.get(localidad.plazaId) : undefined;

            if (!client || !loanPlan) return null;

            const weeklyPayment = (loan.amount / 1000) * loanPlan.weeklyPaymentRate;
            const baseTerm = loanPlan.termInWeeks;
            const currentLoanWeek = Math.max(1, getCurrentLoanWeekNumber(loan.startDate));
            const isExpired = currentLoanWeek > baseTerm;
            
            let missedCount = 0;
            let totalPaidInBaseTerm = 0;
            let baseArrears = 0;

            // Calcular fallos reales y monto pagado en contrato base
            for (let i = 1; i <= baseTerm; i++) {
                const p = loan.payments.find(pay => pay.weekNumber === i);
                if (p && !p.isReverted) {
                    totalPaidInBaseTerm += p.amount;
                    if (isWeekMissedOrRecovered(p, weeklyPayment)) {
                        missedCount++;
                    }
                    if (p.amount < weeklyPayment) {
                        baseArrears += (weeklyPayment - p.amount);
                    }
                } else if (i < currentLoanWeek) {
                    baseArrears += weeklyPayment;
                }
            }
            const hasPenalty = doesLoanHavePenalty(loan, baseTerm, weeklyPayment, penaltyThreshold);

            let penaltyArrear = 0;
            if (hasPenalty) {
                const penaltyWeekNum = baseTerm + 1;
                const pExtra = loan.payments.find(pay => pay.weekNumber === penaltyWeekNum);
                penaltyArrear = weeklyPayment - (pExtra?.amount || 0);
            }

            const calculatedTotalDue = baseArrears + penaltyArrear;

            // IMPORTANTE: En "Pagos Pendientes" mostramos préstamos vigentes con adeudo
            // (incluye saldo base pendiente y/o semana extra irrevocable por haber alcanzado el umbral de fallos).
            if (!isExpired && (hasPenalty || missedCount > 0) && calculatedTotalDue > 0) {
                return {
                    loan,
                    client,
                    loanPlan,
                    amountDue: calculatedTotalDue,
                    baseArrears,
                    penaltyArrear,
                    missedPayments: missedCount,
                    hasPenalty: true,
                    hierarchy: {
                        plazaId: plaza?.id || 'N/A',
                        plazaName: plaza?.name || 'N/A',
                        localidadId: localidad?.id || 'N/A',
                        localidadName: localidad?.name || 'N/A',
                        promotoraId: promotora?.id || 'N/A',
                        promotoraName: promotora?.name || 'N/A',
                    }
                };
            }
            
            return null;
        })
        .filter((details): details is OverdueLoanDetails => details !== null);

    return (
        <div className="space-y-6">
            <div>
                <h1 className="text-3xl font-bold tracking-tight uppercase">Pagos Pendientes</h1>
            </div>
            <OverduePortfolioClientPage 
                initialOverdueLoans={overdueLoansDetails}
                clients={[]}
                loanPlans={loanPlans}
                plazas={plazas}
                localidades={localidades}
                promotoras={promotoras}
                title="Pagos Pendientes"
            />
        </div>
    );
}