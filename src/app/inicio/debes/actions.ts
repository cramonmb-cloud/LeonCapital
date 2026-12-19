'use server';

import { db } from '@/lib/firebase';
import { doc, setDoc, deleteDoc, query, collection, where, getDocs, writeBatch } from 'firebase/firestore';
import { revalidatePath } from 'next/cache';
import type { PromotoraSettlement } from '@/lib/types';
import { resolvePlazaIdForPromotora, validateOperationalWeekForPlazaServer } from '@/lib/closure-server';
import { toWeekStr } from '@/lib/closure-utils';

export async function saveSettlementAction(settlement: PromotoraSettlement) {
    try {
        if (settlement.promotoraId && settlement.weekDate) {
            const plazaId = await resolvePlazaIdForPromotora(settlement.promotoraId);
            if (plazaId) {
                const check = await validateOperationalWeekForPlazaServer(plazaId, toWeekStr(settlement.weekDate));
                if (!check.allowed) {
                    return { success: false, message: check.message || 'Semana bloqueada hasta cerrar la semana anterior.' };
                }
            }
        }
        const docRef = doc(db, 'promotoraSettlements', settlement.id);
        
        await setDoc(docRef, {
            ...settlement,
            updatedAt: new Date().toISOString()
        }, { merge: true });

        revalidatePath('/inicio/debes');
        return { success: true, message: 'Liquidación guardada correctamente.' };
    } catch (err: any) {
        console.error('Error saving promotora settlement:', err);
        return { success: false, message: err.message || 'Error al guardar la liquidación.' };
    }
}

export async function deleteSettlementAction(id: string) {
    try {
        const docRef = doc(db, 'promotoraSettlements', id);
        await deleteDoc(docRef);
        revalidatePath('/inicio/debes');
        return { success: true, message: 'Liquidación restablecida correctamente.' };
    } catch (err: any) {
        console.error('Error deleting promotora settlement:', err);
        return { success: false, message: err.message || 'Error al restablecer la liquidación.' };
    }
}

export async function deleteGroupSettlementsAction(promotoraId: string) {
    try {
        const q = query(collection(db, 'promotoraSettlements'), where('promotoraId', '==', promotoraId));
        const snap = await getDocs(q);
        if (snap.empty) {
            return { success: true, message: 'No hay liquidaciones por restablecer.' };
        }

        const CHUNK_SIZE = 400;
        for (let i = 0; i < snap.docs.length; i += CHUNK_SIZE) {
            const chunk = snap.docs.slice(i, i + CHUNK_SIZE);
            const batch = writeBatch(db);
            chunk.forEach(doc => {
                batch.delete(doc.ref);
            });
            await batch.commit();
        }

        revalidatePath('/inicio/debes');
        return { success: true, message: 'Todo el historial del grupo fue restablecido correctamente.' };
    } catch (err: any) {
        console.error('Error deleting group settlements:', err);
        return { success: false, message: err.message || 'Error al restablecer el historial del grupo.' };
    }
}
