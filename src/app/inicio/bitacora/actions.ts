'use server';

import { getWalletTransactions } from '@/lib/firestore-data';
import type { WalletTransaction } from '@/lib/types';

/**
 * Carga bajo demanda el historial completo de los últimos 4 meses para Bitácora.
 */
export async function getBitacoraFourMonthsAction(): Promise<{
  success: boolean;
  transactions: WalletTransaction[];
  message?: string;
}> {
  try {
    const cutoffDate = new Date();
    cutoffDate.setMonth(cutoffDate.getMonth() - 4);
    cutoffDate.setHours(0, 0, 0, 0);

    const transactions = await getWalletTransactions(cutoffDate);
    return { success: true, transactions };
  } catch (err: any) {
    console.error('Error loading 4-month bitacora history:', err);
    return {
      success: false,
      transactions: [],
      message: err?.message || 'No se pudo cargar el historial de 4 meses.',
    };
  }
}
