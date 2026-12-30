'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Loader2,
  MapPin,
  Merge,
  Phone,
  Search,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Label } from '@/components/ui/label';
import { cn, normalizePersonName } from '@/lib/utils';
import type { Client } from '@/lib/types';
import { mergeSelectedClientsAction } from '@/app/inicio/clientes/actions';

export interface DuplicateClientGroup {
  key: string;
  reason: 'Nombre + Teléfono + Domicilio' | 'Nombre + Teléfono' | 'Nombre + Domicilio' | 'Nombre completo';
  isSimilarName: boolean;
  clients: Client[];
}

function normalizeTextBasic(raw: string): string {
  return normalizePersonName(raw);
}

function normalizeNameBasic(raw: string): string {
  return normalizeTextBasic(raw);
}

function normalizeAddressKey(c: Client): string {
  const street = normalizeTextBasic(c.street || '');
  const col = normalizeTextBasic(c.neighborhood || '');
  if (!street && !col) return '';
  return `${street}|${col}`;
}

function addressesMatch(a: Client, b: Client): boolean {
  const streetA = normalizeTextBasic(a.street || '');
  const streetB = normalizeTextBasic(b.street || '');
  const colA = normalizeTextBasic(a.neighborhood || '');
  const colB = normalizeTextBasic(b.neighborhood || '');
  if (streetA && streetB && streetA === streetB) return true;
  if (colA && colB && colA === colB && streetA && streetB && (streetA.includes(streetB) || streetB.includes(streetA))) {
    return true;
  }
  return Boolean(normalizeAddressKey(a) && normalizeAddressKey(a) === normalizeAddressKey(b));
}

function normalizeNameLoose(raw: string): string {
  const basic = normalizeNameBasic(raw);
  if (!basic) return '';
  return basic
    .split(' ')
    .map((w) => (w.length > 4 && w.endsWith('S') ? w.slice(0, -1) : w))
    .join(' ');
}

function normalizePhone10(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  const last10 = digits.slice(-10);
  // Ignore dummy phones like 0000000000 or 1111111111
  if (/^(\d)\1{9}$/.test(last10)) return '';
  return last10;
}

function clientCompletenessScore(c: Client, loanCount: number): number {
  let score = 0;
  if ((c.phone || '').trim()) score += 2;
  if ((c.street || '').trim()) score += 2;
  if ((c.neighborhood || '').trim()) score += 2;
  if ((c.postalCode || '').trim()) score += 1;
  if ((c.city || '').trim()) score += 1;
  if ((c.guarantee || '').trim()) score += 2;
  if ((c.endorsement || '').trim()) score += 2;
  if ((c.email || '').trim() && !c.email.endsWith('@example.com')) score += 1;
  return score * 10 + loanCount;
}

export function detectDuplicateClientGroups(
  clients: Client[],
  loanCountByClient: Map<string, number>
): DuplicateClientGroup[] {
  const n = clients.length;
  if (n < 2) return [];

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const pairFlags = new Map<string, { exact: boolean; phone: boolean; address: boolean }>();
  const mergeFlags = (
    a: number,
    b: number,
    flags: { exact: boolean; phone: boolean; address: boolean }
  ) => {
    const ra = find(a);
    const rb = find(b);
    union(ra, rb);
    const root = find(a);
    const cur = pairFlags.get(String(root)) || { exact: true, phone: false, address: false };
    const other = pairFlags.get(String(ra === root ? rb : ra));
    pairFlags.set(String(root), {
      exact: (other ? other.exact : true) && cur.exact && flags.exact,
      phone: Boolean(other?.phone) || cur.phone || flags.phone,
      address: Boolean(other?.address) || cur.address || flags.address,
    });
  };

  // Strict rule: FULL NAME must match (exact normalized, or plural/accent/ñ variant).
  // Phone and address NEVER create a duplicate group on their own; they act as extra confirmation.
  const byName = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const loose = normalizeNameLoose(clients[i].name);
    if (!loose || loose.split(' ').length < 2) continue;
    const list = byName.get(loose) || [];
    list.push(i);
    byName.set(loose, list);
  }

  byName.forEach((indices) => {
    if (indices.length < 2) return;
    for (let i = 0; i < indices.length; i++) {
      for (let j = i + 1; j < indices.length; j++) {
        const idxA = indices[i];
        const idxB = indices[j];
        const ca = clients[idxA];
        const cb = clients[idxB];
        const exact = normalizeNameBasic(ca.name) === normalizeNameBasic(cb.name);
        const phoneA = normalizePhone10(ca.phone);
        const phoneB = normalizePhone10(cb.phone);
        const samePhone = Boolean(phoneA && phoneB && phoneA === phoneB);
        const sameAddress = addressesMatch(ca, cb);
        mergeFlags(idxA, idxB, { exact, phone: samePhone, address: sameAddress });
      }
    }
  });

  const clusters = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = clusters.get(root) || [];
    list.push(i);
    clusters.set(root, list);
  }

  const reasonRank = (r: DuplicateClientGroup['reason']) =>
    r === 'Nombre + Teléfono + Domicilio'
      ? 0
      : r === 'Nombre + Teléfono'
      ? 1
      : r === 'Nombre + Domicilio'
      ? 2
      : 3;

  const results: DuplicateClientGroup[] = [];
  clusters.forEach((indices, root) => {
    if (indices.length < 2) return;
    const flags = pairFlags.get(String(root)) || { exact: true, phone: false, address: false };
    const reasonLabel: DuplicateClientGroup['reason'] =
      flags.phone && flags.address
        ? 'Nombre + Teléfono + Domicilio'
        : flags.phone
        ? 'Nombre + Teléfono'
        : flags.address
        ? 'Nombre + Domicilio'
        : 'Nombre completo';

    const members = indices
      .map((idx) => clients[idx])
      .sort(
        (a, b) =>
          clientCompletenessScore(b, loanCountByClient.get(b.id) || 0) -
          clientCompletenessScore(a, loanCountByClient.get(a.id) || 0)
      );

    results.push({
      key: members.map((m) => m.id).sort().join('|'),
      reason: reasonLabel,
      isSimilarName: !flags.exact,
      clients: members,
    });
  });

  results.sort(
    (a, b) =>
      reasonRank(a.reason) - reasonRank(b.reason) ||
      (a.clients[0].name || '').localeCompare(b.clients[0].name || '', 'es')
  );

  return results;
}

