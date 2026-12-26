'use client';

import { useState, useMemo, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Ban, Loader2, AlertCircle } from 'lucide-react';
import type { Loan, LoanPlan } from '@/lib/types';
import { condoneLoanAction } from '@/app/inicio/actions';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { doesLoanHavePenalty } from '@/lib/utils';

export const CONDONATION_REASONS = [
  'Fallecimiento',
  'Incapacidad permanente',
  'Acuerdo / Dirección',
  'Otro',
] as const;

interface CondonarLoanDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  loan: Loan;
  loanPlan?: LoanPlan;
  clientName?: string;
  penaltyThreshold?: number;
  onSuccess?: () => void;
}

export function CondonarLoanDialog({
  isOpen,
  onOpenChange,
  loan,
  loanPlan,
  clientName,
  penaltyThreshold = 2,
  onSuccess,
}: CondonarLoanDialogProps) {
  const { appUser } = useAuth();
  const { toast } = useToast();
  const [reason, setReason] = useState<string>('Fallecimiento');
  const [customReason, setCustomReason] = useState('');
  const [notes, setNotes] = useState('');
  const [hideFromSheets, setHideFromSheets] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setReason('Fallecimiento');
      setCustomReason('');
      setNotes('');
      setHideFromSheets(true);
    }
  }, [isOpen, loan?.id]);

  const summary = useMemo(() => {
    if (!loan || !loanPlan) {
      return { totalPaid: 0, totalExpected: 0, pendingBalance: 0 };
    }
    const weeklyPayment = (loan.amount / 1000) * loanPlan.weeklyPaymentRate;
    const baseTerm = loanPlan.termInWeeks;
    const hasPenalty = doesLoanHavePenalty(loan, baseTerm, weeklyPayment, penaltyThreshold);
    const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
    const totalExpected = Math.round(totalTerm * weeklyPayment * 100) / 100;
    const totalPaid = Math.round(
      (loan.payments || [])
        .filter((p) => !p.isReverted)
        .reduce((acc, p) => acc + (Number(p.amount) || 0), 0) * 100
    ) / 100;
    const pendingBalance = Math.max(0, Math.round((totalExpected - totalPaid) * 100) / 100);
    return { totalPaid, totalExpected, pendingBalance };
  }, [loan, loanPlan, penaltyThreshold]);

  const formatCurrency = (val: number) =>
    new Intl.NumberFormat('es-MX', {
      style: 'currency',
      currency: 'MXN',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(val || 0);

  const handleConfirm = async () => {
    const finalReason = reason === 'Otro' ? customReason.trim() : reason;
    if (!finalReason) {
      toast({
        variant: 'destructive',
        title: 'Motivo requerido',
        description: 'Indica el motivo de la condonación antes de continuar.',
      });
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await condoneLoanAction(loan.id, {
        reason: finalReason,
        notes: notes.trim(),
        hideFromSheets,
        userId: appUser?.id,
        userName: appUser?.username,
      });

      if (result.success) {
        toast({
          title: 'Préstamo Condonado',
          description: result.message,
        });
        onOpenChange(false);
        onSuccess?.();
      } else {
        throw new Error(result.message);
      }
    } catch (error: any) {
      toast({
        variant: 'destructive',
        title: 'Error al condonar',
        description: error?.message || 'No se pudo condonar el préstamo.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md rounded-2xl p-0 overflow-hidden border-zinc-200 dark:border-zinc-800">
        <DialogHeader className="p-5 pb-3 border-b bg-slate-50 dark:bg-slate-900/50">
          <DialogTitle className="flex items-center gap-2 text-base font-black uppercase tracking-tight text-slate-900 dark:text-slate-100">
            <Ban className="h-4 w-4 text-slate-700 dark:text-slate-300" />
            Condonar Préstamo
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {clientName ? (
              <>
                Cliente: <strong className="text-foreground uppercase">{clientName}</strong>
              </>
            ) : (
              'Salda la deuda pendiente sin ingreso de efectivo a caja.'
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="p-5 space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 p-3.5 space-y-1.5 text-xs">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Monto original prestado:</span>
              <span className="font-semibold">{formatCurrency(loan.amount)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Total abonado hasta hoy:</span>
              <span className="font-semibold">{formatCurrency(summary.totalPaid)}</span>
            </div>
            <div className="flex justify-between border-t pt-1.5 text-sm">
              <span className="font-bold text-slate-800 dark:text-slate-200">Saldo a condonar (quedará en $0):</span>
              <span className="font-black text-slate-900 dark:text-white">{formatCurrency(summary.pendingBalance)}</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="condone-reason" className="text-xs font-bold">
              Motivo de la condonación
            </Label>
            <Select value={reason} onValueChange={setReason}>
              <SelectTrigger id="condone-reason" className="h-9 text-xs font-semibold">
                <SelectValue placeholder="Selecciona un motivo" />
              </SelectTrigger>
              <SelectContent>
                {CONDONATION_REASONS.map((r) => (
                  <SelectItem key={r} value={r} className="text-xs font-medium">
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {reason === 'Otro' && (
            <div className="space-y-1.5">
              <Label htmlFor="condone-custom-reason" className="text-xs font-bold">
                Especifica el motivo
              </Label>
              <Textarea
                id="condone-custom-reason"
                value={customReason}
                onChange={(e) => setCustomReason(e.target.value)}
                placeholder="Ej. Condonación aprobada por dirección..."
                className="text-xs min-h-[60px]"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="condone-notes" className="text-xs font-bold">
              Observaciones (opcional)
            </Label>
            <Textarea
              id="condone-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ej. Acta / fecha de fallecimiento o nota para Bitácora..."
              className="text-xs min-h-[70px]"
            />
          </div>

          <div className="space-y-2">
            <Label className="text-xs font-bold">
              ¿Qué hacer en la hoja de semana, PDF y Debe?
            </Label>
            <div className="grid gap-2">
              <button
                type="button"
                onClick={() => setHideFromSheets(true)}
                className={`w-full text-left rounded-xl border p-3 transition-colors ${
                  hideFromSheets
                    ? 'border-slate-900 bg-slate-100 dark:border-slate-200 dark:bg-slate-800/80'
                    : 'border-slate-200 bg-background hover:bg-muted/40 dark:border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-foreground">
                    Quitar de hojas de semana, PDF de venta y Debe
                  </span>
                  <span
                    className={`h-3.5 w-3.5 rounded-full border-2 shrink-0 ${
                      hideFromSheets ? 'border-slate-900 bg-slate-900 dark:border-white dark:bg-white' : 'border-slate-400'
                    }`}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                  No saldrá en la hoja de semana, PDFs ni afectará el Debe o totales. Su historial sigue guardado en el perfil del cliente y Bitácora.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setHideFromSheets(false)}
                className={`w-full text-left rounded-xl border p-3 transition-colors ${
                  !hideFromSheets
                    ? 'border-slate-900 bg-slate-100 dark:border-slate-200 dark:bg-slate-800/80'
                    : 'border-slate-200 bg-background hover:bg-muted/40 dark:border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-foreground">
                    Mantener visible en la hoja de semana (saldo $0)
                  </span>
                  <span
                    className={`h-3.5 w-3.5 rounded-full border-2 shrink-0 ${
                      !hideFromSheets ? 'border-slate-900 bg-slate-900 dark:border-white dark:bg-white' : 'border-slate-400'
                    }`}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                  Seguirá apareciendo con sus abonos previos y etiqueta Condonado; ya no genera fallas ni cobros desde esta semana.
                </p>
              </button>
            </div>
          </div>

          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-900/50 p-3 text-[11px] text-amber-900 dark:text-amber-200">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
            <p className="leading-snug">
              El crédito quedará como <strong>Condonado</strong> (deuda <strong>$0.00</strong>). <strong>No suma dinero a caja</strong> y podrás cambiar esta visibilidad después en <strong>Gestionar Préstamo</strong>.
            </p>
          </div>
        </div>

        <DialogFooter className="p-4 pt-3 border-t bg-slate-50/50 dark:bg-slate-900/30 gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={isSubmitting}
          >
            Cancelar
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleConfirm}
            disabled={isSubmitting || (reason === 'Otro' && !customReason.trim())}
            className="bg-slate-900 hover:bg-slate-800 text-white font-bold gap-1.5"
          >
            {isSubmitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
            Confirmar Condonación
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
