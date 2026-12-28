'use client';

import { useMemo, useState } from 'react';
import {
  Building2,
  Calendar,
  FileCheck2,
  FileDown,
  FileSpreadsheet,
  Filter,
  Loader2,
  Printer,
  Search,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { loadXLSX } from '@/lib/export-utils';
import { buildPaidLoansSignatureDoc } from '@/lib/paid-loans-pdf';
import {
  searchPaidLoansAction,
  type PaidLoanExportRow,
  type SearchPaidLoansResult,
} from '@/app/inicio/prestamos-pagados/actions';
import type { AppConfig, Localidad, Plaza, Promotora } from '@/lib/types';

interface PrestamosPagadosClientPageProps {
  plazas: Plaza[];
  localidades: Localidad[];
  promotoras: Promotora[];
  config: AppConfig | null;
}

function getTodayYmdMexico(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getFirstOfMonthYmdMexico(): string {
  const today = getTodayYmdMexico();
  return `${today.slice(0, 7)}-01`;
}

function formatYmdDMY(ymd: string): string {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return ymd || '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount || 0);
}

function sanitizeFilePart(value: string): string {
  return (value || 'TODOS')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function PrestamosPagadosClientPage({
  plazas,
  localidades,
  promotoras,
  config,
}: PrestamosPagadosClientPageProps) {
  const { appUser } = useAuth();
  const { toast } = useToast();

  const isRestrictedSupervisor = appUser?.role !== 'admin';
  const allowedPlazaIds = isRestrictedSupervisor
    ? appUser?.assignedPlazaIds || []
    : undefined;
  const allowedLocalidadIds = isRestrictedSupervisor
    ? appUser?.assignedLocalidadIds || []
    : undefined;

  const visiblePlazas = useMemo(() => {
    const filtered =
      allowedPlazaIds && allowedPlazaIds.length > 0
        ? plazas.filter((p) => allowedPlazaIds.includes(p.id))
        : plazas;
    return [...filtered].sort((a, b) => a.name.localeCompare(b.name));
  }, [plazas, allowedPlazaIds]);

  const locMap = useMemo(
    () => new Map(localidades.map((l) => [l.id, l])),
    [localidades]
  );

  const [selectedPlaza, setSelectedPlaza] = useState<string>('all');
  const [selectedPromotora, setSelectedPromotora] = useState<string>('all');
  const [startDate, setStartDate] = useState<string>(getFirstOfMonthYmdMexico);
  const [endDate, setEndDate] = useState<string>(getTodayYmdMexico);

  const [isSearching, setIsSearching] = useState(false);
  const [isExportingExcel, setIsExportingExcel] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [searchResult, setSearchResult] = useState<SearchPaidLoansResult | null>(null);

  const availablePromotoras = useMemo(() => {
    const list = promotoras.filter((prom) => {
      const loc = locMap.get(prom.localidadId);
      if (allowedPlazaIds && allowedPlazaIds.length > 0 && (!loc || !allowedPlazaIds.includes(loc.plazaId))) {
        return false;
      }
      if (allowedLocalidadIds && allowedLocalidadIds.length > 0 && !allowedLocalidadIds.includes(prom.localidadId)) {
        return false;
      }
      if (selectedPlaza !== 'all' && (!loc || loc.plazaId !== selectedPlaza)) {
        return false;
      }
      return true;
    });
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [promotoras, locMap, selectedPlaza, allowedPlazaIds, allowedLocalidadIds]);

  const handlePlazaChange = (value: string) => {
    setSelectedPlaza(value);
    setSelectedPromotora('all');
  };

  const handleSearchAndExport = async () => {
    if (!startDate || !endDate) {
      toast({
        variant: 'destructive',
        title: 'Fechas requeridas',
        description: 'Selecciona la fecha de inicio y la fecha final para consultar.',
      });
      return;
    }
    if (startDate > endDate) {
      toast({
        variant: 'destructive',
        title: 'Rango inválido',
        description: 'La fecha de inicio no puede ser mayor que la fecha final.',
      });
      return;
    }

    setIsSearching(true);
    try {
      const result = await searchPaidLoansAction({
        plazaId: selectedPlaza,
        promotoraId: selectedPromotora,
        startDate,
        endDate,
        allowedPlazaIds,
        allowedLocalidadIds,
      });

      if (!result.success) {
        toast({
          variant: 'destructive',
          title: 'Error en la consulta',
          description: result.message || 'No se pudo consultar la base de datos.',
        });
        return;
      }

      setSearchResult(result);

      if (result.rows.length === 0) {
        toast({
          title: 'Sin resultados',
          description:
            'No hay préstamos pagados/liquidados sin pendientes en el rango y filtros seleccionados.',
        });
        return;
      }

      setExportDialogOpen(true);
    } catch (error: any) {
      toast({
        variant: 'destructive',
        title: 'Error inesperado',
        description: error?.message || 'Ocurrió un error al buscar.',
      });
    } finally {
      setIsSearching(false);
    }
  };

  const buildFileLabel = () => {
    const plazaName =
      selectedPlaza === 'all'
        ? 'TODAS_PLAZAS'
        : visiblePlazas.find((p) => p.id === selectedPlaza)?.name || 'PLAZA';
    const promName =
      selectedPromotora === 'all'
        ? 'TODOS_GRUPOS'
        : availablePromotoras.find((p) => p.id === selectedPromotora)?.name || 'GRUPO';
    return `${sanitizeFilePart(plazaName)}_${sanitizeFilePart(promName)}_${startDate}_al_${endDate}`;
  };

  const handleExportExcel = async () => {
    if (!searchResult || searchResult.rows.length === 0) return;
    setIsExportingExcel(true);
    try {
      const XLSX = await loadXLSX();
      const excelRows = searchResult.rows.map((r: PaidLoanExportRow, idx: number) => ({
        '#': idx + 1,
        Plaza: r.plazaName,
        Localidad: r.localidadName,
        Grupo: r.promotoraName,
        'Fecha Liquidación': formatYmdDMY(r.paidOffDate),
        'Fecha Inicio Préstamo': formatYmdDMY(r.startDate),
        Estado: r.status,
        'Cliente (Nombre Completo)': r.clientName,
        'Teléfono Cliente': r.clientPhone,
        'Correo Cliente': r.clientEmail,
        'Calle Cliente': r.clientStreet,
        'Colonia Cliente': r.clientNeighborhood,
        'CP Cliente': r.clientPostalCode,
        'Ciudad Cliente': r.clientCity,
        'Garantías Cliente': r.clientGuarantee,
        'Aval (Nombre)': r.avalName,
        'Teléfono Aval': r.avalPhone,
        'Calle Aval': r.avalStreet,
        'Colonia Aval': r.avalNeighborhood,
        'CP Aval': r.avalPostalCode,
        'Ciudad Aval': r.avalCity,
        'Garantías Aval': r.avalGuarantees,
        'Plan de Préstamo': r.planName,
        'Plazo Base (Sem)': r.termInWeeks,
        'Semanas Totales': r.effectiveWeeks,
        'Tuvo Semana Extra': r.hadPenalty ? 'Sí' : 'No',
        'Monto Prestado': r.loanAmount,
        'Cuota Semanal': r.weeklyQuota,
        'Total Esperado': r.expectedTotal,
        'Total Pagado': r.totalPaid,
        'Saldo Pendiente': r.remainingBalance,
        Gestor: r.gestor,
        'ID Préstamo': r.loanId,
        'ID Cliente': r.clientId,
      }));

      const ws = XLSX.utils.json_to_sheet(excelRows);
      ws['!cols'] = [
        { wch: 5 },
        { wch: 18 },
        { wch: 20 },
        { wch: 24 },
        { wch: 16 },
        { wch: 18 },
        { wch: 16 },
        { wch: 34 },
        { wch: 16 },
        { wch: 28 },
        { wch: 28 },
        { wch: 22 },
        { wch: 10 },
        { wch: 18 },
        { wch: 36 },
        { wch: 30 },
        { wch: 16 },
        { wch: 26 },
        { wch: 20 },
        { wch: 10 },
        { wch: 18 },
        { wch: 36 },
        { wch: 20 },
        { wch: 14 },
        { wch: 14 },
        { wch: 14 },
        { wch: 15 },
        { wch: 14 },
        { wch: 15 },
        { wch: 15 },
        { wch: 14 },
        { wch: 18 },
        { wch: 24 },
        { wch: 24 },
      ];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Pagados_Liquidados');
      const fileName = `PRESTAMOS_PAG_LIQ_${buildFileLabel()}.xlsx`;
      XLSX.writeFile(wb, fileName);

      toast({
        title: 'Excel generado',
        description: `Se descargó ${fileName} con ${searchResult.rows.length} registro(s).`,
      });
    } catch (error: any) {
      toast({
        variant: 'destructive',
        title: 'Error al exportar Excel',
        description: error?.message || 'No se pudo generar el archivo Excel.',
      });
    } finally {
      setIsExportingExcel(false);
    }
  };

  const handleExportPdf = async () => {
    if (!searchResult || searchResult.rows.length === 0) return;
    setIsExportingPdf(true);
    try {
      const doc = await buildPaidLoansSignatureDoc({
        rows: searchResult.rows,
        startDate: searchResult.meta.startDate,
        endDate: searchResult.meta.endDate,
        queriedAt: searchResult.meta.queriedAt,
        businessName: config?.appName || 'CREDICONTROL',
        showLogo: Boolean(config?.weeklySheetShowLogo),
        logoUrl: config?.weeklySheetLogoUrl || '',
      });
      const fileName = `PRESTAMOS_PAG_LIQ_FIRMAS_${buildFileLabel()}.pdf`;
      doc.save(fileName);
      toast({
        title: 'PDF generado',
        description: `Se descargó ${fileName} (${searchResult.meta.totalGroups} grupo(s)).`,
      });
    } catch (error: any) {
      toast({
        variant: 'destructive',
        title: 'Error al exportar PDF',
        description: error?.message || 'No se pudo generar el PDF.',
      });
    } finally {
      setIsExportingPdf(false);
    }
  };

  return (
    <div className="container mx-auto py-6 space-y-6">
      <Card className="shadow-sm border-border">
        <CardHeader className="border-b bg-muted/30 pb-4">
          <CardTitle className="flex items-center gap-2 text-xl">
            <FileCheck2 className="h-5 w-5 text-primary" />
            Préstamos Pag/Liq
          </CardTitle>
          <CardDescription>
            Consulta préstamos pagados o liquidados sin fallas ni saldo pendiente. La base de datos solo se consulta al pulsar <strong>Buscar y Exportar</strong>.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-5 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="paid-plaza" className="text-xs font-bold uppercase tracking-wide flex items-center gap-1.5 text-muted-foreground">
                <Building2 className="h-3.5 w-3.5" /> Plaza
              </Label>
              <Select value={selectedPlaza} onValueChange={handlePlazaChange}>
                <SelectTrigger id="paid-plaza" className="h-10 font-medium">
                  <SelectValue placeholder="Todas las plazas" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todas las plazas</SelectItem>
                  {visiblePlazas.map((plaza) => (
                    <SelectItem key={plaza.id} value={plaza.id}>
                      {plaza.name.toUpperCase()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="paid-grupo" className="text-xs font-bold uppercase tracking-wide flex items-center gap-1.5 text-muted-foreground">
                <Users className="h-3.5 w-3.5" /> Grupo / Promotora
              </Label>
              <Select value={selectedPromotora} onValueChange={setSelectedPromotora}>
                <SelectTrigger id="paid-grupo" className="h-10 font-medium">
                  <SelectValue placeholder="Todos los grupos" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos los grupos</SelectItem>
                  {availablePromotoras.map((prom) => {
                    const loc = locMap.get(prom.localidadId);
                    return (
                      <SelectItem key={prom.id} value={prom.id}>
                        {prom.name.toUpperCase()}
                        {loc ? ` — ${loc.name.toUpperCase()}` : ''}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="paid-start" className="text-xs font-bold uppercase tracking-wide flex items-center gap-1.5 text-muted-foreground">
                <Calendar className="h-3.5 w-3.5" /> Fecha de inicio
              </Label>
              <Input
                id="paid-start"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="h-10 font-medium"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="paid-end" className="text-xs font-bold uppercase tracking-wide flex items-center gap-1.5 text-muted-foreground">
                <Calendar className="h-3.5 w-3.5" /> Fecha final
              </Label>
              <Input
                id="paid-end"
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="h-10 font-medium"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t">
            <p className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Filter className="h-3.5 w-3.5 shrink-0" />
              Filtra por fecha de liquidación/último pago y excluye créditos con fallas, condonados o saldo pendiente.
            </p>
            <Button
              type="button"
              onClick={handleSearchAndExport}
              disabled={isSearching}
              className="h-10 px-6 font-bold gap-2 shrink-0"
            >
              {isSearching ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Consultando...
                </>
              ) : (
                <>
                  <Search className="h-4 w-4" />
                  Buscar y Exportar
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>

      {!searchResult && !isSearching && (
        <Card className="border-dashed">
          <CardContent className="py-12 text-center space-y-2">
            <FileDown className="h-8 w-8 mx-auto text-muted-foreground/70" />
            <p className="text-sm font-semibold text-foreground">
              Listo para consultar
            </p>
            <p className="text-xs text-muted-foreground max-w-md mx-auto">
              Aún no se ha consultado ningún préstamo ni cliente para mantener esta pantalla rápida. Elige tus filtros y pulsa <strong>Buscar y Exportar</strong>.
            </p>
          </CardContent>
        </Card>
      )}

      {searchResult && searchResult.rows.length === 0 && !isSearching && (
        <Card>
          <CardContent className="py-10 text-center space-y-1.5">
            <p className="text-sm font-semibold text-foreground">
              No se encontraron préstamos pagados/liquidados sin pendientes
            </p>
            <p className="text-xs text-muted-foreground">
              Rango consultado: {formatYmdDMY(searchResult.meta.startDate)} al {formatYmdDMY(searchResult.meta.endDate)}.
            </p>
          </CardContent>
        </Card>
      )}

      {searchResult && searchResult.rows.length > 0 && (
        <Card className="shadow-sm border-border">
          <CardHeader className="border-b bg-muted/20 py-4">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
              <div>
                <CardTitle className="text-base font-bold">
                  Resultados encontrados: {searchResult.meta.totalLoans} préstamo(s) en {searchResult.meta.totalGroups} grupo(s)
                </CardTitle>
                <CardDescription className="text-xs mt-0.5 tabular-nums">
                  {formatYmdDMY(searchResult.meta.startDate)} al {formatYmdDMY(searchResult.meta.endDate)} · Monto prestado: {formatCurrency(searchResult.meta.totalLoanAmount)} · Total pagado: {formatCurrency(searchResult.meta.totalPaidAmount)}
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleExportExcel}
                  disabled={isExportingExcel}
                  className="h-9 font-bold gap-1.5"
                >
                  {isExportingExcel ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FileSpreadsheet className="h-4 w-4" />
                  )}
                  Exportar Excel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={handleExportPdf}
                  disabled={isExportingPdf}
                  className="h-9 font-bold gap-1.5 bg-zinc-900 hover:bg-zinc-800 text-white"
                >
                  {isExportingPdf ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Printer className="h-4 w-4" />
                  )}
                  Exportar PDF (Firmas)
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto max-h-[60dvh] overflow-y-auto overscroll-contain">
              <Table>
                <TableHeader className="sticky top-0 bg-muted/80 backdrop-blur-sm z-10">
                  <TableRow>
                    <TableHead className="w-[46px] text-center text-[10px] font-bold uppercase">#</TableHead>
                    <TableHead className="text-[10px] font-bold uppercase whitespace-nowrap">Fecha</TableHead>
                    <TableHead className="text-[10px] font-bold uppercase whitespace-nowrap">Plaza</TableHead>
                    <TableHead className="text-[10px] font-bold uppercase whitespace-nowrap">Grupo</TableHead>
                    <TableHead className="text-[10px] font-bold uppercase">Cliente</TableHead>
                    <TableHead className="text-[10px] font-bold uppercase whitespace-nowrap">Teléfono</TableHead>
                    <TableHead className="text-right text-[10px] font-bold uppercase whitespace-nowrap">Préstamo</TableHead>
                    <TableHead className="text-right text-[10px] font-bold uppercase whitespace-nowrap">Pagado</TableHead>
                    <TableHead className="text-center text-[10px] font-bold uppercase whitespace-nowrap">Estado</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {searchResult.rows.map((row, idx) => (
                    <TableRow key={row.loanId} className="text-xs">
                      <TableCell className="text-center tabular-nums text-muted-foreground">{idx + 1}</TableCell>
                      <TableCell className="tabular-nums whitespace-nowrap">{formatYmdDMY(row.paidOffDate)}</TableCell>
                      <TableCell className="whitespace-nowrap">{row.plazaName}</TableCell>
                      <TableCell className="whitespace-nowrap font-medium">{row.promotoraName}</TableCell>
                      <TableCell className="font-semibold uppercase">{row.clientName}</TableCell>
                      <TableCell className="tabular-nums whitespace-nowrap">{row.clientPhone || '—'}</TableCell>
                      <TableCell className="text-right tabular-nums whitespace-nowrap">{formatCurrency(row.loanAmount)}</TableCell>
                      <TableCell className="text-right tabular-nums font-semibold whitespace-nowrap">{formatCurrency(row.totalPaid)}</TableCell>
                      <TableCell className="text-center whitespace-nowrap text-[11px] font-semibold">{row.status}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}

      <Dialog open={exportDialogOpen} onOpenChange={setExportDialogOpen}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-base font-bold">
              ¿Cómo deseas exportar el listado?
            </DialogTitle>
            <DialogDescription className="text-xs">
              Se encontraron <strong>{searchResult?.meta.totalLoans || 0} préstamo(s)</strong> pagados/liquidados sin adeudo en <strong>{searchResult?.meta.totalGroups || 0} grupo(s)</strong>.
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-1 gap-3 py-2">
            <button
              type="button"
              disabled={isExportingExcel}
              onClick={async () => {
                await handleExportExcel();
                setExportDialogOpen(false);
              }}
              className="flex items-start gap-3.5 rounded-xl border-2 border-border p-4 text-left transition-all hover:border-primary hover:bg-primary/5 disabled:opacity-60"
            >
              <div className="mt-0.5 rounded-lg bg-muted p-2">
                {isExportingExcel ? (
                  <Loader2 className="h-5 w-5 animate-spin text-foreground" />
                ) : (
                  <FileSpreadsheet className="h-5 w-5 text-foreground" />
                )}
              </div>
              <div className="space-y-0.5">
                <p className="text-sm font-bold text-foreground">Exportar en Excel (.xlsx)</p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Listado completo con todos los datos disponibles del cliente, dirección, garantías, aval y detalles del préstamo.
                </p>
              </div>
            </button>

            <button
              type="button"
              disabled={isExportingPdf}
              onClick={async () => {
                await handleExportPdf();
                setExportDialogOpen(false);
              }}
              className="flex items-start gap-3.5 rounded-xl border-2 border-border p-4 text-left transition-all hover:border-primary hover:bg-primary/5 disabled:opacity-60"
            >
              <div className="mt-0.5 rounded-lg bg-muted p-2">
                {isExportingPdf ? (
                  <Loader2 className="h-5 w-5 animate-spin text-foreground" />
                ) : (
                  <Printer className="h-5 w-5 text-foreground" />
                )}
              </div>
              <div className="space-y-0.5">
                <p className="text-sm font-bold text-foreground">Exportar en PDF (Firmas por grupo)</p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  1 hoja por cada grupo (aunque tenga 1 solo cliente; crea más hojas si son muchos), con fecha de consulta, Fecha, Grupo, Cliente y espacio amplio para firma de recibido.
                </p>
              </div>
            </button>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setExportDialogOpen(false)}
            >
              Solo ver en pantalla
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
