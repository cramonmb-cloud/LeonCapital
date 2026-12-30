'use client';

import { useState, useMemo, useEffect, useDeferredValue } from 'react';
import { 
  ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, 
  Search, ArrowUpAZ, ArrowDownZA, MapPin, Users, Merge, X 
} from 'lucide-react';
import { Checkbox } from './ui/checkbox';
import { Badge } from './ui/badge';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { useRouter } from 'next/navigation';
import {
  DuplicateGroupsDialog,
  MergeClientsModal,
  detectDuplicateClientGroups,
} from './merge-clients-dialog';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import Link from 'next/link';
import type { Client, Loan, Localidad, Promotora, Personal } from '@/lib/types';
import { Input } from './ui/input';
import { cn, parseLocalDate } from '@/lib/utils';
import { useRealtimeData } from '@/hooks/use-realtime-data';

interface ClientsClientPageProps {
  initialClients: Client[];
  initialLoans: Loan[];
  initialLocalidades?: Localidad[];
  initialPromotoras?: Promotora[];
  initialPersonal?: Personal[];
}

export function ClientsClientPage({
  initialClients,
  initialLoans,
  initialLocalidades = [],
  initialPromotoras = [],
  initialPersonal = [],
}: ClientsClientPageProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<number | 'all'>(20);
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const { appUser } = useAuth();
  const { toast } = useToast();
  const router = useRouter();

  const isCristobalAdmin =
    appUser?.role === 'admin' &&
    (appUser?.username || '').trim().toUpperCase() === 'CRISTOBAL';

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [duplicatesDialogOpen, setDuplicatesDialogOpen] = useState(false);
  const [mergeModalClients, setMergeModalClients] = useState<Client[]>([]);
  const [mergeModalOpen, setMergeModalOpen] = useState(false);

  const { data } = useRealtimeData(
    {
      clients: initialClients,
      loans: initialLoans,
      localidades: initialLocalidades,
      promotoras: initialPromotoras,
      personal: initialPersonal,
    },
    {
      enabledCollections: ['clients', 'loans', 'localidades', 'promotoras', 'personal'],
    }
  );

  const clients = data?.clients ?? initialClients;
  const loans = data?.loans ?? initialLoans;
  const localidades = data?.localidades ?? initialLocalidades;
  const promotoras = data?.promotoras ?? initialPromotoras;
  const personal = data?.personal ?? initialPersonal;

  // Conteo de préstamos y mapas de catálogos indexados en O(L + P)
  const { clientLastActiveMap, loanCountByClient } = useMemo(() => {
    const map = new Map<
      string,
      { localidadName: string; promotoraName: string; personalName?: string }
    >();
    const counts = new Map<string, number>();

    const promById = new Map<string, Promotora>();
    for (const p of promotoras) promById.set(p.id, p);
    const locById = new Map<string, Localidad>();
    for (const l of localidades) locById.set(l.id, l);
    const personalById = new Map<string, Personal>();
    for (const per of personal) personalById.set(per.id, per);

    // En una sola pasada determinamos conteo total y préstamo activo más reciente por cliente
    const newestActiveByClient = new Map<string, { loan: Loan; time: number }>();
    for (const loan of loans) {
      counts.set(loan.clientId, (counts.get(loan.clientId) || 0) + 1);
      if (loan.status === 'Active' || loan.status === 'Overdue') {
        const time = loan.startDate ? parseLocalDate(loan.startDate).getTime() : 0;
        const currentNewest = newestActiveByClient.get(loan.clientId);
        if (!currentNewest || time > currentNewest.time) {
          newestActiveByClient.set(loan.clientId, { loan, time });
        }
      }
    }

    newestActiveByClient.forEach(({ loan: newest }, clientId) => {
      if (newest.promotoraId) {
        const prom = promById.get(newest.promotoraId);
        if (prom) {
          const loc = locById.get(prom.localidadId);
          const pers = prom.personalId ? personalById.get(prom.personalId) : undefined;
          map.set(clientId, {
            localidadName: loc ? loc.name : '—',
            promotoraName: prom.name,
            personalName: pers ? `${pers.nombre} ${pers.apellidoPaterno}` : undefined,
          });
        }
      }
    });

    return { clientLastActiveMap: map, loanCountByClient: counts };
  }, [loans, promotoras, localidades, personal]);

  const filteredClients = useMemo(() => {
    let list = clients;
    if (deferredSearchTerm) {
      const term = deferredSearchTerm.toLowerCase().trim();
      list = clients.filter((client) => {
        const activeInfo = clientLastActiveMap.get(client.id);
        return (
          (client.name || '').toLowerCase().includes(term) ||
          (client.street || '').toLowerCase().includes(term) ||
          (client.neighborhood || '').toLowerCase().includes(term) ||
          (client.phone || '').includes(term) ||
          (activeInfo?.localidadName || '').toLowerCase().includes(term) ||
          (activeInfo?.promotoraName || '').toLowerCase().includes(term) ||
          (activeInfo?.personalName || '').toLowerCase().includes(term)
        );
      });
    }
    return [...list].sort((a, b) => {
      const nameA = a.name || '';
      const nameB = b.name || '';
      const comp = nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
      return sortOrder === 'asc' ? comp : -comp;
    });
  }, [deferredSearchTerm, clients, sortOrder, clientLastActiveMap]);

  const totalItems = filteredClients.length;
  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(totalItems / (pageSize as number)));
  const actualPage = Math.min(Math.max(1, currentPage), totalPages);

  const visibleClients = useMemo(() => {
    if (pageSize === 'all') return filteredClients;
    const start = (actualPage - 1) * (pageSize as number);
    return filteredClients.slice(start, start + (pageSize as number));
  }, [filteredClients, actualPage, pageSize]);

  // Reset to page 1 when search, page size, or sorting changes
  useEffect(() => {
    setCurrentPage(1);
  }, [deferredSearchTerm, pageSize, sortOrder]);

  const getClientLoanCount = (clientId: string) => {
    return loanCountByClient.get(clientId) || 0;
  };

  const toggleSortOrder = () => {
    setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
  };

  const duplicateGroups = useMemo(() => {
    if (!isCristobalAdmin) return [];
    return detectDuplicateClientGroups(clients, loanCountByClient);
  }, [isCristobalAdmin, clients, loanCountByClient]);

  const toggleSelectClient = (clientId: string) => {
    setSelectedIds((prev) =>
      prev.includes(clientId) ? prev.filter((id) => id !== clientId) : [...prev, clientId]
    );
  };

  const openMergeForSelected = () => {
    const picked = clients.filter((c) => selectedIds.includes(c.id));
    if (picked.length < 2) return;
    setMergeModalClients(picked);
    setMergeModalOpen(true);
  };

  const renderPagination = (position: 'top' | 'bottom') => {
    if (totalItems === 0) return null;

    const getPageNumbers = () => {
      if (totalPages <= 7) {
        return Array.from({ length: totalPages }, (_, i) => i + 1);
      }
      if (actualPage <= 4) {
        return [1, 2, 3, 4, 5, '...', totalPages];
      }
      if (actualPage >= totalPages - 3) {
        return [1, '...', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
      }
      return [1, '...', actualPage - 1, actualPage, actualPage + 1, '...', totalPages];
    };

    const pageNumbers = getPageNumbers();
    const startItem = pageSize === 'all' ? 1 : (actualPage - 1) * (pageSize as number) + 1;
    const endItem = pageSize === 'all' ? totalItems : Math.min(actualPage * (pageSize as number), totalItems);

    return (
      <div
        className={cn(
          'flex flex-col sm:flex-row items-center justify-between gap-3 bg-white/90 dark:bg-zinc-900/90 border border-slate-200/80 dark:border-zinc-800 p-2.5 rounded-xl shadow-xs',
          position === 'top' ? 'mb-3' : 'mt-4'
        )}
      >
        {/* Resumen */}
        <div className="text-[11px] text-muted-foreground font-bold flex items-center gap-1.5">
          {pageSize === 'all' ? (
            <>
              Mostrando todos los <span className="font-extrabold text-foreground">{totalItems}</span> clientes
            </>
          ) : (
            <>
              Mostrando <span className="font-extrabold text-foreground">{startItem}</span> -{' '}
              <span className="font-extrabold text-foreground">{endItem}</span> de{' '}
              <span className="font-extrabold text-foreground">{totalItems}</span> clientes
            </>
          )}
        </div>

        {/* Selector de tamaño y navegación */}
        <div className="flex flex-wrap items-center gap-3">
          {/* Selector de tamaño de página: 20, 40, 100, todo */}
          <div className="flex items-center gap-1.5">
            <span className="text-[9px] uppercase text-muted-foreground font-black tracking-wider">Mostrar:</span>
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-100/70 dark:bg-zinc-800 p-0.5">
              {([20, 40, 100, 'all'] as const).map((size) => {
                const isSelected = pageSize === size;
                return (
                  <button
                    key={size}
                    type="button"
                    onClick={() => setPageSize(size)}
                    className={cn(
                      'px-2.5 py-0.5 text-xs font-black rounded-md transition-all',
                      isSelected
                        ? 'bg-white dark:bg-zinc-700 text-blue-700 dark:text-blue-400 shadow-xs'
                        : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white hover:bg-white/50'
                    )}
                  >
                    {size === 'all' ? 'Todo' : size}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Botones de navegación si no es 'all' y hay más de 1 página */}
          {pageSize !== 'all' && totalPages > 1 && (
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon"
                onClick={() => setCurrentPage(1)}
                disabled={actualPage === 1}
                className="h-7 w-7 rounded-lg text-slate-600 dark:text-zinc-300"
                title="Primera página"
              >
                <ChevronsLeft className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={actualPage === 1}
                className="h-7 w-7 rounded-lg text-slate-600 dark:text-zinc-300"
                title="Página anterior"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </Button>

              <div className="flex items-center gap-1 px-0.5">
                {pageNumbers.map((pageNum, idx) => {
                  if (pageNum === '...') {
                    return (
                      <span key={`ellipsis-${idx}`} className="px-1 text-xs text-muted-foreground font-bold">
                        ...
                      </span>
                    );
                  }
                  const isCurrent = pageNum === actualPage;
                  return (
                    <button
                      key={pageNum}
                      type="button"
                      onClick={() => setCurrentPage(pageNum as number)}
                      className={cn(
                        'h-7 min-w-[28px] px-1.5 text-xs font-black rounded-lg transition-all',
                        isCurrent
                          ? 'bg-blue-600 text-white shadow-xs'
                          : 'hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-300 font-bold'
                      )}
                    >
                      {pageNum}
                    </button>
                  );
                })}
              </div>

              <Button
                variant="outline"
                size="icon"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={actualPage === totalPages}
                className="h-7 w-7 rounded-lg text-slate-600 dark:text-zinc-300"
                title="Página siguiente"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={() => setCurrentPage(totalPages)}
                disabled={actualPage === totalPages}
                className="h-7 w-7 rounded-lg text-slate-600 dark:text-zinc-300"
                title="Última página"
              >
                <ChevronsRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div className="space-y-1">
            <CardTitle>Lista de Clientes</CardTitle>
            <CardDescription>
              {searchTerm
                ? `Mostrando ${filteredClients.length} de ${clients.length} clientes.`
                : `Un total de ${clients.length} clientes registrados.`}
            </CardDescription>
          </div>
          {isCristobalAdmin && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDuplicatesDialogOpen(true)}
              className="h-9 rounded-xl font-bold text-xs gap-2 self-start sm:self-auto"
            >
              <Merge className="h-3.5 w-3.5" />
              <span>Posibles duplicados</span>
              <Badge
                variant={duplicateGroups.length > 0 ? 'default' : 'secondary'}
                className="h-5 px-1.5 text-[10px] font-black"
              >
                {duplicateGroups.length}
              </Badge>
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <div className="mb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative max-w-sm flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
              <Input
                placeholder="Buscar cliente por nombre, dirección, localidad o promotora..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-9 uppercase text-xs font-bold rounded-xl"
              />
            </div>

            {isCristobalAdmin && selectedIds.length > 0 && (
              <div className="flex items-center gap-2 rounded-xl border border-primary/40 bg-primary/5 px-3 py-1.5">
                <span className="text-xs font-bold text-foreground">
                  {selectedIds.length} seleccionado{selectedIds.length === 1 ? '' : 's'}
                </span>
                <Button
                  type="button"
                  size="sm"
                  disabled={selectedIds.length < 2}
                  onClick={openMergeForSelected}
                  className="h-7 text-[11px] font-bold gap-1"
                >
                  <Merge className="h-3.5 w-3.5" />
                  Unificar seleccionados
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => setSelectedIds([])}
                  className="h-7 w-7"
                  title="Limpiar selección"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}
          </div>

          {/* Paginación Superior */}
          {renderPagination('top')}

          <div className="rounded-xl border border-border/60 overflow-hidden bg-white dark:bg-zinc-900 shadow-xs">
            <Table>
              <TableHeader className="bg-zinc-50 dark:bg-zinc-800/60 border-b border-border/60">
                <TableRow>
                  {isCristobalAdmin && (
                    <TableHead className="w-10 py-2 text-center" title="Seleccionar para unificar">
                      <Merge className="h-3.5 w-3.5 mx-auto text-muted-foreground" />
                    </TableHead>
                  )}
                  <TableHead className="font-extrabold text-[10px] uppercase py-2">
                    <button
                      type="button"
                      onClick={toggleSortOrder}
                      className="flex items-center gap-1.5 hover:text-blue-600 transition-colors uppercase font-extrabold"
                      title="Ordenar alfabéticamente (A-Z / Z-A)"
                    >
                      <span>Nombre</span>
                      {sortOrder === 'asc' ? (
                        <ArrowUpAZ className="h-3.5 w-3.5 text-blue-600" />
                      ) : (
                        <ArrowDownZA className="h-3.5 w-3.5 text-blue-600" />
                      )}
                    </button>
                  </TableHead>
                  <TableHead className="font-extrabold text-[10px] uppercase py-2">
                    Localidad
                  </TableHead>
                  <TableHead className="font-extrabold text-[10px] uppercase py-2">
                    Promotora
                  </TableHead>
                  <TableHead className="hidden lg:table-cell font-extrabold text-[10px] uppercase py-2">
                    Dirección
                  </TableHead>
                  <TableHead className="hidden md:table-cell font-extrabold text-[10px] uppercase py-2">
                    Teléfono
                  </TableHead>
                  <TableHead className="font-extrabold text-[10px] uppercase py-2 text-center">
                    Préstamos
                  </TableHead>
                  <TableHead className="text-right font-extrabold text-[10px] uppercase py-2">
                    <span>Acciones</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleClients.map((client) => {
                  const activeInfo = clientLastActiveMap.get(client.id);

                  return (
                    <TableRow key={client.id} className={cn('hover:bg-zinc-50/80 dark:hover:bg-zinc-800/40', isCristobalAdmin && selectedIds.includes(client.id) && 'bg-primary/5')}>
                      {isCristobalAdmin && (
                        <TableCell className="text-center py-2">
                          <Checkbox
                            checked={selectedIds.includes(client.id)}
                            onCheckedChange={() => toggleSelectClient(client.id)}
                            aria-label={`Seleccionar ${client.name} para unificar`}
                          />
                        </TableCell>
                      )}
                      {/* Nombre y Avatar */}
                      <TableCell className="font-medium">
                        <div className="flex items-center gap-3">
                          <Avatar className="h-8 w-8">
                            <AvatarImage src={client.avatarUrl} alt={client.name} />
                            <AvatarFallback>{client.name.charAt(0)}</AvatarFallback>
                          </Avatar>
                          <Link
                            href={`/inicio/clientes/${client.id}`}
                            className="hover:underline uppercase font-bold text-xs text-foreground"
                          >
                            {client.name}
                          </Link>
                        </div>
                      </TableCell>

                      {/* Localidad del último préstamo activo */}
                      <TableCell className="py-2.5">
                        {activeInfo ? (
                          <div className="flex items-center gap-1.5 font-bold text-xs uppercase text-foreground">
                            <MapPin className="h-3.5 w-3.5 text-blue-600 shrink-0" />
                            <span className="truncate max-w-[130px]">{activeInfo.localidadName}</span>
                          </div>
                        ) : (
                          <span className="text-[10px] text-muted-foreground/60 italic font-medium">
                            Sin activo
                          </span>
                        )}
                      </TableCell>

                      {/* Promotora del último préstamo activo */}
                      <TableCell className="py-2.5">
                        {activeInfo ? (
                          <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-1.5 font-black text-xs uppercase text-emerald-700 dark:text-emerald-400">
                              <Users className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                              <span>{activeInfo.promotoraName}</span>
                            </div>
                            {activeInfo.personalName && (
                              <span className="text-[10px] text-muted-foreground font-semibold truncate max-w-[150px]">
                                {activeInfo.personalName}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-[10px] text-muted-foreground/60 italic font-medium">—</span>
                        )}
                      </TableCell>

                      {/* Dirección */}
                      <TableCell className="hidden lg:table-cell text-muted-foreground uppercase text-[10px] font-medium">
                        {client.street}, {client.neighborhood}
                      </TableCell>

                      {/* Teléfono */}
                      <TableCell className="hidden md:table-cell text-muted-foreground text-xs">
                        {client.phone}
                      </TableCell>

                      {/* Total Préstamos */}
                      <TableCell className="text-xs font-bold text-center">
                        {getClientLoanCount(client.id)}
                      </TableCell>

                      {/* Acciones */}
                      <TableCell className="text-right">
                        <Button
                          asChild
                          variant="outline"
                          size="sm"
                          className="h-7 text-[10px] font-bold uppercase rounded-lg"
                        >
                          <Link href={`/inicio/clientes/${client.id}`}>Ver detalles</Link>
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}

                {visibleClients.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={isCristobalAdmin ? 8 : 7}
                      className="h-24 text-center text-xs text-muted-foreground font-bold uppercase"
                    >
                      No se encontraron clientes que coincidan con la búsqueda.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          {/* Paginación Inferior */}
          {renderPagination('bottom')}
        </CardContent>
      </Card>

      {isCristobalAdmin && appUser && (
        <>
          <DuplicateGroupsDialog
            open={duplicatesDialogOpen}
            onOpenChange={setDuplicatesDialogOpen}
            groups={duplicateGroups}
            loanCountByClient={loanCountByClient}
            clientLastActiveMap={clientLastActiveMap}
            onSelectGroupToMerge={(groupClients) => {
              setDuplicatesDialogOpen(false);
              setMergeModalClients(groupClients);
              setMergeModalOpen(true);
            }}
          />
          <MergeClientsModal
            open={mergeModalOpen}
            onOpenChange={setMergeModalOpen}
            clientsToMerge={mergeModalClients}
            loanCountByClient={loanCountByClient}
            clientLastActiveMap={clientLastActiveMap}
            actorUserId={appUser.id}
            onMerged={({ message }) => {
              setSelectedIds([]);
              setMergeModalClients([]);
              toast({ title: 'Clientes unificados', description: message });
              router.refresh();
            }}
            onError={(message) => {
              toast({ variant: 'destructive', title: 'Error al unificar', description: message });
            }}
          />
        </>
      )}
    </div>
  );
}