'use client';

import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import type { Client, Loan, LoanPlan, Plaza, Localidad, Promotora, AppConfig } from '@/lib/types';
import { Input } from '@/components/ui/input';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Search, Wallet, Calendar, Shield, Phone, Home, X, CircleDollarSign, Building, MapPin, List, ChevronRight, UserCheck, Smartphone, Info, ArrowRight, User, Monitor, Filter, ListTodo, History, PencilLine, ArrowUpRight, CalendarX2, CheckCircle2, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { cn, getCurrentLoanWeekNumber, getExtraWeekThreshold, doesLoanHavePenalty, isWeekMissedOrRecovered, getMexicoNow, getSaturdayOfWeek, parseLocalDate } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ScrollArea } from './ui/scroll-area';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableFooter } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogClose, DialogDescription } from '@/components/ui/dialog';
import { ManualPaymentAdjustmentDialog, type PaymentAdjustmentTag } from '@/components/manual-payment-adjustment-dialog';
import { RemoveExtraWeekDialog } from '@/components/remove-extra-week-dialog';
import {
  getConsultarLoanByIdAction,
  searchConsultarClientesAction,
  type ConsultarSearchItem,
} from '@/app/inicio/consultar-cliente/actions';

interface ConsultarClientePageProps {
  loanPlans: LoanPlan[];
  plazas: Plaza[];
  localidades: Localidad[];
  promotoras: Promotora[];
  appConfig?: AppConfig | null;
}

