'use server';

import { doc, getDoc, updateDoc, deleteDoc, collection, query, where, getDocs, writeBatch, documentId } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { revalidatePath, revalidateTag } from 'next/cache';
import { CACHE_TAG_CLIENTS } from '@/lib/server-cache';
import type { Client, Loan, WalletTransaction } from '@/lib/types';

export async function saveClientAction(clientId: string, clientData: Omit<Client, 'id'>) {
    if (!clientId) {
        return { success: false, message: 'ID de cliente no proporcionado.' };
    }

    try {
        const clientRef = doc(db, 'clients', clientId);
        // We need to remove the fields that are not part of the core client data from the form
        const { id, ...dataToSave } = clientData as Client;
        await updateDoc(clientRef, dataToSave);

        revalidateTag(CACHE_TAG_CLIENTS);
        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${clientId}`);
        revalidatePath(`/inicio/clientes/${clientId}/edit`);

        return { success: true, message: 'Cliente actualizado con éxito.' };
    } catch (error: any) {
        console.error('Error saving client:', error);
        return { success: false, message: `Error al guardar el cliente: ${error.message}` };
    }
}

export async function deleteClientAction(clientId: string) {
    if (!clientId) {
        return { success: false, message: 'ID de cliente no proporcionado.' };
    }

    try {
        const batch = writeBatch(db);

        // 1. Delete associated loans to maintain integrity
        const loansRef = collection(db, 'loans');
        const q = query(loansRef, where("clientId", "==", clientId));
        const loansSnap = await getDocs(q);
        
        loansSnap.docs.forEach((loanDoc) => {
            batch.delete(loanDoc.ref);
        });
        
        // 2. Delete the client document
        const clientRef = doc(db, 'clients', clientId);
        batch.delete(clientRef);
        
        await batch.commit();

        revalidateTag(CACHE_TAG_CLIENTS);
        revalidatePath('/inicio/clientes');
        revalidatePath('/inicio/control');
        revalidatePath('/inicio');

        return { success: true, message: 'Cliente y toda su información financiera eliminados con éxito.' };
    } catch (error: any) {
        console.error('Error deleting client:', error);
        return { success: false, message: `Error al eliminar el cliente: ${error.message}` };
    }
}

export interface MergeSelectedClientsParams {
    primaryClientId: string;
    duplicateClientIds: string[];
    actorUserId: string;
    mergedFields?: Partial<Omit<Client, 'id'>>;
}

export interface MergeSelectedClientsResult {
    success: boolean;
    message: string;
    primaryClientId?: string;
    clientsMerged?: number;
    loansMoved?: number;
    transactionsMoved?: number;
}

const FIRESTORE_IN_LIMIT = 30;

function chunkIds(ids: string[], size: number): string[][] {
    const out: string[][] = [];
    for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
    return out;
}

/**
 * Merges explicitly chosen duplicate client records into one primary client.
 * Restricted strictly to admin user CRISTOBAL.
 * Reassigns all loans and walletTransactions to the primary client ID, fills blank fields,
 * applies explicit overrides chosen by CRISTOBAL, deletes duplicate client docs,
 * and records a $0 audit transaction in walletTransactions.
 */
export async function mergeSelectedClientsAction(
    params: MergeSelectedClientsParams
): Promise<MergeSelectedClientsResult> {
    const { primaryClientId, actorUserId, mergedFields } = params;
    const duplicateClientIds = Array.from(
        new Set((params.duplicateClientIds || []).filter((id) => id && id !== primaryClientId))
    );

    if (!actorUserId) {
        return { success: false, message: 'No autorizado: usuario no identificado.' };
    }
    if (!primaryClientId || duplicateClientIds.length === 0) {
        return { success: false, message: 'Selecciona al menos 2 clientes distintos para unificar.' };
    }

    try {
        // Strict server-side verification against Firestore `users` collection
        const actorSnap = await getDoc(doc(db, 'users', actorUserId));
        if (!actorSnap.exists()) {
            return { success: false, message: 'No autorizado: usuario no encontrado.' };
        }
        const actorData = actorSnap.data() as { role?: string; username?: string };
        const isCristobalAdmin =
            actorData.role === 'admin' &&
            String(actorData.username || '').trim().toUpperCase() === 'CRISTOBAL';
        if (!isCristobalAdmin) {
            return {
                success: false,
                message: 'Solo el administrador CRISTOBAL puede unificar clientes.',
            };
        }

        // Load primary + duplicate client docs
        const primarySnap = await getDoc(doc(db, 'clients', primaryClientId));
        if (!primarySnap.exists()) {
            return { success: false, message: 'No se encontró la ficha principal seleccionada.' };
        }
        const primaryClient = { id: primarySnap.id, ...primarySnap.data() } as Client;

        const dupClients: Client[] = [];
        for (const chunk of chunkIds(duplicateClientIds, FIRESTORE_IN_LIMIT)) {
            const snap = await getDocs(query(collection(db, 'clients'), where(documentId(), 'in', chunk)));
            snap.docs.forEach((d) => {
                dupClients.push({ id: d.id, ...d.data() } as Client);
            });
        }
        if (dupClients.length === 0) {
            return { success: false, message: 'No se encontraron las fichas duplicadas seleccionadas.' };
        }

        const existingDupIds = dupClients.map((c) => c.id);

        // Fetch ONLY loans and walletTransactions referencing the duplicate client IDs
        const loanIdsToUpdate: string[] = [];
        const txIdsToUpdate: string[] = [];
        for (const chunk of chunkIds(existingDupIds, FIRESTORE_IN_LIMIT)) {
            const [lSnap, tSnap] = await Promise.all([
                getDocs(query(collection(db, 'loans'), where('clientId', 'in', chunk))),
                getDocs(query(collection(db, 'walletTransactions'), where('clientId', 'in', chunk))),
            ]);
            lSnap.docs.forEach((d) => loanIdsToUpdate.push(d.id));
            tSnap.docs.forEach((d) => txIdsToUpdate.push(d.id));
        }

        // Merge client fields: primary base -> fill blanks from duplicates -> apply explicit chosen overrides
        const fillableKeys: Array<keyof Omit<Client, 'id'>> = [
            'name',
            'email',
            'phone',
            'street',
            'neighborhood',
            'postalCode',
            'city',
            'guarantee',
            'endorsement',
            'avatarUrl',
        ];
        const { id: _ignoredId, ...unifiedData } = primaryClient;
        const mergedRecord: Partial<Omit<Client, 'id'>> = { ...unifiedData };

        for (const dup of dupClients) {
            for (const key of fillableKeys) {
                const currentVal = String(mergedRecord[key] || '').trim();
                const dupVal = String(dup[key] || '').trim();
                if (!currentVal && dupVal) {
                    mergedRecord[key] = dup[key];
                }
            }
        }
        if (mergedFields) {
            for (const key of fillableKeys) {
                const overrideVal = mergedFields[key];
                if (typeof overrideVal === 'string' && overrideVal.trim() !== '') {
                    mergedRecord[key] = overrideVal;
                }
            }
        }

        // Commit in safe chunks of <= 400 operations
        let batch = writeBatch(db);
        let batchCount = 0;
        const flushIfNeeded = async () => {
            if (batchCount >= 400) {
                await batch.commit();
                batch = writeBatch(db);
                batchCount = 0;
            }
        };

        batch.update(doc(db, 'clients', primaryClientId), mergedRecord);
        batchCount++;
        await flushIfNeeded();

        for (const loanId of loanIdsToUpdate) {
            batch.update(doc(db, 'loans', loanId), { clientId: primaryClientId });
            batchCount++;
            await flushIfNeeded();
        }

        for (const txId of txIdsToUpdate) {
            batch.update(doc(db, 'walletTransactions', txId), { clientId: primaryClientId });
            batchCount++;
            await flushIfNeeded();
        }

        for (const dup of dupClients) {
            batch.delete(doc(db, 'clients', dup.id));
            batchCount++;
            await flushIfNeeded();
        }

        // Audit record ($0 impact on wallet/main)
        const dupSummary = dupClients.map((d) => `${d.name} (${d.id})`).join(', ');
        const auditRef = doc(collection(db, 'walletTransactions'));
        const auditEntry: Omit<WalletTransaction, 'id'> = {
            type: 'credit',
            amount: 0,
            date: new Date().toISOString(),
            clientId: primaryClientId,
            userId: actorUserId,
            description: `UNIFICACIÓN DE CLIENTES [CRISTOBAL] — Se conservó ${mergedRecord.name || primaryClient.name} (${primaryClientId}) y se absorbieron: ${dupSummary}. Préstamos movidos: ${loanIdsToUpdate.length}, movimientos movidos: ${txIdsToUpdate.length}.`,
        };
        batch.set(auditRef, auditEntry);
        batchCount++;

        await batch.commit();

        revalidateTag(CACHE_TAG_CLIENTS);
        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${primaryClientId}`);
        revalidatePath('/inicio/consultar-cliente');
        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/avales');
        revalidatePath('/inicio/prestamos-pagados');

        return {
            success: true,
            primaryClientId,
            clientsMerged: dupClients.length,
            loansMoved: loanIdsToUpdate.length,
            transactionsMoved: txIdsToUpdate.length,
            message: `Unificación completada: ${dupClients.length} ficha(s) absorbida(s), ${loanIdsToUpdate.length} préstamo(s) y ${txIdsToUpdate.length} movimiento(s) reasignados a ${mergedRecord.name || primaryClient.name}.`,
        };
    } catch (error: any) {
        console.error('Error merging clients:', error);
        return {
            success: false,
            message: `Error al unificar clientes: ${error?.message || 'Error desconocido.'}`,
        };
    }
}
