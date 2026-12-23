'use client';

import { useState, useMemo, useEffect, useCallback, useDeferredValue } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { useRealtimeData } from '@/hooks/use-realtime-data';
import { useAuth } from '@/hooks/use-auth';
import { 
  BarChart3, Calendar, Building, Search, Download, 
  Printer, Eye, CheckCircle2, AlertCircle, Clock,
  ArrowUpDown, Filter, RefreshCw, DollarSign, TrendingUp,
  Coins, FileSpreadsheet, Loader2
} from 'lucide-react';
import { cn, getSaturdayOfWeek, getMexicoNow, parseLocalDate } from '@/lib/utils';
import {
  getActiveOperationalWeekForPlaza,
  getClosureStartWeek,
  getMaxActiveOperationalWeekAcrossPlazas,
  getWeekSaturdayDate,
  toWeekStr,
} from '@/lib/closure-utils';
import type { Client, LoanPlan, Loan, Plaza, Localidad, Promotora, AppConfig, PromotoraSettlement, WeeklyClosure } from '@/lib/types';
import { collection, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { computePromotoraWeekMetrics, indexLoanPlans } from '@/lib/settlement-calculator';
import {
  syncResumenWeekAction,
  syncResumenWeeksRangeAction,
  syncSinglePromotoraInResumenAction,
  getResumenComputedWeeksAction,
  getResumenPromotoraLoansAction,
} from '@/app/inicio/resumen/actions';
import type jsPDF from 'jspdf';
import type { UserOptions } from 'jspdf-autotable';
import { loadJsPDF } from '@/lib/export-utils';

interface jsPDFWithAutoTable extends jsPDF {
  autoTable: (options: UserOptions) => jsPDF;
}

interface ResumenClientPageProps {
  initialClients: Client[];
  initialLoanPlans: LoanPlan[];
  initialPlazas: Plaza[];
  initialLocalidades: Localidad[];
  initialPromotoras: Promotora[];
  initialConfig?: AppConfig | null;
  initialSettlements?: PromotoraSettlement[];
  initialClosures?: WeeklyClosure[];
}

interface ResumenRow {
  promotoraId: string;
  promotoraName: string;
  localidadName: string;
  plazaId: string;
  plazaName: string;
  venta: number;
  debeEntregar: number;
  falla: number;
  porcentajeFalla: number;
  efectivo: number;
  recuperado: number;
  totalCobrado: number;
  diferencia: number;
  comision: number;
  supervision: number;
  adelEnt: number;
  adelSal: number;
  semExt: number;
  status: 'closed' | 'saved' | 'computed';
  closedCount: number;
  totalWeeksEvaluated: number;
}

const formatCurrency = (val: number) => {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val || 0);
};

const formatPercent = (val: number) => {
  return `${(val || 0).toFixed(2)}%`;
};