export function ConsultarClientePage({
  loanPlans,
  plazas: allPlazas,
  localidades: allLocalidades,
  promotoras: allPromotoras,
  appConfig,
}: ConsultarClientePageProps) {
  const penaltyThreshold = getExtraWeekThreshold(appConfig);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedClient, setSelectedClient] = useState<Client | null>(null);
  const [selectedLoanId, setSelectedLoanId] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isRemoveExtraWeekOpen, setIsRemoveExtraWeekOpen] = useState(false);

  // Resultados bajo demanda (cero carga masiva inicial)
  const [searchResults, setSearchResults] = useState<ConsultarSearchItem[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [tooManyNameMatches, setTooManyNameMatches] = useState<number | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [lastUpdatedStr, setLastUpdatedStr] = useState<string>('');
  const requestSeqRef = useRef(0);

  // State for manual adjustment
  const [isAdjustDialogOpen, setIsAdjustDialogOpen] = useState(false);
  const [adjustData, setAdjustData] = useState<{ weekNumber: number, amount: number, tag?: PaymentAdjustmentTag } | null>(null);

  // Filtros
  const [filterPlaza, setFilterPlaza] = useState('all');
  const [filterLocalidad, setFilterLocalidad] = useState('all');
  const [filterPromotora, setFilterPromotora] = useState('all');
  const [filterWeek, setFilterWeek] = useState('all');

  const { appUser } = useAuth();
  const isAdmin = appUser?.role === 'admin' || appUser?.username?.toUpperCase() === 'CRISTOBAL';
  const isCristobal = appUser?.username?.toUpperCase() === 'CRISTOBAL';

  useEffect(() => {
    setLastUpdatedStr(new Date().toLocaleTimeString());
  }, []);

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(amount);

  const formatDate = useCallback((dateString: string) => {
    const date = parseLocalDate(dateString);
    return date.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: '2-digit' });
  }, []);

  // Ocultar barra de navegación móvil cuando el modal está abierto
  useEffect(() => {
    if (isModalOpen || isHistoryOpen) {
      window.dispatchEvent(new CustomEvent('hide-mobile-nav'));
    } else {
      window.dispatchEvent(new CustomEvent('show-mobile-nav'));
    }
  }, [isModalOpen, isHistoryOpen]);

  // Catálogos indexados en O(1)
  const { loanPlanMap, plazaMap, localidadMap, promotoraMap } = useMemo(() => {
    return {
      loanPlanMap: new Map(loanPlans.map((p) => [p.id, p])),
      plazaMap: new Map(allPlazas.map((p) => [p.id, p])),
      localidadMap: new Map(allLocalidades.map((l) => [l.id, l])),
      promotoraMap: new Map(allPromotoras.map((p) => [p.id, p])),
    };
  }, [loanPlans, allPlazas, allLocalidades, allPromotoras]);

  // Lógica de restricción de datos por usuario
  const allowedPlazas = useMemo(() => {
    if (isAdmin) return allPlazas;
    const assignedIds = appUser?.assignedPlazaIds || [];
    return allPlazas.filter(p => assignedIds.includes(p.id));
  }, [allPlazas, isAdmin, appUser]);

  const allowedLocalidades = useMemo(() => {
    if (isAdmin) return allLocalidades;
    const assignedIds = appUser?.assignedLocalidadIds || [];
    return allLocalidades.filter(l => assignedIds.includes(l.id));
  }, [allLocalidades, isAdmin, appUser]);

  const allowedLocalidadIds = useMemo(
    () => allowedLocalidades.map((l) => l.id),
    [allowedLocalidades]
  );

  // Opciones de filtros
  const plazaOptions = useMemo(() => [...allowedPlazas].sort((a,b) => (a?.name || '').localeCompare(b?.name || '')), [allowedPlazas]);
  const localidadOptions = useMemo(() => {
      let result = allowedLocalidades;
      if (filterPlaza !== 'all') result = result.filter(l => l.plazaId === filterPlaza);
      return [...result].sort((a,b) => (a?.name || '').localeCompare(b?.name || ''));
  }, [allowedLocalidades, filterPlaza]);
  
  const promotoraOptions = useMemo(() => {
      let result = allPromotoras;
      if (filterLocalidad !== 'all') {
          result = result.filter(p => p.localidadId === filterLocalidad);
      } else if (filterPlaza !== 'all') {
          const locIdsInPlaza = allLocalidades.filter(l => l.plazaId === filterPlaza).map(l => l.id);
          result = result.filter(p => locIdsInPlaza.includes(p.localidadId));
      }
      if (!isAdmin) {
          const allowedSet = new Set(allowedLocalidadIds);
          result = result.filter(p => allowedSet.has(p.localidadId));
      }
      return [...result].sort((a,b) => (a?.name || '').localeCompare(b?.name || ''));
  }, [allPromotoras, allLocalidades, filterLocalidad, filterPlaza, allowedLocalidadIds, isAdmin]);

  // Últimos 28 sábados en memoria (0 ms, sin leer miles de préstamos) + fechas de resultados obtenidos
  const weekOptions = useMemo(() => {
    const satSet = new Set<string>();
    const currentSat = getSaturdayOfWeek(getMexicoNow());
    for (let i = 0; i < 28; i++) {
      const d = new Date(currentSat);
      d.setDate(currentSat.getDate() - i * 7);
      satSet.add(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString());
    }
    searchResults.forEach((item) => {
      const d = parseLocalDate(item.loan.startDate);
      satSet.add(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString());
    });
    return Array.from(satSet).sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
  }, [searchResults]);

  const canShowList =
    searchTerm.trim().length > 0 ||
    filterPromotora !== 'all' ||
    (filterPlaza !== 'all' && filterLocalidad !== 'all');

  const runSearch = useCallback(async () => {
    const trimmed = searchTerm.trim();
    const hasZone = filterPromotora !== 'all' || (filterPlaza !== 'all' && filterLocalidad !== 'all');

    if (!trimmed && !hasZone) {
      requestSeqRef.current++;
      setSearchResults([]);
      setTooManyNameMatches(null);
      setSearchError(null);
      setIsSearching(false);
      return;
    }

    // Evitar disparar consultas pesadas con 1 sola letra sin filtro de zona
    if (!hasZone && trimmed.length < 2) {
      requestSeqRef.current++;
      setSearchResults([]);
      setTooManyNameMatches(null);
      setSearchError(null);
      setIsSearching(false);
      return;
    }

    const seq = ++requestSeqRef.current;
    setIsSearching(true);
    setSearchError(null);

    try {
      const res = await searchConsultarClientesAction({
        searchTerm: trimmed,
        plazaId: filterPlaza,
        localidadId: filterLocalidad,
        promotoraId: filterPromotora,
        weekIso: filterWeek,
        isAdmin,
        allowedLocalidadIds,
      });

      if (seq !== requestSeqRef.current) return;

      if (!res.success) {
        setSearchError(res.message || 'No se pudo realizar la consulta.');
        setSearchResults([]);
        setTooManyNameMatches(null);
      } else {
        setSearchResults(res.items);
        setTooManyNameMatches(res.tooManyNameMatches ?? null);
        setLastUpdatedStr(new Date().toLocaleTimeString());
      }
    } catch (err: any) {
      if (seq !== requestSeqRef.current) return;
      setSearchError(err?.message || 'Error al consultar clientes.');
    } finally {
      if (seq === requestSeqRef.current) {
        setIsSearching(false);
      }
    }
  }, [searchTerm, filterPlaza, filterLocalidad, filterPromotora, filterWeek, isAdmin, allowedLocalidadIds]);

  // Debounce al escribir o cambiar filtros
  useEffect(() => {
    if (!canShowList) {
      requestSeqRef.current++;
      setSearchResults([]);
      setTooManyNameMatches(null);
      setSearchError(null);
      setIsSearching(false);
      return;
    }

    const hasZone = filterPromotora !== 'all' || (filterPlaza !== 'all' && filterLocalidad !== 'all');
    const delayMs = hasZone && !searchTerm.trim() ? 0 : 250;
    const timer = setTimeout(() => {
      runSearch();
    }, delayMs);

    return () => clearTimeout(timer);
  }, [canShowList, filterPlaza, filterLocalidad, filterPromotora, searchTerm, runSearch]);

  const filteredList = searchResults;

  const activeLoanDetails = useMemo(() => {
    if (!selectedClient) return null;

    const matchedItem =
      (selectedLoanId ? searchResults.find((item) => item.loan.id === selectedLoanId) : undefined) ||
      searchResults.find(
        (item) =>
          item.client.id === selectedClient.id &&
          (item.loan.status === 'Active' || item.loan.status === 'Overdue')
      );

    const activeLoan = matchedItem?.loan;
    if (!activeLoan) return null;

    const loanPlan = loanPlanMap.get(activeLoan.loanPlanId);
    if (!loanPlan) return null;

    const weeklyPayment = (activeLoan.amount / 1000) * loanPlan.weeklyPaymentRate;
    const currentLoanWeek = Math.max(1, getCurrentLoanWeekNumber(activeLoan.startDate));
    const baseTerm = loanPlan.termInWeeks;
    const isExpired = currentLoanWeek > baseTerm;

    let missedCount = 0;
    let baseArrears = 0;

    for (let i = 1; i <= baseTerm; i++) {
      const p = (activeLoan.payments || []).find(pay => pay.weekNumber === i);
      if (p && !p.isReverted) {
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

    const hasPenalty = doesLoanHavePenalty(activeLoan, baseTerm, weeklyPayment, penaltyThreshold);
    const totalTerm = baseTerm + (hasPenalty ? 1 : 0);

    const actualTotalPaid = (activeLoan.payments || []).reduce(
      (acc, p) => acc + (p.isReverted ? 0 : (Number(p.amount) || 0)),
      0
    );

    const totalExpected = totalTerm * weeklyPayment;
    const totalBalanceDue = Math.max(0, totalExpected - actualTotalPaid);

    const currentLoanWeekDisplay = Math.min(currentLoanWeek, totalTerm);
    const promotora = activeLoan.promotoraId ? promotoraMap.get(activeLoan.promotoraId) : undefined;
    const localidad = promotora?.localidadId ? localidadMap.get(promotora.localidadId) : undefined;
    const plaza = localidad?.plazaId ? plazaMap.get(localidad.plazaId) : undefined;

    return {
      loan: activeLoan,
      loanPlan,
      weeklyPayment,
      currentLoanWeek: currentLoanWeekDisplay,
      termInWeeks: totalTerm,
      baseArrears,
      totalBalance: totalBalanceDue,
      missedWeeks: missedCount,
      hasPenalty,
      isExpired,
      plazaName: plaza?.name || 'N/A',
      localidadName: localidad?.name || 'N/A',
      promotoraName: promotora?.name || 'N/A',
      loanStartDate: activeLoan.startDate,
    };
  }, [selectedClient, selectedLoanId, searchResults, loanPlanMap, plazaMap, localidadMap, promotoraMap, penaltyThreshold]);

  const loanHistoryData = useMemo(() => {
    if (!activeLoanDetails) return [];

    const { loan, loanPlan, weeklyPayment, termInWeeks, currentLoanWeek } = activeLoanDetails;
    const startDate = new Date(loan.startDate);

    const validPayments = (loan.payments || []).filter(p => !p.isReverted && p.amount > 0);
    const maxPaidWeek = validPayments.length > 0
      ? Math.max(...validPayments.map(p => p.weekNumber))
      : 0;
    const maxDisplayWeek = Math.max(termInWeeks, maxPaidWeek);

    const rows = [];
    for (let i = 1; i <= maxDisplayWeek; i++) {
      const payment = (loan.payments || []).find(p => p.weekNumber === i);
      const isRegistered = !!payment && !payment.isReverted;

      if (i > termInWeeks && (!isRegistered || payment.amount <= 0)) {
        continue;
      }

      const dueDate = new Date(startDate);
      dueDate.setUTCDate(dueDate.getUTCDate() + (i * 7));
      const isPast = i < currentLoanWeek;

      let statusType: 'PAID' | 'MISSED' | 'PENDING' = 'PENDING';
      let statusText = '';

      const isAdvance = Boolean(payment?.isAdvance || payment?.paymentType === 'adelanto_entrante');
      const isAssumed = payment?.paymentType === 'assumed';
      const isRecovered = Boolean(payment?.isRecovered || payment?.paymentType === 'recovered');
      let tag: PaymentAdjustmentTag | 'pendiente' = 'pendiente';

      if (isRegistered) {
        if (isAdvance) {
          tag = 'adelanto';
          statusText = 'ADELANTO';
          statusType = 'PAID';
        } else if (isAssumed) {
          tag = 'asumido';
          statusText = 'ASUMIDO';
          statusType = 'PAID';
        } else if (payment.amount === 0) {
          tag = 'falla';
          statusText = 'FALLO';
          statusType = 'MISSED';
        } else if (isRecovered) {
          tag = 'recuperado';
          statusText = payment.amount >= weeklyPayment ? 'RECUPERADO' : 'RECUPERADO PARCIAL';
          statusType = payment.amount >= weeklyPayment ? 'PAID' : 'MISSED';
        } else if (payment.amount >= weeklyPayment) {
          tag = 'pagado';
          statusText = formatDate(payment.date);
          statusType = 'PAID';
        } else if (payment.amount > 0) {
          tag = 'pagado';
          statusText = 'PARCIAL';
          statusType = 'MISSED';
        }
      } else if (isPast) {
        tag = 'falla';
        statusText = 'FALLO';
        statusType = 'MISSED';
      } else {
        statusText = 'PENDIENTE';
        statusType = 'PENDING';
      }

      rows.push({
        num: i,
        vencimiento: dueDate.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: '2-digit' }),
        importeAbono: weeklyPayment,
        importeRecibido: isRegistered ? payment.amount : 0,
        statusText,
        isPenalty: i > loanPlan.termInWeeks,
        status: statusType,
        isRecovered,
        tag,
      });
    }
    return rows;
  }, [activeLoanDetails, formatDate]);

  const handleClientSelect = (item: ConsultarSearchItem) => {
    setSelectedClient(item.client);
    setSelectedLoanId(item.loan.id);
    setIsModalOpen(true);
  };

  const refreshSingleLoan = async (loanId: string) => {
    const res = await getConsultarLoanByIdAction(loanId);
    if (res.success && res.loan) {
      setSearchResults((prev) =>
        prev.map((item) =>
          item.loan.id === loanId ? { ...item, loan: res.loan! } : item
        )
      );
      setLastUpdatedStr(new Date().toLocaleTimeString());
    } else {
      runSearch();
    }
  };

  const handleAdjustClick = (weekNumber: number, currentAmount: number, tag?: PaymentAdjustmentTag) => {
    if (!isCristobal) return;
    setAdjustData({ weekNumber, amount: currentAmount, tag });
    setIsAdjustDialogOpen(true);
  };

  return (
    <div className="space-y-6">
        <div className="flex flex-col items-center justify-center text-center gap-2">
            <div className="flex flex-col gap-1">
                <h1 className="text-2xl font-black tracking-tight uppercase text-zinc-800">
                    Hola, {appUser?.username}
                </h1>
                <p className="text-[10px] font-black uppercase text-muted-foreground tracking-[0.2em]">
                    CONSULTA DE CLIENTES
                </p>
            </div>
            <div className="flex items-center gap-2">
                <Badge variant="outline" className="h-6 font-black uppercase text-[10px] tracking-widest border-primary/30 text-primary bg-primary/5">
                    Actualizado: {lastUpdatedStr || '--:--:--'}
                </Badge>
            </div>
        </div>

        <Card className="shadow-lg border-2">
            <CardContent className="p-4 space-y-4">
                <div className="flex flex-col md:flex-row gap-4 items-end">
                    <div className="relative flex-1 w-full">
                        <label className="text-[9px] font-black uppercase text-muted-foreground ml-1 mb-1 block">Buscador por Nombre</label>
                        <div className="relative">
                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                            <Input
                                placeholder="ESCRIBE EL NOMBRE DEL CLIENTE..."
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                className="pl-10 h-11 text-base rounded-xl shadow-sm uppercase font-bold border-2"
                            />
                            {isSearching && (
                                <Loader2 className="absolute right-9 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-primary" />
                            )}
                            {searchTerm && (
                                <Button variant="ghost" size="icon" className="absolute right-1 top-1/2 -translate-y-1/2 h-8 w-8" onClick={() => setSearchTerm('')}>
                                    <X className="h-4 w-4" />
                                </Button>
                            )}
                        </div>
                    </div>
                    <Button 
                        variant={showAdvancedFilters ? "secondary" : "outline"} 
                        className={cn(
                            "h-11 font-black uppercase text-[10px] tracking-widest border-2 gap-2 px-8 w-full md:w-auto",
                            showAdvancedFilters && "bg-zinc-200"
                        )}
                        onClick={() => setShowAdvancedFilters(!showAdvancedFilters)}
                    >
                        <Filter className="h-4 w-4" />
                        {showAdvancedFilters ? 'Ocultar Filtros' : 'Filtrar'}
                    </Button>
                </div>

                {showAdvancedFilters && (
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-4 pt-4 border-t border-dashed animate-in fade-in slide-in-from-top-2 duration-300">
                        <div className="space-y-1.5">
                            <label className="text-[9px] font-black uppercase text-muted-foreground ml-1">Plaza</label>
                            <Select value={filterPlaza} onValueChange={(v) => { setFilterPlaza(v); setFilterLocalidad('all'); setFilterPromotora('all'); }}>
                                <SelectTrigger className="h-10 text-[10px] font-black uppercase border-2"><SelectValue placeholder="PLAZA" /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">TODAS LAS PLAZAS</SelectItem>
                                    {plazaOptions.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1.5">
                            <label className="text-[9px] font-black uppercase text-muted-foreground ml-1">Localidad</label>
                            <Select value={filterLocalidad} onValueChange={(v) => { setFilterLocalidad(v); setFilterPromotora('all'); }} disabled={filterPlaza === 'all' && !isAdmin}>
                                <SelectTrigger className="h-10 text-[10px] font-black uppercase border-2"><SelectValue placeholder="LOCALIDAD" /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">TODAS LAS ZONAS</SelectItem>
                                    {localidadOptions.map(l => <SelectItem key={l.id} value={l.id}>{l.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1.5">
                            <label className="text-[9px] font-black uppercase text-muted-foreground ml-1">Promotora</label>
                            <Select value={filterPromotora} onValueChange={setFilterPromotora} disabled={filterLocalidad === 'all' && !isAdmin}>
                                <SelectTrigger className="h-10 text-[10px] font-black uppercase border-2"><SelectValue placeholder="PROMOTORA" /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">TODAS LAS RUTAS</SelectItem>
                                    {promotoraOptions.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1.5">
                            <label className="text-[9px] font-black uppercase text-muted-foreground ml-1">Semana de Inicio (Semanas Activas)</label>
                            <Select value={filterWeek} onValueChange={setFilterWeek}>
                                <SelectTrigger className="h-10 text-[10px] font-black uppercase border-2"><SelectValue placeholder="SEMANA" /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">CUALQUIER FECHA ACTIVA</SelectItem>
                                    {weekOptions.map(iso => (
                                        <SelectItem key={iso} value={iso}>{formatDate(iso)}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                )}
            </CardContent>
        </Card>

        {canShowList ? (
            <Card className="shadow-lg border-2 overflow-hidden">
                <CardHeader className="p-4 border-b bg-primary/5 flex flex-row items-center justify-between">
                    <div>
                        <CardTitle className="text-xs font-black uppercase tracking-widest flex items-center gap-2">
                            {isSearching ? (
                              <Loader2 className="h-4 w-4 text-blue-600 animate-spin" />
                            ) : (
                              <List className="h-4 w-4 text-blue-600" />
                            )}
                            Resultados de Consulta ({filteredList.length})
                        </CardTitle>
                    </div>
                </CardHeader>
                <CardContent className="p-0">
                    {isSearching && filteredList.length === 0 ? (
                        <div className="h-40 flex items-center justify-center gap-2 text-muted-foreground">
                            <Loader2 className="h-5 w-5 animate-spin text-primary" />
                            <span className="text-[11px] font-black uppercase tracking-widest">Consultando expedientes...</span>
                        </div>
                    ) : searchError ? (
                        <div className="h-40 flex items-center justify-center text-center px-6">
                            <p className="text-xs font-bold text-destructive uppercase">{searchError}</p>
                        </div>
                    ) : searchTerm.trim().length === 1 && filterLocalidad === 'all' && filterPromotora === 'all' ? (
                        <div className="h-40 flex items-center justify-center text-center px-6">
                            <p className="text-[10px] font-black uppercase text-muted-foreground tracking-widest">Escribe al menos 2 letras del nombre para consultar.</p>
                        </div>
                    ) : tooManyNameMatches ? (
                        <div className="h-40 flex items-center justify-center text-center px-6">
                            <div className="max-w-sm space-y-1.5">
                                <Info className="h-7 w-7 text-amber-500/70 mx-auto" />
                                <p className="text-[10px] font-black uppercase text-muted-foreground tracking-wider">
                                    Hay {tooManyNameMatches} clientes con esas letras. Escribe una letra más o selecciona una localidad para una consulta instantánea.
                                </p>
                            </div>
                        </div>
                    ) : filteredList.length > 0 ? (
                        <>
                            {/* VISTA DESKTOP: TABLA */}
                            <div className="hidden md:block">
                                <Table>
                                    <TableHeader className="bg-muted/50">
                                        <TableRow>
                                            <TableHead className="w-[80px]"></TableHead>
                                            <TableHead className="text-[10px] font-black uppercase tracking-wider py-4">Cliente</TableHead>
                                            <TableHead className="text-[10px] font-black uppercase tracking-wider">Dirección</TableHead>
                                            <TableHead className="text-[10px] font-black uppercase tracking-wider">Monto</TableHead>
                                            <TableHead className="text-[10px] font-black uppercase tracking-wider">Estado</TableHead>
                                            <TableHead className="text-right pr-6"></TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {filteredList.map((item) => (
                                            <TableRow 
                                                key={item.loan.id} 
                                                className="hover:bg-muted/30 cursor-pointer group transition-colors"
                                                onClick={() => handleClientSelect(item)}
                                            >
                                                <TableCell className="pl-6">
                                                    <Avatar className="h-9 w-9 border shadow-sm group-hover:scale-110 transition-transform">
                                                        <AvatarImage src={item.client.avatarUrl} alt={item.client.name} />
                                                        <AvatarFallback className="text-[10px] font-bold">{item.client.name.charAt(0)}</AvatarFallback>
                                                    </Avatar>
                                                </TableCell>
                                                <TableCell>
                                                    <div className="flex flex-col">
                                                        <span className="text-[11px] font-black uppercase group-hover:text-blue-700">{item.client.name}</span>
                                                    </div>
                                                </TableCell>
                                                <TableCell>
                                                    <div className="flex items-center gap-1.5">
                                                        <MapPin className="h-3 w-3 text-muted-foreground" />
                                                        <span className="text-[10px] font-bold uppercase text-zinc-600 truncate max-w-[250px]">{item.client.street}, {item.client.neighborhood}</span>
                                                    </div>
                                                </TableCell>
                                                <TableCell>
                                                    <span className="text-[11px] font-black text-zinc-900">{formatCurrency(item.loan.amount)}</span>
                                                </TableCell>
                                                <TableCell>
                                                    <Badge variant={item.loan.status === 'Overdue' ? 'destructive' : 'outline'} className="text-[8px] font-black uppercase h-4 px-2">
                                                        {item.loan.status === 'Overdue' ? 'VENCIDO' : 'ACTIVO'}
                                                    </Badge>
                                                </TableCell>
                                                <TableCell className="text-right pr-6">
                                                    <Button variant="ghost" size="sm" className="h-8 rounded-full hover:bg-primary hover:text-white group-hover:px-6 transition-all duration-300">
                                                        <span className="hidden group-hover:inline text-[9px] font-black uppercase mr-2">Consultar</span>
                                                        <ArrowRight className="h-4 w-4" />
                                                    </Button>
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>

                            {/* VISTA MÓVIL: LISTADO DE TARJETAS */}
                            <div className="md:hidden divide-y">
                                {filteredList.map((item) => (
                                    <div 
                                        key={item.loan.id} 
                                        className="p-4 active:bg-muted/50 flex items-start gap-3 transition-colors"
                                        onClick={() => handleClientSelect(item)}
                                    >
                                        <Avatar className="h-10 w-10 border shrink-0">
                                            <AvatarImage src={item.client.avatarUrl} alt={item.client.name} />
                                            <AvatarFallback className="text-xs font-black">{item.client.name.charAt(0)}</AvatarFallback>
                                        </Avatar>
                                        <div className="flex-1 min-w-0 space-y-1">
                                            <div className="flex justify-between items-start gap-2">
                                                <h4 className="text-[11px] font-black uppercase text-zinc-900 leading-tight">{item.client.name}</h4>
                                                <Badge variant={item.loan.status === 'Overdue' ? 'destructive' : 'outline'} className="text-[7px] font-black uppercase h-3.5 px-1 shrink-0">
                                                    {item.loan.status === 'Overdue' ? 'VENCIDO' : 'ACTIVO'}
                                                </Badge>
                                            </div>
                                            <div className="flex items-start gap-1 text-muted-foreground">
                                                <MapPin className="h-3 w-3 mt-0.5 shrink-0" />
                                                <p className="text-[9px] font-bold uppercase leading-tight">
                                                    {item.client.street}, {item.client.neighborhood}, {item.client.city}
                                                </p>
                                            </div>
                                            <div className="flex items-center gap-1.5 pt-0.5">
                                                <CircleDollarSign className="h-3 w-3 text-blue-600" />
                                                <span className="text-[10px] font-black text-blue-700">{formatCurrency(item.loan.amount)}</span>
                                            </div>
                                        </div>
                                        <div className="self-center pl-2">
                                            <ChevronRight className="h-4 w-4 text-zinc-300" />
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </>
                    ) : (
                        <div className="h-48 flex items-center justify-center text-center">
                            <div className="max-w-xs mx-auto space-y-2">
                                <Info className="h-8 w-8 text-muted-foreground/30 mx-auto" />
                                <p className="text-[10px] font-black uppercase text-muted-foreground tracking-widest">Sin coincidencias para los criterios actuales.</p>
                            </div>
                        </div>
                    )}
                </CardContent>
            </Card>
        ) : (
            <div className="py-24 flex flex-col items-center justify-center border-4 border-dashed rounded-[3rem] bg-zinc-50/50 space-y-6">
                <div className="relative">
                    <div className="absolute inset-0 bg-primary/20 blur-3xl rounded-full scale-150 animate-pulse" />
                    <Smartphone className="h-24 w-24 text-primary/40 relative" />
                </div>
                <div className="text-center space-y-2 max-w-sm">
                    <h3 className="text-sm font-black uppercase tracking-[0.2em] text-zinc-400">Búsqueda de Expediente</h3>
                    <p className="text-[10px] font-bold text-muted-foreground uppercase leading-relaxed px-8">
                        Ingresa el nombre de un cliente arriba o selecciona una zona mediante el botón Filtrar.
                    </p>
                </div>
            </div>
        )}

        {/* MODAL DE DETALLE DEL CLIENTE */}
        <Dialog open={isModalOpen} onOpenChange={setIsModalOpen}>
            <DialogContent className="max-w-4xl p-0 overflow-hidden border-0 shadow-2xl rounded-sm w-full h-auto max-h-[92vh] md:max-h-[85vh] flex flex-col">
                <DialogHeader className="sr-only">
                    <DialogTitle>Detalle del Cliente</DialogTitle>
                    <DialogDescription>Expediente financiero y técnico del cliente seleccionado.</DialogDescription>
                </DialogHeader>
                <div className="absolute right-4 top-4 z-50">
                    <DialogClose asChild>
                        <Button variant="ghost" size="icon" className="h-10 w-10 text-blue-600 hover:bg-blue-50 rounded-full shadow-lg bg-white/80 backdrop-blur-sm">
                            <X className="h-6 w-6 stroke-[3]" />
                        </Button>
                    </DialogClose>
                </div>

                {selectedClient && (
                    <div className="bg-white flex flex-col h-full max-h-[92vh] md:max-h-[85vh]">
                        <div className="p-4 md:p-5 flex flex-col md:flex-row justify-between gap-4 border-b bg-muted/5 pr-14 md:pr-16">
                            <div className="flex items-center gap-3 md:gap-4">
                                <Avatar className="h-12 w-12 md:h-16 md:w-16 border-2 border-white shadow-md rounded-full overflow-hidden shrink-0">
                                    <AvatarImage src={selectedClient.avatarUrl} alt={selectedClient.name} className="object-cover" />
                                    <AvatarFallback className="text-xl md:text-2xl font-black bg-zinc-100 text-zinc-400">{selectedClient.name.charAt(0)}</AvatarFallback>
                                </Avatar>
                                <div className="min-w-0 flex-1">
                                    <h2 className="text-lg md:text-xl font-black uppercase tracking-tight text-zinc-900 leading-tight break-words">{selectedClient.name}</h2>
                                    <p className="text-[9px] md:text-[10px] font-black text-zinc-500 uppercase">ID CLIENTE: {selectedClient.id}</p>
                                </div>
                            </div>
                            
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 min-w-0 md:min-w-[300px]">
                                <div className="flex items-center gap-2 text-blue-600">
                                    <Phone className="h-3.5 w-3.5" />
                                    <span className="text-xs font-black tracking-tight">{selectedClient.phone}</span>
                                </div>
                                <div className="flex items-center gap-2 text-zinc-600">
                                    <Calendar className="h-3.5 w-3.5" />
                                    <span className="text-[10px] font-black uppercase">Inició: {activeLoanDetails ? formatDate(activeLoanDetails.loanStartDate) : 'N/A'}</span>
                                </div>
                                <div className="flex items-center gap-2 text-blue-600 sm:col-span-2">
                                    <Home className="h-3.5 w-3.5 shrink-0" />
                                    <span className="text-[10px] font-black uppercase line-clamp-2 md:truncate">{selectedClient.street}, {selectedClient.neighborhood}</span>
                                </div>
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-500 sm:col-span-2 pt-1">
                                    <div className="flex items-center gap-1">
                                        <Building className="h-3 w-3" />
                                        <span className="text-[9px] font-black uppercase">{activeLoanDetails?.plazaName}</span>
                                    </div>
                                    <div className="flex items-center gap-1 border-l pl-2 border-zinc-200">
                                        <MapPin className="h-3 w-3" />
                                        <span className="text-[9px] font-black uppercase">{activeLoanDetails?.localidadName}</span>
                                    </div>
                                    <div className="flex items-center gap-1 border-l pl-2 border-zinc-200">
                                        <User className="h-3 w-3" />
                                        <span className="text-[9px] font-black uppercase">{activeLoanDetails?.promotoraName}</span>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <ScrollArea className="flex-1 min-h-0">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-0 md:divide-x divide-zinc-100">
                                <div className="p-4 md:p-5 space-y-6 bg-zinc-50/30">
                                    <div className="space-y-3">
                                        <div className="flex items-center gap-2">
                                            <Monitor className="h-4 w-4 text-zinc-500" />
                                            <span className="text-[9px] font-black uppercase text-zinc-500 tracking-widest">Garantías Registradas</span>
                                        </div>
                                        <div className="border border-zinc-200 rounded-xl p-3 bg-white min-h-[60px] flex items-center justify-start w-full">
                                            <p className="text-[11px] font-black uppercase text-zinc-600 leading-snug tracking-wide text-left whitespace-pre-line italic w-full">
                                                {selectedClient.guarantee || 'SIN GARANTÍAS'}
                                            </p>
                                        </div>
                                    </div>

                                    <div className="space-y-4">
                                        <div className="flex items-center gap-2">
                                            <Wallet className="h-4 w-4 text-blue-500" />
                                            <h3 className="text-base font-black uppercase tracking-tight text-zinc-800">Estado de Cuenta</h3>
                                        </div>

                                        <div className="grid grid-cols-3 gap-2 md:gap-3">
                                            <div className="bg-white border rounded-xl p-2 md:p-3 text-center shadow-sm">
                                                <p className="text-[8px] font-black text-zinc-400 uppercase tracking-widest mb-1">Semana</p>
                                                <p className="text-lg md:text-xl font-black text-zinc-900 leading-none">
                                                    {activeLoanDetails?.currentLoanWeek} <span className="text-zinc-300 text-sm">/ {activeLoanDetails?.termInWeeks}</span>
                                                </p>
                                            </div>
                                            <div className="bg-blue-50 border border-blue-100 rounded-xl p-2 md:p-3 text-center shadow-sm">
                                                <p className="text-[8px] font-black text-blue-500 uppercase tracking-widest mb-1">Abono</p>
                                                <p className="text-lg md:text-xl font-black text-blue-600 leading-none">{activeLoanDetails ? formatCurrency(activeLoanDetails.weeklyPayment) : '$0.00'}</p>
                                            </div>
                                            <div className="bg-red-50 border border-red-100 rounded-xl p-2 md:p-3 text-center shadow-sm">
                                                <p className="text-[8px] font-black text-red-500 uppercase tracking-widest mb-1">Fallos</p>
                                                <p className="text-lg md:text-xl font-black text-red-600 leading-none">{activeLoanDetails?.missedWeeks || 0}</p>
                                            </div>
                                        </div>

                                        <div className="bg-zinc-100/80 rounded-xl p-3 space-y-2 border border-zinc-200/50">
                                            <div className="flex justify-between items-center px-1">
                                                <span className="text-[9px] font-black text-zinc-500 uppercase tracking-wider">Saldo de Fallos</span>
                                                <span className="text-sm font-black text-zinc-800">{activeLoanDetails ? formatCurrency(activeLoanDetails.baseArrears) : '$0.00'}</span>
                                            </div>
                                            <div className="flex justify-between items-center pt-2 border-t border-zinc-200/60 px-1 gap-2">
                                                <div className="space-y-0">
                                                    <span className="text-[9px] font-black text-red-700 uppercase tracking-widest block">Total a Liquidar</span>
                                                    <span className="text-[7px] font-bold text-red-600 uppercase opacity-70 block">Vigentes + Penalización</span>
                                                </div>
                                                <span className="text-xl md:text-2xl font-black text-red-700 tracking-tight leading-none">
                                                    {activeLoanDetails ? formatCurrency(activeLoanDetails.totalBalance) : '$0.00'}
                                                </span>
                                            </div>
                                        </div>

                                        {activeLoanDetails?.hasPenalty && (
                                            <div className="bg-orange-50 border border-orange-200 rounded-xl p-3 flex items-center justify-between gap-3 dark:bg-orange-950/30 dark:border-orange-900/50">
                                                <div className="flex items-center gap-2 min-w-0">
                                                    <div className="h-8 w-8 rounded-lg bg-orange-100 flex items-center justify-center shrink-0 text-orange-700 dark:bg-orange-900/60 dark:text-orange-300">
                                                        <CalendarX2 className="h-4 w-4" />
                                                    </div>
                                                    <div className="min-w-0">
                                                        <p className="text-[10px] font-black text-orange-900 dark:text-orange-200 uppercase leading-tight">Semana Extra Activa (+1 Sem)</p>
                                                        <p className="text-[8px] font-bold text-orange-700/80 dark:text-orange-400 uppercase">Penalización por atraso acumulado</p>
                                                    </div>
                                                </div>
                                                {isCristobal && (
                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="destructive"
                                                        className="h-8 text-[9px] font-black uppercase tracking-wider px-3 shrink-0 shadow-sm bg-rose-600 hover:bg-rose-700 text-white"
                                                        onClick={() => setIsRemoveExtraWeekOpen(true)}
                                                    >
                                                        Eliminar Semana Extra
                                                    </Button>
                                                )}
                                            </div>
                                        )}

                                        {activeLoanDetails?.loan.extraWeekWaived && (
                                            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-2.5 px-3 flex items-center justify-between text-xs text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-900/50">
                                                <div className="flex items-center gap-2">
                                                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                                    <span className="text-[10px] font-black uppercase text-emerald-900 dark:text-emerald-200">Semana Extra Condonada / Retirada</span>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>

                                <div className="p-4 md:p-5 space-y-6 md:space-y-8">
                                    <div className="space-y-4">
                                        <div className="flex items-center gap-2">
                                            <Shield className="h-4 w-4 text-zinc-500" />
                                            <h3 className="text-base font-black uppercase tracking-tight text-zinc-800">Aval y Garantía</h3>
                                        </div>
                                        <div className="border border-zinc-200 rounded-xl p-4 space-y-2 relative overflow-hidden group bg-white shadow-sm">
                                            <div className="absolute top-0 right-0 p-2 opacity-5 group-hover:rotate-12 transition-transform">
                                                <UserCheck className="h-16 w-16 text-zinc-800" />
                                            </div>
                                            <p className="text-[8px] font-black uppercase text-zinc-400 tracking-widest">Responsable Solidario</p>
                                            <h4 className="text-base font-black uppercase leading-tight text-zinc-800">{(selectedClient.endorsement || '').split('(')[0].trim() || 'SIN AVAL'}</h4>
                                            <p className="text-[10px] font-medium leading-tight text-zinc-500 line-clamp-3">
                                                {(selectedClient.endorsement || '').match(/\((.*)\)/)?.[1] || 'SIN DIRECCIÓN REGISTRADA'}
                                            </p>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </ScrollArea>

                        <div className="p-4 bg-zinc-50 border-t flex flex-col sm:flex-row justify-end gap-2 shrink-0">
                            <Button 
                                variant="outline" 
                                className="h-10 px-8 rounded-lg font-black uppercase text-[10px] tracking-widest border-2 border-blue-200 text-blue-700 hover:bg-blue-50 w-full sm:w-auto" 
                                onClick={() => setIsHistoryOpen(true)}
                            >
                                <ListTodo className="mr-2 h-4 w-4" />
                                Ver Abonos
                            </Button>
                            <Button 
                                variant="outline" 
                                className="h-10 px-8 rounded-lg font-black uppercase text-[10px] tracking-widest border-2 hover:bg-zinc-100 w-full sm:w-auto" 
                                onClick={() => setIsModalOpen(false)}
                            >
                                Cerrar Expediente
                            </Button>
                        </div>
                    </div>
                )}
            </DialogContent>
        </Dialog>

        {/* DIALOG DE HISTORIAL DE ABONOS */}
        <Dialog open={isHistoryOpen} onOpenChange={setIsHistoryOpen}>
            <DialogContent className="max-w-2xl w-full p-0 overflow-hidden border-0 shadow-2xl rounded-lg h-auto max-h-[85vh] flex flex-col">
                <DialogHeader className="p-4 pb-2 shrink-0 bg-zinc-50/50 border-b">
                    <DialogTitle className="text-center font-black uppercase text-sm tracking-widest flex items-center justify-center gap-1.5 text-zinc-700">
                        <History className="h-4 w-4 text-blue-600" />
                        Historial de Abonos
                    </DialogTitle>
                    <p className="text-[10px] text-center font-black text-muted-foreground uppercase tracking-widest mt-0.5">{selectedClient?.name}</p>
                    <DialogDescription className="sr-only">Listado detallado de abonos recibidos y pendientes.</DialogDescription>
                </DialogHeader>
                <div className="flex-1 min-h-0">
                    <ScrollArea className="h-full px-4 md:px-6">
                        <div className="py-3">
                            <Table className="border border-zinc-200">
                                <TableHeader className="bg-zinc-50 sticky top-0 z-10">
                                    <TableRow className="hover:bg-zinc-50 border-zinc-200">
                                        <TableHead className="text-zinc-700 font-extrabold border-r border-zinc-200 text-center text-[9px] uppercase py-2 tracking-wider">Num</TableHead>
                                        <TableHead className="text-zinc-700 font-extrabold border-r border-zinc-200 text-[9px] uppercase py-2 tracking-wider">Vencimiento</TableHead>
                                        <TableHead className="text-zinc-700 font-extrabold border-r border-zinc-200 text-right text-[9px] uppercase py-2 tracking-wider">Abono</TableHead>
                                        <TableHead className="text-zinc-700 font-extrabold border-r border-zinc-200 text-right text-[9px] uppercase py-2 tracking-wider">Recibido</TableHead>
                                        <TableHead className="text-zinc-700 font-extrabold text-center text-[9px] uppercase py-2 tracking-wider">Estatus / Fecha</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {loanHistoryData.map((row) => (
                                        <TableRow key={row.num} className="border-zinc-100 hover:bg-zinc-50/80 transition-colors">
                                            <TableCell className="border-r border-zinc-100 text-center py-1.5 font-bold text-[11px]">{row.num}</TableCell>
                                            <TableCell className="border-r border-zinc-100 py-1.5 text-[11px] font-bold text-zinc-500">{row.vencimiento}</TableCell>
                                            <TableCell className="border-r border-zinc-100 text-right py-1.5 text-[11px] font-black text-zinc-700">{formatCurrency(row.importeAbono)}</TableCell>
                                            <TableCell 
                                                className={cn(
                                                    "border-r border-zinc-100 text-right py-1.5 font-black text-[11px] relative group", 
                                                    row.tag === 'adelanto' ? "bg-blue-50/90 text-blue-900" :
                                                    row.tag === 'asumido' ? "bg-sky-50 text-sky-900" :
                                                    row.isRecovered ? "bg-purple-50 dark:bg-purple-950/20 text-purple-700 dark:text-purple-400" :
                                                    row.importeRecibido > 0 ? (row.importeRecibido >= row.importeAbono ? "bg-green-50/80 text-green-700" : "bg-amber-50/60 text-amber-700") : "bg-rose-50/60 text-rose-700",
                                                    isCristobal && "cursor-pointer hover:bg-blue-50 transition-colors"
                                                )}
                                                onClick={() => isCristobal && handleAdjustClick(row.num, row.importeRecibido > 0 ? row.importeRecibido : row.importeAbono, row.tag !== 'pendiente' ? (row.tag as PaymentAdjustmentTag) : undefined)}
                                            >
                                                <div className="flex items-center justify-end gap-1.5">
                                                    <span>{formatCurrency(row.importeRecibido)}</span>
                                                    {row.tag === 'adelanto' && (
                                                        <Badge variant="secondary" className="bg-blue-100 text-blue-900 border border-blue-300 text-[8px] font-black h-3.5 px-1 uppercase shrink-0 gap-0.5 flex items-center">
                                                            <ArrowUpRight className="h-2.5 w-2.5 text-blue-700 stroke-[2.5]" />
                                                            Adelanto
                                                        </Badge>
                                                    )}
                                                    {row.tag === 'asumido' && (
                                                        <Badge variant="secondary" className="bg-sky-100 text-sky-900 border border-sky-300 text-[8px] font-black h-3.5 px-1 uppercase shrink-0">
                                                            Asumido
                                                        </Badge>
                                                    )}
                                                    {row.isPenalty && (
                                                        <Badge className="bg-amber-600 text-white text-[7px] font-black h-3.5 px-1 uppercase shrink-0">EXTRA</Badge>
                                                    )}
                                                    {isCristobal && (
                                                        <PencilLine className="h-3 w-3 opacity-0 group-hover:opacity-100 text-blue-600 shrink-0 transition-opacity" />
                                                    )}
                                                </div>
                                            </TableCell>
                                            <TableCell className={cn(
                                                "text-center py-1.5 text-[9px] font-black uppercase",
                                                row.tag === 'adelanto' ? "text-blue-700 font-extrabold" :
                                                row.tag === 'asumido' ? "text-sky-700 font-extrabold" :
                                                row.isRecovered ? "text-purple-700 dark:text-purple-400" :
                                                row.status === 'MISSED' ? "text-rose-600" : row.status === 'PAID' ? "text-green-700" : "text-zinc-400"
                                            )}>
                                                {row.statusText}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                                <TableFooter className="bg-zinc-50/60 border-t-2 border-zinc-200">
                                    <TableRow className="hover:bg-zinc-50/60">
                                        <TableCell colSpan={3} className="text-right font-black text-zinc-400 text-[9px] uppercase py-2">Suma Total Recuperada</TableCell>
                                        <TableCell className="text-right font-black text-green-700 bg-green-50/60 text-xs py-2 px-3 border-l border-zinc-200">
                                            {formatCurrency(activeLoanDetails?.loan.payments.reduce((acc, p) => acc + (p.isReverted ? 0 : p.amount), 0) || 0)}
                                        </TableCell>
                                        <TableCell></TableCell>
                                    </TableRow>
                                </TableFooter>
                            </Table>
                        </div>
                    </ScrollArea>
                </div>
                <div className="p-3 border-t flex justify-end shrink-0 gap-2 bg-zinc-50/80">
                    <Button variant="secondary" onClick={() => setIsHistoryOpen(false)} className="font-black uppercase text-[9px] tracking-widest h-9 px-6 rounded-md border-zinc-300 bg-white shadow-sm">Cerrar Historial</Button>
                </div>
            </DialogContent>
        </Dialog>

        {/* DIALOG DE AJUSTE MANUAL (PARA CRISTOBAL) */}
        {activeLoanDetails && adjustData && (
            <ManualPaymentAdjustmentDialog
                isOpen={isAdjustDialogOpen}
                onOpenChange={setIsAdjustDialogOpen}
                loan={activeLoanDetails.loan}
                weekNumber={adjustData.weekNumber}
                currentAmount={adjustData.amount}
                currentTag={adjustData.tag}
                clientName={selectedClient?.name}
                appConfig={appConfig}
                onSuccess={() => {
                    refreshSingleLoan(activeLoanDetails.loan.id);
                }}
            />
        )}

        {/* DIALOG DE ELIMINAR SEMANA EXTRA (PARA CRISTOBAL) */}
        {activeLoanDetails && (
            <RemoveExtraWeekDialog
                isOpen={isRemoveExtraWeekOpen}
                onOpenChange={setIsRemoveExtraWeekOpen}
                loan={activeLoanDetails.loan}
                clientName={selectedClient?.name}
                onSuccess={() => {
                    refreshSingleLoan(activeLoanDetails.loan.id);
                }}
            />
        )}
    </div>
  );
}
