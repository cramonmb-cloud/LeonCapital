'use client';

import { useState, useMemo, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';
import { useRealtimeData } from '@/hooks/use-realtime-data';
import { collection, query, where, onSnapshot, doc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { cn, getSaturdayOfWeek, getMexicoNow, getExtraWeekThreshold, getLoanAbonoSalienteForWeek, isLoanInSemanaExtraForWeek, getLoanSemanaExtraPaidAmountForWeek, getPaymentCollectionDate, calculateLoanAdelantoEntranteForWeek, calculateLoanRecuperadoForWeek } from '@/lib/utils';
import { getActiveOperationalWeekForPlaza, getClosureStartWeek, getMaxActiveOperationalWeekAcrossPlazas, getWeekSaturdayDate, toWeekStr } from '@/lib/closure-utils';
import type { Client, LoanPlan, Loan, Plaza, Localidad, Promotora, PromotoraSettlement, AppConfig, WeeklyClosure } from '@/lib/types';
import { saveSettlementAction, deleteSettlementAction, deleteGroupSettlementsAction } from '@/app/inicio/debes/actions';
import { computePromotoraWeekMetrics } from '@/lib/settlement-calculator';
import { useAuth } from '@/hooks/use-auth';
import { Coins, Download, Save, Loader2, Building, MapPin, Calendar, AlertCircle, Lock, Unlock, RotateCcw, Printer } from 'lucide-react';
import { BorradorDebeModal } from '@/components/borrador-debe-modal';
import type jsPDF from 'jspdf';
import type { UserOptions } from 'jspdf-autotable';
import { loadJsPDF } from '@/lib/export-utils';
import { loadPdfLogoData, drawPdfLogoFit } from '@/lib/weekly-sheet-pdf';

interface jsPDFWithAutoTable extends jsPDF {
  autoTable: (options: UserOptions) => jsPDF;
}

interface DebesNumericInputProps {
  value: number;
  allowZeroDisplay?: boolean;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  onCommit: (nextValue: number) => void;
}

function DebesNumericInput({
  value,
  allowZeroDisplay = false,
  disabled,
  placeholder,
  className,
  onCommit,
}: DebesNumericInputProps) {
  const [draft, setDraft] = useState<string | null>(null);

  const formattedValue = allowZeroDisplay
    ? String(value === undefined ? 0 : value)
    : (value === 0 ? '' : String(value));

  const commitDraft = () => {
    if (draft === null) return;
    const parsed = draft.trim() === '' ? 0 : Number(draft);
    const next = isNaN(parsed) ? 0 : Math.max(0, parsed);
    setDraft(null);
    if (next !== (value ?? 0)) {
      onCommit(next);
    }
  };

  return (
    <Input
      type="number"
      value={draft !== null ? draft : formattedValue}
      onFocus={(e) => {
        setDraft(formattedValue);
        e.target.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commitDraft}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setDraft(null);
          e.currentTarget.blur();
        }
      }}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
    />
  );
}

interface DebesClientPageProps {
  initialClients: Client[];
  initialLoanPlans: LoanPlan[];
  initialPlazas: Plaza[];
  initialLocalidades: Localidad[];
  initialPromotoras: Promotora[];
  initialConfig?: AppConfig | null;
  initialClosures?: WeeklyClosure[];
}

function parseLocalDate(dateInput: any): Date {
  if (!dateInput) return new Date();
  if (dateInput instanceof Date) return dateInput;
  if (typeof dateInput === 'string') {
    const match = dateInput.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      return new Date(year, month, day);
    }
  }
  return new Date(dateInput);
}