const COMPARE_FIELDS: Array<{ key: keyof Omit<Client, 'id'>; label: string }> = [
  { key: 'name', label: 'Nombre completo' },
  { key: 'phone', label: 'Teléfono' },
  { key: 'street', label: 'Calle' },
  { key: 'neighborhood', label: 'Colonia' },
  { key: 'postalCode', label: 'CP' },
  { key: 'city', label: 'Ciudad' },
  { key: 'guarantee', label: 'Garantías cliente' },
  { key: 'endorsement', label: 'Aval y garantías aval' },
  { key: 'email', label: 'Correo' },
];

interface MergeClientsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientsToMerge: Client[];
  loanCountByClient: Map<string, number>;
  clientLastActiveMap: Map<string, { localidadName: string; promotoraName: string }>;
  actorUserId: string;
  onMerged: (result: { primaryClientId: string; message: string }) => void;
  onError: (message: string) => void;
}

export function MergeClientsModal({
  open,
  onOpenChange,
  clientsToMerge,
  loanCountByClient,
  clientLastActiveMap,
  actorUserId,
  onMerged,
  onError,
}: MergeClientsModalProps) {
  const sortedClients = useMemo(() => {
    return [...clientsToMerge].sort(
      (a, b) =>
        clientCompletenessScore(b, loanCountByClient.get(b.id) || 0) -
        clientCompletenessScore(a, loanCountByClient.get(a.id) || 0)
    );
  }, [clientsToMerge, loanCountByClient]);

  const [primaryId, setPrimaryId] = useState<string>('');
  const [fieldChoices, setFieldChoices] = useState<Partial<Record<keyof Omit<Client, 'id'>, string>>>({});
  const [isMerging, setIsMerging] = useState(false);

  useEffect(() => {
    if (open && sortedClients.length > 0) {
      setPrimaryId(sortedClients[0].id);
      setFieldChoices({});
    }
  }, [open, sortedClients]);

  const conflictingFields = useMemo(() => {
    if (sortedClients.length < 2) return [];
    return COMPARE_FIELDS.map(({ key, label }) => {
      const uniqueValues = Array.from(
        new Set(
          sortedClients
            .map((c) => String(c[key] || '').trim())
            .filter((v) => v !== '')
        )
      );
      return { key, label, values: uniqueValues };
    }).filter((f) => f.values.length > 1);
  }, [sortedClients]);

  const duplicateClients = useMemo(
    () => sortedClients.filter((c) => c.id !== primaryId),
    [sortedClients, primaryId]
  );

  const loansToMove = duplicateClients.reduce(
    (sum, c) => sum + (loanCountByClient.get(c.id) || 0),
    0
  );
  const totalCombinedLoans = sortedClients.reduce(
    (sum, c) => sum + (loanCountByClient.get(c.id) || 0),
    0
  );

  const primaryClient = sortedClients.find((c) => c.id === primaryId) || sortedClients[0];

  const handleConfirm = async () => {
    if (!primaryId || duplicateClients.length === 0) return;
    setIsMerging(true);
    try {
      const mergedFields: Partial<Omit<Client, 'id'>> = {};
      for (const f of conflictingFields) {
        const chosen = fieldChoices[f.key];
        if (chosen && chosen.trim() !== '') {
          mergedFields[f.key] = chosen;
        }
      }
      const res = await mergeSelectedClientsAction({
        primaryClientId: primaryId,
        duplicateClientIds: duplicateClients.map((d) => d.id),
        actorUserId,
        mergedFields,
      });
      if (res.success) {
        onMerged({ primaryClientId: primaryId, message: res.message });
        onOpenChange(false);
      } else {
        onError(res.message);
      }
    } catch (e: any) {
      onError(e?.message || 'Error inesperado al unificar clientes.');
    } finally {
      setIsMerging(false);
    }
  };

  if (sortedClients.length < 2) return null;

  return (
    <Dialog open={open} onOpenChange={(next) => !isMerging && onOpenChange(next)}>
      <DialogContent className="sm:max-w-[740px] max-h-[88dvh] overflow-y-auto overscroll-contain">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-bold">
            <Merge className="h-4 w-4 text-primary" />
            Unificar {sortedClients.length} fichas de cliente
          </DialogTitle>
          <DialogDescription className="text-xs">
            Elige qué ficha se conservará como <strong>Principal</strong>. Los préstamos y movimientos de las demás fichas se moverán a ella y las fichas duplicadas serán eliminadas.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <RadioGroup value={primaryId} onValueChange={setPrimaryId} className="space-y-2.5">
            {sortedClients.map((c) => {
              const isPrimary = c.id === primaryId;
              const info = clientLastActiveMap.get(c.id);
              const lCount = loanCountByClient.get(c.id) || 0;
              return (
                <div
                  key={c.id}
                  onClick={() => setPrimaryId(c.id)}
                  className={cn(
                    'rounded-xl border-2 p-3 cursor-pointer transition-all',
                    isPrimary
                      ? 'border-primary bg-primary/5'
                      : 'border-border hover:border-foreground/25 bg-card'
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <RadioGroupItem value={c.id} id={`primary-${c.id}`} className="mt-0.5 shrink-0" />
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Label htmlFor={`primary-${c.id}`} className="text-xs font-black uppercase cursor-pointer">
                            {c.name}
                          </Label>
                          {isPrimary ? (
                            <Badge className="text-[9px] h-4 px-1.5 uppercase">Se conserva (Principal)</Badge>
                          ) : (
                            <Badge variant="outline" className="text-[9px] h-4 px-1.5 uppercase text-muted-foreground">
                              Se absorbe y elimina
                            </Badge>
                          )}
                        </div>
                        <p className="text-[10px] font-mono text-muted-foreground break-all">ID: {c.id}</p>
                        <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <Phone className="h-3 w-3" /> {c.phone || 'Sin teléfono'}
                          </span>
                          <span className="inline-flex items-center gap-1 uppercase">
                            <MapPin className="h-3 w-3" />
                            {c.street || c.neighborhood
                              ? `${c.street || ''}${c.street && c.neighborhood ? ', ' : ''}${c.neighborhood || ''}`
                              : 'Sin dirección'}
                          </span>
                          {info && (
                            <span className="inline-flex items-center gap-1 uppercase font-semibold text-foreground">
                              <Users className="h-3 w-3" /> {info.promotoraName} ({info.localidadName})
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <Badge variant="secondary" className="shrink-0 text-[10px] font-bold">
                      {lCount} préstamo{lCount === 1 ? '' : 's'}
                    </Badge>
                  </div>
                </div>
              );
            })}
          </RadioGroup>

          {conflictingFields.length > 0 && (
            <div className="rounded-xl border border-border p-3 space-y-3 bg-muted/20">
              <p className="text-xs font-bold text-foreground">
                Datos diferentes (opcional: elige qué valor conservar)
              </p>
              <div className="space-y-2.5">
                {conflictingFields.map((field) => {
                  const defaultVal = String(primaryClient?.[field.key] || '').trim() || field.values[0];
                  const selectedVal = fieldChoices[field.key] ?? defaultVal;
                  return (
                    <div key={field.key} className="space-y-1">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                        {field.label}
                      </p>
                      <div className="flex flex-col sm:flex-row sm:flex-wrap gap-1.5">
                        {field.values.map((val, idx) => {
                          const active = selectedVal === val;
                          return (
                            <button
                              key={`${field.key}-${idx}`}
                              type="button"
                              onClick={() =>
                                setFieldChoices((prev) => ({ ...prev, [field.key]: val }))
                              }
                              className={cn(
                                'text-left text-[11px] rounded-lg border px-2.5 py-1.5 transition-all flex items-start gap-1.5 max-w-full',
                                active
                                  ? 'border-primary bg-primary/10 font-bold text-foreground'
                                  : 'border-border bg-background text-muted-foreground hover:text-foreground'
                              )}
                            >
                              {active && <Check className="h-3 w-3 mt-0.5 shrink-0 text-primary" />}
                              <span className="whitespace-pre-wrap break-words uppercase">{val}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2.5 flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <p className="leading-snug">
              Se conservará <strong>{primaryClient?.name}</strong> (total final: <strong>{totalCombinedLoans} préstamo(s)</strong>). Se moverán <strong>{loansToMove} préstamo(s)</strong> y se eliminarán <strong>{duplicateClients.length} ficha(s) duplicada(s)</strong>. Esta acción no afecta saldos ni pagos y deja registro en bitácora.
            </p>
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={isMerging}>
            Cancelar
          </Button>
          <Button type="button" size="sm" onClick={handleConfirm} disabled={isMerging} className="gap-1.5 font-bold">
            {isMerging ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Unificando...
              </>
            ) : (
              <>
                <Merge className="h-4 w-4" />
                Unificar clientes
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface DuplicateGroupsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: DuplicateClientGroup[];
  loanCountByClient: Map<string, number>;
  clientLastActiveMap: Map<string, { localidadName: string; promotoraName: string }>;
  onSelectGroupToMerge: (clients: Client[]) => void;
}

export function DuplicateGroupsDialog({
  open,
  onOpenChange,
  groups,
  loanCountByClient,
  clientLastActiveMap,
  onSelectGroupToMerge,
}: DuplicateGroupsDialogProps) {
  const [filter, setFilter] = useState('');

  const filtered = useMemo(() => {
    const q = normalizeNameBasic(filter);
    if (!q) return groups;
    return groups.filter((g) =>
      g.clients.some(
        (c) =>
          normalizeNameBasic(c.name).includes(q) ||
          (c.phone || '').includes(filter.trim())
      )
    );
  }, [groups, filter]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[680px] max-h-[85dvh] overflow-y-auto overscroll-contain">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-bold">
            <Users className="h-4 w-4 text-primary" />
            Posibles clientes duplicados ({groups.length})
          </DialogTitle>
          <DialogDescription className="text-xs">
            El <strong>nombre completo</strong> siempre debe coincidir (ignorando acentos, espacios o plural final). Teléfono y domicilio se muestran como confirmación adicional. Solo visible para <strong>CRISTOBAL</strong>.
          </DialogDescription>
        </DialogHeader>

        {groups.length > 0 && (
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Filtrar duplicados por nombre o teléfono..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="pl-8 h-9 text-xs uppercase font-semibold"
            />
          </div>
        )}

        <div className="space-y-2.5">
          {filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed py-10 text-center text-xs text-muted-foreground">
              {groups.length === 0
                ? 'No se detectaron clientes duplicados automáticamente. También puedes marcar manualmente 2 o más clientes en la tabla para unificarlos.'
                : 'No hay coincidencias con el filtro.'}
            </div>
          ) : (
            filtered.map((group) => (
              <div
                key={group.key}
                className="rounded-xl border border-border p-3 bg-card space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="text-[10px] font-bold uppercase">
                      {group.reason}
                    </Badge>
                    {group.isSimilarName && (
                      <Badge variant="secondary" className="text-[10px] font-semibold uppercase">
                        Variante de escritura
                      </Badge>
                    )}
                    <span className="text-[11px] text-muted-foreground font-semibold">
                      {group.clients.length} fichas
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => onSelectGroupToMerge(group.clients)}
                    className="h-7 text-[11px] font-bold gap-1"
                  >
                    <Merge className="h-3.5 w-3.5" />
                    Revisar y unificar
                  </Button>
                </div>
                <div className="divide-y divide-border/60 rounded-lg border border-border/60">
                  {group.clients.map((c) => {
                    const info = clientLastActiveMap.get(c.id);
                    const count = loanCountByClient.get(c.id) || 0;
                    return (
                      <div key={c.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                        <div className="min-w-0">
                          <p className="font-bold uppercase text-foreground truncate">{c.name}</p>
                          <p className="text-[10px] text-muted-foreground truncate">
                            {c.phone || 'Sin tel'} · {info ? `${info.promotoraName} (${info.localidadName})` : 'Sin préstamo activo'} · ID: {c.id}
                          </p>
                        </div>
                        <span className="shrink-0 font-bold text-foreground tabular-nums">
                          {count} prést.
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cerrar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
