'use client';

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
  Lock,
  Unlock,
  Calendar,
  AlertCircle,
  RotateCcw,
  Building2,
  Eye,
  Loader2,
  RefreshCw,
  Coins,
  CheckCircle2,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { useRealtimeData } from '@/hooks/use-realtime-data';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { getSaturdayOfWeek, getMexicoNow } from '@/lib/utils';
import type {
  Plaza,
  Localidad,
  Promotora,
  LoanPlan,
  WeeklyClosure,
  AppConfig,
} from '@/lib/types';
import {
  executePlazaClosureAction,
  reopenPlazaClosureAction,
  getOpenPlazaWeekSummaryAction,
  getClosedPlazaDetailAction,
  recalculatePlazaWeekAction,
  closeHistoricalPlazaWeekAction,
  accumulatePlazaPaymentsUntilWeekAction,
  type PlazaDetailPromotoraRow,
  type PlazaWeekSummaryData,
} from '@/app/inicio/cierre-semanal/actions';
import {
  HISTORICAL_CLOSURE_SCAN_START_WEEK,
  addWeeksToWeekStr,
  getActiveOperationalWeekForPlaza,
  getClosureStartWeek,
  getLaterClosedWeeksForPlaza,
  getLaterClosedWeeksGlobal,
  getPreviousOpenWeeksForPlaza,
  getPreviousOpenWeeksGlobal,
  isPlazaClosedInClosure,
  listPendingHistoricalWeeksBeforeStart,
  toWeekStr,
} from '@/lib/closure-utils';

interface CierreSemanalClientPageProps {
  initialPlazas: Plaza[];
  initialLocalidades: Localidad[];
  initialPromotoras: Promotora[];
  initialLoanPlans: LoanPlan[];
  initialConfig: AppConfig | null;
  initialClosures: WeeklyClosure[];
  oldestLoanStartDate?: string;
}

interface BatchProgressState {
  isActive: boolean;
  title: string;
  currentStepLabel: string;
  completedSteps: number;
  totalSteps: number;
  failedMessage?: string;
}