export function ResumenClientPage({
  initialClients,
  initialLoanPlans,
  initialPlazas,
  initialLocalidades,
  initialPromotoras,
  initialConfig,
  initialSettlements = [],
  initialClosures = [],
}: ResumenClientPageProps) {
  const { toast } = useToast();
  const { appUser } = useAuth();
  const { data: realtime } = useRealtimeData({
    loanPlans: initialLoanPlans,
    plazas: initialPlazas,
    localidades: initialLocalidades,
    promotoras: initialPromotoras,
    promotoraSettlements: initialSettlements,
    weeklyClosures: initialClosures,
    config: initialConfig || null,
  }, {
    enabledCollections: ['weeklyClosures', 'config'],
  });

  // Catalogs & closures stay lightweight without subscribing to 4,444 loans or 2,351 clients
  const loanPlans = realtime?.loanPlans?.length ? realtime.loanPlans : initialLoanPlans;
  const plazas = realtime?.plazas?.length ? realtime.plazas : initialPlazas;
  const localidades = realtime?.localidades?.length ? realtime.localidades : initialLocalidades;
  const promotoras = realtime?.promotoras?.length ? realtime.promotoras : initialPromotoras;
  const [liveSettlements, setLiveSettlements] = useState<PromotoraSettlement[] | null>(null);
  const [computedByKey, setComputedByKey] = useState<Record<string, PromotoraSettlement>>({});
  const [isLoadingComputed, setIsLoadingComputed] = useState<boolean>(false);
  const savedSettlements = liveSettlements ?? initialSettlements;
  const weeklyClosures = realtime?.weeklyClosures?.length ? realtime.weeklyClosures : initialClosures;
  const config = realtime?.config || initialConfig;
  const closureStartWeek = useMemo(() => getClosureStartWeek(config), [config]);

  const [selectedPlaza, setSelectedPlaza] = useState<string>('ALL');

  const maxSelectableWeekStr = useMemo(() => {
    const nowRef = getMexicoNow();
    if (selectedPlaza && selectedPlaza !== 'ALL') {
      return getActiveOperationalWeekForPlaza(selectedPlaza, weeklyClosures, nowRef, closureStartWeek);
    }
    return getMaxActiveOperationalWeekAcrossPlazas(plazas.map(p => p.id), weeklyClosures, nowRef, closureStartWeek);
  }, [selectedPlaza, weeklyClosures, plazas, closureStartWeek]);

  // Available operational weeks (Saturdays descending) gated by plaza weekly closures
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

  const latestWeekStr = allAvailableWeeks[0] ? toWeekStr(allAvailableWeeks[0]) : '';

  // Mode and date selection
  const [timeMode, setTimeMode] = useState<'single' | 'range'>('single');
  const [calcMode, setCalcMode] = useState<'hybrid' | 'live'>('hybrid');
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncingPromotoraId, setSyncingPromotoraId] = useState<string | null>(null);
  const [selectedWeek, setSelectedWeek] = useState<string>(latestWeekStr);
  const [startWeek, setStartWeek] = useState<string>(
    allAvailableWeeks[Math.min(3, allAvailableWeeks.length - 1)] ? toWeekStr(allAvailableWeeks[Math.min(3, allAvailableWeeks.length - 1)]) : latestWeekStr
  );
  const [endWeek, setEndWeek] = useState<string>(latestWeekStr);

  // Filters
  const [searchTerm, setSearchTerm] = useState<string>('');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [sortBy, setSortBy] = useState<'promotora' | 'plaza' | 'venta' | 'debe' | 'falla' | 'total'>('plaza');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // Detail Modal State
  const [detailPromotora, setDetailPromotora] = useState<ResumenRow | null>(null);
  const [detailLoans, setDetailLoans] = useState<Loan[]>([]);
  const [detailClientNames, setDetailClientNames] = useState<Record<string, string>>({});
  const [isLoadingDetailLoans, setIsLoadingDetailLoans] = useState<boolean>(false);

  useEffect(() => {
    if (allAvailableWeeks.length === 0) return;
    const validStrs = allAvailableWeeks.map(w => toWeekStr(w));
    if (selectedWeek && !validStrs.includes(selectedWeek)) {
      setSelectedWeek(validStrs[0]);
    }
    if (endWeek && !validStrs.includes(endWeek)) {
      setEndWeek(validStrs[0]);
    }
    if (startWeek && !validStrs.includes(startWeek)) {
      setStartWeek(validStrs[Math.min(3, validStrs.length - 1)]);
    }
  }, [allAvailableWeeks, selectedWeek, startWeek, endWeek]);

  // Determine active weeks in current selection
  const activeWeeks = useMemo(() => {
    if (timeMode === 'single') {
      return selectedWeek ? [selectedWeek] : [];
    }

    if (!startWeek || !endWeek) return [];
    const startTime = parseLocalDate(startWeek).getTime();
    const endTime = parseLocalDate(endWeek).getTime();
    const [minTime, maxTime] = startTime <= endTime ? [startTime, endTime] : [endTime, startTime];

    return allAvailableWeeks
      .filter(w => {
        const t = w.getTime();
        return t >= minTime && t <= maxTime;
      })
      .map(w => w.toISOString().split('T')[0])
      .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  }, [timeMode, selectedWeek, startWeek, endWeek, allAvailableWeeks]);

  // Lookup maps
  const locMap = useMemo(() => {
    const map = new Map<string, Localidad>();
    localidades.forEach((l: Localidad) => map.set(l.id, l));
    return map;
  }, [localidades]);

  const plazaMap = useMemo(() => {
    const map = new Map<string, Plaza>();
    plazas.forEach((p: Plaza) => map.set(p.id, p));
    return map;
  }, [plazas]);

  // Settlements fast map: `${promotoraId}_${weekDate}` -> PromotoraSettlement
  const settlementLookup = useMemo(() => {
    const map = new Map<string, PromotoraSettlement>();
    savedSettlements.forEach((s: PromotoraSettlement) => map.set(s.id, s));
    return map;
  }, [savedSettlements]);

  const refreshResumenFromServer = useCallback(async (targetWeeks: string[], targetMode: 'hybrid' | 'live') => {
    if (targetWeeks.length === 0) return;
    setIsLoadingComputed(true);
    try {
      const res = await getResumenComputedWeeksAction({
        weekDates: targetWeeks,
        mode: targetMode,
      });
      if (res.success) {
        if (res.computedByKey) {
          setComputedByKey((prev) => ({ ...prev, ...res.computedByKey }));
        }
        if (res.settlements) {
          setLiveSettlements((prev) => {
            const merged = new Map<string, PromotoraSettlement>();
            (prev ?? initialSettlements).forEach((s) => merged.set(s.id, s));
            res.settlements!.forEach((s) => merged.set(s.id, s));
            return Array.from(merged.values());
          });
        }
      }
    } catch (err) {
      console.error('Error refreshing Resumen metrics:', err);
    } finally {
      setIsLoadingComputed(false);
    }
  }, [initialSettlements]);

  // Fetch lightweight server-computed metrics when active weeks or calcMode changes
  useEffect(() => {
    if (activeWeeks.length === 0) return;
    void refreshResumenFromServer(activeWeeks, calcMode);
  }, [activeWeeks, calcMode, refreshResumenFromServer]);

  // Lazy-fetch ONLY the selected promotora's loans + client names when Detail Modal opens
  useEffect(() => {
    if (!detailPromotora) {
      setDetailLoans([]);
      setDetailClientNames({});
      return;
    }
    let cancelled = false;
    setIsLoadingDetailLoans(true);
    getResumenPromotoraLoansAction({ promotoraId: detailPromotora.promotoraId })
      .then((res) => {
        if (cancelled) return;
        if (res.success) {
          setDetailLoans(res.loans || []);
          setDetailClientNames(res.clientNamesById || {});
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingDetailLoans(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailPromotora]);

  const loanPlansMap = useMemo(() => indexLoanPlans(loanPlans), [loanPlans]);

  // Compute summary rows for all promotoras
  const rows: ResumenRow[] = useMemo(() => {
    if (activeWeeks.length === 0) return [];

    return promotoras.map((promotora: Promotora) => {
      const pId = promotora.id;
      const loc = locMap.get(promotora.localidadId);
      const plaza = loc ? plazaMap.get(loc.plazaId) : null;
      const plazaId = plaza ? plaza.id : '';
      const plazaName = plaza ? plaza.name : 'SIN PLAZA';
      const localidadName = loc ? loc.name : 'SIN LOCALIDAD';

      let sumVenta = 0;
      let sumDebe = 0;
      let sumFalla = 0;
      let sumEfectivo = 0;
      let sumRecuperado = 0;
      let sumTotalCobrado = 0;
      let sumDiferencia = 0;
      let sumComision = 0;
      let sumSupervision = 0;
      let sumAdelEnt = 0;
      let sumAdelSal = 0;
      let sumSemExt = 0;
      let closedCount = 0;
      let savedCount = 0;

      activeWeeks.forEach(w => {
        const docId = `${pId}_${w}`;
        const saved = calcMode === 'live' ? null : settlementLookup.get(docId);

        if (saved) {
          savedCount++;
          if (saved.isClosed) closedCount++;

          let effectiveVenta = Number(saved.venta) || 0;
          let effectiveDebe = Number(saved.debeEntregar) || 0;
          let effectiveFalla = Number(saved.falla) || 0;
          let effectiveEfectivo = Number(saved.efectivo) || 0;
          let effectiveRecuperado = Number(saved.recuperado) || 0;
          let effectiveTotal = Number(saved.total) || 0;
          let effectiveDiferencia = Number(saved.diferencia) || 0;
          let effectiveComision = Number(saved.comicion) || 0;
          let effectiveSupervision = Number(saved.supervision) || 0;
          let effectiveAdelEnt = Number(saved.adelEnt) || 0;
          let effectiveAdelSal = Number(saved.adelSal) || 0;
          let effectiveSemExt = Number(saved.semExt) || 0;

          // Si el registro guardado no está cerrado y tiene valores en 0 o desactualizados
          // frente a los préstamos reales capturados, recalcular dinámicamente desde el servidor:
          const computed = computedByKey[docId];
          if (!saved.isClosed && computed) {
            if (effectiveVenta === 0 && computed.venta > 0) {
              effectiveVenta = computed.venta;
            }
            if (effectiveDebe === 0 && computed.debeEntregar > 0) {
              effectiveDebe = computed.debeEntregar;
              effectiveFalla = computed.falla;
              effectiveEfectivo = computed.efectivo;
              effectiveRecuperado = computed.recuperado;
              effectiveTotal = computed.total;
              effectiveDiferencia = computed.diferencia;
            }
            if (computed.falla !== effectiveFalla && (effectiveFalla === 0 || computed.falla > 0)) {
              effectiveFalla = computed.falla;
              effectiveEfectivo = Math.max(0, effectiveDebe - effectiveFalla);
              effectiveTotal = effectiveEfectivo + effectiveRecuperado;
              effectiveDiferencia = effectiveTotal - effectiveDebe;
            }
            if (computed.recuperado > 0 && computed.recuperado !== effectiveRecuperado) {
              effectiveRecuperado = computed.recuperado;
              effectiveTotal = effectiveEfectivo + effectiveRecuperado;
            }
            if (effectiveComision === 0 && effectiveVenta > 0) {
              const cPerc = saved.comicionPercent !== undefined && saved.comicionPercent > 0 ? saved.comicionPercent : (computed.comicionPercent ?? 0);
              effectiveComision = Math.round(effectiveVenta * (cPerc / 100));
            }
            if (effectiveSupervision === 0 && effectiveVenta > 0) {
              const sPerc = saved.supervisionPercent !== undefined && saved.supervisionPercent > 0 ? saved.supervisionPercent : (computed.supervisionPercent ?? 0);
              effectiveSupervision = Math.round(effectiveVenta * (sPerc / 100));
            }
            effectiveAdelEnt = computed.adelEnt ?? 0;
            effectiveAdelSal = computed.adelSal ?? 0;
            if (effectiveSemExt === 0 && (computed.semExt ?? 0) > 0) effectiveSemExt = computed.semExt ?? 0;
          }

          sumVenta += effectiveVenta;
          sumDebe += effectiveDebe;
          sumFalla += effectiveFalla;
          sumEfectivo += effectiveEfectivo;
          sumRecuperado += effectiveRecuperado;
          sumTotalCobrado += effectiveTotal;
          sumDiferencia += effectiveDiferencia;
          sumComision += effectiveComision;
          sumSupervision += effectiveSupervision;
          sumAdelEnt += effectiveAdelEnt;
          sumAdelSal += effectiveAdelSal;
          sumSemExt += effectiveSemExt;
        } else {
          // Server-computed dynamic metrics (or zeroed fallback while loading)
          const computed = computedByKey[docId] || computePromotoraWeekMetrics({
            promotoraId: pId,
            promotoraName: promotora.name,
            targetWeekStr: w,
            loans: [],
            loanPlans,
            promotoraLoans: [],
            loanPlansMap,
            config,
          });

          sumVenta += computed.venta;
          sumDebe += computed.debeEntregar;
          sumFalla += computed.falla;
          sumEfectivo += computed.efectivo;
          sumRecuperado += computed.recuperado;
          sumTotalCobrado += computed.total;
          sumDiferencia += computed.diferencia;
          sumComision += (computed.comicion || 0);
          sumSupervision += (computed.supervision || 0);
          sumAdelEnt += (computed.adelEnt || 0);
          sumAdelSal += (computed.adelSal || 0);
          sumSemExt += (computed.semExt || 0);
        }
      });

      const porcentajeFalla = sumDebe > 0 ? (sumFalla / sumDebe) * 100 : 0;
      let status: 'closed' | 'saved' | 'computed' = 'computed';
      if (calcMode !== 'live') {
        if (closedCount === activeWeeks.length && closedCount > 0) {
          status = 'closed';
        } else if (savedCount > 0) {
          status = 'saved';
        }
      }

      return {
        promotoraId: pId,
        promotoraName: promotora.name,
        localidadName,
        plazaId,
        plazaName,
        venta: sumVenta,
        debeEntregar: sumDebe,
        falla: sumFalla,
        porcentajeFalla,
        efectivo: sumEfectivo,
        recuperado: sumRecuperado,
        totalCobrado: sumTotalCobrado,
        diferencia: sumDiferencia,
        comision: sumComision,
        supervision: sumSupervision,
        adelEnt: sumAdelEnt,
        adelSal: sumAdelSal,
        semExt: sumSemExt,
        status,
        closedCount,
        totalWeeksEvaluated: activeWeeks.length,
      };
    });
  }, [activeWeeks, promotoras, locMap, plazaMap, computedByKey, loanPlans, loanPlansMap, config, settlementLookup, calcMode]);

  // Filtered and sorted rows
  const filteredRows = useMemo(() => {
    let result = rows;

    if (selectedPlaza !== 'ALL') {
      result = result.filter(r => r.plazaId === selectedPlaza);
    }

    if (deferredSearchTerm.trim()) {
      const q = deferredSearchTerm.toLowerCase().trim();
      result = result.filter(r => 
        r.promotoraName.toLowerCase().includes(q) ||
        r.localidadName.toLowerCase().includes(q) ||
        r.plazaName.toLowerCase().includes(q)
      );
    }

    return result.sort((a, b) => {
      let valA: any = a.promotoraName;
      let valB: any = b.promotoraName;

      if (sortBy === 'plaza') {
        valA = a.plazaName + a.promotoraName;
        valB = b.plazaName + b.promotoraName;
      } else if (sortBy === 'venta') {
        valA = a.venta;
        valB = b.venta;
      } else if (sortBy === 'debe') {
        valA = a.debeEntregar;
        valB = b.debeEntregar;
      } else if (sortBy === 'falla') {
        valA = a.falla;
        valB = b.falla;
      } else if (sortBy === 'total') {
        valA = a.totalCobrado;
        valB = b.totalCobrado;
      }

      if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
      if (valA > valB) return sortOrder === 'asc' ? 1 : -1;
      return 0;
    });
  }, [rows, selectedPlaza, deferredSearchTerm, sortBy, sortOrder]);

  // Overall KPI sums
  const totals = useMemo(() => {
    return filteredRows.reduce((acc, r) => {
      acc.venta += r.venta;
      acc.debeEntregar += r.debeEntregar;
      acc.falla += r.falla;
      acc.efectivo += r.efectivo;
      acc.recuperado += r.recuperado;
      acc.totalCobrado += r.totalCobrado;
      acc.diferencia += r.diferencia;
      acc.comision += r.comision;
      acc.supervision += r.supervision;
      acc.adelEnt += r.adelEnt;
      acc.adelSal += r.adelSal;
      acc.semExt += r.semExt;
      return acc;
    }, {
      venta: 0,
      debeEntregar: 0,
      falla: 0,
      efectivo: 0,
      recuperado: 0,
      totalCobrado: 0,
      diferencia: 0,
      comision: 0,
      supervision: 0,
      adelEnt: 0,
      adelSal: 0,
      semExt: 0,
    });
  }, [filteredRows]);

  const globalFallaPercent = totals.debeEntregar > 0 ? (totals.falla / totals.debeEntregar) * 100 : 0;
  const balanceNeto = totals.totalCobrado - totals.comision - totals.supervision;

  // Header period label
  const periodLabel = useMemo(() => {
    if (timeMode === 'single') {
      return `Semana del ${selectedWeek ? selectedWeek.split('-').reverse().join('/') : ''}`;
    }
    return `Rango: ${startWeek.split('-').reverse().join('/')} al ${endWeek.split('-').reverse().join('/')} (${activeWeeks.length} semanas)`;
  }, [timeMode, selectedWeek, startWeek, endWeek, activeWeeks]);

  const selectedPlazaName = useMemo(() => {
    if (selectedPlaza === 'ALL') return 'TODAS LAS PLAZAS';
    return plazaMap.get(selectedPlaza)?.name || 'PLAZA';
  }, [selectedPlaza, plazaMap]);

  // Synchronize selection with live loans
  const handleSyncSelection = async () => {
    if (isSyncing) return;
    const username = appUser?.username || 'Usuario';
    setIsSyncing(true);

    try {
      let res;
      if (timeMode === 'single') {
        res = await syncResumenWeekAction({ weekDate: selectedWeek, username });
      } else {
        res = await syncResumenWeeksRangeAction({ weekDates: activeWeeks, username });
      }

      if (res.success) {
        await refreshResumenFromServer(activeWeeks, calcMode);
        toast({
          title: 'Sincronización Completada',
          description: res.message,
        });
      } else {
        toast({
          title: 'Error al sincronizar',
          description: res.message,
          variant: 'destructive',
        });
      }
    } catch (err: any) {
      toast({
        title: 'Error inesperado',
        description: err.message,
        variant: 'destructive',
      });
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSyncSinglePromotora = async (promotoraId: string, promotoraName?: string) => {
    if (syncingPromotoraId) return;
    const username = appUser?.username || 'Usuario';
    setSyncingPromotoraId(promotoraId);

    try {
      const targetWeek = timeMode === 'single' ? selectedWeek : activeWeeks[0] || selectedWeek;
      const res = await syncSinglePromotoraInResumenAction({
        promotoraId,
        weekDate: targetWeek,
        username,
      });

      if (res.success) {
        await refreshResumenFromServer(activeWeeks, calcMode);
        toast({
          title: 'Grupo Sincronizado',
          description: promotoraName ? `${promotoraName}: ${res.message}` : res.message,
        });
      } else {
        toast({
          title: 'Error al sincronizar grupo',
          description: res.message,
          variant: 'destructive',
        });
      }
    } catch (err: any) {
      toast({
        title: 'Error inesperado',
        description: err.message,
        variant: 'destructive',
      });
    } finally {
      setSyncingPromotoraId(null);
    }
  };

  // Export to CSV
  const handleExportCSV = () => {
    if (filteredRows.length === 0) {
      toast({ title: 'Sin datos', description: 'No hay filas para exportar.', variant: 'destructive' });
      return;
    }

    const headers = [
      'Plaza', 'Grupo', 'Localidad', 'Venta', 'Debe Entregar',
      'Falla', '% Falla', 'Efectivo', 'Recuperado', 'Total Cobrado',
      'Diferencia', 'Adel. Ent.', 'Adel. Sal.', 'Sem. Extra', 'Estado'
    ];

    const dataLines = filteredRows.map(r => [
      `"${r.plazaName}"`,
      `"${r.promotoraName}"`,
      `"${r.localidadName}"`,
      r.venta,
      r.debeEntregar,
      r.falla,
      `${r.porcentajeFalla.toFixed(2)}%`,
      r.efectivo,
      r.recuperado,
      r.totalCobrado,
      r.diferencia,
      r.adelEnt,
      r.adelSal,
      r.semExt,
      `"${r.status === 'closed' ? 'CERRADO' : (r.status === 'saved' ? 'GUARDADO' : 'CALCULADO')}"`
    ].join(','));

    // Totals line
    const totalsLine = [
      '"TOTALES GENERALES"', '""', '""',
      totals.venta,
      totals.debeEntregar,
      totals.falla,
      `${globalFallaPercent.toFixed(2)}%`,
      totals.efectivo,
      totals.recuperado,
      totals.totalCobrado,
      totals.diferencia,
      totals.adelEnt,
      totals.adelSal,
      totals.semExt,
      '""'
    ].join(',');

    const csvContent = [headers.join(','), ...dataLines, totalsLine].join('\n');
    const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Resumen_Operativo_${selectedPlazaName.replace(/\s+/g, '_')}_${timeMode === 'single' ? selectedWeek : `${startWeek}_${endWeek}`}.csv`;
    a.click();
    URL.revokeObjectURL(url);

    toast({ title: 'CSV Generado', description: 'El resumen se descargó en formato CSV.' });
  };

  // Export to PDF (Diseño Profesional en Tinta Negra para Impresión Oficial)
  const handleExportPDF = async () => {
    if (filteredRows.length === 0) {
      toast({ title: 'Sin datos', description: 'No hay filas para imprimir.', variant: 'destructive' });
      return;
    }

    try {
      const JsPDFCtor = await loadJsPDF();
      const doc = new JsPDFCtor({
        orientation: 'landscape',
        unit: 'pt',
        format: 'letter'
      }) as jsPDFWithAutoTable;

      const pageWidth = doc.internal.pageSize.getWidth();
      const pageHeight = doc.internal.pageSize.getHeight();
      const marginX = 28;

      const businessName = (config?.appName?.trim() || 'CREDICONTROL').toUpperCase();

      // Metadata del documento
      const fileId = `Resumen_Operativo_${selectedPlazaName.replace(/\s+/g, '_')}_${timeMode === 'single' ? selectedWeek : `${startWeek}_${endWeek}`}`;
      doc.setProperties({
        title: fileId,
        subject: 'Resumen Operativo',
        author: businessName,
        creator: 'CrediControl ERP'
      });

      // ─────────────────────────────────────────────────────────────
      // ENCABEZADO EDITORIAL MINIMALISTA (SOLO TINTA NEGRA)
      // ─────────────────────────────────────────────────────────────
      // Línea superior estructural sólida
      doc.setDrawColor(0, 0, 0);
      doc.setLineWidth(2.2);
      doc.line(marginX, 22, pageWidth - marginX, 22);

      // Título Institucional
      doc.setTextColor(0, 0, 0);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(14.5);
      doc.text(businessName, marginX, 37);

      const brandWidth = doc.getTextWidth(businessName);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10.5);
      doc.setTextColor(50, 50, 50);
      doc.text('  |  RESUMEN OPERATIVO', marginX + brandWidth, 37);

      // Subtítulo y Filtros
      doc.setFontSize(8);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(0, 0, 0);
      doc.text('PLAZA: ', marginX, 51);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(40, 40, 40);
      doc.text(selectedPlazaName.toUpperCase(), marginX + 34, 51);

      const plazaTextWidth = doc.getTextWidth(selectedPlazaName.toUpperCase());
      const periodStartX = marginX + 34 + plazaTextWidth + 18;

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(0, 0, 0);
      doc.text('PERÍODO: ', periodStartX, 51);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(40, 40, 40);
      doc.text(periodLabel.toUpperCase(), periodStartX + 44, 51);

      // Metadatos a la derecha (Emisión y Grupos)
      const todayStr = new Date().toLocaleDateString('es-MX', {
        day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
      });
      const metaRightX = pageWidth - marginX;

      doc.setFontSize(7.2);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(0, 0, 0);
      doc.text('EMISIÓN:', metaRightX - 145, 37);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(50, 50, 50);
      doc.text(todayStr, metaRightX, 37, { align: 'right' });

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(0, 0, 0);
      doc.text('GRUPOS:', metaRightX - 145, 51);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(50, 50, 50);
      doc.text(`${filteredRows.length} grupos / promotoras`, metaRightX, 51, { align: 'right' });

      // Línea divisoria sutil
      doc.setDrawColor(200, 200, 200);
      doc.setLineWidth(0.6);
      doc.line(marginX, 60, pageWidth - marginX, 60);

      // ─────────────────────────────────────────────────────────────
      // TARJETAS EJECUTIVAS DE KPIS (TINTA NEGRA / ALTO CONTRASTE)
      // ─────────────────────────────────────────────────────────────
      const boxY = 67;
      const totalWidth = pageWidth - (marginX * 2);
      const gap = 8;
      const numBoxes = 5;
      const boxWidth = (totalWidth - (gap * (numBoxes - 1))) / numBoxes;
      const boxHeight = 38;

      const kpiItems = [
        {
          label: 'VENTA TOTAL',
          val: formatCurrency(totals.venta),
          sub: 'Colocación bruta'
        },
        {
          label: 'DEBE ENTREGAR',
          val: formatCurrency(totals.debeEntregar),
          sub: 'Cobro exigible del período'
        },
        {
          label: 'COBRANZA TOTAL',
          val: formatCurrency(totals.totalCobrado),
          sub: `Efec: ${formatCurrency(totals.efectivo)} | Rec: ${formatCurrency(totals.recuperado)}`
        },
        {
          label: 'FALLA TOTAL',
          val: formatCurrency(totals.falla),
          sub: `Tasa de mora: ${globalFallaPercent.toFixed(1)}%`
        },
        {
          label: 'BALANCE NETO',
          val: formatCurrency(balanceNeto),
          sub: `Dif: ${formatCurrency(totals.diferencia)} | Cobrado: ${formatCurrency(totals.totalCobrado)}`
        }
      ];

      kpiItems.forEach((kpi, idx) => {
        const bx = marginX + idx * (boxWidth + gap);

        // Fondo y contorno nítido en escala de grises / negro
        doc.setFillColor(252, 252, 252);
        doc.setDrawColor(30, 30, 30);
        doc.setLineWidth(0.6);
        doc.roundedRect(bx, boxY, boxWidth, boxHeight, 2, 2, 'FD');

        // Línea acento negro puro superior de 2pt
        doc.setFillColor(0, 0, 0);
        doc.rect(bx, boxY, boxWidth, 2, 'F');

        // Etiqueta del KPI
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.2);
        doc.setTextColor(70, 70, 70);
        doc.text(kpi.label, bx + 6, boxY + 11.5);

        // Valor principal en negrita de alto impacto
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(10.5);
        doc.setTextColor(0, 0, 0);
        doc.text(kpi.val, bx + 6, boxY + 23.5);

        // Subtítulo contextual
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(5.8);
        doc.setTextColor(100, 100, 100);
        doc.text(kpi.sub, bx + 6, boxY + 33);
      });

      // ─────────────────────────────────────────────────────────────
      // TABLA DE DATOS DETALLADA (AUTOTABLE)
      // ─────────────────────────────────────────────────────────────
      const tableHead = [[
        'PLAZA',
        'LOCALIDAD',
        'GRUPO',
        'VENTA',
        'DEBE ENT.',
        'FALLA',
        '% FALLA',
        'EFECTIVO',
        'RECUP.',
        'TOTAL COB.',
        'DIFERENCIA',
        'ADEL. ENT.',
        'ADEL. SAL.',
        'ESTADO'
      ]];

      const tableBody = filteredRows.map(r => [
        r.plazaName,
        r.localidadName,
        r.promotoraName,
        formatCurrency(r.venta),
        formatCurrency(r.debeEntregar),
        formatCurrency(r.falla),
        formatPercent(r.porcentajeFalla),
        formatCurrency(r.efectivo),
        formatCurrency(r.recuperado),
        formatCurrency(r.totalCobrado),
        formatCurrency(r.diferencia),
        formatCurrency(r.adelEnt),
        formatCurrency(r.adelSal),
        r.status === 'closed' ? 'CERRADO' : (r.status === 'saved' ? 'GUARDADO' : 'CALC.')
      ]);

      const tableFoot = [[
        'TOTALES',
        '',
        `${filteredRows.length} GRUPOS`,
        formatCurrency(totals.venta),
        formatCurrency(totals.debeEntregar),
        formatCurrency(totals.falla),
        formatPercent(globalFallaPercent),
        formatCurrency(totals.efectivo),
        formatCurrency(totals.recuperado),
        formatCurrency(totals.totalCobrado),
        formatCurrency(totals.diferencia),
        formatCurrency(totals.adelEnt),
        formatCurrency(totals.adelSal),
        ''
      ]];

      doc.autoTable({
        head: tableHead,
        body: tableBody,
        foot: tableFoot,
        startY: 114,
        margin: { top: 28, left: marginX, right: marginX, bottom: 32 },
        tableWidth: pageWidth - (marginX * 2),
        showHead: 'everyPage',
        showFoot: 'lastPage',
        theme: 'grid',
        headStyles: {
          fillColor: [15, 15, 15], // Negro puro/azabache profesional
          textColor: [255, 255, 255],
          fontSize: 6.5,
          fontStyle: 'bold',
          halign: 'center',
          valign: 'middle',
          cellPadding: { top: 4, bottom: 4, left: 2, right: 2 },
          lineColor: [15, 15, 15],
          lineWidth: 0.5,
        },
        alternateRowStyles: {
          fillColor: [248, 248, 248], // Tinte muy claro para lectura descansada sin gastar tóner
        },
        bodyStyles: {
          fillColor: [255, 255, 255],
          fontSize: 6.5,
          cellPadding: { top: 3.2, bottom: 3.2, left: 2, right: 2 },
          lineColor: [220, 220, 220],
          lineWidth: 0.4,
          textColor: [10, 10, 10], // Negro nítido
        },
        footStyles: {
          fillColor: [230, 230, 230], // Gris neutro distintivo para los totales
          textColor: [0, 0, 0],
          fontSize: 6.8,
          fontStyle: 'bold',
          cellPadding: { top: 4, bottom: 4, left: 2, right: 2 },
          lineColor: [0, 0, 0],
          lineWidth: 0.75,
        },
        columnStyles: {
          0: { cellWidth: 56, halign: 'left', fontStyle: 'bold' },
          1: { cellWidth: 72, halign: 'left' },
          2: { cellWidth: 82, halign: 'left' },
          3: { cellWidth: 48, halign: 'right' },
          4: { cellWidth: 54, halign: 'right', fontStyle: 'bold' },
          5: { cellWidth: 48, halign: 'right' },
          6: { cellWidth: 36, halign: 'center' },
          7: { cellWidth: 50, halign: 'right' },
          8: { cellWidth: 46, halign: 'right' },
          9: { cellWidth: 54, halign: 'right', fontStyle: 'bold' },
          10: { cellWidth: 50, halign: 'right' },
          11: { cellWidth: 46, halign: 'right' },
          12: { cellWidth: 46, halign: 'right' },
          13: { cellWidth: 48, halign: 'center', fontStyle: 'bold' },
        }
      });

      // ─────────────────────────────────────────────────────────────
      // SECCIÓN DE FIRMAS EN LA ÚLTIMA PÁGINA (SI HAY ESPACIO)
      // ─────────────────────────────────────────────────────────────
      const finalY = (doc as any).lastAutoTable?.finalY;
      if (finalY && finalY + 54 <= pageHeight - 34) {
        const sigY = finalY + 36;
        const sigWidth = 140;
        const availableWidth = pageWidth - (marginX * 2);
        const sigGap = (availableWidth - (3 * sigWidth)) / 2;

        const signatures = [
          { title: 'ENTREGA / SUPERVISIÓN', desc: 'Firma y Fecha de Emisión' },
          { title: 'REVISIÓN / AUDITORÍA', desc: 'Conciliación de Cobranza y Falla' },
          { title: 'AUTORIZACIÓN / GERENCIA', desc: 'Visto Bueno de Cierre Operativo' }
        ];

        signatures.forEach((sig, idx) => {
          const sx = marginX + idx * (sigWidth + sigGap);
          // Línea de firma negra nítida
          doc.setDrawColor(0, 0, 0);
          doc.setLineWidth(0.75);
          doc.line(sx, sigY, sx + sigWidth, sigY);

          doc.setFont('helvetica', 'bold');
          doc.setFontSize(6.5);
          doc.setTextColor(0, 0, 0);
          doc.text(sig.title, sx + (sigWidth / 2), sigY + 8.5, { align: 'center' });

          doc.setFont('helvetica', 'normal');
          doc.setFontSize(5.5);
          doc.setTextColor(90, 90, 90);
          doc.text(sig.desc, sx + (sigWidth / 2), sigY + 16, { align: 'center' });
        });
      }

      // ─────────────────────────────────────────────────────────────
      // PIE DE PÁGINA PROFESIONAL EN TODAS LAS PÁGINAS (DOBLE PASO)
      // ─────────────────────────────────────────────────────────────
      const totalPages = doc.getNumberOfPages();
      for (let i = 1; i <= totalPages; i++) {
        doc.setPage(i);

        // Línea divisoria superior del pie
        doc.setDrawColor(210, 210, 210);
        doc.setLineWidth(0.5);
        doc.line(marginX, pageHeight - 22, pageWidth - marginX, pageHeight - 22);

        // Identidad y propósito
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.5);
        doc.setTextColor(40, 40, 40);
        doc.text(businessName, marginX, pageHeight - 12);
        const footerBrandWidth = doc.getTextWidth(businessName);

        doc.setFont('helvetica', 'normal');
        doc.setTextColor(110, 110, 110);
        doc.text('  •  SISTEMA ERP  •  RESUMEN OPERATIVO', marginX + footerBrandWidth, pageHeight - 12);

        // Leyenda central
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6);
        doc.setTextColor(130, 130, 130);
        doc.text('DOCUMENTO OFICIAL PARA USO INTERNO', pageWidth / 2, pageHeight - 12, { align: 'center' });

        // Número de página exacto
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.8);
        doc.setTextColor(0, 0, 0);
        doc.text(`Página ${i} de ${totalPages}`, pageWidth - marginX, pageHeight - 12, { align: 'right' });
      }

      const blob = doc.output('blob');
      const blobUrl = URL.createObjectURL(blob);
      window.open(blobUrl, '_blank');
      toast({ title: 'PDF Generado', description: 'El reporte se abrió en una nueva pestaña listo para imprimir.' });
    } catch (err: any) {
      console.error('Error generating PDF:', err);
      toast({ title: 'Error', description: 'No se pudo generar el PDF.', variant: 'destructive' });
    }
  };

  // Loans detail for modal (loaded on-demand for only the inspected promotora)
  const modalDetailLoans = useMemo(() => {
    if (!detailPromotora) return [];
    return detailLoans.filter((loan) => {
      if (!loan.startDate) return true;
      return parseLocalDate(loan.startDate) >= new Date('2026-03-01T00:00:00');
    });
  }, [detailPromotora, detailLoans]);

  return (
    <div className="space-y-4 pb-12">
      {/* Header card with dark solid blue accent */}
      <Card className="border border-slate-200 dark:border-zinc-800 shadow-sm bg-white dark:bg-zinc-950">
        <CardContent className="p-4 sm:p-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-blue-900 text-white rounded-md">
                  <BarChart3 className="w-5 h-5" />
                </div>
                <div>
                  <h1 className="text-xl font-black text-slate-900 dark:text-zinc-100 tracking-tight">
                    Resumen Operativo
                  </h1>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    Auditoría y verificación consolidada de colocación, cobranza y fallas por grupo y plaza.
                  </p>
                </div>
              </div>
            </div>

            {/* Actions: Modo En Vivo / Guardados, Sincronizar, Export PDF, Export CSV */}
            <div className="flex items-center gap-2 flex-wrap">
              {/* Toggle Modo Guardados vs En Vivo */}
              <div className="flex items-center p-0.5 bg-slate-100 dark:bg-zinc-900 rounded-md border border-slate-300 dark:border-zinc-700">
                <button
                  type="button"
                  onClick={() => setCalcMode('hybrid')}
                  className={cn(
                    "text-xs font-semibold px-2.5 py-1.5 rounded transition-all",
                    calcMode === 'hybrid'
                      ? "bg-slate-800 text-white shadow-sm"
                      : "text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white"
                  )}
                  title="Muestra los datos oficiales guardados en precapturas/cierres"
                >
                  Guardados
                </button>
                <button
                  type="button"
                  onClick={() => setCalcMode('live')}
                  className={cn(
                    "text-xs font-semibold px-2.5 py-1.5 rounded transition-all flex items-center gap-1.5",
                    calcMode === 'live'
                      ? "bg-emerald-600 text-white shadow-sm"
                      : "text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white"
                  )}
                  title="Calcula en tiempo real sumando los préstamos actuales de la semana"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
                  En Vivo
                </button>
              </div>

              {/* Botón Sincronizar Préstamos de la semana */}
              <Button
                onClick={handleSyncSelection}
                disabled={isSyncing}
                size="sm"
                variant="outline"
                className="h-9 text-xs border-blue-300 dark:border-blue-800 text-blue-900 dark:text-blue-300 bg-blue-50/60 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-900 font-semibold"
                title="Recalcula y actualiza en la base de datos la venta y montos desde los préstamos capturados"
              >
                {isSyncing ? (
                  <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                )}
                {isSyncing ? 'Sincronizando...' : 'Sincronizar Préstamos'}
              </Button>

              <Button
                onClick={handleExportCSV}
                variant="outline"
                size="sm"
                className="h-9 text-xs border-slate-300 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800"
              >
                <Download className="w-3.5 h-3.5 mr-1.5" />
                Exportar Excel (CSV)
              </Button>

              <Button
                onClick={handleExportPDF}
                size="sm"
                className="h-9 text-xs bg-blue-900 hover:bg-blue-800 text-white font-semibold shadow-sm transition-colors border-0"
              >
                <Printer className="w-3.5 h-3.5 mr-1.5" />
                Imprimir Reporte (PDF)
              </Button>
            </div>
          </div>

          {/* Filter Bar */}
          <div className="mt-4 pt-4 border-t border-slate-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
            {/* Mode Toggle: Semana única vs Rango */}
            <div className="lg:col-span-3 space-y-1">
              <label className="text-[11px] font-bold text-slate-700 dark:text-zinc-300 uppercase tracking-wider">
                Modo de Consulta
              </label>
              <div className="grid grid-cols-2 gap-1 p-0.5 bg-slate-100 dark:bg-zinc-900 rounded-md border border-slate-300 dark:border-zinc-700">
                <button
                  type="button"
                  onClick={() => setTimeMode('single')}
                  className={cn(
                    "text-xs font-semibold py-1.5 rounded transition-all",
                    timeMode === 'single'
                      ? "bg-blue-900 text-white shadow-sm"
                      : "text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white"
                  )}
                >
                  Semana Única
                </button>
                <button
                  type="button"
                  onClick={() => setTimeMode('range')}
                  className={cn(
                    "text-xs font-semibold py-1.5 rounded transition-all",
                    timeMode === 'range'
                      ? "bg-blue-900 text-white shadow-sm"
                      : "text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white"
                  )}
                >
                  Rango de Semanas
                </button>
              </div>
            </div>

            {/* Date Selectors */}
            {timeMode === 'single' ? (
              <div className="lg:col-span-3 space-y-1">
                <label className="text-[11px] font-bold text-slate-700 dark:text-zinc-300 uppercase tracking-wider flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-blue-900" />
                  Semana Operativa
                </label>
                <Select value={selectedWeek} onValueChange={setSelectedWeek}>
                  <SelectTrigger className="h-9 text-xs border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
                    <SelectValue placeholder="Seleccionar semana" />
                  </SelectTrigger>
                  <SelectContent className="max-h-64">
                    {allAvailableWeeks.map(sat => {
                      const val = sat.toISOString().split('T')[0];
                      const formatted = sat.toLocaleDateString('es-MX', {
                        day: '2-digit', month: '2-digit', year: 'numeric'
                      });
                      const isCurrent = val === latestWeekStr;
                      return (
                        <SelectItem key={val} value={val} className="text-xs">
                          Semana del {formatted} {isCurrent ? '(Actual)' : ''}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <>
                <div className="lg:col-span-2 space-y-1">
                  <label className="text-[11px] font-bold text-slate-700 dark:text-zinc-300 uppercase tracking-wider">
                    Desde
                  </label>
                  <Select value={startWeek} onValueChange={setStartWeek}>
                    <SelectTrigger className="h-9 text-xs border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
                      <SelectValue placeholder="Semana inicio" />
                    </SelectTrigger>
                    <SelectContent className="max-h-56">
                      {allAvailableWeeks.map(sat => {
                        const val = sat.toISOString().split('T')[0];
                        return (
                          <SelectItem key={val} value={val} className="text-xs">
                            {sat.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric' })}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>
                <div className="lg:col-span-2 space-y-1">
                  <label className="text-[11px] font-bold text-slate-700 dark:text-zinc-300 uppercase tracking-wider">
                    Hasta
                  </label>
                  <Select value={endWeek} onValueChange={setEndWeek}>
                    <SelectTrigger className="h-9 text-xs border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
                      <SelectValue placeholder="Semana fin" />
                    </SelectTrigger>
                    <SelectContent className="max-h-56">
                      {allAvailableWeeks.map(sat => {
                        const val = sat.toISOString().split('T')[0];
                        return (
                          <SelectItem key={val} value={val} className="text-xs">
                            {sat.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric' })}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>
              </>
            )}

            {/* Plaza Filter */}
            <div className={timeMode === 'single' ? "lg:col-span-3 space-y-1" : "lg:col-span-2 space-y-1"}>
              <label className="text-[11px] font-bold text-slate-700 dark:text-zinc-300 uppercase tracking-wider flex items-center gap-1">
                <Building className="w-3.5 h-3.5 text-blue-900" />
                Plaza
              </label>
              <Select value={selectedPlaza} onValueChange={setSelectedPlaza}>
                <SelectTrigger className="h-9 text-xs border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
                  <SelectValue placeholder="Todas las plazas" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL" className="text-xs font-bold text-blue-900 dark:text-blue-400">
                    Todas las Plazas (Consolidado)
                  </SelectItem>
                  {plazas.map((p: Plaza) => (
                    <SelectItem key={p.id} value={p.id} className="text-xs">
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Search Input */}
            <div className="lg:col-span-3 space-y-1">
              <label className="text-[11px] font-bold text-slate-700 dark:text-zinc-300 uppercase tracking-wider">
                Buscar Grupo
              </label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-3 text-slate-400" />
                <Input
                  type="text"
                  placeholder="Filtrar por grupo o localidad..."
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  className="h-9 pl-8 text-xs border-slate-300 dark:border-zinc-700"
                />
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Global Summary KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <Card className="border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3 shadow-sm">
          <div className="text-[10px] font-bold text-blue-600 dark:text-blue-400 uppercase tracking-wider">
            Venta Colocada
          </div>
          <div className="text-base sm:text-lg font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
            {formatCurrency(totals.venta)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Nuevos préstamos
          </div>
        </Card>

        <Card className="border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3 shadow-sm">
          <div className="text-[10px] font-bold text-slate-500 dark:text-zinc-400 uppercase tracking-wider">
            Debe Entregar
          </div>
          <div className="text-base sm:text-lg font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
            {formatCurrency(totals.debeEntregar)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Esperado total
          </div>
        </Card>

        <Card className="border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3 shadow-sm">
          <div className="text-[10px] font-bold text-slate-500 dark:text-zinc-400 uppercase tracking-wider">
            Total Cobrado
          </div>
          <div className="text-base sm:text-lg font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
            {formatCurrency(totals.totalCobrado)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Efectivo + Recuperado
          </div>
        </Card>

        <Card className="border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3 shadow-sm">
          <div className="text-[10px] font-bold text-red-600 dark:text-red-400 uppercase tracking-wider">
            Falla Total
          </div>
          <div className="text-base sm:text-lg font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
            {formatCurrency(totals.falla)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {formatPercent(globalFallaPercent)} de falla
          </div>
        </Card>

        <Card className="border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3 shadow-sm">
          <div className="text-[10px] font-bold text-purple-600 dark:text-purple-400 uppercase tracking-wider">
            Recuperado
          </div>
          <div className="text-base sm:text-lg font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
            {formatCurrency(totals.recuperado)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Abonos recuperados
          </div>
        </Card>

        <Card className="border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-3 shadow-sm">
          <div className="text-[10px] font-bold text-slate-500 dark:text-zinc-400 uppercase tracking-wider">
            Balance Neto
          </div>
          <div className="text-base sm:text-lg font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
            {formatCurrency(balanceNeto)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Diferencia de cobranza
          </div>
        </Card>
      </div>

      {/* Main Table Card */}
      <Card className="border border-slate-200 dark:border-zinc-800 shadow-sm bg-white dark:bg-zinc-950 overflow-hidden">
        <div className="p-3 bg-slate-50 dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between text-xs">
          <div className="font-bold text-slate-800 dark:text-zinc-200 flex items-center gap-2">
            <span>Mostrando {filteredRows.length} grupos</span>
            <span className="text-slate-400">•</span>
            <span className="text-blue-900 dark:text-blue-400 font-semibold">{periodLabel}</span>
          </div>

          <div className="text-[11px] text-slate-500">
            {timeMode === 'single' ? 'Datos semanales' : `Acumulado de ${activeWeeks.length} semanas`}
          </div>
        </div>

        <div className="overflow-x-auto">
          <Table className="w-full min-w-[1080px] table-fixed text-[11px] border-collapse">
            <TableHeader className="bg-slate-100 dark:bg-zinc-900 border-b border-slate-300 dark:border-zinc-700">
              <TableRow className="hover:bg-transparent">
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-2 text-left w-[7%] truncate">
                  Plaza
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-2 text-left w-[9.5%] truncate">
                  Localidad
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-2 text-left w-[11.5%] truncate">
                  Grupo (Promotora)
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-right w-[6.5%]">
                  Venta
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-right w-[7.5%]">
                  Debe Ent.
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-right w-[6.5%]">
                  Falla
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-0.5 text-center w-[4.5%]">
                  % Falla
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-right w-[7.5%]">
                  Efectivo
                </TableHead>
                <TableHead className="font-bold text-purple-700 dark:text-purple-400 py-2 px-1 text-right w-[6.5%]">
                  Recuperado
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-right w-[7.5%]">
                  Total Cob.
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-right w-[6%]">
                  Diferencia
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-0.5 text-center w-[4.5%]">
                  Adel. Ent.
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-0.5 text-center w-[4.5%]">
                  Adel. Sal.
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-center w-[5.5%]">
                  Estado
                </TableHead>
                <TableHead className="font-bold text-slate-900 dark:text-zinc-100 py-2 px-1 text-center w-[5%]">
                  Detalle
                </TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {filteredRows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={15} className="h-28 text-center text-muted-foreground font-semibold">
                    No se encontraron registros para los filtros seleccionados.
                  </TableCell>
                </TableRow>
              ) : (
                filteredRows.map((row, idx) => (
                  <TableRow
                    key={row.promotoraId}
                    className={cn(
                      "hover:bg-slate-50 dark:hover:bg-zinc-900/60 transition-colors border-b border-slate-200 dark:border-zinc-800",
                      idx % 2 === 1 ? "bg-slate-50/40 dark:bg-zinc-950/40" : "bg-white dark:bg-zinc-950"
                    )}
                  >
                    {/* Plaza */}
                    <TableCell className="py-1.5 px-2 font-semibold text-slate-700 dark:text-zinc-300 truncate" title={row.plazaName}>
                      {row.plazaName}
                    </TableCell>

                    {/* Localidad */}
                    <TableCell className="py-1.5 px-2 font-medium text-slate-700 dark:text-zinc-300 truncate" title={row.localidadName}>
                      {row.localidadName}
                    </TableCell>

                    {/* Grupo */}
                    <TableCell className="py-1.5 px-2 font-bold text-slate-900 dark:text-zinc-100 truncate" title={row.promotoraName}>
                      {row.promotoraName}
                    </TableCell>

                    {/* Venta */}
                    <TableCell className="py-1.5 px-1 text-right font-medium text-slate-800 dark:text-zinc-200 tabular-nums">
                      {row.venta > 0 ? formatCurrency(row.venta) : '—'}
                    </TableCell>

                    {/* Debe Entregar */}
                    <TableCell className="py-1.5 px-1 text-right font-bold text-slate-900 dark:text-zinc-100 tabular-nums">
                      {formatCurrency(row.debeEntregar)}
                    </TableCell>

                    {/* Falla */}
                    <TableCell className={cn(
                      "py-1.5 px-1 text-right font-medium tabular-nums",
                      row.falla > 0 ? "text-slate-900 dark:text-zinc-100 font-bold" : "text-slate-400"
                    )}>
                      {row.falla > 0 ? formatCurrency(row.falla) : '0.00'}
                    </TableCell>

                    {/* % Falla */}
                    <TableCell className="py-1.5 px-0.5 text-center text-slate-600 dark:text-zinc-400 tabular-nums">
                      {row.porcentajeFalla > 0 ? `${row.porcentajeFalla.toFixed(1)}%` : '0%'}
                    </TableCell>

                    {/* Efectivo */}
                    <TableCell className="py-1.5 px-1 text-right font-medium text-slate-800 dark:text-zinc-200 tabular-nums">
                      {formatCurrency(row.efectivo)}
                    </TableCell>

                    {/* Recuperado */}
                    <TableCell className={cn(
                      "py-1.5 px-1 text-right tabular-nums font-semibold",
                      row.recuperado > 0 ? "text-purple-700 dark:text-purple-400 font-bold" : "text-slate-400"
                    )}>
                      {row.recuperado > 0 ? formatCurrency(row.recuperado) : '—'}
                    </TableCell>

                    {/* Total Cobrado */}
                    <TableCell className="py-1.5 px-1 text-right font-black text-slate-900 dark:text-zinc-100 tabular-nums">
                      {formatCurrency(row.totalCobrado)}
                    </TableCell>

                    {/* Diferencia */}
                    <TableCell className={cn(
                      "py-1.5 px-1 text-right font-bold tabular-nums",
                      row.diferencia < 0 ? "text-slate-900 dark:text-zinc-100" : (row.diferencia > 0 ? "text-slate-900 dark:text-zinc-100" : "text-slate-400")
                    )}>
                      {row.diferencia !== 0 ? formatCurrency(row.diferencia) : '0.00'}
                    </TableCell>

                    {/* Adelantos Entrantes */}
                    <TableCell className="py-1.5 px-0.5 text-center text-slate-600 dark:text-zinc-400 tabular-nums">
                      {row.adelEnt > 0 ? formatCurrency(row.adelEnt) : '—'}
                    </TableCell>

                    {/* Adelantos Salientes */}
                    <TableCell className="py-1.5 px-0.5 text-center text-slate-600 dark:text-zinc-400 tabular-nums">
                      {row.adelSal > 0 ? formatCurrency(row.adelSal) : '—'}
                    </TableCell>

                    {/* Estado */}
                    <TableCell className="py-1.5 px-1 text-center">
                      {row.status === 'closed' ? (
                        <Badge className="bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-[9px] px-1.5 py-0 font-bold border-0">
                          Cerrado
                        </Badge>
                      ) : row.status === 'saved' ? (
                        <Badge variant="outline" className="border-slate-400 text-slate-700 dark:text-zinc-300 text-[9px] px-1 py-0">
                          Guardado
                        </Badge>
                      ) : (
                        <Badge variant="secondary" className="text-[9px] px-1 py-0 text-slate-500">
                          Calculado
                        </Badge>
                      )}
                    </TableCell>

                    {/* Ver Detalle / Auditoría y Sincronización */}
                    <TableCell className="py-1.5 px-1 text-center">
                      <div className="flex items-center justify-center gap-0.5">
                        <Button
                          size="icon"
                          variant="ghost"
                          onClick={() => setDetailPromotora(row)}
                          className="h-6 w-6 text-slate-600 dark:text-zinc-400 hover:text-blue-900 dark:hover:text-blue-400"
                          title="Ver auditoría de créditos y cobranza"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          disabled={syncingPromotoraId === row.promotoraId || isSyncing}
                          onClick={() => handleSyncSinglePromotora(row.promotoraId, row.promotoraName)}
                          className="h-6 w-6 text-slate-500 hover:text-blue-600 dark:hover:text-blue-400"
                          title="Sincronizar este grupo con sus préstamos actuales"
                        >
                          {syncingPromotoraId === row.promotoraId ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                          ) : (
                            <RefreshCw className="w-3 h-3" />
                          )}
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}

              {/* Totals row */}
              {filteredRows.length > 0 && (
                <TableRow className="bg-slate-200 dark:bg-zinc-800 font-black border-t-2 border-slate-400 dark:border-zinc-600 text-slate-900 dark:text-white">
                  <TableCell className="py-2 px-2 uppercase tracking-wider">
                    TOTALES
                  </TableCell>
                  <TableCell className="py-2 px-2" />
                  <TableCell className="py-2 px-2">
                    {filteredRows.length} Grupos
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums">
                    {formatCurrency(totals.venta)}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums">
                    {formatCurrency(totals.debeEntregar)}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums">
                    {formatCurrency(totals.falla)}
                  </TableCell>
                  <TableCell className="py-2 px-0.5 text-center tabular-nums">
                    {formatPercent(globalFallaPercent)}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums">
                    {formatCurrency(totals.efectivo)}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums text-purple-700 dark:text-purple-300">
                    {formatCurrency(totals.recuperado)}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums">
                    {formatCurrency(totals.totalCobrado)}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-right tabular-nums">
                    {formatCurrency(totals.diferencia)}
                  </TableCell>
                  <TableCell className="py-2 px-0.5 text-center tabular-nums">
                    {totals.adelEnt > 0 ? formatCurrency(totals.adelEnt) : '—'}
                  </TableCell>
                  <TableCell className="py-2 px-0.5 text-center tabular-nums">
                    {totals.adelSal > 0 ? formatCurrency(totals.adelSal) : '—'}
                  </TableCell>
                  <TableCell className="py-2 px-1 text-center" colSpan={2}>
                    Balance: {formatCurrency(balanceNeto)}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>

      {/* Auditoría / Detalle Modal */}
      <Dialog open={Boolean(detailPromotora)} onOpenChange={(open) => !open && setDetailPromotora(null)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <div className="flex items-center justify-between border-b pb-3 pr-6">
              <div>
                <DialogTitle className="text-base font-black text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-blue-900" />
                  Auditoría de Captura: {detailPromotora?.promotoraName}
                </DialogTitle>
                <DialogDescription className="text-xs text-slate-500 mt-0.5">
                  Plaza: {detailPromotora?.plazaName} | Localidad: {detailPromotora?.localidadName} | Período: {periodLabel}
                </DialogDescription>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={syncingPromotoraId === detailPromotora?.promotoraId || isSyncing}
                  onClick={() => detailPromotora && handleSyncSinglePromotora(detailPromotora.promotoraId, detailPromotora.promotoraName)}
                  className="h-7 text-xs border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950 font-semibold"
                  title="Recalcula este grupo con sus préstamos actuales"
                >
                  {syncingPromotoraId === detailPromotora?.promotoraId ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin mr-1 text-blue-600" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5 mr-1 text-blue-600" />
                  )}
                  Sincronizar Grupo
                </Button>
                <Badge className="bg-blue-900 text-white font-bold text-xs">
                  {detailPromotora?.status === 'closed' ? 'Cerrado' : (detailPromotora?.status === 'saved' ? 'Guardado' : 'Calculado')}
                </Badge>
              </div>
            </div>
          </DialogHeader>

          {/* Quick Metrics */}
          {detailPromotora && (
            <div className="grid grid-cols-4 gap-2 my-2 text-center text-xs">
              <div className="p-2 bg-slate-50 dark:bg-zinc-900 rounded border">
                <span className="text-slate-500 text-[10px] uppercase font-bold block">Venta</span>
                <span className="font-bold text-slate-900 dark:text-zinc-100">{formatCurrency(detailPromotora.venta)}</span>
              </div>
              <div className="p-2 bg-slate-50 dark:bg-zinc-900 rounded border">
                <span className="text-slate-500 text-[10px] uppercase font-bold block">Debe Entregar</span>
                <span className="font-bold text-slate-900 dark:text-zinc-100">{formatCurrency(detailPromotora.debeEntregar)}</span>
              </div>
              <div className="p-2 bg-slate-50 dark:bg-zinc-900 rounded border">
                <span className="text-slate-500 text-[10px] uppercase font-bold block">Falla</span>
                <span className="font-bold text-slate-900 dark:text-zinc-100">{formatCurrency(detailPromotora.falla)} ({detailPromotora.porcentajeFalla.toFixed(1)}%)</span>
              </div>
              <div className="p-2 bg-slate-50 dark:bg-zinc-900 rounded border">
                <span className="text-slate-500 text-[10px] uppercase font-bold block">Total Cobrado</span>
                <span className="font-bold text-slate-900 dark:text-zinc-100">{formatCurrency(detailPromotora.totalCobrado)}</span>
              </div>
            </div>
          )}

          {/* Préstamos list */}
          <div className="space-y-3 mt-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-zinc-200">
              Préstamos Registrados en el Grupo ({modalDetailLoans.length})
            </h4>

            <div className="border border-slate-200 dark:border-zinc-800 rounded-md overflow-hidden">
              <Table className="text-xs">
                <TableHeader className="bg-slate-100 dark:bg-zinc-900">
                  <TableRow>
                    <TableHead className="py-1.5 px-2 font-bold text-slate-900">Cliente</TableHead>
                    <TableHead className="py-1.5 px-2 font-bold text-slate-900">Fecha Inicio</TableHead>
                    <TableHead className="py-1.5 px-2 font-bold text-slate-900 text-right">Monto</TableHead>
                    <TableHead className="py-1.5 px-2 font-bold text-slate-900 text-right">Abonos Reg.</TableHead>
                    <TableHead className="py-1.5 px-2 font-bold text-slate-900 text-center">Estado</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoadingDetailLoans ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-6 text-slate-500">
                        <span className="inline-flex items-center gap-2 text-xs font-medium">
                          <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                          Cargando préstamos del grupo...
                        </span>
                      </TableCell>
                    </TableRow>
                  ) : modalDetailLoans.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-4 text-slate-500">
                        No hay préstamos registrados para esta promotora.
                      </TableCell>
                    </TableRow>
                  ) : (
                    modalDetailLoans.slice(0, 50).map((loan: Loan) => {
                      const clientName = detailClientNames[loan.clientId] || 'Cliente';
                      const paymentsCount = (loan.payments || []).filter(p => !p.isReverted).length;
                      return (
                        <TableRow key={loan.id} className="border-b">
                          <TableCell className="py-1.5 px-2 font-semibold text-slate-900 dark:text-zinc-100">
                            {clientName}
                          </TableCell>
                          <TableCell className="py-1.5 px-2 text-slate-600 dark:text-zinc-400">
                            {loan.startDate ? parseLocalDate(loan.startDate).toLocaleDateString('es-MX') : '—'}
                          </TableCell>
                          <TableCell className="py-1.5 px-2 text-right font-medium">
                            {formatCurrency(loan.amount)}
                          </TableCell>
                          <TableCell className="py-1.5 px-2 text-right font-medium">
                            {paymentsCount} abonos
                          </TableCell>
                          <TableCell className="py-1.5 px-2 text-center">
                            <Badge variant="outline" className="text-[10px]">
                              {loan.status}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