export function DebesClientPage({
  initialClients,
  initialLoanPlans,
  initialPlazas,
  initialLocalidades,
  initialPromotoras,
  initialConfig = null,
  initialClosures = [],
}: DebesClientPageProps) {
  const { toast } = useToast();
  const { appUser } = useAuth();
  const isCristobal = appUser?.username?.toLowerCase() === 'cristobal';

  // Selected filters
  const [selectedPlaza, setSelectedPlaza] = useState<string>('');
  const [selectedLocalidad, setSelectedLocalidad] = useState<string>('');
  const [isBorradorModalOpen, setIsBorradorModalOpen] = useState<boolean>(false);

  // Track weeklyClosures & config live to gate selectable weeks per plaza
  const [weeklyClosures, setWeeklyClosures] = useState<WeeklyClosure[]>(initialClosures);
  const [liveConfig, setLiveConfig] = useState<AppConfig | null>(initialConfig);

  useEffect(() => {
    const unsubClosures = onSnapshot(
      collection(db, 'weeklyClosures'),
      (snapshot) => {
        setWeeklyClosures(snapshot.docs.map(d => ({ id: d.id, ...d.data() } as WeeklyClosure)));
      },
      (err) => console.error('Error al escuchar cierres semanales en Debes:', err)
    );
    const unsubConfig = onSnapshot(
      doc(db, 'config', 'main'),
      (snap) => {
        if (snap.exists()) {
          setLiveConfig(snap.data() as AppConfig);
        }
      },
      (err) => console.error('Error al escuchar configuración en Debes:', err)
    );
    return () => {
      unsubClosures();
      unsubConfig();
    };
  }, []);

  const closureStartWeek = useMemo(() => getClosureStartWeek(liveConfig), [liveConfig]);

  const maxSelectableWeekStr = useMemo(() => {
    const nowRef = getMexicoNow();
    if (selectedPlaza) {
      return getActiveOperationalWeekForPlaza(selectedPlaza, weeklyClosures, nowRef, closureStartWeek);
    }
    const plazaIds = initialPlazas.map(p => p.id);
    return getMaxActiveOperationalWeekAcrossPlazas(plazaIds, weeklyClosures, nowRef, closureStartWeek);
  }, [selectedPlaza, weeklyClosures, initialPlazas, closureStartWeek]);

  // Get Saturdays list gated strictly by plaza weekly closure status (newest first)
  const allAvailableWeeks = useMemo(() => {
    const saturdays: Date[] = [];
    const startLimitDate = new Date('2026-07-04T00:00:00');
    const startSaturday = getSaturdayOfWeek(startLimitDate);
    const maxDate = getWeekSaturdayDate(maxSelectableWeekStr);

    const currentTemp = new Date(startSaturday);

    while (currentTemp <= maxDate) {
      saturdays.push(new Date(currentTemp));
      currentTemp.setDate(currentTemp.getDate() + 7);
    }
    return saturdays.sort((a, b) => b.getTime() - a.getTime());
  }, [maxSelectableWeekStr]);

  const [selectedWeek, setSelectedWeek] = useState<string>('');

  // Keep selectedWeek within unlocked weeks for the currently selected plaza
  useEffect(() => {
    if (allAvailableWeeks.length === 0) return;
    const validWeekStrs = allAvailableWeeks.map(w => toWeekStr(w));
    if (!selectedWeek || !validWeekStrs.includes(selectedWeek)) {
      const target = validWeekStrs.includes(maxSelectableWeekStr) ? maxSelectableWeekStr : validWeekStrs[0];
      setSelectedWeek(target);
    }
  }, [allAvailableWeeks, selectedWeek, maxSelectableWeekStr]);

  const activePromotoraIds = useMemo(() => {
    if (selectedLocalidad) {
      return initialPromotoras.filter(p => p.localidadId === selectedLocalidad).map(p => p.id);
    }
    if (!selectedPlaza) return [];
    const locs = initialLocalidades.filter(l => l.plazaId === selectedPlaza);
    const locIds = locs.map(l => l.id);
    const proms = initialPromotoras.filter(p => locIds.includes(p.localidadId));
    return proms.map(p => p.id);
  }, [selectedPlaza, selectedLocalidad, initialLocalidades, initialPromotoras]);

  const dynamicLoansQuery = useMemo(() => {
    const loansCol = collection(db, 'loans');
    if (activePromotoraIds.length === 0) {
      return query(loansCol, where('status', '==', 'NONE'));
    }
    if (activePromotoraIds.length <= 30) {
      return query(loansCol, where('promotoraId', 'in', activePromotoraIds));
    }
    return query(loansCol, where('status', 'in', ['Active', 'Overdue', 'Paid Off']));
  }, [activePromotoraIds]);

  const dynamicSettlementsQuery = useMemo(() => {
    const settlementsCol = collection(db, 'promotoraSettlements');
    if (!selectedWeek) {
      return query(settlementsCol, where('weekDate', '==', 'NONE'));
    }
    const prevDate = new Date(selectedWeek + 'T00:00:00');
    prevDate.setDate(prevDate.getDate() - 7);
    const prevWeekStr = getSaturdayOfWeek(prevDate).toISOString().split('T')[0];
    return query(settlementsCol, where('weekDate', 'in', [selectedWeek, prevWeekStr]));
  }, [selectedWeek]);

  const { data: realtime } = useRealtimeData({
    clients: initialClients,
    loanPlans: initialLoanPlans,
    plazas: initialPlazas,
    localidades: initialLocalidades,
    promotoras: initialPromotoras
  }, {
    enabledCollections: ['loans', 'loanPlans', 'plazas', 'localidades', 'promotoras', 'promotoraSettlements', 'config', 'personal'],
    queries: {
      loans: dynamicLoansQuery,
      promotoraSettlements: dynamicSettlementsQuery
    },
    deps: [activePromotoraIds, selectedWeek]
  });

  // Local overrides for unsaved edits: promotoraId -> overrides
  const [overrides, setOverrides] = useState<Record<string, Partial<PromotoraSettlement>>>({});
  const [savingRowId, setSavingRowId] = useState<string | null>(null);

  // Track rows manually unlocked for editing (only editable by Cristobal)
  const [unlockedRows, setUnlockedRows] = useState<Record<string, boolean>>({});

  const isRowDisabled = (row: any) => {
    if (!row.isSavedInDb) return false;
    return !unlockedRows[row.id];
  };

  // Fallbacks to initial data if realtime data is not yet loaded
  const plazas = useMemo(() => realtime?.plazas || initialPlazas, [realtime?.plazas, initialPlazas]);
  const localidades = useMemo(() => realtime?.localidades || initialLocalidades, [realtime?.localidades, initialLocalidades]);
  const promotoras = useMemo(() => realtime?.promotoras || initialPromotoras, [realtime?.promotoras, initialPromotoras]);
  const loans = useMemo(() => realtime?.loans || [], [realtime?.loans]);
  const loanPlans = useMemo(() => realtime?.loanPlans || initialLoanPlans, [realtime?.loanPlans, initialLoanPlans]);
  const savedSettlements = useMemo(() => realtime?.promotoraSettlements || [], [realtime?.promotoraSettlements]);

  const savedSettlementsMap = useMemo(() => {
    const map = new Map<string, PromotoraSettlement>();
    for (const s of savedSettlements) map.set(s.id, s);
    return map;
  }, [savedSettlements]);

  const loanPlansMap = useMemo(() => {
    const map = new Map<string, LoanPlan>();
    for (const lp of loanPlans) map.set(lp.id, lp);
    return map;
  }, [loanPlans]);

  const loansByPromotora = useMemo(() => {
    const map = new Map<string, Loan[]>();
    for (const l of loans) {
      if (!l.promotoraId) continue;
      let list = map.get(l.promotoraId);
      if (!list) {
        list = [];
        map.set(l.promotoraId, list);
      }
      list.push(l);
    }
    return map;
  }, [loans]);

  const promotoraById = useMemo(() => {
    const map = new Map<string, Promotora>();
    for (const p of promotoras) map.set(p.id, p);
    return map;
  }, [promotoras]);

  const personalById = useMemo(() => {
    const map = new Map<string, any>();
    for (const per of realtime?.personal || []) map.set(per.id, per);
    return map;
  }, [realtime?.personal]);

  // Derived filter chains
  const sortedPlazas = useMemo(() => [...plazas].sort((a, b) => (a?.name || '').localeCompare(b?.name || '')), [plazas]);
  const filteredLocalidades = useMemo(() => 
    localidades.filter(l => l.plazaId === selectedPlaza).sort((a, b) => (a?.name || '').localeCompare(b?.name || '')), 
    [localidades, selectedPlaza]
  );
  const filteredPromotoras = useMemo(() => 
    promotoras.filter(p => p.localidadId === selectedLocalidad).sort((a, b) => (a?.name || '').localeCompare(b?.name || '')), 
    [promotoras, selectedLocalidad]
  );

  const getSemanaExtraCountForPromotora = (pId: string, targetWeekStr: string) => {
    const groupLoans = loansByPromotora.get(pId) || [];
    let total = 0;

    for (const loan of groupLoans) {
      if (loan.status === 'Overdue' || loan.status === 'Paid Off' || loan.status === 'Pagado desde CV') {
        continue;
      }
      const plan = loanPlansMap.get(loan.loanPlanId);
      total += getLoanSemanaExtraPaidAmountForWeek(loan, plan, targetWeekStr, realtime?.config);
    }

    return total;
  };

  const rows = useMemo(() => {
    if (!selectedPlaza || !selectedLocalidad || !selectedWeek) return [];

    const minStartTime = new Date('2026-03-01T00:00:00').getTime();

    return filteredPromotoras.map(promotora => {
      const pId = promotora.id;
      const selectedSettlementId = `${pId}_${selectedWeek}`;
      const directSaved = savedSettlementsMap.get(selectedSettlementId);
      const local = overrides[pId] || {};

      // 1. Direct saved in database and finalized/closed: load instantly with zero calculations!
      if (directSaved && directSaved.isClosed && Object.keys(local).length === 0) {
        return {
          id: directSaved.id,
          promotoraId: pId,
          promotoraName: promotora.name,
          weekDate: selectedWeek,
          debeEntregar: directSaved.debeEntregar ?? 0,
          falla: directSaved.falla ?? 0,
          efectivo: directSaved.efectivo ?? 0,
          recuperado: directSaved.recuperado ?? 0,
          total: directSaved.total ?? 0,
          diferencia: directSaved.diferencia ?? 0,
          deuda: directSaved.deuda ?? 0,
          venta: directSaved.venta ?? 0,
          comicion: directSaved.comicion ?? 0,
          comicionPercent: directSaved.comicionPercent ?? 0,
          supervision: directSaved.supervision ?? 0,
          supervisionPercent: directSaved.supervisionPercent ?? 0,
          abonoSemanal: directSaved.abonoSemanal ?? 0,
          adelEnt: directSaved.adelEnt ?? 0,
          adelSal: directSaved.adelSal ?? 0,
          semExt: directSaved.semExt ?? getSemanaExtraCountForPromotora(pId, selectedWeek),
          isDirty: false,
          isSavedInDb: true,
          isClosed: Boolean(directSaved.isClosed),
        };
      }

      // 2. Fast-path: If previous week is saved, compute only the single current week!
      const prevDate = new Date(selectedWeek + 'T00:00:00');
      prevDate.setDate(prevDate.getDate() - 7);
      const prevWeekStr = getSaturdayOfWeek(prevDate).toISOString().split('T')[0];
      const prevSaved = savedSettlementsMap.get(`${pId}_${prevWeekStr}`);
      const groupLoansAll = loansByPromotora.get(pId) || [];

      if (prevSaved) {
        const computed = computePromotoraWeekMetrics({
          promotoraId: pId,
          promotoraName: promotora.name,
          targetWeekStr: selectedWeek,
          loans: groupLoansAll,
          loanPlans,
          config: realtime?.config,
          prevSettlement: prevSaved,
          savedSettlement: directSaved,
        });

        const debeEntregar = local.debeEntregar !== undefined ? local.debeEntregar : computed.debeEntregar;
        const falla = local.falla !== undefined ? local.falla : computed.falla;
        const recuperado = local.recuperado !== undefined ? local.recuperado : computed.recuperado;
        const efectivo = local.efectivo !== undefined ? local.efectivo : Math.max(0, debeEntregar - falla);
        const total = efectivo + recuperado;
        const diferencia = total - debeEntregar;
        const deuda = local.deuda !== undefined ? local.deuda : Math.max(0, debeEntregar - efectivo);
        const venta = local.venta !== undefined ? local.venta : computed.venta;
        const comicionPercent = local.comicionPercent !== undefined ? local.comicionPercent : (computed.comicionPercent ?? 0);
        const supervisionPercent = local.supervisionPercent !== undefined ? local.supervisionPercent : (computed.supervisionPercent || 0);
        const comicion = local.comicion !== undefined ? local.comicion : Math.round(venta * (comicionPercent / 100));
        const supervision = local.supervision !== undefined ? local.supervision : Math.round(venta * (supervisionPercent / 100));
        const adelEnt = local.adelEnt !== undefined ? local.adelEnt : computed.adelEnt;
        const adelSal = local.adelSal !== undefined ? local.adelSal : computed.adelSal;

        return {
          id: selectedSettlementId,
          promotoraId: pId,
          promotoraName: promotora.name,
          weekDate: selectedWeek,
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
          abonoSemanal: computed.abonoSemanal,
          adelEnt,
          adelSal,
          semExt: getSemanaExtraCountForPromotora(pId, selectedWeek),
          isDirty: Object.keys(local).length > 0,
          isSavedInDb: Boolean(directSaved),
          isClosed: Boolean(directSaved?.isClosed),
        };
      }

      const pLoans = groupLoansAll.filter(l => 
        parseLocalDate(l.startDate).getTime() >= minStartTime
      );
      
      if (pLoans.length === 0) {
        return {
          id: `${pId}_${selectedWeek}`,
          promotoraId: pId,
          promotoraName: promotora.name,
          weekDate: selectedWeek,
          debeEntregar: 0,
          falla: 0,
          efectivo: 0,
          recuperado: 0,
          total: 0,
          diferencia: 0,
          deuda: 0,
          venta: 0,
          comicion: 0,
          comicionPercent: 0,
          abonoSemanal: 0,
          adelEnt: 0,
          adelSal: 0,
          semExt: 0,
          isDirty: false,
          isSavedInDb: false,
        };
      }

      let startSaturday = getSaturdayOfWeek(new Date('2026-07-04T00:00:00'));

      const today = getMexicoNow();
      const currentSaturday = getSaturdayOfWeek(today);
      const targetWeekDate = new Date(selectedWeek + 'T00:00:00');

      if (targetWeekDate.getTime() < startSaturday.getTime()) {
        return {
          id: `${pId}_${selectedWeek}`,
          promotoraId: pId,
          promotoraName: promotora.name,
          weekDate: selectedWeek,
          debeEntregar: 0,
          falla: 0,
          efectivo: 0,
          recuperado: 0,
          total: 0,
          diferencia: 0,
          deuda: 0,
          venta: 0,
          comicion: 0,
          comicionPercent: 0,
          abonoSemanal: 0,
          adelEnt: 0,
          adelSal: 0,
          semExt: 0,
          isDirty: false,
          isSavedInDb: false,
        };
      }

      const saturdays: Date[] = [];
      const maxDate = new Date(Math.max(currentSaturday.getTime(), targetWeekDate.getTime()));
      const currentTemp = new Date(startSaturday);

      while (currentTemp <= maxDate) {
        saturdays.push(new Date(currentTemp));
        currentTemp.setDate(currentTemp.getDate() + 7);
      }
      const filteredSaturdays = saturdays.filter(d => d.getTime() <= maxDate.getTime());
      const chronoWeeks = filteredSaturdays.sort((a, b) => a.getTime() - b.getTime());

      const ventaByWeekTime = new Map<number, number>();
      for (const l of pLoans) {
        const wTime = getSaturdayOfWeek(parseLocalDate(l.startDate)).getTime();
        ventaByWeekTime.set(wTime, (ventaByWeekTime.get(wTime) || 0) + l.amount);
      }

      const computedChronoRows: any[] = [];

      for (let index = 0; index < chronoWeeks.length; index++) {
        const week = chronoWeeks[index];
        const weekStr = week.toISOString().split('T')[0];
        const id = `${pId}_${weekStr}`;
        const saved = savedSettlementsMap.get(id);
        
        const local = (weekStr === selectedWeek) ? (overrides[pId] || {}) : {};
        const weekTime = week.getTime();

        let realDebeEntregar = 0;
        let realAdelSal = 0;
        let realFalla = 0;
        let realEfectivo = 0;
        let realRecuperado = 0;
        let realAdelEnt = 0;

        pLoans.forEach(loan => {
          const plan = loanPlansMap.get(loan.loanPlanId);
          if (!plan) return;

          const breakdown = getLoanAbonoSalienteForWeek(loan, plan, week, realtime?.config);
          const targetWeekNumber = breakdown.targetWeekNumber;

          const expectedForLoan = breakdown.isActive ? breakdown.netDebe : 0;
          realDebeEntregar += expectedForLoan;
          if (breakdown.isActive) {
            realAdelSal += breakdown.abonoSaliente;
          }

          const paymentsInWeek = (loan.payments || []).filter(p => {
            if (p.isReverted) return false;

            const pCollectionDate = getPaymentCollectionDate(p);
            const regTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : 0;

            // El abono debe haberse recaudado físicamente en la semana operativa evaluada
            if (regTime !== weekTime) {
              return false;
            }

            if (p.isAdvance || p.paymentType === 'adelanto_entrante') {
              return false;
            }

            if (p.weekNumber && p.weekNumber > 0) {
              return p.weekNumber === targetWeekNumber;
            }
            return true;
          });
          // Regla de Negocio CrediControl:
          // Solo se registra Falla si se capturó MANUALMENTE un abono parcial o en $0.
          // Si el pago quedó como "asumido" (paymentType === 'assumed') o no hay captura manual de fallo,
          // se toma como pagado al 100% en efectivo ($0 de falla).
          let loanFalla = 0;
          let loanEfectivo = 0;
          let loanRecuperado = 0;

          if (expectedForLoan > 0) {
            const hasManualPayment = paymentsInWeek.length > 0 && paymentsInWeek.some(p => p.paymentType !== 'assumed');

            if (hasManualPayment) {
              const manualPayments = paymentsInWeek.filter(p => p.paymentType !== 'assumed');
              const manualPaid = manualPayments.reduce((sum, p) => sum + p.amount, 0);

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
              // Pago asumido o semana sin captura manual de fallo: cubierto en su totalidad sin falla
              loanFalla = 0;
              loanEfectivo = expectedForLoan;
              loanRecuperado = 0;
            }
          }

          realFalla += loanFalla;
          realEfectivo += loanEfectivo;
          realRecuperado += loanRecuperado;

          // Sumar abonos de semanas anteriores marcados como recuperados cobrados en esta semana operativa
          realRecuperado += calculateLoanRecuperadoForWeek(loan, plan, week, targetWeekNumber, expectedForLoan);

          // Cálculo automático de Adelantos Entrantes desde los abonos de los préstamos
          realAdelEnt += calculateLoanAdelantoEntranteForWeek(loan, week, targetWeekNumber);
        });

        const ventaVal = ventaByWeekTime.get(weekTime) || 0;
        const abonoSemanalVal = realDebeEntregar;

        let debeEntregar = 0;
        if (index === 0) {
          if (local.debeEntregar !== undefined) {
            debeEntregar = local.debeEntregar;
          } else {
            debeEntregar = abonoSemanalVal;
          }
        } else {
          if (local.debeEntregar !== undefined) {
            debeEntregar = local.debeEntregar;
          } else {
            const prevRow = computedChronoRows[index - 1];
            debeEntregar = prevRow.deuda + abonoSemanalVal;
          }
        }

        const savedComicionPercent = saved?.comicionPercent !== undefined ? saved.comicionPercent : 0;
        const comicionPercent = local.comicionPercent !== undefined ? local.comicionPercent : savedComicionPercent;

        const savedSupervisionPercent = saved?.supervisionPercent !== undefined ? saved.supervisionPercent : 0;
        const supervisionPercent = local.supervisionPercent !== undefined ? local.supervisionPercent : savedSupervisionPercent;

        const defaultFalla = realFalla;
        const defaultRecuperado = realRecuperado;
        const defaultAdelEnt = realAdelEnt;
        const defaultAdelSal = realAdelSal;

        const falla = local.falla !== undefined ? local.falla : (saved?.falla !== undefined ? saved.falla : defaultFalla);
        const recuperado = local.recuperado !== undefined
          ? local.recuperado
          : (saved?.isClosed && saved?.recuperado !== undefined && saved.recuperado > 0
              ? saved.recuperado
              : (defaultRecuperado > 0 ? defaultRecuperado : (saved?.recuperado ?? 0)));
        const adelEnt = local.adelEnt !== undefined 
          ? local.adelEnt 
          : (saved?.isClosed && saved?.adelEnt !== undefined && saved.adelEnt > 0 
              ? saved.adelEnt 
              : defaultAdelEnt);
        const adelSal = local.adelSal !== undefined 
          ? local.adelSal 
          : (saved?.isClosed && saved?.adelSal !== undefined && saved.adelSal > 0 
              ? saved.adelSal 
              : defaultAdelSal);

        let efectivo = debeEntregar - falla;
        if (local.efectivo !== undefined) {
          efectivo = local.efectivo;
        } else if (saved?.efectivo !== undefined && saved?.debeEntregar === debeEntregar) {
          efectivo = saved.efectivo;
        } else {
          efectivo = Math.max(0, debeEntregar - falla);
        }

        const total = efectivo + recuperado;
        const diferencia = total - debeEntregar;
        const defaultDeudaCalc = Math.max(0, debeEntregar - efectivo);
        const deuda = local.deuda !== undefined ? local.deuda : (saved?.deuda !== undefined ? saved.deuda : defaultDeudaCalc);

        const defaultComicion = Math.round(ventaVal * (comicionPercent / 100));
        const comicion = local.comicion !== undefined ? local.comicion : (saved?.comicion !== undefined ? saved.comicion : defaultComicion);

        const defaultSupervision = Math.round(ventaVal * (supervisionPercent / 100));
        const supervision = local.supervision !== undefined ? local.supervision : (saved?.supervision !== undefined ? saved.supervision : defaultSupervision);

        const rowObj = {
          id,
          promotoraId: pId,
          promotoraName: promotora.name,
          weekDate: weekStr,
          debeEntregar,
          falla,
          efectivo,
          recuperado,
          total,
          diferencia,
          deuda,
          venta: ventaVal,
          comicion,
          comicionPercent,
          supervision,
          supervisionPercent,
          abonoSemanal: abonoSemanalVal,
          adelEnt,
          adelSal,
          semExt: getSemanaExtraCountForPromotora(pId, weekStr),
          isDirty: Object.keys(local).length > 0,
          isSavedInDb: !!saved,
        };

        computedChronoRows.push(rowObj);

        if (weekStr === selectedWeek) {
          return rowObj;
        }
      }

      return computedChronoRows.find(r => r.weekDate === selectedWeek) || {
        id: `${pId}_${selectedWeek}`,
        promotoraId: pId,
        promotoraName: promotora.name,
        weekDate: selectedWeek,
        debeEntregar: 0,
        falla: 0,
        efectivo: 0,
        recuperado: 0,
        total: 0,
        diferencia: 0,
        deuda: 0,
        venta: 0,
        comicion: 0,
        comicionPercent: 0,
        supervision: 0,
        supervisionPercent: 0,
        abonoSemanal: 0,
        adelEnt: 0,
        adelSal: 0,
        semExt: 0,
        isDirty: false,
        isSavedInDb: false,
      };
    });
  }, [selectedPlaza, selectedLocalidad, selectedWeek, filteredPromotoras, loansByPromotora, savedSettlementsMap, overrides, loanPlans, loanPlansMap, realtime?.config]);

  const totals = useMemo(() => {
    let debeEntregar = 0;
    let falla = 0;
    let efectivo = 0;
    let recuperado = 0;
    let total = 0;
    let diferencia = 0;
    let venta = 0;
    let comicion = 0;
    let supervision = 0;
    let adelEnt = 0;
    let adelSal = 0;
    let semExt = 0;

    rows.forEach(r => {
      debeEntregar += r.debeEntregar || 0;
      falla += r.falla || 0;
      efectivo += r.efectivo || 0;
      recuperado += r.recuperado || 0;
      total += r.total || 0;
      diferencia += r.diferencia || 0;
      venta += r.venta || 0;
      comicion += r.comicion || 0;
      supervision += r.supervision || 0;
      adelEnt += r.adelEnt || 0;
      adelSal += r.adelSal || 0;
      semExt += r.semExt || 0;
    });

    const percentFalla = debeEntregar > 0 ? (falla / debeEntregar) * 100 : 0;

    return {
      debeEntregar,
      falla,
      efectivo,
      recuperado,
      total,
      diferencia,
      percentFalla,
      venta,
      comicion,
      supervision,
      adelEnt,
      adelSal,
      semExt
    };
  }, [rows]);

  const handleCellChange = (pId: string, field: keyof PromotoraSettlement, value: number, debeEntregar: number) => {
    const safeValue = isNaN(value) ? 0 : Math.max(0, value);
    setOverrides(prev => {
      const currentOverrides = prev[pId] || {};
      const updatedOverrides: Partial<PromotoraSettlement> = {
        ...currentOverrides,
        [field]: safeValue,
      };

      if (field === 'falla') {
        updatedOverrides.efectivo = Math.max(0, debeEntregar - safeValue);
      } else if (field === 'efectivo') {
        updatedOverrides.falla = Math.max(0, debeEntregar - safeValue);
      } else if (field === 'debeEntregar') {
        const currentFalla = updatedOverrides.falla !== undefined ? updatedOverrides.falla : (rows.find(r => r.promotoraId === pId)?.falla || 0);
        updatedOverrides.efectivo = Math.max(0, safeValue - currentFalla);
      }

      if (field === 'comicionPercent') {
        const rowData = rows.find(r => r.promotoraId === pId);
        const venta = rowData ? rowData.venta : 0;
        updatedOverrides.comicion = Math.round(venta * (safeValue / 100));
      }
      
      if (field === 'comicion') {
        const rowData = rows.find(r => r.promotoraId === pId);
        const venta = rowData ? rowData.venta : 0;
        if (venta > 0) {
          updatedOverrides.comicionPercent = Number(((safeValue / venta) * 100).toFixed(1));
        }
      }

      if (field === 'supervisionPercent') {
        const rowData = rows.find(r => r.promotoraId === pId);
        const venta = rowData ? rowData.venta : 0;
        updatedOverrides.supervision = Math.round(venta * (safeValue / 100));
      }

      if (field === 'supervision') {
        const rowData = rows.find(r => r.promotoraId === pId);
        const venta = rowData ? rowData.venta : 0;
        if (venta > 0) {
          updatedOverrides.supervisionPercent = Number(((safeValue / venta) * 100).toFixed(1));
        }
      }

      return {
        ...prev,
        [pId]: updatedOverrides,
      };
    });
  };

  const handleSaveRow = async (row: any) => {
    setSavingRowId(row.id);
    try {
      const settlementData: PromotoraSettlement = {
        id: row.id,
        promotoraId: row.promotoraId,
        weekDate: row.weekDate,
        debeEntregar: row.debeEntregar,
        falla: row.falla,
        efectivo: row.efectivo,
        recuperado: row.recuperado,
        total: row.total,
        diferencia: row.diferencia,
        deuda: row.deuda,
        venta: row.venta,
        comicion: row.comicion,
        comicionPercent: row.comicionPercent,
        supervision: row.supervision || 0,
        supervisionPercent: row.supervisionPercent !== undefined ? row.supervisionPercent : 0,
        abonoSemanal: row.abonoSemanal,
        adelEnt: row.adelEnt,
        adelSal: row.adelSal,
        semExt: row.semExt || 0,
      };

      const result = await saveSettlementAction(settlementData);
      if (result.success) {
        toast({ title: 'Liquidación Guardada', description: `Grupo ${row.promotoraName.toUpperCase()} guardado.` });
        
        setOverrides(prev => {
          const next = { ...prev };
          delete next[row.promotoraId];
          return next;
        });
      } else {
        throw new Error(result.message);
      }
    } catch (error: any) {
      toast({ variant: 'destructive', title: 'Error al guardar', description: error.message });
    } finally {
      setSavingRowId(null);
    }
  };

  const handleResetRow = async (row: any) => {
    if (!window.confirm(`¿Estás seguro de que deseas restablecer los valores de ${row.promotoraName.toUpperCase()} para esta semana? Esto eliminará el registro guardado en la base de datos y recalculará dinámicamente todo.`)) {
      return;
    }
    setSavingRowId(row.id);
    try {
      const result = await deleteSettlementAction(row.id);
      if (result.success) {
        toast({ title: 'Liquidación Restablecida', description: `Grupo ${row.promotoraName.toUpperCase()} restablecido a automático.` });
        setOverrides(prev => {
          const next = { ...prev };
          delete next[row.promotoraId];
          return next;
        });
      } else {
        throw new Error(result.message);
      }
    } catch (error: any) {
      toast({ variant: 'destructive', title: 'Error al restablecer', description: error.message });
    } finally {
      setSavingRowId(null);
    }
  };

  const handleResetGroup = async (row: any) => {
    if (!window.confirm(`¿Estás completamente seguro de que deseas restablecer TODAS las semanas del grupo ${row.promotoraName.toUpperCase()}? Esto eliminará todos los registros guardados de este grupo de la base de datos y recalculará todo el historial.`)) {
      return;
    }
    setSavingRowId(row.id);
    try {
      const result = await deleteGroupSettlementsAction(row.promotoraId);
      if (result.success) {
        toast({ title: 'Historial Restablecido', description: `Todo el historial de ${row.promotoraName.toUpperCase()} fue restablecido.` });
        setOverrides(prev => {
          const next = { ...prev };
          delete next[row.promotoraId];
          return next;
        });
      } else {
        throw new Error(result.message);
      }
    } catch (error: any) {
      toast({ variant: 'destructive', title: 'Error al restablecer grupo', description: error.message });
    } finally {
      setSavingRowId(null);
    }
  };

  const formatDateStr = (dateString: string) => {
    if (!dateString) return '';
    const date = new Date(dateString + 'T00:00:00');
    return date.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: '2-digit' });
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('es-MX', {
      style: 'currency',
      currency: 'MXN',
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(amount);
  };

  const handleExportConsolidatedPDF = async () => {
    if (rows.length === 0) return;

    const JsPDFCtor = await loadJsPDF();
    const doc = new JsPDFCtor({ orientation: 'landscape', unit: 'pt', format: 'letter' }) as jsPDFWithAutoTable;
    const pageWidth = doc.internal.pageSize.getWidth();
    const margin = 30;
    const topMargin = 50;

    const pl = plazas.find(plaza => plaza.id === selectedPlaza);
    const l = localidades.find(loc => loc.id === selectedLocalidad);

    const plazaName = pl?.name || 'N/A';
    const localidadName = l?.name || 'N/A';

    const showPdfLogo = Boolean(
      realtime?.config?.weeklySheetShowLogo ??
      liveConfig?.weeklySheetShowLogo ??
      initialConfig?.weeklySheetShowLogo
    );
    const pdfLogoUrl =
      realtime?.config?.weeklySheetLogoUrl ??
      liveConfig?.weeklySheetLogoUrl ??
      initialConfig?.weeklySheetLogoUrl ??
      '';
    const pdfLogoData = showPdfLogo && pdfLogoUrl ? await loadPdfLogoData(pdfLogoUrl) : null;
    const businessName = (
      realtime?.config?.appName ||
      liveConfig?.appName ||
      initialConfig?.appName ||
      'CREDICONTROL'
    ).trim().toUpperCase();

    // Columns matching request
    const tableHeaders = [[
      'GRUPO',
      '% COM',
      '% SUP',
      'DEBE ENTREGAR',
      'FALLA',
      'EFECTIVO',
      'RECUPERADO',
      'TOTAL A ENTREGAR',
      'DIFERENCIA',
      '% FALLA',
      'VENTA',
      'COMISIÓN',
      'SUPERVISIÓN',
      'ADEL. ENT',
      'ADEL. SAL',
      'SEM EXT.'
    ]];

    const pdfDataRows = rows.map(r => [
      r.promotoraName.toUpperCase(),
      `${r.comicionPercent || 0}%`,
      `${r.supervisionPercent || 0}%`,
      formatCurrency(r.debeEntregar),
      formatCurrency(r.falla),
      formatCurrency(r.efectivo),
      formatCurrency(r.recuperado),
      formatCurrency(r.total),
      formatCurrency(r.diferencia),
      `${r.debeEntregar > 0 ? ((r.falla / r.debeEntregar) * 100).toFixed(1) : '0.0'}%`,
      formatCurrency(r.venta),
      formatCurrency(r.comicion),
      formatCurrency(r.supervision || 0),
      formatCurrency(r.adelEnt || 0),
      formatCurrency(r.adelSal || 0),
      formatCurrency(r.semExt || 0)
    ]);

    // Add consolidated totals row
    pdfDataRows.push([
      'TOTAL GENERAL',
      '-',
      '-',
      formatCurrency(totals.debeEntregar),
      formatCurrency(totals.falla),
      formatCurrency(totals.efectivo),
      formatCurrency(totals.recuperado),
      formatCurrency(totals.total),
      formatCurrency(totals.diferencia),
      `${totals.percentFalla.toFixed(1)}%`,
      formatCurrency(totals.venta),
      formatCurrency(totals.comicion),
      formatCurrency(totals.supervision),
      formatCurrency(totals.adelEnt),
      formatCurrency(totals.adelSal),
      formatCurrency(totals.semExt || 0)
    ]);

    if (pdfLogoData) {
      // --- REDISEÑO MODERNO MONOCROMÁTICO (OPTIMIZADO PARA IMPRESIÓN B/N) ---
      const modernMargin = 24;
      const modernUsableW = pageWidth - modernMargin * 2; // 744 pt
      const pageHeight = doc.internal.pageSize.getHeight();
      const generatedDate = new Date().toLocaleDateString('es-MX', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });

      // Barra superior estructural delgada
      doc.setFillColor(0, 0, 0);
      doc.rect(0, 0, pageWidth, 2.5, 'F');

      // Zona 1: Logotipo
      drawPdfLogoFit(doc, pdfLogoData, modernMargin, 14, 144, 46, 'left');

      // Divisores verticales suaves
      doc.setDrawColor(195, 195, 195);
      doc.setLineWidth(0.5);
      doc.line(178, 16, 178, 58);
      doc.line(596, 16, 596, 58);

      // Zona 2: Título y contexto
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.8);
      doc.setTextColor(105, 105, 105);
      doc.text('CONTROL DE PROMOTORAS', 190, 25);

      doc.setFontSize(13.5);
      doc.setTextColor(15, 15, 15);
      doc.text('REPORTE CONSOLIDADO DE DEBES', 190, 41);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.8);
      doc.setTextColor(75, 75, 75);
      doc.text(
        `PLAZA ${plazaName.toUpperCase()}   •   LOCALIDAD ${localidadName.toUpperCase()}   •   SEMANA ${formatDateStr(selectedWeek)}`,
        190,
        54,
        { maxWidth: 396 }
      );

      // Zona 3: Ficha derecha
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.8);
      doc.setTextColor(105, 105, 105);
      doc.text('FECHA EMISIÓN', 608, 25);
      doc.text('GRUPOS', 608, 39);
      doc.text('MODALIDAD', 608, 53);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.6);
      doc.setTextColor(25, 25, 25);
      doc.text(generatedDate, pageWidth - modernMargin, 25, { align: 'right' });
      doc.setFont('helvetica', 'bold');
      doc.text(String(rows.length), pageWidth - modernMargin, 39, { align: 'right' });
      doc.setFont('helvetica', 'normal');
      doc.text('CONSOLIDADO', pageWidth - modernMargin, 53, { align: 'right' });

      // Franja de 4 KPIs ligeros y elegantes
      const kpiY = 68;
      const kpiGap = 10;
      const kpiH = 34;
      const kpiW = (modernUsableW - kpiGap * 3) / 4;
      const kpiCards = [
        { label: 'DEBE ENTREGAR', value: formatCurrency(totals.debeEntregar) },
        { label: 'TOTAL A ENTREGAR', value: formatCurrency(totals.total) },
        { label: `FALLA (${totals.percentFalla.toFixed(1)}%)`, value: formatCurrency(totals.falla) },
        { label: 'VENTA TOTAL', value: formatCurrency(totals.venta) },
      ];

      kpiCards.forEach((card, idx) => {
        const cx = modernMargin + idx * (kpiW + kpiGap);
        doc.setFillColor(249, 249, 249);
        doc.setDrawColor(195, 195, 195);
        doc.setLineWidth(0.5);
        doc.rect(cx, kpiY, kpiW, kpiH, 'FD');

        doc.setFillColor(0, 0, 0);
        doc.rect(cx, kpiY, 2, kpiH, 'F');

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.2);
        doc.setTextColor(100, 100, 100);
        doc.text(card.label, cx + 10, kpiY + 13);

        doc.setFontSize(11);
        doc.setTextColor(15, 15, 15);
        doc.text(card.value, cx + 10, kpiY + 27);
      });

      doc.autoTable({
        startY: 112,
        margin: { left: modernMargin, right: modernMargin, bottom: 30 },
        head: tableHeaders,
        body: pdfDataRows,
        theme: 'grid',
        styles: {
          font: 'helvetica',
          fontSize: 6.3,
          cellPadding: { top: 4.2, right: 3, bottom: 4.2, left: 3 },
          halign: 'right',
          valign: 'middle',
          textColor: [25, 25, 25],
          lineColor: [195, 195, 195],
          lineWidth: 0.4,
        },
        alternateRowStyles: {
          fillColor: [250, 250, 250],
        },
        headStyles: {
          fillColor: [0, 0, 0],
          textColor: [255, 255, 255],
          fontStyle: 'bold',
          fontSize: 6,
          halign: 'center',
          valign: 'middle',
          cellPadding: { top: 5.5, right: 2.5, bottom: 5.5, left: 2.5 },
          lineColor: [0, 0, 0],
          lineWidth: 0.5,
        },
        columnStyles: {
          0: { fontStyle: 'bold', halign: 'left', minCellWidth: 88, textColor: [15, 15, 15] },
          1: { halign: 'center' },
          2: { halign: 'center' },
          9: { halign: 'center' },
        },
        didParseCell: (data) => {
          if (data.row.section === 'body' && data.row.index === pdfDataRows.length - 1) {
            data.cell.styles.fontStyle = 'bold';
            data.cell.styles.fillColor = [244, 244, 244];
            data.cell.styles.textColor = [15, 15, 15];
            data.cell.styles.lineColor = [165, 165, 165];
            data.cell.styles.lineWidth = 0.5;
          }
        },
      });

      // Pie de página editorial ligero
      const totalPages = doc.getNumberOfPages();
      for (let i = 1; i <= totalPages; i++) {
        doc.setPage(i);
        doc.setDrawColor(200, 200, 200);
        doc.setLineWidth(0.5);
        doc.line(modernMargin, pageHeight - 22, pageWidth - modernMargin, pageHeight - 22);

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.4);
        doc.setTextColor(40, 40, 40);
        doc.text(businessName, modernMargin, pageHeight - 12);
        const bW = doc.getTextWidth(businessName);

        doc.setFont('helvetica', 'normal');
        doc.setTextColor(115, 115, 115);
        doc.text('  •  REPORTE CONSOLIDADO DE DEBES', modernMargin + bW, pageHeight - 12);

        doc.setFontSize(6);
        doc.text('DOCUMENTO DE CONTROL INTERNO', pageWidth / 2, pageHeight - 12, { align: 'center' });

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.6);
        doc.setTextColor(30, 30, 30);
        doc.text(`Página ${i} de ${totalPages}`, pageWidth - modernMargin, pageHeight - 12, { align: 'right' });
      }
    } else {
      // --- DISEÑO ORIGINAL (SIN LOGOTIPO) ---
      doc.setFillColor(30, 41, 59); // Slate header
      doc.rect(0, 0, pageWidth, 40, 'F');

      doc.setFontSize(14);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(255, 255, 255);
      doc.text('CONTROL DE PROMOTORAS - REPORTE CONSOLIDADO DE DEBES', margin, 25);

      doc.setTextColor(30, 41, 59);
      doc.setFontSize(9);
      doc.setFont('helvetica', 'bold');
      doc.text('PLAZA:', margin, topMargin + 10);
      doc.text('LOCALIDAD:', margin, topMargin + 25);
      doc.text('SEMANA:', margin, topMargin + 40);

      doc.setFont('helvetica', 'normal');
      doc.text(plazaName.toUpperCase(), margin + 90, topMargin + 10);
      doc.text(localidadName.toUpperCase(), margin + 90, topMargin + 25);
      doc.text(formatDateStr(selectedWeek), margin + 90, topMargin + 40);

      const rightColX = pageWidth - margin - 185;
      doc.setFont('helvetica', 'bold');
      doc.text('FECHA GENERACIÓN:', rightColX, topMargin + 10);
      doc.text('TIPO DE REPORTE:', rightColX, topMargin + 25);

      doc.setFont('helvetica', 'normal');
      doc.text(new Date().toLocaleDateString('es-MX'), rightColX + 130, topMargin + 10);
      doc.text('CONSOLIDADO LOCALIDAD', rightColX + 130, topMargin + 25);

      doc.autoTable({
        startY: topMargin + 55,
        head: tableHeaders,
        body: pdfDataRows,
        theme: 'grid',
        styles: {
          fontSize: 7,
          cellPadding: 4,
          halign: 'center',
          valign: 'middle',
        },
        headStyles: {
          fillColor: [30, 41, 59],
          textColor: 255,
          fontStyle: 'bold',
        },
        columnStyles: {
          0: { fontStyle: 'bold', halign: 'left', minCellWidth: 100 },
        },
        didParseCell: (data) => {
          if (data.row.index === pdfDataRows.length - 1) {
            data.cell.styles.fontStyle = 'bold';
            data.cell.styles.fillColor = [241, 245, 249];
          }
        }
      });
    }

    const dateFormatted = formatDateStr(selectedWeek).replace(/\//g, '-');
    const fileName = `consolidado_debes_${localidadName.toLowerCase().replace(/\s+/g, '_')}_${dateFormatted}.pdf`;

    doc.save(fileName);
    toast({
      title: 'Reporte Consolidado Exportado',
      description: `El archivo ${fileName} ha sido generado exitosamente.`,
    });
  };

  return (
    <div className="space-y-6">
      {/* Hierarchy filters */}
      <Card className="shadow-lg border-primary/10 overflow-visible bg-background">
        <CardHeader className="bg-primary/5 border-b flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-primary rounded-xl text-primary-foreground shadow-sm">
              <Coins className="h-6 w-6" />
            </div>
            <div>
              <CardTitle className="text-2xl font-black text-slate-800">DEBES</CardTitle>
              <CardDescription className="text-xs font-semibold text-muted-foreground uppercase mt-0.5">
                Rediseño Consolidado de Liquidaciones
              </CardDescription>
            </div>
          </div>
          <div className="flex flex-col sm:flex-row items-center gap-2 w-full sm:w-auto">
            {selectedPlaza && (
              <Button
                type="button"
                onClick={() => setIsBorradorModalOpen(true)}
                className="rounded-xl h-9 px-4 text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white flex items-center gap-2 transition-all shadow-sm w-full sm:w-auto"
              >
                <Printer className="h-4 w-4" />
                Borrador Debe
              </Button>
            )}
            {selectedPlaza && selectedLocalidad && selectedWeek && rows.length > 0 && (
              <Button
                type="button"
                onClick={handleExportConsolidatedPDF}
                className="rounded-xl h-9 px-4 text-xs font-bold bg-slate-700 hover:bg-slate-600 text-white flex items-center gap-2 transition-all shadow-sm w-full sm:w-auto"
              >
                <Download className="h-4 w-4" />
                Exportar PDF Consolidado
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="py-3 px-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            {/* Plaza */}
            <div className="space-y-1 w-full">
              <label className="text-[10px] font-black uppercase text-muted-foreground flex items-center gap-1.5">
                <Building className="h-3 w-3" /> Plaza de Operación
              </label>
              <Select value={selectedPlaza} onValueChange={(val) => { setSelectedPlaza(val); setSelectedLocalidad(''); }}>
                <SelectTrigger className="rounded-xl border-2 h-9 bg-muted/20 hover:bg-muted/30 transition-colors focus:ring-primary text-xs">
                  <SelectValue placeholder="Seleccionar Plaza" />
                </SelectTrigger>
                <SelectContent className="rounded-xl">
                  {sortedPlazas.map((p) => (
                    <SelectItem key={p.id} value={p.id} className="uppercase font-semibold text-xs">{p.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Localidad */}
            <div className="space-y-1 w-full">
              <label className="text-[10px] font-black uppercase text-muted-foreground flex items-center gap-1.5">
                <MapPin className="h-3 w-3" /> Localidad / Sector
              </label>
              <Select value={selectedLocalidad} onValueChange={setSelectedLocalidad} disabled={!selectedPlaza}>
                <SelectTrigger className="rounded-xl border-2 h-9 bg-muted/20 hover:bg-muted/30 transition-colors disabled:opacity-50 text-xs">
                  <SelectValue placeholder={selectedPlaza ? "Seleccionar Localidad" : "Plaza primero"} />
                </SelectTrigger>
                <SelectContent className="rounded-xl">
                  {filteredLocalidades.map((l) => (
                    <SelectItem key={l.id} value={l.id} className="uppercase font-semibold text-xs">{l.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Semana de Consulta */}
            <div className="space-y-1 w-full">
              <label className="text-[10px] font-black uppercase text-muted-foreground flex items-center gap-1.5">
                <Calendar className="h-3 w-3" /> Semana de Consulta
              </label>
              <Select value={selectedWeek} onValueChange={setSelectedWeek}>
                <SelectTrigger className="rounded-xl border-2 h-9 bg-muted/20 hover:bg-muted/30 transition-colors text-xs">
                  <SelectValue placeholder="Seleccionar Semana" />
                </SelectTrigger>
                <SelectContent className="rounded-xl">
                  {allAvailableWeeks.map((week) => {
                    const weekStr = week.toISOString().split('T')[0];
                    return (
                      <SelectItem key={weekStr} value={weekStr} className="font-semibold text-xs">
                        Semana del {formatDateStr(weekStr)}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Main calculation sheet table */}
      {selectedPlaza && selectedLocalidad && selectedWeek ? (
        <Card className="shadow-2xl border-slate-200 overflow-hidden bg-background">
          <CardHeader className="bg-slate-50 border-b flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 py-6">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Calendar className="h-5 w-5 text-primary" />
                <CardTitle className="text-xl font-bold uppercase text-slate-800">
                  Liquidación Consolidada: {formatDateStr(selectedWeek)}
                </CardTitle>
              </div>
              <CardDescription className="text-xs uppercase font-semibold text-muted-foreground">
                Zona: {localidades.find(l => l.id === selectedLocalidad)?.name} ({plazas.find(p => p.id === selectedPlaza)?.name})
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent className="p-0 overflow-x-auto">
            {rows.length > 0 ? (
              <Table>
                <TableHeader className="bg-slate-100">
                  <TableRow className="border-b">
                    <TableHead className="font-black text-left text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-3 h-9 min-w-[130px]">Grupo (Promotora)</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[55px]">% Com</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[55px]">% Sup</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[85px]">Debe Entregar</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[70px]">Falla</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[75px]">Efectivo</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[70px]">Recuperado</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[85px]">Total a Entregar</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[75px]">Diferencia</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[65px]">% Falla</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[75px]">Venta</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[75px]">Comisión</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[75px]">Supervisión</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[80px]">Adel. Entrante</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[80px]">Adel. Saliente</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[60px]">Sem Ext.</TableHead>
                    <TableHead className="font-black text-center text-[9px] md:text-[10px] uppercase text-slate-700 py-2 px-1 h-9 min-w-[80px]">Acciones</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const pctFalla = row.debeEntregar > 0 ? (row.falla / row.debeEntregar) * 100 : 0;
                    return (
                      <TableRow key={row.id} className="hover:bg-muted/10 transition-colors border-b">
                        {/* Grupo */}
                        <TableCell className="text-left text-[11px] py-2 px-3 uppercase">
                          <div className="font-bold text-slate-700 dark:text-slate-200">{row.promotoraName}</div>
                          {(() => {
                            const prom = promotoraById.get(row.promotoraId);
                            const assigned = prom?.personalId ? personalById.get(prom.personalId) : undefined;
                            if (!assigned) return null;
                            return (
                              <div className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 mt-0.5 normal-case">
                                {assigned.nombre} {assigned.apellidoPaterno}
                              </div>
                            );
                          })()}
                        </TableCell>

                        {/* % Com */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.comicionPercent === undefined ? 0 : row.comicionPercent}
                            allowZeroDisplay
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'comicionPercent', nextVal, row.debeEntregar)}
                            disabled={isRowDisabled(row)}
                            placeholder="0"
                            className="h-7 w-[46px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border disabled:opacity-85"
                          />
                        </TableCell>

                        {/* % Sup */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.supervisionPercent === undefined ? 0 : row.supervisionPercent}
                            allowZeroDisplay
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'supervisionPercent', nextVal, row.debeEntregar)}
                            disabled={isRowDisabled(row)}
                            placeholder="0"
                            className="h-7 w-[46px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Debe Entregar */}
                        <TableCell className="font-extrabold text-center text-[11px] text-slate-600 py-2 px-1 bg-slate-50/50">
                          {formatCurrency(row.debeEntregar)}
                        </TableCell>

                        {/* Falla */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.falla}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'falla', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[65px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border focus-visible:ring-red-500 disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Efectivo */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.efectivo}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'efectivo', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[70px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border focus-visible:ring-emerald-500 disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Recuperado */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.recuperado}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'recuperado', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[65px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border focus-visible:ring-blue-500 disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Total a Entregar */}
                        <TableCell className="font-extrabold text-center text-[11px] py-2 px-1 bg-slate-50/50">
                          {formatCurrency(row.total)}
                        </TableCell>

                        {/* Diferencia */}
                        <TableCell className="text-center py-2 px-1">
                          <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
                            row.diferencia < 0 ? 'bg-red-100 text-red-700' : row.diferencia > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'
                          }`}>
                            {row.diferencia === 0 ? 'Ø' : formatCurrency(row.diferencia)}
                          </span>
                        </TableCell>

                        {/* % Falla */}
                        <TableCell className="font-extrabold text-center text-[10px] text-slate-500 py-2 px-1">
                          {pctFalla.toFixed(1)}%
                        </TableCell>

                        {/* Venta */}
                        <TableCell className="font-bold text-center text-[11px] text-blue-700 py-2 px-1 bg-blue-50/10">
                          {row.venta === 0 ? 'Ø' : formatCurrency(row.venta)}
                        </TableCell>

                        {/* Comisión */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.comicion}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'comicion', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[65px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Supervisión */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.supervision}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'supervision', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[65px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Adelanto Entrante */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.adelEnt}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'adelEnt', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[65px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border focus-visible:ring-indigo-500 disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Adelanto Saliente */}
                        <TableCell className="text-center py-2 px-1">
                          <DebesNumericInput
                            value={row.adelSal}
                            onCommit={(nextVal) => handleCellChange(row.promotoraId, 'adelSal', nextVal, row.debeEntregar)}
                            placeholder="0"
                            disabled={isRowDisabled(row)}
                            className="h-7 w-[65px] px-0.5 text-xs text-center mx-auto rounded-lg font-semibold tracking-tighter border focus-visible:ring-amber-500 disabled:opacity-85"
                          />
                        </TableCell>

                        {/* Sem Ext */}
                        <TableCell className="font-bold text-center text-[11px] text-orange-600 py-2 px-1 bg-orange-50/10">
                          {row.semExt > 0 ? formatCurrency(row.semExt) : '-'}
                        </TableCell>

                        {/* Action */}
                        <TableCell className="text-center px-1">
                          <div className="flex items-center justify-center gap-1">
                            {row.isSavedInDb && (
                              isCristobal ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setUnlockedRows(prev => ({ ...prev, [row.id]: !prev[row.id] }))}
                                  className="h-7 w-7 p-0 rounded-full hover:bg-slate-200 transition-colors"
                                  title={unlockedRows[row.id] ? "Bloquear Edición" : "Habilitar Edición (Cristobal)"}
                                >
                                  {unlockedRows[row.id] ? (
                                    <Unlock className="h-3.5 w-3.5 text-emerald-600" />
                                  ) : (
                                    <Lock className="h-3.5 w-3.5 text-slate-400" />
                                  )}
                                </Button>
                              ) : (
                                <div className="inline-flex items-center justify-center h-7 w-7 text-slate-400" title="Registro Guardado (Bloqueado)">
                                  <Lock className="h-3.5 w-3.5" />
                                </div>
                              )
                            )}
                            <Button
                              size="sm"
                              disabled={!row.isDirty || savingRowId === row.id || isRowDisabled(row)}
                              onClick={() => handleSaveRow(row)}
                              className={`rounded-full h-7 px-2.5 text-[10px] font-bold transition-all shadow-sm ${
                                row.isDirty && !isRowDisabled(row)
                                  ? 'bg-primary hover:bg-primary/90 hover:scale-105 active:scale-95 shadow-[0_0_10px_rgba(59,130,246,0.3)]'
                                  : 'bg-muted text-muted-foreground hover:bg-muted cursor-not-allowed'
                              }`}
                            >
                              {savingRowId === row.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Save className="h-3 w-3 mr-1" />
                              )}
                              Guardar
                            </Button>
                            {row.isSavedInDb && (
                              <>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleResetRow(row)}
                                  className="rounded-full h-7 px-2.5 text-[10px] font-bold transition-all border-red-200 hover:bg-red-50 hover:text-red-600 text-red-600 shadow-sm"
                                  title="Restablecer esta semana a Cálculo Automático (Borrar de BD)"
                                >
                                  <RotateCcw className="h-3 w-3 mr-1 text-red-500" />
                                  Restablecer
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleResetGroup(row)}
                                  className="rounded-full h-7 px-2.5 text-[10px] font-bold transition-all border-orange-200 hover:bg-orange-50 hover:text-orange-600 text-orange-600 shadow-sm"
                                  title="Restablecer TODAS las semanas de este grupo (Borrar de BD)"
                                >
                                  <RotateCcw className="h-3 w-3 mr-1 text-orange-500" />
                                  Restablecer Grupo
                                </Button>
                              </>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                  {/* Totals Row */}
                  <TableRow className="bg-slate-100 font-extrabold border-t-2 border-slate-300 hover:bg-slate-100">
                    <TableCell className="font-bold text-left text-[11px] py-3 px-3 uppercase text-slate-700">
                      Total General
                    </TableCell>
                    <TableCell className="text-center text-[10px] text-slate-500 py-3 px-1">
                      -
                    </TableCell>
                    <TableCell className="text-center text-[10px] text-slate-500 py-3 px-1">
                      -
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-slate-800 py-3 px-1">
                      {formatCurrency(totals.debeEntregar)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-red-600 py-3 px-1">
                      {formatCurrency(totals.falla)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-emerald-700 py-3 px-1">
                      {formatCurrency(totals.efectivo)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-blue-700 py-3 px-1">
                      {formatCurrency(totals.recuperado)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-slate-800 py-3 px-1">
                      {formatCurrency(totals.total)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] py-3 px-1">
                      <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
                        totals.diferencia < 0 ? 'bg-red-100 text-red-700' : totals.diferencia > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'
                      }`}>
                        {formatCurrency(totals.diferencia)}
                      </span>
                    </TableCell>
                    <TableCell className="text-center text-[10px] text-slate-500 py-3 px-1">
                      {totals.percentFalla.toFixed(1)}%
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-blue-700 py-3 px-1">
                      {formatCurrency(totals.venta)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-slate-700 py-3 px-1">
                      {formatCurrency(totals.comicion)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-purple-700 py-3 px-1">
                      {formatCurrency(totals.supervision)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-indigo-700 py-3 px-1">
                      {formatCurrency(totals.adelEnt)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-amber-700 py-3 px-1">
                      {formatCurrency(totals.adelSal)}
                    </TableCell>
                    <TableCell className="text-center text-[11px] text-orange-600 py-3 px-1">
                      {formatCurrency(totals.semExt)}
                    </TableCell>
                    <TableCell className="py-3 px-1" />
                  </TableRow>
                </TableBody>
              </Table>
            ) : (
              <div className="flex flex-col items-center justify-center p-12 text-center text-muted-foreground">
                <AlertCircle className="h-12 w-12 text-slate-300 mb-3" />
                <p className="font-bold text-sm">No se encontraron promotoras registradas en esta localidad.</p>
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        <Card className="shadow-lg border-dashed border-slate-300 bg-muted/10">
          <CardContent className="flex flex-col items-center justify-center py-20 text-center text-muted-foreground">
            <Coins className="h-16 w-16 text-slate-300 mb-4 animate-pulse" />
            <h3 className="font-black text-slate-700 text-lg uppercase tracking-wide">Consulta Consolidada de Debes</h3>
            <p className="text-xs max-w-sm mt-1">Selecciona una Plaza de Operación y una Localidad / Sector en los campos superiores para cargar la liquidación grupal de la semana.</p>
          </CardContent>
        </Card>
      )}

      <BorradorDebeModal
        open={isBorradorModalOpen}
        onOpenChange={setIsBorradorModalOpen}
        selectedPlazaId={selectedPlaza}
        selectedWeekStr={selectedWeek}
        plazas={plazas}
        localidades={localidades}
        promotoras={promotoras}
        loans={loans}
        loanPlans={loanPlans}
        allAvailableWeeks={allAvailableWeeks}
        config={realtime?.config || liveConfig || initialConfig}
      />
    </div>
  );
}