export function CierreSemanalClientPage({
  initialPlazas,
  initialLocalidades,
  initialPromotoras,
  initialLoanPlans,
  initialConfig,
  initialClosures,
  oldestLoanStartDate,
}: CierreSemanalClientPageProps) {
  const { appUser } = useAuth();
  const { toast } = useToast();

  const isAdmin = appUser?.role === 'admin' || appUser?.username?.toUpperCase() === 'CRISTOBAL';

  // Realtime ONLY for lightweight closure & config docs (never downloads loans or settlements)
  const { data: realtime } = useRealtimeData(
    {
      plazas: initialPlazas,
      localidades: initialLocalidades,
      promotoras: initialPromotoras,
      loanPlans: initialLoanPlans,
      config: initialConfig,
      weeklyClosures: initialClosures,
    },
    {
      enabledCollections: ['weeklyClosures', 'config'],
    }
  );

  const plazas = useMemo(() => realtime?.plazas || initialPlazas, [realtime?.plazas, initialPlazas]);
  const localidades = useMemo(
    () => realtime?.localidades || initialLocalidades,
    [realtime?.localidades, initialLocalidades]
  );
  const promotoras = useMemo(
    () => realtime?.promotoras || initialPromotoras,
    [realtime?.promotoras, initialPromotoras]
  );
  const weeklyClosures = useMemo(
    () => realtime?.weeklyClosures || initialClosures,
    [realtime?.weeklyClosures, initialClosures]
  );
  const appName = useMemo(() => {
    return (realtime?.config?.appName || initialConfig?.appName || '').trim().toUpperCase();
  }, [realtime?.config?.appName, initialConfig?.appName]);

  const closureStartWeek = useMemo(() => {
    return getClosureStartWeek(realtime?.config || initialConfig);
  }, [realtime?.config, initialConfig]);

  const allPlazaIds = useMemo(() => plazas.map((p) => p.id), [plazas]);

  const plazaNameById = useMemo(() => {
    const map = new Map<string, string>();
    plazas.forEach((p) => map.set(p.id, p.name));
    return map;
  }, [plazas]);

  const promotorasCountByPlaza = useMemo(() => {
    const locToPlaza = new Map<string, string>();
    localidades.forEach((l) => {
      if (l.plazaId) locToPlaza.set(l.id, l.plazaId);
    });
    const counts = new Map<string, number>();
    promotoras.forEach((p) => {
      const pId = locToPlaza.get(p.localidadId);
      if (pId) counts.set(pId, (counts.get(pId) || 0) + 1);
    });
    return counts;
  }, [localidades, promotoras]);

  // Weeks list (22 Saturdays descending starting next Saturday)
  const availableWeeks = useMemo(() => {
    const calendarSatStr = toWeekStr(getSaturdayOfWeek(getMexicoNow()));
    const list: string[] = [];
    for (let i = 1; i >= -20; i--) {
      list.push(addWeeksToWeekStr(calendarSatStr, i));
    }
    return list;
  }, []);

  const [selectedWeek, setSelectedWeek] = useState<string>(() => {
    const calendarSatStr = toWeekStr(getSaturdayOfWeek(getMexicoNow()));
    const anchor = getClosureStartWeek(initialConfig);
    const pIds = initialPlazas.map((p) => p.id);
    const pendingFromAnchor = getPreviousOpenWeeksGlobal(
      addWeeksToWeekStr(calendarSatStr, 1),
      initialClosures,
      pIds,
      anchor
    );
    const earliestPending = pendingFromAnchor.find((p) => p.weekDate <= calendarSatStr);
    return earliestPending ? earliestPending.weekDate : calendarSatStr;
  });

  // Server-computed caches keyed by `${plazaId}_${weekDate}`
  const [openPlazaDataByKey, setOpenPlazaDataByKey] = useState<Record<string, PlazaWeekSummaryData>>({});
  const [closedDetailByKey, setClosedDetailByKey] = useState<Record<string, PlazaDetailPromotoraRow[]>>({});
  const [loadingPlazaKeys, setLoadingPlazaKeys] = useState<Record<string, boolean>>({});
  const [errorPlazaKeys, setErrorPlazaKeys] = useState<Record<string, string>>({});
  const [loadingDetailKey, setLoadingDetailKey] = useState<string | null>(null);

  const inFlightOpenKeysRef = useRef<Set<string>>(new Set());
  const inFlightDetailKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef<boolean>(true);
  const openPlazaDataRef = useRef(openPlazaDataByKey);
  openPlazaDataRef.current = openPlazaDataByKey;
  const errorPlazaKeysRef = useRef(errorPlazaKeys);
  errorPlazaKeysRef.current = errorPlazaKeys;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Action states
  const [processingPlazaId, setProcessingPlazaId] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<BatchProgressState | null>(null);

  const isProcessingGlobal = Boolean(batchProgress?.isActive);

  // Dialog states
  const [confirmDialog, setConfirmDialog] = useState<{
    isOpen: boolean;
    type:
      | 'close_plaza'
      | 'reopen_plaza'
      | 'close_global'
      | 'reopen_global'
      | 'close_historical'
      | 'accumulate_plaza'
      | 'accumulate_global';
    plazaId?: string;
    plazaName?: string;
  }>({
    isOpen: false,
    type: 'close_plaza',
  });

  // Detail Modal
  const [detailPlaza, setDetailPlaza] = useState<{
    id: string;
    name: string;
  } | null>(null);

  // Current Week Closure Record
  const currentClosure = useMemo(() => {
    return weeklyClosures.find((c) => toWeekStr(c.weekDate || c.id) === selectedWeek);
  }, [weeklyClosures, selectedWeek]);

  const isGlobalClosed = useMemo(() => {
    return Boolean(currentClosure?.isGlobalClosed);
  }, [currentClosure]);

  // Sequential closure validations
  const pendingHistoricalWeeks = useMemo(() => {
    if (!oldestLoanStartDate) return [];
    const oldestWeek = toWeekStr(oldestLoanStartDate);
    const scanFromWeek =
      oldestWeek > HISTORICAL_CLOSURE_SCAN_START_WEEK
        ? oldestWeek
        : HISTORICAL_CLOSURE_SCAN_START_WEEK;
    return listPendingHistoricalWeeksBeforeStart(
      weeklyClosures,
      allPlazaIds,
      closureStartWeek,
      scanFromWeek
    ).sort((a, b) => a.weekDate.localeCompare(b.weekDate));
  }, [weeklyClosures, allPlazaIds, closureStartWeek, oldestLoanStartDate]);

  const openPrevGlobal = useMemo(() => {
    return getPreviousOpenWeeksGlobal(selectedWeek, weeklyClosures, allPlazaIds, closureStartWeek);
  }, [selectedWeek, weeklyClosures, allPlazaIds, closureStartWeek]);

  const laterClosedGlobal = useMemo(() => {
    return getLaterClosedWeeksGlobal(selectedWeek, weeklyClosures);
  }, [selectedWeek, weeklyClosures]);

  const loadOpenPlazaSummary = useCallback(async (plazaId: string, weekDate: string) => {
    const key = `${plazaId}_${weekDate}`;
    if (inFlightOpenKeysRef.current.has(key)) return;

    inFlightOpenKeysRef.current.add(key);
    setLoadingPlazaKeys((prev) => ({ ...prev, [key]: true }));
    setErrorPlazaKeys((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });

    try {
      const res = await getOpenPlazaWeekSummaryAction({ plazaId, weekDate });
      if (!mountedRef.current) return;
      if (res.success && res.data) {
        setOpenPlazaDataByKey((prev) => ({ ...prev, [key]: res.data! }));
      } else {
        setErrorPlazaKeys((prev) => ({
          ...prev,
          [key]: res.message || 'No se pudo cargar la plaza',
        }));
      }
    } catch (err: any) {
      if (!mountedRef.current) return;
      setErrorPlazaKeys((prev) => ({
        ...prev,
        [key]: err?.message || 'Error de conexión',
      }));
    } finally {
      inFlightOpenKeysRef.current.delete(key);
      if (mountedRef.current) {
        setLoadingPlazaKeys((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  }, []);

  // Automatically fetch summaries ONLY for open plazas of the selected week,
  // ordered smallest-first so lighter plazas appear in <1s without Firestore gRPC contention.
  useEffect(() => {
    const pendingPlazas = plazas
      .filter((plaza) => {
        const isClosed = isPlazaClosedInClosure(currentClosure, plaza.id);
        const hasSavedSummary = Boolean(currentClosure?.plazaClosures?.[plaza.id]);
        if (isClosed && hasSavedSummary) return false;

        const key = `${plaza.id}_${selectedWeek}`;
        return (
          !openPlazaDataRef.current[key] &&
          !inFlightOpenKeysRef.current.has(key) &&
          !errorPlazaKeysRef.current[key]
        );
      })
      .sort(
        (a, b) =>
          (promotorasCountByPlaza.get(a.id) || 0) - (promotorasCountByPlaza.get(b.id) || 0)
      );

    if (pendingPlazas.length === 0) return;

    let cancelled = false;
    void (async () => {
      for (const plaza of pendingPlazas) {
        if (cancelled || !mountedRef.current) break;
        const key = `${plaza.id}_${selectedWeek}`;
        if (openPlazaDataRef.current[key] || inFlightOpenKeysRef.current.has(key)) continue;
        await loadOpenPlazaSummary(plaza.id, selectedWeek);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    plazas,
    currentClosure,
    selectedWeek,
    promotorasCountByPlaza,
    loadOpenPlazaSummary,
  ]);

  // Lazily fetch closed plaza detail when "Detalle" modal opens
  useEffect(() => {
    if (!detailPlaza) return;
    const key = `${detailPlaza.id}_${selectedWeek}`;
    if (openPlazaDataByKey[key] || closedDetailByKey[key]) return;
    if (inFlightDetailKeysRef.current.has(key)) return;

    const isClosed = isPlazaClosedInClosure(currentClosure, detailPlaza.id);
    if (!isClosed) {
      void loadOpenPlazaSummary(detailPlaza.id, selectedWeek);
      return;
    }

    inFlightDetailKeysRef.current.add(key);
    setLoadingDetailKey(key);
    getClosedPlazaDetailAction({ plazaId: detailPlaza.id, weekDate: selectedWeek })
      .then((res) => {
        if (!mountedRef.current) return;
        if (res.success && res.detailRows) {
          setClosedDetailByKey((prev) => ({ ...prev, [key]: res.detailRows! }));
        } else {
          toast({
            title: 'Error al cargar detalle',
            description: res.message || 'No se pudo obtener el desglose de la plaza.',
            variant: 'destructive',
          });
        }
      })
      .catch((err: any) => {
        if (!mountedRef.current) return;
        toast({
          title: 'Error al cargar detalle',
          description: err?.message || 'Error inesperado.',
          variant: 'destructive',
        });
      })
      .finally(() => {
        inFlightDetailKeysRef.current.delete(key);
        if (mountedRef.current) {
          setLoadingDetailKey((prev) => (prev === key ? null : prev));
        }
      });
  }, [detailPlaza, selectedWeek, currentClosure, openPlazaDataByKey, closedDetailByKey, loadOpenPlazaSummary, toast]);

  // Compute stats per plaza for the selected week (instant for closed, progressive per plaza for open)
  const plazaStats = useMemo(() => {
    const nowRef = getMexicoNow();
    return plazas.map((plaza) => {
      const isPlazaClosed = isPlazaClosedInClosure(currentClosure, plaza.id);
      const blockingPrevWeeks = getPreviousOpenWeeksForPlaza(
        plaza.id,
        selectedWeek,
        weeklyClosures,
        closureStartWeek
      );
      const laterClosedWeeks = getLaterClosedWeeksForPlaza(plaza.id, selectedWeek, weeklyClosures);
      const activeOperationalWeek = getActiveOperationalWeekForPlaza(
        plaza.id,
        weeklyClosures,
        nowRef,
        closureStartWeek
      );

      const key = `${plaza.id}_${selectedWeek}`;
      const closureSummary = currentClosure?.plazaClosures?.[plaza.id];
      const fallbackPromCount = promotorasCountByPlaza.get(plaza.id) || 0;

      if (isPlazaClosed && closureSummary) {
        return {
          plazaId: plaza.id,
          plazaName: plaza.name,
          isClosed: true,
          isLoading: false,
          errorMessage: undefined as string | undefined,
          blockingPrevWeeks,
          laterClosedWeeks,
          activeOperationalWeek,
          closedAt: closureSummary.closedAt,
          closedBy: closureSummary.closedBy,
          totalPromotoras: closureSummary.totalPromotoras || fallbackPromCount,
          totalDebeEntregar: closureSummary.totalDebeEntregar || 0,
          totalCobrado: closureSummary.totalCobrado || 0,
          totalFalla: closureSummary.totalFalla || 0,
          totalRecuperado: closureSummary.totalRecuperado || 0,
          totalVenta: closureSummary.totalVenta || 0,
          pendingAccumulation: {
            pendingLoansCount: 0,
            pendingPaymentsCount: 0,
            pendingAssumedAmount: 0,
          },
        };
      }

      const cachedOpen = openPlazaDataByKey[key];
      const errorMessage = errorPlazaKeys[key];
      const isLoading = !cachedOpen && !errorMessage;

      return {
        plazaId: plaza.id,
        plazaName: plaza.name,
        isClosed: isPlazaClosed,
        isLoading: isLoading && !cachedOpen,
        errorMessage: !cachedOpen ? errorMessage : undefined,
        blockingPrevWeeks,
        laterClosedWeeks,
        activeOperationalWeek,
        closedAt: closureSummary?.closedAt,
        closedBy: closureSummary?.closedBy,
        totalPromotoras: cachedOpen?.totalPromotoras ?? fallbackPromCount,
        totalDebeEntregar: cachedOpen?.totalDebeEntregar ?? 0,
        totalCobrado: cachedOpen?.totalCobrado ?? 0,
        totalFalla: cachedOpen?.totalFalla ?? 0,
        totalRecuperado: cachedOpen?.totalRecuperado ?? 0,
        totalVenta: cachedOpen?.totalVenta ?? 0,
        pendingAccumulation: cachedOpen?.pendingAccumulation ?? {
          pendingLoansCount: 0,
          pendingPaymentsCount: 0,
          pendingAssumedAmount: 0,
        },
      };
    });
  }, [
    plazas,
    currentClosure,
    weeklyClosures,
    closureStartWeek,
    selectedWeek,
    promotorasCountByPlaza,
    openPlazaDataByKey,
    loadingPlazaKeys,
    errorPlazaKeys,
  ]);

  // Overall Global Stats for the week
  const companyStats = useMemo(() => {
    let closedCount = 0;
    let totalDebe = 0;
    let totalCobrado = 0;
    let totalFalla = 0;
    let totalRecuperado = 0;
    let totalVenta = 0;
    let totalPromotoras = 0;
    let isAnyLoading = false;
    let hasAnyLoadError = false;
    let pendingAccumulationLoansTotal = 0;
    let pendingAccumulationPaymentsTotal = 0;
    let pendingAccumulationAmountTotal = 0;
    const plazasPendingAccumulation: Array<(typeof plazaStats)[number]> = [];

    plazaStats.forEach((p) => {
      if (p.isClosed) closedCount++;
      if (p.isLoading) isAnyLoading = true;
      if (!p.isClosed && p.errorMessage) hasAnyLoadError = true;
      totalDebe += p.totalDebeEntregar;
      totalCobrado += p.totalCobrado;
      totalFalla += p.totalFalla;
      totalRecuperado += p.totalRecuperado;
      totalVenta += p.totalVenta;
      totalPromotoras += p.totalPromotoras;

      if (
        !p.isClosed &&
        !p.isLoading &&
        !p.errorMessage &&
        p.blockingPrevWeeks.length === 0 &&
        p.pendingAccumulation.pendingLoansCount > 0
      ) {
        plazasPendingAccumulation.push(p);
        pendingAccumulationLoansTotal += p.pendingAccumulation.pendingLoansCount;
        pendingAccumulationPaymentsTotal += p.pendingAccumulation.pendingPaymentsCount;
        pendingAccumulationAmountTotal += p.pendingAccumulation.pendingAssumedAmount;
      }
    });

    return {
      totalPlazas: plazaStats.length,
      closedPlazasCount: closedCount,
      allPlazasClosed: plazaStats.length > 0 && closedCount === plazaStats.length,
      totalDebe,
      totalCobrado,
      totalFalla,
      totalRecuperado,
      totalVenta,
      totalPromotoras,
      isAnyLoading,
      hasAnyLoadError,
      plazasPendingAccumulation,
      pendingAccumulationLoansTotal,
      pendingAccumulationPaymentsTotal,
      pendingAccumulationAmountTotal,
    };
  }, [plazaStats]);

  // Detail Modal Promotoras List
  const detailModalState = useMemo(() => {
    if (!detailPlaza) {
      return { rows: [] as PlazaDetailPromotoraRow[], isLoading: false };
    }
    const key = `${detailPlaza.id}_${selectedWeek}`;
    const openRows = openPlazaDataByKey[key]?.detailRows;
    if (openRows) {
      return { rows: openRows, isLoading: false };
    }
    const closedRows = closedDetailByKey[key];
    if (closedRows) {
      return { rows: closedRows, isLoading: false };
    }
    return {
      rows: [] as PlazaDetailPromotoraRow[],
      isLoading: loadingDetailKey === key || Boolean(loadingPlazaKeys[key]),
    };
  }, [detailPlaza, selectedWeek, openPlazaDataByKey, closedDetailByKey, loadingDetailKey, loadingPlazaKeys]);

  const detailPromotoraRows = detailModalState.rows;

  const detailTotals = useMemo(() => {
    let debe = 0;
    let total = 0;
    let falla = 0;
    let recuperado = 0;
    let venta = 0;
    let comicion = 0;
    let supervision = 0;
    let deuda = 0;

    detailPromotoraRows.forEach((r) => {
      debe += r.debeEntregar || 0;
      total += r.total || 0;
      falla += r.falla || 0;
      recuperado += r.recuperado || 0;
      venta += r.venta || 0;
      comicion += r.comicion || 0;
      supervision += r.supervision || 0;
      deuda += r.deuda || 0;
    });

    return { debe, total, falla, recuperado, venta, comicion, supervision, deuda };
  }, [detailPromotoraRows]);

  const clearClosedDetailForKey = useCallback((key: string) => {
    setClosedDetailByKey((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const clearPlazaCachesForKey = useCallback((key: string) => {
    setOpenPlazaDataByKey((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    clearClosedDetailForKey(key);
    setErrorPlazaKeys((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, [clearClosedDetailForKey]);

  // Helper to accumulate a single plaza in bounded server chunks with progress feedback
  const runPlazaAccumulationLoop = useCallback(
    async ({
      plazaId,
      plazaName,
      weekDate,
      userId,
      title,
      plazaPrefix,
    }: {
      plazaId: string;
      plazaName: string;
      weekDate: string;
      userId?: string;
      title: string;
      plazaPrefix?: string;
    }) => {
      let processedLoans = 0;
      let initialTotalLoans = 0;
      let totalPayments = 0;
      let totalAmount = 0;
      let iterations = 0;
      const MAX_ITERATIONS = 40;

      while (iterations < MAX_ITERATIONS) {
        iterations++;
        const res = await accumulatePlazaPaymentsUntilWeekAction({
          plazaId,
          weekDate,
          userId,
        });
        if (!res.success) {
          return {
            success: false as const,
            message: res.message,
            processedLoans,
            initialTotalLoans,
            totalPayments,
            totalAmount,
          };
        }

        if (initialTotalLoans === 0 && res.totalPendingLoansBefore > 0) {
          initialTotalLoans = res.totalPendingLoansBefore;
        }
        processedLoans += res.loansProcessed;
        totalPayments += res.paymentsAccumulated;
        totalAmount += res.totalAccumulated;

        const safeTotal = Math.max(initialTotalLoans, processedLoans, 1);
        setBatchProgress({
          isActive: true,
          title,
          currentStepLabel: `${plazaPrefix ? `${plazaPrefix} · ` : ''}${plazaName}: ${Math.min(processedLoans, safeTotal)} de ${safeTotal} préstamos procesados...`,
          completedSteps: Math.min(processedLoans, safeTotal),
          totalSteps: safeTotal,
        });

        if (!res.hasMore || res.loansProcessed === 0) break;
      }

      // Refresh summary & pending count immediately so "Cerrar" unlocks in UI
      const refreshed = await getOpenPlazaWeekSummaryAction({ plazaId, weekDate });
      if (refreshed.success && refreshed.data && mountedRef.current) {
        const key = `${plazaId}_${weekDate}`;
        setOpenPlazaDataByKey((prev) => ({ ...prev, [key]: refreshed.data! }));
      }

      return {
        success: true as const,
        processedLoans,
        initialTotalLoans,
        totalPayments,
        totalAmount,
      };
    },
    []
  );

  // Handlers
  const handleConfirmAction = async () => {
    const username = appUser?.username || 'Usuario';
    const userId = appUser?.id;
    const { type, plazaId, plazaName } = confirmDialog;
    setConfirmDialog({ isOpen: false, type: 'close_plaza' });

    try {
      if (type === 'accumulate_plaza' && plazaId) {
        setProcessingPlazaId(plazaId);
        const labelName = plazaName || plazaNameById.get(plazaId) || 'Plaza';
        setBatchProgress({
          isActive: true,
          title: `Acumulando pagos de ${labelName} hasta ${formatDateLabel(selectedWeek)}`,
          currentStepLabel: `Iniciando acumulación de ${labelName}...`,
          completedSteps: 0,
          totalSteps: 1,
        });

        const accRes = await runPlazaAccumulationLoop({
          plazaId,
          plazaName: labelName,
          weekDate: selectedWeek,
          userId,
          title: `Acumulando pagos de ${labelName} hasta ${formatDateLabel(selectedWeek)}`,
        });

        if (!accRes.success) {
          setBatchProgress({
            isActive: false,
            title: `Acumulación detenida en ${labelName}`,
            currentStepLabel: `Avance guardado: ${accRes.processedLoans} préstamos`,
            completedSteps: accRes.processedLoans,
            totalSteps: Math.max(accRes.initialTotalLoans, 1),
            failedMessage: accRes.message,
          });
          toast({ title: 'Error al acumular', description: accRes.message, variant: 'destructive' });
          return;
        }

        setBatchProgress(null);
        toast({
          title: 'Pagos Acumulados',
          description: `${labelName}: se acumularon ${accRes.totalPayments} abono(s) por ${formatMoney(accRes.totalAmount)} hasta el ${formatDateLabel(selectedWeek)}. Ya puedes cerrar la plaza.`,
        });
      } else if (type === 'accumulate_global') {
        const targetPlazas = companyStats.plazasPendingAccumulation;
        if (targetPlazas.length === 0) return;

        let grandTotalPayments = 0;
        let grandTotalAmount = 0;

        for (let i = 0; i < targetPlazas.length; i++) {
          const p = targetPlazas[i];
          const plazaPrefix = `Plaza ${i + 1} de ${targetPlazas.length}`;
          setBatchProgress({
            isActive: true,
            title: `Acumulando plazas pendientes hasta ${formatDateLabel(selectedWeek)}`,
            currentStepLabel: `${plazaPrefix} · Iniciando ${p.plazaName}...`,
            completedSteps: 0,
            totalSteps: Math.max(p.pendingAccumulation.pendingLoansCount, 1),
          });

          const accRes = await runPlazaAccumulationLoop({
            plazaId: p.plazaId,
            plazaName: p.plazaName,
            weekDate: selectedWeek,
            userId,
            title: `Acumulando plazas pendientes hasta ${formatDateLabel(selectedWeek)}`,
            plazaPrefix,
          });

          if (!accRes.success) {
            setBatchProgress({
              isActive: false,
              title: `Acumulación detenida en ${p.plazaName}`,
              currentStepLabel: `${plazaPrefix} · Avance parcial guardado`,
              completedSteps: accRes.processedLoans,
              totalSteps: Math.max(accRes.initialTotalLoans, 1),
              failedMessage: `${accRes.message} Vuelve a ejecutar para continuar con los préstamos restantes.`,
            });
            toast({ title: 'Error al acumular', description: accRes.message, variant: 'destructive' });
            return;
          }

          grandTotalPayments += accRes.totalPayments;
          grandTotalAmount += accRes.totalAmount;
        }

        setBatchProgress(null);
        toast({
          title: 'Plazas Acumuladas al Día',
          description: `Se formalizaron ${grandTotalPayments} abono(s) por ${formatMoney(grandTotalAmount)} en ${targetPlazas.length} plaza(s). Ya puedes cerrar la semana.`,
        });
      } else if (type === 'close_plaza' && plazaId) {
        setProcessingPlazaId(plazaId);
        const res = await executePlazaClosureAction({
          plazaId,
          weekDate: selectedWeek,
          username,
        });
        if (res.success) {
          clearClosedDetailForKey(`${plazaId}_${selectedWeek}`);
          toast({ title: 'Plaza Cerrada', description: res.message });
        } else {
          toast({ title: 'Error', description: res.message, variant: 'destructive' });
        }
      } else if (type === 'reopen_plaza' && plazaId) {
        setProcessingPlazaId(plazaId);
        const res = await reopenPlazaClosureAction({
          plazaId,
          weekDate: selectedWeek,
          username,
        });
        if (res.success) {
          clearPlazaCachesForKey(`${plazaId}_${selectedWeek}`);
          toast({ title: 'Plaza Reabierta', description: res.message });
        } else {
          toast({ title: 'Error', description: res.message, variant: 'destructive' });
        }
      } else if (type === 'close_global') {
        const targetPlazas = plazaStats.filter((p) => !p.isClosed);
        if (targetPlazas.length === 0) return;

        for (let i = 0; i < targetPlazas.length; i++) {
          const p = targetPlazas[i];
          setBatchProgress({
            isActive: true,
            title: `Cerrando semana ${formatDateLabel(selectedWeek)}`,
            currentStepLabel: `Procesando plaza ${p.plazaName} (${i + 1} de ${targetPlazas.length})...`,
            completedSteps: i,
            totalSteps: targetPlazas.length,
          });
          const res = await executePlazaClosureAction({
            plazaId: p.plazaId,
            weekDate: selectedWeek,
            username,
          });
          if (!res.success) {
            setBatchProgress({
              isActive: false,
              title: `Cierre interrumpido en ${p.plazaName}`,
              currentStepLabel: `Completadas ${i} de ${targetPlazas.length} plazas`,
              completedSteps: i,
              totalSteps: targetPlazas.length,
              failedMessage: `${res.message} Las plazas anteriores ya quedaron cerradas; vuelve a intentar para continuar con las restantes.`,
            });
            toast({ title: 'Error en cierre global', description: res.message, variant: 'destructive' });
            return;
          }
          clearClosedDetailForKey(`${p.plazaId}_${selectedWeek}`);
        }

        setBatchProgress(null);
        toast({
          title: 'Cierre Global Exitoso',
          description: `Semana ${formatDateLabel(selectedWeek)} cerrada en ${targetPlazas.length} plaza(s).`,
        });
      } else if (type === 'reopen_global') {
        const targetPlazas = plazaStats.filter((p) => p.isClosed);
        if (targetPlazas.length === 0) return;

        for (let i = 0; i < targetPlazas.length; i++) {
          const p = targetPlazas[i];
          setBatchProgress({
            isActive: true,
            title: `Reabriendo semana ${formatDateLabel(selectedWeek)}`,
            currentStepLabel: `Procesando plaza ${p.plazaName} (${i + 1} de ${targetPlazas.length})...`,
            completedSteps: i,
            totalSteps: targetPlazas.length,
          });
          const res = await reopenPlazaClosureAction({
            plazaId: p.plazaId,
            weekDate: selectedWeek,
            username,
          });
          if (!res.success) {
            setBatchProgress({
              isActive: false,
              title: `Reapertura interrumpida en ${p.plazaName}`,
              currentStepLabel: `Completadas ${i} de ${targetPlazas.length} plazas`,
              completedSteps: i,
              totalSteps: targetPlazas.length,
              failedMessage: `${res.message} Puedes reintentar para continuar con las plazas restantes.`,
            });
            toast({ title: 'Error al reabrir', description: res.message, variant: 'destructive' });
            return;
          }
          clearPlazaCachesForKey(`${p.plazaId}_${selectedWeek}`);
        }

        setBatchProgress(null);
        toast({
          title: 'Semana Reabierta',
          description: `La semana ${formatDateLabel(selectedWeek)} fue reabierta y sincronizada en ${targetPlazas.length} plaza(s).`,
        });
      } else if (type === 'close_historical') {
        const tasks: Array<{ weekDate: string; plazaId: string; plazaName: string }> = [];
        for (const hw of pendingHistoricalWeeks) {
          for (const pId of hw.openPlazaIds) {
            tasks.push({
              weekDate: hw.weekDate,
              plazaId: pId,
              plazaName: plazaNameById.get(pId) || pId,
            });
          }
        }
        if (tasks.length === 0) return;

        for (let i = 0; i < tasks.length; i++) {
          const t = tasks[i];
          setBatchProgress({
            isActive: true,
            title: 'Cerrando semanas históricas anteriores',
            currentStepLabel: `Semana ${formatDateLabel(t.weekDate)} · ${t.plazaName} (${i + 1} de ${tasks.length})...`,
            completedSteps: i,
            totalSteps: tasks.length,
          });
          const res = await closeHistoricalPlazaWeekAction({
            plazaId: t.plazaId,
            weekDate: t.weekDate,
            username,
          });
          if (!res.success) {
            setBatchProgress({
              isActive: false,
              title: `Regularización detenida en ${formatDateLabel(t.weekDate)} · ${t.plazaName}`,
              currentStepLabel: `Avance guardado: ${i} de ${tasks.length} pasos`,
              completedSteps: i,
              totalSteps: tasks.length,
              failedMessage: `${res.message} El progreso anterior quedó guardado; puedes volver a ejecutar para continuar solo con lo pendiente.`,
            });
            toast({ title: 'Error en regularización', description: res.message, variant: 'destructive' });
            return;
          }
          clearClosedDetailForKey(`${t.plazaId}_${t.weekDate}`);
        }

        setBatchProgress(null);
        toast({
          title: 'Semanas Históricas Cerradas',
          description: `Se regularizaron ${pendingHistoricalWeeks.length} semana(s) histórica(s) (${tasks.length} cierres por plaza).`,
        });
      }
    } catch (err: any) {
      setBatchProgress(null);
      toast({ title: 'Error inesperado', description: err.message, variant: 'destructive' });
    } finally {
      setProcessingPlazaId(null);
    }
  };

  const handleRecalculateWeek = async () => {
    const username = appUser?.username || 'Usuario';
    if (plazas.length === 0) return;

    try {
      for (let i = 0; i < plazas.length; i++) {
        const plaza = plazas[i];
        setBatchProgress({
          isActive: true,
          title: `Sincronizando préstamos (${formatDateLabel(selectedWeek)})`,
          currentStepLabel: `Sincronizando ${plaza.name} (${i + 1} de ${plazas.length})...`,
          completedSteps: i,
          totalSteps: plazas.length,
        });
        const res = await recalculatePlazaWeekAction({
          plazaId: plaza.id,
          weekDate: selectedWeek,
          username,
        });
        if (!res.success) {
          setBatchProgress({
            isActive: false,
            title: `Sincronización detenida en ${plaza.name}`,
            currentStepLabel: `Completadas ${i} de ${plazas.length} plazas`,
            completedSteps: i,
            totalSteps: plazas.length,
            failedMessage: res.message,
          });
          toast({ title: 'Error al sincronizar', description: res.message, variant: 'destructive' });
          return;
        }
        if (res.data) {
          const key = `${plaza.id}_${selectedWeek}`;
          setOpenPlazaDataByKey((prev) => ({ ...prev, [key]: res.data! }));
          setClosedDetailByKey((prev) => ({ ...prev, [key]: res.data!.detailRows }));
        }
      }
      setBatchProgress(null);
      toast({
        title: 'Semana Sincronizada',
        description: `Las ${plazas.length} plazas quedaron sincronizadas con los préstamos actuales.`,
      });
    } catch (err: any) {
      setBatchProgress(null);
      toast({ title: 'Error inesperado', description: err.message, variant: 'destructive' });
    }
  };

  const formatMoney = (val: number) => {
    return (val || 0).toLocaleString('es-MX', {
      style: 'currency',
      currency: 'MXN',
      minimumFractionDigits: 2,
    });
  };

  const formatDateLabel = (isoDate: string) => {
    const parts = isoDate.split('-');
    if (parts.length === 3) {
      const year = parts[0];
      const month = parts[1];
      const day = parts[2];
      return `${day}/${month}/${year}`;
    }
    return isoDate;
  };

  const progressPercentage =
    batchProgress && batchProgress.totalSteps > 0
      ? Math.round((batchProgress.completedSteps / batchProgress.totalSteps) * 100)
      : 0;

  return (
    <div className="space-y-6 pb-12">
      {/* Header & Week Selector */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b pb-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-neutral-900">
            Cierre Semanal
          </h1>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 bg-neutral-100 px-3 py-1.5 rounded-md border text-sm font-medium">
            <Calendar className="h-4 w-4 text-neutral-600" />
            <span className="text-neutral-700">Semana:</span>
            <Select value={selectedWeek} onValueChange={setSelectedWeek} disabled={isProcessingGlobal}>
              <SelectTrigger className="h-8 min-w-[220px] sm:min-w-[240px] bg-white font-medium">
                <SelectValue placeholder="Selecciona semana" />
              </SelectTrigger>
              <SelectContent>
                {availableWeeks.map((weekStr) => (
                  <SelectItem key={weekStr} value={weekStr}>
                    Sábado {formatDateLabel(weekStr)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Global Status Banner Card */}
      <Card className="border shadow-sm">
        <CardContent className="p-6">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
                  {appName ? `ESTADO GLOBAL DE ${appName}` : 'ESTADO GLOBAL'}
                </span>
                {isGlobalClosed || companyStats.allPlazasClosed ? (
                  <Badge className="bg-emerald-700 text-white hover:bg-emerald-700 gap-1 font-semibold px-2.5 py-0.5">
                    <Lock className="h-3.5 w-3.5" />
                    SEMANA CERRADA GLOBALMENTE
                  </Badge>
                ) : companyStats.closedPlazasCount > 0 ? (
                  <Badge className="bg-amber-600 text-white hover:bg-amber-600 gap-1 font-semibold px-2.5 py-0.5">
                    <AlertCircle className="h-3.5 w-3.5" />
                    PARCIALMENTE CERRADA ({companyStats.closedPlazasCount} de {companyStats.totalPlazas})
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    className="text-neutral-700 border-neutral-300 gap-1 font-semibold px-2.5 py-0.5"
                  >
                    <Unlock className="h-3.5 w-3.5 text-neutral-500" />
                    SEMANA ABIERTA (EN CURSO)
                  </Badge>
                )}
              </div>

              {(isGlobalClosed || companyStats.allPlazasClosed) && (
                <p className="text-sm text-neutral-600 max-w-2xl">
                  Esta semana está completamente cerrada y congelada en la base de datos. Ninguna sección recalculará sus valores.
                </p>
              )}

              {currentClosure?.globalClosedAt && (
                <p className="text-xs text-neutral-400">
                  Cerrado globalmente el {new Date(currentClosure.globalClosedAt).toLocaleString('es-MX')} por{' '}
                  {currentClosure.globalClosedBy || 'Administrador'}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {isAdmin && (
                <>
                  <Button
                    variant="outline"
                    className="border-blue-300 text-blue-700 hover:bg-blue-50 font-medium h-10 px-4 gap-2"
                    disabled={isProcessingGlobal || Boolean(processingPlazaId)}
                    onClick={handleRecalculateWeek}
                  >
                    {isProcessingGlobal && batchProgress?.title.startsWith('Sincronizando') ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4 text-blue-600" />
                    )}
                    Sincronizar Préstamos
                  </Button>

                  {isGlobalClosed || companyStats.allPlazasClosed ? (
                    <Button
                      variant="outline"
                      className="border-neutral-300 text-neutral-700 hover:bg-neutral-100 font-medium h-10 px-4 gap-2"
                      disabled={isProcessingGlobal || Boolean(processingPlazaId) || laterClosedGlobal.length > 0}
                      title={
                        laterClosedGlobal.length > 0
                          ? `Reabre primero la semana ${formatDateLabel(laterClosedGlobal[laterClosedGlobal.length - 1])}`
                          : 'Reabrir toda la semana'
                      }
                      onClick={() =>
                        setConfirmDialog({
                          isOpen: true,
                          type: 'reopen_global',
                        })
                      }
                    >
                      {isProcessingGlobal && batchProgress?.title.startsWith('Reabriendo') ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <RotateCcw className="h-4 w-4 text-neutral-600" />
                      )}
                      Reabrir Toda la Semana
                    </Button>
                  ) : (
                    <Button
                      className="bg-[#1e3a8a] hover:bg-[#172554] text-white font-medium h-10 px-5 gap-2 shadow-sm"
                      disabled={
                        isProcessingGlobal ||
                        Boolean(processingPlazaId) ||
                        companyStats.isAnyLoading ||
                        companyStats.hasAnyLoadError ||
                        openPrevGlobal.length > 0 ||
                        companyStats.plazasPendingAccumulation.length > 0
                      }
                      title={
                        companyStats.isAnyLoading
                          ? 'Calculando estado de las plazas...'
                          : companyStats.hasAnyLoadError
                            ? 'Reintenta las plazas con error antes de cerrar'
                            : openPrevGlobal.length > 0
                              ? `Debes cerrar primero la semana ${formatDateLabel(openPrevGlobal[0].weekDate)}`
                              : companyStats.plazasPendingAccumulation.length > 0
                                ? `Acumula primero los pagos pendientes hasta el ${formatDateLabel(selectedWeek)} en ${companyStats.plazasPendingAccumulation.map((p) => p.plazaName).join(', ')}`
                                : 'Cerrar toda la semana'
                      }
                      onClick={() =>
                        setConfirmDialog({
                          isOpen: true,
                          type: 'close_global',
                        })
                      }
                    >
                      {isProcessingGlobal && batchProgress?.title.startsWith('Cerrando semana') ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Lock className="h-4 w-4" />
                      )}
                      Cerrar Toda la Semana
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>

          {batchProgress && (
            <div
              className={`mt-4 p-4 rounded-lg border text-xs space-y-2 ${
                batchProgress.failedMessage
                  ? 'border-red-300 bg-red-50 text-red-950'
                  : 'border-blue-200 bg-blue-50/70 text-blue-950'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold">
                  {batchProgress.isActive && <Loader2 className="h-4 w-4 animate-spin text-blue-700 shrink-0" />}
                  <span>{batchProgress.title}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-mono font-bold">
                    {progressPercentage}% ({batchProgress.completedSteps}/{batchProgress.totalSteps})
                  </span>
                  {!batchProgress.isActive && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={() => setBatchProgress(null)}
                    >
                      Cerrar
                    </Button>
                  )}
                </div>
              </div>
              <Progress value={progressPercentage} className="h-2" />
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 text-[11px] opacity-90">
                <span>{batchProgress.currentStepLabel}</span>
                {batchProgress.failedMessage && (
                  <span className="font-semibold text-red-800">{batchProgress.failedMessage}</span>
                )}
              </div>
            </div>
          )}

          {!isGlobalClosed && !companyStats.allPlazasClosed && openPrevGlobal.length > 0 && (
            <div className="mt-4 p-3 rounded-lg border border-amber-300 bg-amber-50/90 text-amber-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs">
              <div className="flex items-start sm:items-center gap-2">
                <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
                <span>
                  Esta semana aún no se puede cerrar: la semana anterior{' '}
                  <strong>{formatDateLabel(openPrevGlobal[0].weekDate)}</strong> sigue abierta en{' '}
                  {openPrevGlobal[0].openPlazaIds.length} plaza(s). Cierra en orden para habilitar las semanas siguientes.
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs border-amber-400 bg-white text-amber-900 hover:bg-amber-100 shrink-0"
                onClick={() => setSelectedWeek(openPrevGlobal[0].weekDate)}
              >
                Ir a {formatDateLabel(openPrevGlobal[0].weekDate)}
              </Button>
            </div>
          )}

          {!isGlobalClosed &&
            !companyStats.allPlazasClosed &&
            companyStats.plazasPendingAccumulation.length > 0 && (
              <div className="mt-4 p-3 rounded-lg border border-emerald-300 bg-emerald-50/80 text-emerald-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
                <div className="flex items-start sm:items-center gap-2">
                  <Coins className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5 sm:mt-0" />
                  <span>
                    Faltan pagos por acumular hasta el <strong>{formatDateLabel(selectedWeek)}</strong> en{' '}
                    <strong>
                      {companyStats.plazasPendingAccumulation.map((p) => p.plazaName).join(', ')}
                    </strong>{' '}
                    ({companyStats.pendingAccumulationLoansTotal} préstamo(s),{' '}
                    {companyStats.pendingAccumulationPaymentsTotal} abono(s) ·{' '}
                    <strong>{formatMoney(companyStats.pendingAccumulationAmountTotal)}</strong>). Acumula las plazas para habilitar el cierre.
                  </span>
                </div>
                {isAdmin && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={isProcessingGlobal || Boolean(processingPlazaId)}
                    className="h-8 text-xs bg-emerald-700 hover:bg-emerald-800 text-white font-semibold shrink-0 gap-1.5"
                    onClick={() => setConfirmDialog({ isOpen: true, type: 'accumulate_global' })}
                  >
                    <Coins className="h-3.5 w-3.5" />
                    Acumular {companyStats.plazasPendingAccumulation.length} plaza(s)
                  </Button>
                )}
              </div>
            )}

          {isAdmin && pendingHistoricalWeeks.length > 0 && (
            <div className="mt-4 p-3 rounded-lg border border-slate-200 bg-slate-50 text-slate-700 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs">
              <div>
                Control secuencial activo desde <strong>{formatDateLabel(closureStartWeek)}</strong>. Existen{' '}
                <strong>{pendingHistoricalWeeks.length}</strong> semana(s) histórica(s) anteriores sin cerrar (
                {pendingHistoricalWeeks.map((h) => formatDateLabel(h.weekDate)).join(', ')}).
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isProcessingGlobal || Boolean(processingPlazaId)}
                className="h-7 text-xs border-slate-300 bg-white hover:bg-slate-100 shrink-0"
                onClick={() => setConfirmDialog({ isOpen: true, type: 'close_historical' })}
              >
                Cerrar {pendingHistoricalWeeks.length} semanas anteriores
              </Button>
            </div>
          )}

          {/* KPI Summary Cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 mt-6 pt-6 border-t">
            <div className="p-3 rounded-lg border bg-neutral-50/70">
              <span className="text-xs text-neutral-500 font-medium block">Plazas Cerradas</span>
              <span className="text-lg font-bold text-neutral-900 mt-0.5 block">
                {companyStats.closedPlazasCount} / {companyStats.totalPlazas}
              </span>
              <span className="text-[11px] text-neutral-500">{companyStats.totalPromotoras} Grupos en total</span>
            </div>

            <div className="p-3 rounded-lg border bg-neutral-50/70">
              <span className="text-xs text-neutral-500 font-medium block">Debe Entregar</span>
              <span className="text-lg font-bold text-neutral-900 mt-0.5 block font-mono">
                {formatMoney(companyStats.totalDebe)}
              </span>
              <span className="text-[11px] text-neutral-500 flex items-center gap-1">
                {companyStats.isAnyLoading ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" /> Calculando abiertas...
                  </>
                ) : (
                  'Cobranza esperada'
                )}
              </span>
            </div>

            <div className="p-3 rounded-lg border bg-neutral-50/70">
              <span className="text-xs text-neutral-500 font-medium block">Total Cobrado</span>
              <span className="text-lg font-bold text-neutral-900 mt-0.5 block font-mono">
                {formatMoney(companyStats.totalCobrado)}
              </span>
              <span className="text-[11px] text-neutral-500">Efectivo + Recuperado</span>
            </div>

            <div className="p-3 rounded-lg border bg-neutral-50/70">
              <span className="text-xs text-neutral-500 font-medium block">Falla Total</span>
              <span className="text-lg font-bold text-neutral-900 mt-0.5 block font-mono">
                {formatMoney(companyStats.totalFalla)}
              </span>
              <span className="text-[11px] text-neutral-500">Cartera no ingresada</span>
            </div>

            <div className="p-3 rounded-lg border bg-neutral-50/70">
              <span className="text-xs text-neutral-500 font-medium block">Recuperado</span>
              <span className="text-lg font-bold text-neutral-900 mt-0.5 block font-mono">
                {formatMoney(companyStats.totalRecuperado)}
              </span>
              <span className="text-[11px] text-neutral-500">Abonos a fallas previas</span>
            </div>

            <div className="p-3 rounded-lg border bg-neutral-50/70">
              <span className="text-xs text-neutral-500 font-medium block">Ventas Nuevas</span>
              <span className="text-lg font-bold text-neutral-900 mt-0.5 block font-mono">
                {formatMoney(companyStats.totalVenta)}
              </span>
              <span className="text-[11px] text-neutral-500">Colocación semanal</span>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Plazas Management Section */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-neutral-900">
              Control de Cierre por Plaza
            </h2>
          </div>
        </div>

        <div className="border rounded-lg bg-white overflow-hidden shadow-sm">
          <Table>
            <TableHeader className="bg-neutral-50/80">
              <TableRow>
                <TableHead className="w-[180px] font-semibold text-neutral-700">Plaza</TableHead>
                <TableHead className="w-[130px] font-semibold text-neutral-700">Estado</TableHead>
                <TableHead className="text-center font-semibold text-neutral-700">Grupos</TableHead>
                <TableHead className="text-right font-semibold text-neutral-700">Debe Entregar</TableHead>
                <TableHead className="text-right font-semibold text-neutral-700">Total Cobrado</TableHead>
                <TableHead className="text-right font-semibold text-neutral-700">Falla</TableHead>
                <TableHead className="text-right font-semibold text-neutral-700">Recuperado</TableHead>
                <TableHead className="text-right font-semibold text-neutral-700">Ventas</TableHead>
                <TableHead className="text-right font-semibold text-neutral-700">Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {plazaStats.map((plaza) => {
                const isBusy = processingPlazaId === plaza.plazaId || isProcessingGlobal;

                return (
                  <TableRow key={plaza.plazaId} className="hover:bg-neutral-50/50">
                    <TableCell className="font-semibold text-neutral-900">
                      <div className="flex flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <Building2 className="h-4 w-4 text-neutral-500" />
                          <span>{plaza.plazaName}</span>
                        </div>
                        <span className="text-[11px] font-medium text-neutral-500 pl-6">
                          Opera en semana:{' '}
                          <strong className="text-neutral-700">
                            {formatDateLabel(plaza.activeOperationalWeek)}
                          </strong>
                        </span>
                      </div>
                    </TableCell>

                    <TableCell>
                      {plaza.isClosed ? (
                        <div className="space-y-0.5">
                          <Badge className="bg-emerald-700 text-white hover:bg-emerald-700 gap-1 text-[11px] font-semibold px-2 py-0.5">
                            <Lock className="h-3 w-3" />
                            CERRADA
                          </Badge>
                          {plaza.closedAt && (
                            <span
                              className="text-[10px] text-neutral-400 block truncate max-w-[130px]"
                              title={new Date(plaza.closedAt).toLocaleString('es-MX')}
                            >
                              {new Date(plaza.closedAt).toLocaleDateString('es-MX')}
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-1">
                          <Badge
                            variant="outline"
                            className="text-neutral-600 border-neutral-300 gap-1 text-[11px] font-semibold px-2 py-0.5"
                          >
                            <Unlock className="h-3 w-3 text-neutral-400" />
                            ABIERTA
                          </Badge>
                          {plaza.blockingPrevWeeks.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => setSelectedWeek(plaza.blockingPrevWeeks[0])}
                              className="block text-[10px] text-amber-700 hover:underline font-medium text-left"
                            >
                              Pendiente: {formatDateLabel(plaza.blockingPrevWeeks[0])}
                            </button>
                          ) : !plaza.isLoading && !plaza.errorMessage ? (
                            plaza.pendingAccumulation.pendingLoansCount > 0 ? (
                              <span className="block text-[10px] text-amber-700 font-semibold leading-tight">
                                Por acumular: {plaza.pendingAccumulation.pendingLoansCount} prést. ({plaza.pendingAccumulation.pendingPaymentsCount} ab.)
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 font-medium">
                                <CheckCircle2 className="h-3 w-3 shrink-0" />
                                Pagos al día
                              </span>
                            )
                          ) : null}
                        </div>
                      )}
                    </TableCell>

                    <TableCell className="text-center font-medium text-neutral-700">
                      {plaza.totalPromotoras}
                    </TableCell>

                    {plaza.isLoading ? (
                      <TableCell colSpan={5} className="text-center text-xs text-neutral-500">
                        <span className="inline-flex items-center gap-1.5">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" />
                          Calculando totales de {plaza.plazaName}...
                        </span>
                      </TableCell>
                    ) : plaza.errorMessage ? (
                      <TableCell colSpan={5} className="text-center text-xs text-amber-700">
                        <span className="inline-flex items-center gap-2">
                          <span>Error al cargar</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => loadOpenPlazaSummary(plaza.plazaId, selectedWeek)}
                          >
                            Reintentar
                          </Button>
                        </span>
                      </TableCell>
                    ) : (
                      <>
                        <TableCell className="text-right font-mono font-medium text-neutral-900">
                          {formatMoney(plaza.totalDebeEntregar)}
                        </TableCell>

                        <TableCell className="text-right font-mono font-semibold text-neutral-900">
                          {formatMoney(plaza.totalCobrado)}
                        </TableCell>

                        <TableCell className="text-right font-mono text-neutral-700">
                          {formatMoney(plaza.totalFalla)}
                        </TableCell>

                        <TableCell className="text-right font-mono text-neutral-700">
                          {formatMoney(plaza.totalRecuperado)}
                        </TableCell>

                        <TableCell className="text-right font-mono text-neutral-700">
                          {formatMoney(plaza.totalVenta)}
                        </TableCell>
                      </>
                    )}

                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2 text-neutral-600 hover:text-neutral-900"
                          onClick={() => setDetailPlaza({ id: plaza.plazaId, name: plaza.plazaName })}
                        >
                          <Eye className="h-3.5 w-3.5 mr-1" />
                          Detalle
                        </Button>

                        {isAdmin && (
                          <>
                            {plaza.isClosed ? (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-8 px-3 border-neutral-300 text-neutral-700 hover:bg-neutral-100 font-medium"
                                disabled={isBusy || plaza.laterClosedWeeks.length > 0}
                                title={
                                  plaza.laterClosedWeeks.length > 0
                                    ? `Reabre primero la semana ${formatDateLabel(
                                        plaza.laterClosedWeeks[plaza.laterClosedWeeks.length - 1]
                                      )}`
                                    : 'Reabrir plaza'
                                }
                                onClick={() =>
                                  setConfirmDialog({
                                    isOpen: true,
                                    type: 'reopen_plaza',
                                    plazaId: plaza.plazaId,
                                    plazaName: plaza.plazaName,
                                  })
                                }
                              >
                                {processingPlazaId === plaza.plazaId ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                                ) : (
                                  <RotateCcw className="h-3.5 w-3.5 mr-1 text-neutral-600" />
                                )}
                                Reabrir
                              </Button>
                            ) : (
                              <>
                                {!plaza.isLoading &&
                                  !plaza.errorMessage &&
                                  plaza.blockingPrevWeeks.length === 0 &&
                                  plaza.pendingAccumulation.pendingLoansCount > 0 && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-8 px-2.5 border-emerald-600 text-emerald-700 hover:bg-emerald-50 font-semibold gap-1"
                                      disabled={isBusy}
                                      title={`Acumular toda la plaza ${plaza.plazaName} hasta el ${formatDateLabel(selectedWeek)}`}
                                      onClick={() =>
                                        setConfirmDialog({
                                          isOpen: true,
                                          type: 'accumulate_plaza',
                                          plazaId: plaza.plazaId,
                                          plazaName: plaza.plazaName,
                                        })
                                      }
                                    >
                                      <Coins className="h-3.5 w-3.5" />
                                      Acumular ({plaza.pendingAccumulation.pendingPaymentsCount})
                                    </Button>
                                  )}
                                <Button
                                  size="sm"
                                  className="h-8 px-3 bg-[#1e3a8a] hover:bg-[#172554] text-white font-medium shadow-none"
                                  disabled={
                                    isBusy ||
                                    plaza.isLoading ||
                                    Boolean(plaza.errorMessage) ||
                                    plaza.blockingPrevWeeks.length > 0 ||
                                    plaza.pendingAccumulation.pendingLoansCount > 0
                                  }
                                  title={
                                    plaza.isLoading
                                      ? 'Calculando estado de la plaza...'
                                      : plaza.errorMessage
                                        ? 'Recarga primero los datos de la plaza'
                                        : plaza.blockingPrevWeeks.length > 0
                                          ? `Debes cerrar primero la semana ${formatDateLabel(plaza.blockingPrevWeeks[0])}`
                                          : plaza.pendingAccumulation.pendingLoansCount > 0
                                            ? `Acumula primero los ${plaza.pendingAccumulation.pendingLoansCount} préstamo(s) pendientes hasta el ${formatDateLabel(selectedWeek)}`
                                            : 'Cerrar plaza'
                                  }
                                  onClick={() =>
                                    setConfirmDialog({
                                      isOpen: true,
                                      type: 'close_plaza',
                                      plazaId: plaza.plazaId,
                                      plazaName: plaza.plazaName,
                                    })
                                  }
                                >
                                  {processingPlazaId === plaza.plazaId ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                                  ) : (
                                    <Lock className="h-3.5 w-3.5 mr-1" />
                                  )}
                                  Cerrar Plaza
                                </Button>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Confirmation Dialog */}
      <Dialog
        open={confirmDialog.isOpen}
        onOpenChange={(open) => !open && setConfirmDialog((prev) => ({ ...prev, isOpen: false }))}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-neutral-900">
              {confirmDialog.type.startsWith('accumulate') ? (
                <>
                  <Coins className="h-5 w-5 text-emerald-700" />
                  {confirmDialog.type === 'accumulate_global'
                    ? '¿Acumular pagos de plazas pendientes?'
                    : `¿Acumular pagos de ${confirmDialog.plazaName}?`}
                </>
              ) : confirmDialog.type.includes('close') ? (
                <>
                  <Lock className="h-5 w-5 text-[#1e3a8a]" />
                  {confirmDialog.type === 'close_global'
                    ? '¿Cerrar toda la semana global?'
                    : confirmDialog.type === 'close_historical'
                      ? '¿Cerrar semanas históricas anteriores?'
                      : `¿Cerrar plaza ${confirmDialog.plazaName}?`}
                </>
              ) : (
                <>
                  <RotateCcw className="h-5 w-5 text-neutral-700" />
                  {confirmDialog.type === 'reopen_global'
                    ? '¿Reabrir toda la semana global?'
                    : `¿Reabrir plaza ${confirmDialog.plazaName}?`}
                </>
              )}
            </DialogTitle>
            <DialogDescription asChild>
              <div className="text-sm text-neutral-600 pt-2">
              {confirmDialog.type === 'accumulate_plaza' && (() => {
                const targetStat = plazaStats.find((p) => p.plazaId === confirmDialog.plazaId);
                return (
                  <>
                    Se acumularán todas las promotoras y localidades completas de la plaza{' '}
                    <strong>{confirmDialog.plazaName}</strong> hasta el{' '}
                    <strong>sábado {formatDateLabel(selectedWeek)}</strong>.
                    {targetStat && (
                      <div className="mt-3 p-3 rounded-md bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 space-y-1">
                        <div className="flex justify-between">
                          <span>Préstamos con semanas sin acumular:</span>
                          <strong>{targetStat.pendingAccumulation.pendingLoansCount}</strong>
                        </div>
                        <div className="flex justify-between">
                          <span>Total de abonos a formalizar:</span>
                          <strong>{targetStat.pendingAccumulation.pendingPaymentsCount}</strong>
                        </div>
                        <div className="flex justify-between border-t border-emerald-200 pt-1 font-bold">
                          <span>Monto asumido a ingresar en cartera:</span>
                          <span>{formatMoney(targetStat.pendingAccumulation.pendingAssumedAmount)}</span>
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}
              {confirmDialog.type === 'accumulate_global' && (
                <>
                  Se acumularán de manera progresiva todas las plazas pendientes hasta el{' '}
                  <strong>sábado {formatDateLabel(selectedWeek)}</strong>:{' '}
                  <strong>
                    {companyStats.plazasPendingAccumulation.map((p) => p.plazaName).join(', ')}
                  </strong>
                  .
                  <div className="mt-3 p-3 rounded-md bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 space-y-1">
                    <div className="flex justify-between">
                      <span>Préstamos pendientes en total:</span>
                      <strong>{companyStats.pendingAccumulationLoansTotal}</strong>
                    </div>
                    <div className="flex justify-between">
                      <span>Total de abonos a formalizar:</span>
                      <strong>{companyStats.pendingAccumulationPaymentsTotal}</strong>
                    </div>
                    <div className="flex justify-between border-t border-emerald-200 pt-1 font-bold">
                      <span>Monto asumido total a ingresar en cartera:</span>
                      <span>{formatMoney(companyStats.pendingAccumulationAmountTotal)}</span>
                    </div>
                  </div>
                </>
              )}
              {confirmDialog.type === 'close_historical' && (
                <>
                  Se cerrarán y congelarán progresivamente plaza por plaza las{' '}
                  <strong>{pendingHistoricalWeeks.length} semanas históricas</strong> anteriores al inicio del control (
                  {formatDateLabel(closureStartWeek)}):{' '}
                  <strong>{pendingHistoricalWeeks.map((h) => formatDateLabel(h.weekDate)).join(', ')}</strong>.
                </>
              )}
              {confirmDialog.type === 'close_global' && (
                <>
                  Al cerrar toda la semana, se calcularán y congelarán plaza por plaza en la base de datos todos los debes, cobranzas, fallas y ventas para el{' '}
                  <strong>sábado {formatDateLabel(selectedWeek)}</strong>.
                  <br />
                  <br />
                  A partir de ese momento, el sistema leerá los datos directamente sin hacer cálculos pesados.
                </>
              )}
              {confirmDialog.type === 'close_plaza' && (
                <>
                  Se congelarán y guardarán los datos definitivos de liquidación de todas las promotoras de la plaza{' '}
                  <strong>{confirmDialog.plazaName}</strong> para la semana del{' '}
                  <strong>sábado {formatDateLabel(selectedWeek)}</strong>.
                </>
              )}
              {confirmDialog.type === 'reopen_global' && (
                <>
                  Se removerá el estado de cierre plaza por plaza para la semana del{' '}
                  <strong>sábado {formatDateLabel(selectedWeek)}</strong>, permitiendo a los supervisores realizar ajustes adicionales en Precaptura o Debes.
                </>
              )}
              {confirmDialog.type === 'reopen_plaza' && (
                <>
                  Se desbloqueará la plaza <strong>{confirmDialog.plazaName}</strong> para la semana del{' '}
                  <strong>sábado {formatDateLabel(selectedWeek)}</strong> para permitir correcciones.
                </>
              )}
              </div>
            </DialogDescription>
          </DialogHeader>

          <DialogFooter className="gap-2 sm:gap-0 pt-4">
            <Button
              variant="outline"
              onClick={() => setConfirmDialog((prev) => ({ ...prev, isOpen: false }))}
            >
              Cancelar
            </Button>
            <Button
              className={
                confirmDialog.type.startsWith('accumulate')
                  ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                  : confirmDialog.type.includes('close')
                    ? 'bg-[#1e3a8a] hover:bg-[#172554] text-white'
                    : 'bg-neutral-800 hover:bg-neutral-900 text-white'
              }
              onClick={handleConfirmAction}
            >
              {confirmDialog.type.startsWith('accumulate')
                ? 'Confirmar Acumulación'
                : confirmDialog.type.includes('close')
                  ? 'Confirmar Cierre'
                  : 'Confirmar Reapertura'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Promotoras Detail Modal */}
      <Dialog open={Boolean(detailPlaza)} onOpenChange={(open) => !open && setDetailPlaza(null)}>
        <DialogContent className="max-w-5xl w-full max-h-[88vh] flex flex-col p-4 sm:p-5 bg-white dark:bg-zinc-950 border border-slate-300 dark:border-zinc-800 shadow-2xl rounded-xl">
          <DialogHeader className="border-b border-slate-200 dark:border-zinc-800 pb-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <DialogTitle className="text-lg font-bold text-slate-900 dark:text-white">
                    Grupos de {detailPlaza?.name}
                  </DialogTitle>
                  <Badge
                    variant="outline"
                    className="text-xs font-semibold px-2 py-0 h-5 border-slate-300 dark:border-zinc-700"
                  >
                    {detailPromotoraRows.length} Grupos
                  </Badge>
                </div>
                <DialogDescription className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  Desglose consolidado de la semana del Sábado {formatDateLabel(selectedWeek)}
                </DialogDescription>
              </div>

              <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap text-xs">
                <div className="px-2 py-1 rounded bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800">
                  <span className="text-[9.5px] text-slate-500 uppercase font-bold block">Debe</span>
                  <span className="font-bold text-slate-900 dark:text-white font-mono text-[11px]">
                    {formatMoney(detailTotals.debe)}
                  </span>
                </div>
                <div className="px-2 py-1 rounded bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800">
                  <span className="text-[9.5px] text-slate-500 uppercase font-bold block">Cobrado</span>
                  <span className="font-bold text-slate-900 dark:text-white font-mono text-[11px]">
                    {formatMoney(detailTotals.total)}
                  </span>
                </div>
                <div className="px-2 py-1 rounded bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800">
                  <span className="text-[9.5px] text-slate-500 uppercase font-bold block">Falla</span>
                  <span className="font-bold text-slate-900 dark:text-white font-mono text-[11px]">
                    {formatMoney(detailTotals.falla)}
                  </span>
                </div>
                <div className="px-2 py-1 rounded bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800">
                  <span className="text-[9.5px] text-slate-500 uppercase font-bold block">Venta</span>
                  <span className="font-bold text-slate-900 dark:text-white font-mono text-[11px]">
                    {formatMoney(detailTotals.venta)}
                  </span>
                </div>
              </div>
            </div>
          </DialogHeader>

          <div className="flex-1 overflow-x-auto overflow-y-auto my-2 border border-slate-300 dark:border-zinc-800 rounded-lg shadow-sm bg-white dark:bg-zinc-950">
            <Table className="w-full table-fixed text-[11px] border-collapse">
              <TableHeader className="bg-slate-100 dark:bg-zinc-900 border-b border-slate-300 dark:border-zinc-700 sticky top-0 z-20">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-[18%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-2 text-left truncate">
                    Grupo / Promotora
                  </TableHead>
                  <TableHead className="w-[10%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Debe
                  </TableHead>
                  <TableHead className="w-[10%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Cobrado
                  </TableHead>
                  <TableHead className="w-[9%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Falla
                  </TableHead>
                  <TableHead className="w-[9%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Recup.
                  </TableHead>
                  <TableHead className="w-[9%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Venta
                  </TableHead>
                  <TableHead className="w-[9%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Comisión
                  </TableHead>
                  <TableHead className="w-[8%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Superv.
                  </TableHead>
                  <TableHead className="w-[9.5%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1.5 text-right">
                    Deuda Rest.
                  </TableHead>
                  <TableHead className="w-[8.5%] font-bold text-slate-900 dark:text-zinc-100 py-1.5 px-1 text-center">
                    Estado
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detailModalState.isLoading ? (
                  <TableRow>
                    <TableCell colSpan={10} className="text-center py-10 text-slate-500">
                      <span className="inline-flex items-center gap-2 text-xs font-medium">
                        <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
                        Cargando desglose de {detailPlaza?.name}...
                      </span>
                    </TableCell>
                  </TableRow>
                ) : detailPromotoraRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className="text-center py-8 text-slate-500">
                      No hay promotoras registradas en esta plaza.
                    </TableCell>
                  </TableRow>
                ) : (
                  detailPromotoraRows.map((row) => (
                    <TableRow
                      key={row.id}
                      className="hover:bg-slate-50/80 dark:hover:bg-zinc-900/60 transition-colors border-b border-slate-200 dark:border-zinc-800/80"
                    >
                      <TableCell className="py-1.5 px-2 font-bold text-slate-900 dark:text-zinc-100 truncate">
                        {row.name}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-medium text-slate-800 dark:text-zinc-200 font-mono">
                        {formatMoney(row.debeEntregar)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-bold text-slate-900 dark:text-white font-mono">
                        {formatMoney(row.total)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-medium text-slate-700 dark:text-zinc-300 font-mono">
                        {formatMoney(row.falla)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-medium text-slate-700 dark:text-zinc-300 font-mono">
                        {formatMoney(row.recuperado)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-medium text-slate-700 dark:text-zinc-300 font-mono">
                        {formatMoney(row.venta)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-medium text-slate-700 dark:text-zinc-300 font-mono">
                        {formatMoney(row.comicion)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-medium text-slate-700 dark:text-zinc-300 font-mono">
                        {formatMoney(row.supervision)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1.5 text-right font-semibold text-slate-900 dark:text-zinc-100 font-mono">
                        {formatMoney(row.deuda)}
                      </TableCell>
                      <TableCell className="py-1.5 px-1 text-center">
                        {row.isFrozen ? (
                          <Badge className="bg-emerald-700 hover:bg-emerald-700 text-white text-[9.5px] font-bold px-1.5 py-0 h-4.5 rounded shadow-none">
                            CERRADO
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="text-amber-700 dark:text-amber-400 border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-[9.5px] font-bold px-1.5 py-0 h-4.5 rounded shadow-none"
                          >
                            EN VIVO
                          </Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}

                {detailPromotoraRows.length > 0 && (
                  <TableRow className="bg-slate-200 dark:bg-zinc-800 font-black border-t-2 border-slate-400 dark:border-zinc-600 text-slate-900 dark:text-white sticky bottom-0 z-20">
                    <TableCell className="py-1.5 px-2 uppercase tracking-wider text-slate-900 dark:text-white truncate">
                      TOTALES ({detailPromotoraRows.length})
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.debe)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.total)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.falla)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.recuperado)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.venta)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.comicion)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.supervision)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1.5 text-right text-slate-900 dark:text-white font-mono">
                      {formatMoney(detailTotals.deuda)}
                    </TableCell>
                    <TableCell className="py-1.5 px-1 text-center text-slate-600 dark:text-zinc-400">
                      -
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <DialogFooter className="border-t border-slate-200 dark:border-zinc-800 pt-3 flex flex-row items-center justify-between sm:justify-between">
            <span className="text-[11px] text-slate-500 dark:text-zinc-400 font-medium">
              Mostrando <strong>{detailPromotoraRows.length}</strong> grupos de {detailPlaza?.name}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDetailPlaza(null)}
              className="h-8 text-xs font-semibold px-4 border-slate-300 dark:border-zinc-700"
            >
              Cerrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
