'use server';

import type { Client, Loan, LoanPlan, AppUser, Payment, AppConfig, PromotoraSettlement, Precaptura, Promotora, Localidad, WeeklyClosure } from '@/lib/types';
import { collection, doc, addDoc, serverTimestamp, updateDoc, runTransaction, increment, writeBatch, getDoc, getDocs, query, where, deleteDoc, Timestamp } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { revalidatePath, revalidateTag } from 'next/cache';
import { getLoanPlan, getClient, getLoan, getAppConfig } from '@/lib/firestore-data';
import { CACHE_TAG_CLIENTS, CACHE_TAG_CLOSURES, getCachedClients } from '@/lib/server-cache';
import { getSaturdayOfWeek, getMexicoNow, getCurrentLoanWeekNumber, parseLocalDate, getExtraWeekThreshold, doesLoanHavePenalty, getPaymentCollectionDate, normalizePersonName } from '@/lib/utils';
import { computePromotoraWeekMetrics, getPreviousSaturdayStr } from '@/lib/settlement-calculator';
import {
    buildPromotoraToPlazaMap,
    fetchClosureContext,
    resolveActiveWeekForPromotoraServer,
} from '@/lib/closure-server';
import {
    addWeeksToWeekStr,
    formatDateToYMD,
    formatWeekLabelDMY,
    getActiveOperationalWeekForPlaza,
    getWeekSaturdayDate,
    toWeekStr,
} from '@/lib/closure-utils';

// Identificador positivo fuera de rango normal para consolidar excedentes de adelanto
// evitando que `weekNumber <= 0` caiga en el respaldo por fecha de pago regular.
const OVERFLOW_WEEK_NUMBER = 999;

async function resolveActiveWeekForLoanId(loanId: string) {
    const loanSnap = await getDoc(doc(db, 'loans', loanId));
    const promotoraId = loanSnap.exists() ? (loanSnap.data() as Loan).promotoraId : undefined;
    return resolveActiveWeekForPromotoraServer(promotoraId);
}

// Helper to handle Firestore dates consistently in server actions
const parseFirestoreDate = (date: any): Date => parseLocalDate(date);

/**
 * Limpia recursivamente un objeto eliminando cualquier clave con valor undefined
 * para evitar el error 'Unsupported field value: undefined' de Firestore.
 */
function cleanFirestoreData<T>(obj: T): T {
    if (obj === null || obj === undefined) return obj;
    if (Array.isArray(obj)) {
        return obj.map(item => cleanFirestoreData(item)) as unknown as T;
    }
    if (typeof obj === 'object' && !(obj instanceof Date) && !(obj instanceof Timestamp)) {
        const clean: any = {};
        for (const [key, value] of Object.entries(obj)) {
            if (value !== undefined) {
                clean[key] = cleanFirestoreData(value);
            }
        }
        return clean as T;
    }
    return obj;
}

export type CreateLoanInput = {
    promotoraId: string;
    loanPlanId: string;
    amount: number;
    client: Omit<Client, 'id' | 'avatarUrl'> & { id?: string };
    authorization?: {
        code?: string;
        authorizedByUser?: boolean;
        userId?: string;
        userName?: string;
    };
};

export async function createLoanAction(input: CreateLoanInput) {
    try {
        const mexicoNow = getMexicoNow();
        const activeWeekInfo = await resolveActiveWeekForPromotoraServer(input.promotoraId);
        const saturday = activeWeekInfo.activeWeekDate;

        let clientId = input.client.id;
        let cachedClientsList: Client[] | null = null;
        let clientsMutated = false;

        if (!clientId) {
            const clientNameNormalized = input.client.name.trim().toUpperCase();
            const clientNameKey = normalizePersonName(clientNameNormalized);
            const clientsRef = collection(db, 'clients');
            
            // Search for client with same name (exact uppercase fast path)
            const q = query(clientsRef, where('name', '==', clientNameNormalized));
            const querySnapshot = await getDocs(q);
            
            let matchedClientDocId: string | null = null;
            let matchedExistingName: string | null = null;
            if (!querySnapshot.empty) {
                matchedClientDocId = querySnapshot.docs[0].id;
                matchedExistingName = (querySnapshot.docs[0].data() as Client).name || clientNameNormalized;
            } else if (clientNameKey) {
                // Canonical fallback: ignores accents, periods (e.g. "MA." === "MA"), punctuation and extra spaces
                cachedClientsList = await getCachedClients();
                const matchedClient = cachedClientsList.find(c => normalizePersonName(c.name) === clientNameKey);
                if (matchedClient) {
                    matchedClientDocId = matchedClient.id;
                    matchedExistingName = matchedClient.name || clientNameNormalized;
                }
            }

            if (matchedClientDocId) {
                clientId = matchedClientDocId;
                // Synchronize the existing client information (preserving canonical existing display name)
                const clientRef = doc(db, 'clients', clientId);
                const { id, ...updateData } = input.client;
                await updateDoc(clientRef, {
                    ...updateData,
                    name: matchedExistingName || clientNameNormalized
                });
                clientsMutated = true;
            } else {
                const newClientData = {
                    ...input.client,
                    name: clientNameNormalized,
                    avatarUrl: `https://picsum.photos/seed/${Math.random()}/40/40`
                };
                const docRef = await addDoc(collection(db, 'clients'), newClientData);
                clientId = docRef.id;
                clientsMutated = true;
            }
        } else {
            // Sincronizar la información del cliente
            const clientRef = doc(db, 'clients', clientId);
            const { id, ...updateData } = input.client;
            await updateDoc(clientRef, updateData);
            clientsMutated = true;
        }

        // Sincronizar datos del aval con otros clientes que compartan el mismo aval
        if (input.client.endorsement) {
            const newEndorsement = input.client.endorsement;
            const newEndorsementMatch = newEndorsement.match(/(.*) \((.*)\)/);
            const newEndorsementName = newEndorsementMatch ? newEndorsementMatch[1].trim().toUpperCase() : newEndorsement.trim().toUpperCase();
            
            if (newEndorsementName) {
                if (!cachedClientsList) {
                    cachedClientsList = await getCachedClients();
                }
                const batch = writeBatch(db);
                let hasUpdates = false;
                
                cachedClientsList.forEach(clientData => {
                    if (clientData.id === clientId) return;
                    
                    const existingEndorsement = clientData.endorsement;
                    if (existingEndorsement) {
                        const existingMatch = existingEndorsement.match(/(.*) \((.*)\)/);
                        const existingName = existingMatch ? existingMatch[1].trim().toUpperCase() : existingEndorsement.trim().toUpperCase();
                        
                        if (existingName === newEndorsementName && existingEndorsement !== newEndorsement) {
                            batch.update(doc(db, 'clients', clientData.id), { endorsement: newEndorsement });
                            hasUpdates = true;
                        }
                    }
                });
                
                if (hasUpdates) {
                    await batch.commit();
                    clientsMutated = true;
                }
            }
        }

        if (clientsMutated) {
            revalidateTag(CACHE_TAG_CLIENTS);
        }

        const newLoan = {
            clientId: clientId,
            promotoraId: input.promotoraId,
            loanPlanId: input.loanPlanId,
            amount: input.amount,
            startDate: saturday.toISOString(),
            status: 'Active' as const,
            payments: [],
            createdAt: mexicoNow.toISOString(),
        };
        
        const docRef = await addDoc(collection(db, 'loans'), newLoan);

        // Si se autorizó una excepción (ej. límite de aval superado), registrarlo en la bitácora
        if (input.authorization?.authorizedByUser || input.authorization?.code) {
            let endorsementName = 'N/A';
            if (input.client.endorsement) {
                const match = input.client.endorsement.match(/(.*) \((.*)\)/);
                endorsementName = match ? match[1].trim() : input.client.endorsement.trim();
            }

            const plan = await getLoanPlan(input.loanPlanId);
            const planName = plan ? plan.name : 'Préstamo';
            const formattedAmount = new Intl.NumberFormat('es-MX', {
                style: 'currency',
                currency: 'MXN'
            }).format(input.amount);
            
            const authUserName = (input.authorization.userName || '').trim() || 'Usuario';
            const clientName = input.client.name.trim().toUpperCase();
            const authPrefix = input.authorization.code
                ? `AUTORIZACIÓN CON CÓDIGO [${input.authorization.code}]`
                : `AUTORIZACIÓN DE LÍMITE DE AVAL [USUARIO: ${authUserName.toUpperCase()}]`;

            const auditDescription = `${authPrefix} — Crédito de ${formattedAmount} (${planName}) autorizado para el cliente ${clientName} con aval ${endorsementName.toUpperCase()} (Límite superado) por el usuario ${authUserName.toUpperCase()}.`;

            const auditTx = {
                type: 'debit' as const,
                amount: Number(input.amount) || 0,
                date: new Date(),
                description: auditDescription,
                loanId: docRef.id,
                clientId: clientId,
                userId: input.authorization.userId || null,
            };

            await addDoc(collection(db, 'walletTransactions'), cleanFirestoreData(auditTx));
            revalidatePath('/inicio/bitacora');
        }

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/clientes');
        if (clientId) {
            revalidatePath(`/inicio/clientes/${clientId}`);
        }
        
        return { success: true, message: 'Préstamo creado con éxito.', loanId: docRef.id };
    } catch (error: any) {
        console.error('Error creating loan:', error);
        return { success: false, message: `Error al crear el préstamo: ${error.message}` };
    }
}

export async function updateLoanAction(loanId: string, data: { loanPlanId: string; amount: number; startDate: string; promotoraId: string; status?: Loan['status'] }) {
    try {
        const loanRef = doc(db, 'loans', loanId);
        const existingSnap = await getDoc(loanRef);
        const existingStatus = existingSnap.exists() ? (existingSnap.data() as Loan).status : undefined;

        if (data.status === 'Condonado' && existingStatus !== 'Condonado') {
            return {
                success: false,
                message: 'Para condonar un préstamo utiliza el botón "Condonar Préstamo" e indica el motivo.',
            };
        }

        const updatePayload: Record<string, any> = {
            loanPlanId: data.loanPlanId,
            amount: data.amount,
            startDate: new Date(data.startDate),
            promotoraId: data.promotoraId,
        };
        if (data.status && existingStatus !== 'Condonado') {
            updatePayload.status = data.status;
        }

        await updateDoc(loanRef, updatePayload);

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/clientes');
        return { success: true, message: 'Préstamo actualizado con éxito.' };
    } catch (error: any) {
        console.error('Error updating loan:', error);
        return { success: false, message: `Error al actualizar el préstamo: ${error.message}` };
    }
}

export async function deleteLoanAction(
    loanId: string,
    authorizedBy?: { code?: string; userId?: string; userName?: string }
) {
    try {
        await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, 'loans', loanId);
            const loanSnap = await transaction.get(loanRef);

            if (!loanSnap.exists()) {
                throw new Error('Préstamo no encontrado');
            }

            const loan = loanSnap.data() as Loan;
            const totalPaid = (loan.payments || []).reduce((acc, p) => acc + p.amount, 0);

            if (totalPaid > 0) {
                const walletRef = doc(db, 'wallet', 'main');
                transaction.set(walletRef, { balance: increment(-totalPaid) }, { merge: true });
            }

            if (authorizedBy?.code) {
                const auditTxRef = doc(collection(db, 'walletTransactions'));
                transaction.set(auditTxRef, cleanFirestoreData({
                    type: 'debit',
                    amount: loan.amount || 0,
                    date: new Date(),
                    description: `ELIMINACIÓN DE CRÉDITO CON CÓDIGO [${authorizedBy.code}] — Préstamo (${loanId}) eliminado por ${authorizedBy.userName || 'Usuario'}.`,
                    loanId: loanId,
                    clientId: loan.clientId,
                    userId: authorizedBy.userId || null,
                }));
            }

            transaction.delete(loanRef);
        });

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/bitacora');
        revalidatePath('/inicio/clientes');

        return { success: true, message: 'Préstamo eliminado y saldo de cartera ajustado correctamente.' };
    } catch (error: any) {
        console.error('Error deleting loan:', error);
        return { success: false, message: `Error al eliminar el préstamo: ${error.message}` };
    }
}

export async function changeLoansDateAction(loanIds: string[], targetDateIso: string) {
    try {
        const batch = writeBatch(db);
        const targetDate = new Date(targetDateIso);
        
        loanIds.forEach(id => {
            const ref = doc(db, 'loans', id);
            batch.update(ref, { startDate: targetDate });
        });

        await batch.commit();
        revalidatePath('/inicio/prestamos');
        return { success: true, message: `Se actualizó la fecha de inicio de ${loanIds.length} préstamos correctamente.` };
    } catch (error: any) {
        console.error('Error changing loans dates:', error);
        return { success: false, message: `Error al cambiar las fechas: ${error.message}` };
    }
}

export async function changeLoansPromotoraAction(loanIds: string[], targetPromotoraId: string) {
    try {
        const batch = writeBatch(db);
        
        loanIds.forEach(id => {
            const ref = doc(db, 'loans', id);
            batch.update(ref, { promotoraId: targetPromotoraId });
        });

        await batch.commit();
        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/clientes');
        revalidatePath('/inicio/control');
        return { success: true, message: `Se movieron ${loanIds.length} préstamo(s) a la nueva promotora correctamente.` };
    } catch (error: any) {
        console.error('Error changing loans promotora:', error);
        return { success: false, message: `Error al mover promotora: ${error.message}` };
    }
}


export async function registerPaymentAction(loanId: string, paymentStartDate: Date, amountPaid: number, startingWeekNumber: number, userId?: string) {
    try {
        let targetPromotoraId: string | undefined;
        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);
        const paymentWeekDateStr: string = activeWeekInfo.activeWeekStr;
        const activeWeekDate: Date = activeWeekInfo.activeWeekDate;

        await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, 'loans', loanId);
            const loanSnap = await transaction.get(loanRef);
            const configRef = doc(db, 'config', 'main');
            const configSnap = await transaction.get(configRef);
            const configData = configSnap.data() as AppConfig | undefined;
            const penaltyThreshold = getExtraWeekThreshold(configData);

            if (!loanSnap.exists()) {
                throw new Error('Préstamo no encontrado');
            }

            const loan = loanSnap.data() as Loan;
            targetPromotoraId = loan.promotoraId;
            const client = await getClient(loan.clientId);
            const loanPlan = await getLoanPlan(loan.loanPlanId);
            const walletRef = doc(db, 'wallet', 'main');

            if (!loanPlan) {
                throw new Error('Plan de préstamo no encontrado');
            }
            
            const weeklyPayment = (loan.amount / 1000) * loanPlan.weeklyPaymentRate;
            const currentPayments = (loan.payments || []).map(p => ({
                ...p,
                date: parseFirestoreDate(p.date).toISOString()
            }));

            const loanStartDate = parseFirestoreDate(loan.startDate);
            const loanStartSat = getSaturdayOfWeek(loanStartDate);
            // Preservar semana 0 para préstamos colocados en la semana activa:
            // cualquier pago en S1+ durante la semana de colocación ES un adelanto entrante.
            const currentLoanWeek = Math.max(0, getCurrentLoanWeekNumber(loanStartDate, activeWeekDate));
            const baseTerm = loanPlan.termInWeeks;

            // Reemplazar o añadir el pago con distribución o procesar eliminación
            let allPayments: Payment[] = [];

            if (amountPaid < 0) {
                // Modo eliminación: eliminar el pago por completo
                allPayments = currentPayments.filter(p => p.weekNumber !== startingWeekNumber);
            } else {
                // 1. Identificar fallas anteriores REALES (semanas estrictamente < startingWeekNumber)
                // En CrediControl, una semana anterior solo es falla si se registró explícitamente con abono < cuota
                // y NO es un abono asumido ni revertido. Las semanas sin registro previo son asumidas pagadas.
                const missedWeeks: { weekNumber: number; paidSoFar: number }[] = [];
                for (let i = 1; i < startingWeekNumber; i++) {
                    const existing = currentPayments.find(p => p.weekNumber === i);
                    if (!existing || existing.isReverted || existing.paymentType === 'assumed') {
                        continue;
                    }
                    if (existing.amount < weeklyPayment) {
                        missedWeeks.push({ weekNumber: i, paidSoFar: existing.amount });
                    }
                }

                let remaining = amountPaid;
                const updatedPaymentsMap = new Map<number, { 
                    amount: number; 
                    date?: string;
                    isRecovered?: boolean; 
                    isReverted?: boolean; 
                    isAdvance?: boolean; 
                    isAccumulated?: boolean; 
                    paymentType?: 'regular' | 'recovered' | 'adelanto_entrante' | 'assumed';
                    registeredWeekDate?: string;
                    recoveredAmount?: number;
                }>();

                // Inicializar el mapa con los pagos existentes excluyendo la semana de inicio
                currentPayments.forEach(p => {
                    if (p.weekNumber !== startingWeekNumber) {
                        updatedPaymentsMap.set(p.weekNumber, { 
                            amount: p.amount, 
                            date: p.date,
                            isRecovered: p.isRecovered, 
                            isReverted: p.isReverted,
                            isAdvance: p.isAdvance,
                            isAccumulated: p.isAccumulated,
                            paymentType: p.paymentType,
                            registeredWeekDate: p.registeredWeekDate,
                            recoveredAmount: p.recoveredAmount
                        });
                    }
                });

                // 1. Cubrir la semana en curso (startingWeekNumber)
                const existingStartP = currentPayments.find(p => p.weekNumber === startingWeekNumber);
                const startWeekSatStr = addWeeksToWeekStr(formatDateToYMD(loanStartSat), startingWeekNumber);
                const existingStartWasEarlierAdvance = Boolean(
                    existingStartP &&
                    !existingStartP.isReverted &&
                    (
                        existingStartP.isAdvance ||
                        existingStartP.paymentType === 'adelanto_entrante' ||
                        (existingStartP.registeredWeekDate && existingStartP.registeredWeekDate < startWeekSatStr)
                    )
                );
                const isStartAdvance = amountPaid > 0 && (startingWeekNumber > currentLoanWeek || existingStartWasEarlierAdvance);
                const isRecoveredStart = !isStartAdvance && Boolean(
                    existingStartP?.isRecovered || 
                    (existingStartP && existingStartP.amount < weeklyPayment && existingStartP.paymentType !== 'assumed' && !existingStartP.isReverted)
                );
                const startRegisteredWeekDate = isStartAdvance
                    ? ((existingStartP?.registeredWeekDate && existingStartP.registeredWeekDate < startWeekSatStr)
                        ? existingStartP.registeredWeekDate
                        : paymentWeekDateStr)
                    : (isRecoveredStart ? paymentWeekDateStr : undefined);
                const neededStart = weeklyPayment;

                if (remaining <= neededStart) {
                    updatedPaymentsMap.set(startingWeekNumber, { 
                        amount: remaining, 
                        isRecovered: isRecoveredStart,
                        isAdvance: isStartAdvance,
                        isAccumulated: true,
                        paymentType: isStartAdvance ? 'adelanto_entrante' : isRecoveredStart ? 'recovered' : 'regular',
                        registeredWeekDate: startRegisteredWeekDate
                    });
                    remaining = 0;
                } else {
                    updatedPaymentsMap.set(startingWeekNumber, { 
                        amount: weeklyPayment, 
                        isRecovered: isRecoveredStart,
                        isAdvance: isStartAdvance,
                        isAccumulated: true,
                        paymentType: isStartAdvance ? 'adelanto_entrante' : isRecoveredStart ? 'recovered' : 'regular',
                        registeredWeekDate: startRegisteredWeekDate
                    });
                    remaining -= neededStart;

                    // 2. Cubrir semanas de fallo anteriores (la más antigua primero)
                    // "Recuerda que se cubre primero las fallas y despues los adelantos"
                    for (const mw of missedWeeks) {
                        if (remaining <= 0) break;
                        const needed = weeklyPayment - mw.paidSoFar;
                        if (needed <= 0) continue;

                        if (remaining >= needed) {
                            updatedPaymentsMap.set(mw.weekNumber, { 
                                amount: weeklyPayment, 
                                isRecovered: true,
                                isAdvance: false,
                                isAccumulated: true,
                                paymentType: 'recovered',
                                registeredWeekDate: paymentWeekDateStr,
                                recoveredAmount: Math.round(needed * 100) / 100
                            });
                            remaining -= needed;
                        } else {
                            updatedPaymentsMap.set(mw.weekNumber, { 
                                amount: mw.paidSoFar + remaining, 
                                isRecovered: true,
                                isAdvance: false,
                                isAccumulated: true,
                                paymentType: 'recovered',
                                registeredWeekDate: paymentWeekDateStr,
                                recoveredAmount: Math.round(remaining * 100) / 100
                            });
                            remaining = 0;
                        }
                    }

                    // 3. Adelantar saldo sobrante a semanas futuras (Adelantos Entrantes)
                    let nextWeek = startingWeekNumber + 1;
                    const tempPaymentsForPenalty: Payment[] = [];
                    updatedPaymentsMap.forEach((val, wk) => {
                        tempPaymentsForPenalty.push({ weekNumber: wk, amount: val.amount, paymentType: val.paymentType, isRecovered: val.isRecovered, isAccumulated: val.isAccumulated } as Payment);
                    });
                    const willHavePenalty = doesLoanHavePenalty({ ...loan, payments: tempPaymentsForPenalty }, baseTerm, weeklyPayment, penaltyThreshold);
                    const maxAllowedWeek = baseTerm + (willHavePenalty ? 1 : 0);

                    if (weeklyPayment > 0) {
                        while (remaining > 0 && nextWeek <= maxAllowedWeek) {
                            const existingNext = updatedPaymentsMap.get(nextWeek)?.amount || 0;
                            const neededNext = Math.max(0, weeklyPayment - existingNext);
                            
                            if (neededNext <= 0) {
                                nextWeek++;
                                continue;
                            }

                            const isAdv = nextWeek > currentLoanWeek;
                            if (remaining >= neededNext) {
                                updatedPaymentsMap.set(nextWeek, { 
                                    amount: weeklyPayment, 
                                    isRecovered: false,
                                    isAdvance: isAdv,
                                    isAccumulated: true,
                                    paymentType: isAdv ? 'adelanto_entrante' : 'regular',
                                    registeredWeekDate: isAdv ? paymentWeekDateStr : undefined
                                });
                                remaining -= neededNext;
                                nextWeek++;
                            } else {
                                updatedPaymentsMap.set(nextWeek, { 
                                    amount: existingNext + remaining, 
                                    isRecovered: false,
                                    isAdvance: isAdv,
                                    isAccumulated: true,
                                    paymentType: isAdv ? 'adelanto_entrante' : 'regular',
                                    registeredWeekDate: isAdv ? paymentWeekDateStr : undefined
                                });
                                remaining = 0;
                            }
                        }
                    }

                    if (remaining > 0) {
                        const existingOverflow = updatedPaymentsMap.get(OVERFLOW_WEEK_NUMBER)?.amount || 0;
                        updatedPaymentsMap.set(OVERFLOW_WEEK_NUMBER, {
                            amount: existingOverflow + remaining,
                            isRecovered: false,
                            isAdvance: true,
                            isAccumulated: true,
                            paymentType: 'adelanto_entrante',
                            registeredWeekDate: paymentWeekDateStr,
                        });
                        remaining = 0;
                    }
                }

                // Convertir el mapa de regreso al arreglo de pagos
                updatedPaymentsMap.forEach((val, wk) => {
                    const existingP = currentPayments.find(p => p.weekNumber === wk);
                    const weekSat = wk === OVERFLOW_WEEK_NUMBER
                        ? (paymentWeekDateStr ? parseLocalDate(paymentWeekDateStr) : new Date())
                        : new Date(loanStartSat.getTime() + (wk * 7 * 24 * 3600 * 1000));
                    const weekSatIso = weekSat.toISOString();
                    const paymentDate = existingP?.date || val.date || weekSatIso;

                    const isAdv = val.isAdvance ?? (wk > currentLoanWeek);
                    const isRec = val.isRecovered || false;
                    
                    const paymentObj: Payment = {
                        date: paymentDate,
                        amount: val.amount,
                        weekNumber: wk,
                        isRecovered: isRec,
                        isReverted: val.isReverted || false,
                        isAdvance: isAdv,
                        isAccumulated: val.isAccumulated ?? (isAdv || isRec || Boolean(existingP?.isAccumulated)),
                        paymentType: val.paymentType || (isRec ? 'recovered' : isAdv ? 'adelanto_entrante' : 'regular'),
                    };

                    const regDate = val.registeredWeekDate || (isAdv || isRec ? paymentWeekDateStr : existingP?.registeredWeekDate);
                    if (regDate) {
                        paymentObj.registeredWeekDate = regDate;
                    }

                    allPayments.push(paymentObj);
                });

                allPayments.sort((a, b) => Number(a.weekNumber) - Number(b.weekNumber));
            }
            
            const originalTotalPaid = (loan.payments || []).reduce((acc, p) => acc + p.amount, 0);
            const newTotalPaid = allPayments.reduce((acc, p) => acc + p.amount, 0);
            const walletAdjustment = newTotalPaid - originalTotalPaid;

            if (walletAdjustment !== 0) {
                const walletTransactionRef = doc(collection(db, 'walletTransactions'));
                transaction.set(walletTransactionRef, {
                    type: walletAdjustment > 0 ? 'credit' : 'debit',
                    amount: Math.abs(walletAdjustment),
                    date: new Date(),
                    description: amountPaid < 0 
                        ? `Reversión/Eliminación de abono de ${client?.name || 'N/A'} (Semana ${startingWeekNumber}).`
                        : `Abono/Ajuste de ${client?.name || 'N/A'} (Semana ${startingWeekNumber}).`,
                    loanId: loanId,
                    clientId: loan.clientId,
                    userId: userId || null,
                });
                
                transaction.set(walletRef, { balance: increment(walletAdjustment) }, { merge: true });
            }

            // REGLA DINÁMICA DE CARTERA VENCIDA Y PENALIZACIÓN
            const hasPenalty = doesLoanHavePenalty({ ...loan, payments: allPayments }, baseTerm, weeklyPayment, penaltyThreshold, activeWeekDate);
            const isExpired = currentLoanWeek > baseTerm;
            const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
            const totalExpected = totalTerm * weeklyPayment;
            const balance = Math.max(0, totalExpected - newTotalPaid);

            // Verificar si el préstamo está completamente cubierto en todas sus semanas (1 a totalTerm)
            let isFullyPaid = balance <= 0;
            if (!isFullyPaid) {
                let allWeeksCovered = true;
                for (let w = 1; w <= totalTerm; w++) {
                    const p = allPayments.find(pay => pay.weekNumber === w);
                    if (p && !p.isReverted) {
                        if (p.amount < weeklyPayment) {
                            allWeeksCovered = false;
                            break;
                        }
                    } else if (w > currentLoanWeek) {
                        allWeeksCovered = false;
                        break;
                    }
                    // Si w <= currentLoanWeek y no tiene p, en CrediControl es un abono asumido pagado
                }
                if (allWeeksCovered) {
                    isFullyPaid = true;
                }
            }

            const totalPaidInBaseTerm = allPayments
                .filter(p => p.weekNumber >= 1 && p.weekNumber <= baseTerm && !p.isReverted)
                .reduce((sum, p) => sum + p.amount, 0);

            let newStatus: Loan['status'] = loan.status;
            if (isFullyPaid) {
                newStatus = (isExpired && totalPaidInBaseTerm < (baseTerm * weeklyPayment)) ? 'Pagado desde CV' : 'Paid Off';
            } else {
                newStatus = (isExpired || currentLoanWeek > totalTerm) ? 'Overdue' : 'Active';
            }

            transaction.update(loanRef, cleanFirestoreData({
                payments: allPayments,
                status: newStatus,
                hasPenalty: hasPenalty ? true : false
            }));
        });

        // Sincronizar automáticamente la liquidación de la promotora en Firestore
        if (targetPromotoraId && paymentWeekDateStr) {
            await syncPromotoraSettlementsFromWeek(targetPromotoraId, paymentWeekDateStr).catch(err => {
                console.error('Error syncing promotora settlements after payment:', err);
            });
        }

        if (targetPromotoraId && activeWeekInfo.activeWeekStr) {
            await syncPromotoraSettlementsFromWeek(targetPromotoraId, activeWeekInfo.activeWeekStr);
        }

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/pendientes');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${loanId}`);
        revalidatePath('/inicio/bitacora');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');
        
        return { success: true, message: amountPaid < 0 ? 'Pago eliminado con éxito.' : 'Pago registrado con éxito.' };

    } catch (error: any) {
        console.error('Error registering payment:', error);
        return { success: false, message: `Error al registrar el pago: ${error.message}` };
    }
}

export async function manualAdjustPaymentAction(
    loanId: string, 
    weekNumber: number, 
    tag: 'pagado' | 'recuperado' | 'asumido' | 'falla' | 'adelanto' | 'limpiar', 
    amountPaid: number, 
    userId?: string,
    registeredWeekDate?: string
) {
    try {
        let adjustedPromotoraId: string | undefined;
        let targetWeekDateStr: string | undefined;
        let earliestAffectedWeekStr: string | undefined;
        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);
        const activeWeekStr = activeWeekInfo.activeWeekStr;
        const activeWeekDate = activeWeekInfo.activeWeekDate;

        await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, 'loans', loanId);
            const loanSnap = await transaction.get(loanRef);
            const configRef = doc(db, 'config', 'main');
            const configSnap = await transaction.get(configRef);
            const configData = configSnap.data() as AppConfig | undefined;
            const penaltyThreshold = getExtraWeekThreshold(configData);

            if (!loanSnap.exists()) {
                throw new Error('Préstamo no encontrado');
            }

            const loan = loanSnap.data() as Loan;
            adjustedPromotoraId = loan.promotoraId;

            const client = await getClient(loan.clientId);
            const loanPlan = await getLoanPlan(loan.loanPlanId);
            const walletRef = doc(db, 'wallet', 'main');

            if (!loanPlan) {
                throw new Error('Plan de préstamo no encontrado');
            }

            const weeklyPayment = (loan.amount / 1000) * loanPlan.weeklyPaymentRate;
            const currentPayments = (loan.payments || []).map(p => ({
                ...p,
                date: parseFirestoreDate(p.date).toISOString()
            }));

            // Calcular el sábado de corte exacto para este weekNumber del préstamo
            const loanStartDate = parseFirestoreDate(loan.startDate);
            const loanStartSat = getSaturdayOfWeek(loanStartDate);
            targetWeekDateStr = addWeeksToWeekStr(formatDateToYMD(loanStartSat), Number(weekNumber));
            const targetSatIso = `${targetWeekDateStr}T00:00:00.000Z`;
            const existingP = currentPayments.find(p => Number(p.weekNumber) === Number(weekNumber));

            let allPayments: Payment[] = [];
            let newRegisteredWeekDate: string | undefined;

            if (tag === 'limpiar' || amountPaid < 0) {
                // Modo eliminación / limpiar: quitar el abono de esa semana por completo
                allPayments = currentPayments.filter(p => Number(p.weekNumber) !== Number(weekNumber));
            } else {
                const otherPayments = currentPayments.filter(p => Number(p.weekNumber) !== Number(weekNumber));
                const paymentWeekDateStr = activeWeekStr;

                let newPayment: Payment;
                if (tag === 'falla') {
                    newPayment = {
                        date: targetSatIso,
                        amount: 0,
                        weekNumber: Number(weekNumber),
                        isRecovered: false,
                        isReverted: false,
                        isAdvance: false,
                        isAccumulated: true,
                        paymentType: 'regular'
                    };
                } else if (tag === 'recuperado') {
                    const recWeekDate = (registeredWeekDate && /^\d{4}-\d{2}-\d{2}$/.test(registeredWeekDate))
                        ? toWeekStr(registeredWeekDate)
                        : paymentWeekDateStr;
                    newRegisteredWeekDate = recWeekDate;
                    const finalAmount = amountPaid > 0 ? amountPaid : weeklyPayment;
                    const prevAmt = (existingP && !existingP.isReverted) ? (Number(existingP.amount) || 0) : 0;
                    let recoveredDelta: number | undefined;
                    if (prevAmt > 0 && !existingP?.isRecovered && finalAmount > prevAmt) {
                        recoveredDelta = Math.round((finalAmount - prevAmt) * 100) / 100;
                    } else if (existingP?.isRecovered && typeof existingP.recoveredAmount === 'number') {
                        const priorBase = Math.max(0, prevAmt - existingP.recoveredAmount);
                        recoveredDelta = Math.max(0, Math.round((finalAmount - priorBase) * 100) / 100);
                    }
                    newPayment = {
                        date: targetSatIso,
                        amount: finalAmount,
                        weekNumber: Number(weekNumber),
                        isRecovered: true,
                        isReverted: false,
                        isAdvance: false,
                        isAccumulated: true,
                        paymentType: 'recovered',
                        registeredWeekDate: recWeekDate,
                        ...(recoveredDelta !== undefined ? { recoveredAmount: recoveredDelta } : {}),
                    };
                } else if (tag === 'asumido') {
                    newPayment = {
                        date: targetSatIso,
                        amount: amountPaid > 0 ? amountPaid : weeklyPayment,
                        weekNumber: Number(weekNumber),
                        isRecovered: false,
                        isReverted: false,
                        isAdvance: false,
                        isAccumulated: true,
                        paymentType: 'assumed'
                    };
                } else if (tag === 'adelanto') {
                    const explicitRegDate = (registeredWeekDate && /^\d{4}-\d{2}-\d{2}$/.test(registeredWeekDate))
                        ? toWeekStr(registeredWeekDate)
                        : undefined;
                    if (explicitRegDate && explicitRegDate >= targetWeekDateStr) {
                        throw new Error(`La semana de ingreso del adelanto (${formatWeekLabelDMY(explicitRegDate)}) debe ser anterior a la semana de la cuota (${formatWeekLabelDMY(targetWeekDateStr)}).`);
                    }
                    const resolvedRegDate = explicitRegDate
                        || (existingP?.registeredWeekDate && existingP.registeredWeekDate < targetWeekDateStr
                            ? toWeekStr(existingP.registeredWeekDate)
                            : undefined)
                        || (paymentWeekDateStr < targetWeekDateStr
                            ? paymentWeekDateStr
                            : getPreviousSaturdayStr(targetWeekDateStr));
                    newRegisteredWeekDate = resolvedRegDate;
                    newPayment = {
                        date: targetSatIso,
                        amount: amountPaid > 0 ? amountPaid : weeklyPayment,
                        weekNumber: Number(weekNumber),
                        isRecovered: false,
                        isReverted: false,
                        isAdvance: true,
                        isAccumulated: true,
                        paymentType: 'adelanto_entrante',
                        registeredWeekDate: resolvedRegDate
                    };
                } else {
                    // 'pagado'
                    newPayment = {
                        date: targetSatIso,
                        amount: amountPaid,
                        weekNumber: Number(weekNumber),
                        isRecovered: false,
                        isReverted: false,
                        isAdvance: false,
                        isAccumulated: true,
                        paymentType: 'regular'
                    };
                }

                allPayments = [...otherPayments, newPayment].sort((a, b) => Number(a.weekNumber) - Number(b.weekNumber));
            }

            earliestAffectedWeekStr = [
                targetWeekDateStr,
                activeWeekStr,
                existingP?.registeredWeekDate ? toWeekStr(existingP.registeredWeekDate) : undefined,
                newRegisteredWeekDate,
            ]
                .filter((w): w is string => Boolean(w))
                .sort()[0];

            const currentLoanWeek = Math.max(0, getCurrentLoanWeekNumber(loanStartDate, activeWeekDate));

            const originalTotalPaid = (loan.payments || []).reduce((acc, p) => acc + p.amount, 0);
            const newTotalPaid = allPayments.reduce((acc, p) => acc + p.amount, 0);
            const walletAdjustment = newTotalPaid - originalTotalPaid;

            if (walletAdjustment !== 0) {
                const walletTransactionRef = doc(collection(db, 'walletTransactions'));
                transaction.set(walletTransactionRef, {
                    type: walletAdjustment > 0 ? 'credit' : 'debit',
                    amount: Math.abs(walletAdjustment),
                    date: new Date(),
                    description: (tag === 'limpiar' || amountPaid < 0)
                        ? `Reversión/Limpieza manual de abono de ${client?.name || 'N/A'} (Semana ${weekNumber}).`
                        : `Ajuste manual de abono (${tag.toUpperCase()}) de ${client?.name || 'N/A'} (Semana ${weekNumber}).`,
                    loanId: loanId,
                    clientId: loan.clientId,
                    userId: userId || null,
                });
                
                transaction.set(walletRef, { balance: increment(walletAdjustment) }, { merge: true });
            }

            const baseTerm = loanPlan.termInWeeks;
            const hasPenalty = doesLoanHavePenalty({ ...loan, payments: allPayments }, baseTerm, weeklyPayment, penaltyThreshold, activeWeekDate);
            
            const isExpired = currentLoanWeek > baseTerm;
            const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
            const totalExpected = totalTerm * weeklyPayment;
            const balance = Math.max(0, totalExpected - newTotalPaid);

            const totalPaidInBaseTerm = allPayments
                .filter(p => Number(p.weekNumber) >= 1 && Number(p.weekNumber) <= baseTerm && !p.isReverted)
                .reduce((sum, p) => sum + p.amount, 0);

            // Si se limpió el abono (tag === 'limpiar'), esa semana queda PENDIENTE y el préstamo YA NO puede estar liquidado ('Paid Off')
            let newStatus: Loan['status'] = loan.status;
            if (tag === 'limpiar') {
                newStatus = (isExpired || currentLoanWeek > totalTerm) ? 'Overdue' : 'Active';
            } else if (balance <= 0) {
                newStatus = (isExpired && totalPaidInBaseTerm < (baseTerm * weeklyPayment)) ? 'Pagado desde CV' : 'Paid Off';
            } else {
                newStatus = (isExpired || currentLoanWeek > totalTerm) ? 'Overdue' : 'Active';
            }

            transaction.update(loanRef, cleanFirestoreData({
                payments: allPayments,
                status: newStatus,
                hasPenalty: hasPenalty ? true : false
            }));
        });

        // Sincronizar automáticamente la liquidación de la promotora en Firestore desde la semana más temprana afectada
        const syncStartWeek = earliestAffectedWeekStr || targetWeekDateStr;
        if (adjustedPromotoraId && syncStartWeek) {
            await syncPromotoraSettlementsFromWeek(adjustedPromotoraId, syncStartWeek, { forceRefreshMetrics: true });
        }

        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${loanId}`);
        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/consultar-cliente');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');
        revalidatePath('/inicio/pendientes');
        revalidatePath('/inicio/cartera-vencida');
        
        return { 
            success: true, 
            message: (tag === 'limpiar' || amountPaid < 0) 
                ? `Abono de semana ${weekNumber} limpiado y disponible para registro posterior.` 
                : `Ajuste manual (${tag.toUpperCase()}) aplicado correctamente a semana ${weekNumber}.` 
        };

    } catch (error: any) {
        console.error('Error in manualAdjustPaymentAction:', error);
        return { success: false, message: `Error al ajustar el pago: ${error.message}` };
    }
}

const AUTH_PASSWORD = "0120";

/**
 * Elimina la semana extra de penalización a un préstamo,
 * validando la contraseña de autorización.
 */
export async function removeExtraWeekPenaltyAction(
    loanId: string,
    password: string,
    userId?: string
) {
    if (password !== AUTH_PASSWORD) {
        return { success: false, message: 'Contraseña de autorización incorrecta.' };
    }

    try {
        let clientName: string = 'Cliente';
        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);

        await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, 'loans', loanId);
            const loanSnap = await transaction.get(loanRef);

            if (!loanSnap.exists()) {
                throw new Error('Préstamo no encontrado');
            }

            const loan = loanSnap.data() as Loan;

            const client = await getClient(loan.clientId);
            if (client?.name) clientName = client.name;

            const loanPlan = await getLoanPlan(loan.loanPlanId);
            const baseTerm = loanPlan ? loanPlan.termInWeeks : 14;
            const weeklyPayment = loanPlan ? (loan.amount / 1000) * loanPlan.weeklyPaymentRate : 0;

            const currentPayments = loan.payments || [];

            // Remover cualquier pago registrado en la semana extra que sea solo falla o vacío ($0)
            const cleanedPayments = currentPayments.filter(p => {
                if (p.weekNumber > baseTerm && (!p.amount || p.amount === 0)) {
                    return false;
                }
                return true;
            });

            const currentLoanWeek = Math.max(1, getCurrentLoanWeekNumber(parseFirestoreDate(loan.startDate), activeWeekInfo.activeWeekDate));
            const newTotalPaid = cleanedPayments.reduce((acc, p) => acc + p.amount, 0);

            // Plazo sin penalización = baseTerm
            const totalTerm = baseTerm;
            const totalExpected = totalTerm * weeklyPayment;
            const balance = Math.max(0, totalExpected - newTotalPaid);
            const isExpired = currentLoanWeek > baseTerm;

            const totalPaidInBaseTerm = cleanedPayments
                .filter(p => p.weekNumber >= 1 && p.weekNumber <= baseTerm && !p.isReverted)
                .reduce((sum, p) => sum + p.amount, 0);

            let newStatus: Loan['status'] = loan.status;
            if (balance <= 0) {
                newStatus = (isExpired && totalPaidInBaseTerm < (baseTerm * weeklyPayment)) ? 'Pagado desde CV' : 'Paid Off';
            } else {
                newStatus = isExpired ? 'Overdue' : 'Active';
            }

            transaction.update(loanRef, cleanFirestoreData({
                payments: cleanedPayments,
                hasPenalty: false,
                extraWeekWaived: true,
                status: newStatus
            }));
        });

        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${loanId}`);
        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/pendientes');

        return {
            success: true,
            message: `Semana extra eliminada exitosamente para ${clientName}.`
        };
    } catch (error: any) {
        console.error('Error in removeExtraWeekPenaltyAction:', error);
        return { success: false, message: `Error al eliminar la semana extra: ${error.message}` };
    }
}

/**
 * Restablece la regla automática de semana extra si fue previamente retirada.
 */
export async function restoreExtraWeekPenaltyAction(
    loanId: string,
    password: string,
    userId?: string
) {
    if (password !== AUTH_PASSWORD) {
        return { success: false, message: 'Contraseña de autorización incorrecta.' };
    }

    try {
        let clientName: string = 'Cliente';
        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);

        await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, 'loans', loanId);
            const loanSnap = await transaction.get(loanRef);

            if (!loanSnap.exists()) {
                throw new Error('Préstamo no encontrado');
            }

            const loan = loanSnap.data() as Loan;
            const client = await getClient(loan.clientId);
            if (client?.name) clientName = client.name;

            const configRef = doc(db, 'config', 'main');
            const configSnap = await transaction.get(configRef);
            const configData = configSnap.data() as AppConfig | undefined;
            const penaltyThreshold = getExtraWeekThreshold(configData);

            const loanPlan = await getLoanPlan(loan.loanPlanId);
            const baseTerm = loanPlan ? loanPlan.termInWeeks : 14;
            const weeklyPayment = loanPlan ? (loan.amount / 1000) * loanPlan.weeklyPaymentRate : 0;

            const currentPayments = loan.payments || [];
            const hasPenalty = doesLoanHavePenalty({ ...loan, extraWeekWaived: false }, baseTerm, weeklyPayment, penaltyThreshold, activeWeekInfo.activeWeekDate);

            const currentLoanWeek = Math.max(1, getCurrentLoanWeekNumber(parseFirestoreDate(loan.startDate), activeWeekInfo.activeWeekDate));
            const newTotalPaid = currentPayments.reduce((acc, p) => acc + p.amount, 0);

            const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
            const totalExpected = totalTerm * weeklyPayment;
            const balance = Math.max(0, totalExpected - newTotalPaid);
            const isExpired = currentLoanWeek > baseTerm;

            const totalPaidInBaseTerm = currentPayments
                .filter(p => p.weekNumber >= 1 && p.weekNumber <= baseTerm && !p.isReverted)
                .reduce((sum, p) => sum + p.amount, 0);

            let newStatus: Loan['status'] = loan.status;
            if (balance <= 0) {
                newStatus = (isExpired && totalPaidInBaseTerm < (baseTerm * weeklyPayment)) ? 'Pagado desde CV' : 'Paid Off';
            } else {
                newStatus = (isExpired || currentLoanWeek > totalTerm) ? 'Overdue' : 'Active';
            }

            transaction.update(loanRef, cleanFirestoreData({
                hasPenalty: hasPenalty ? true : false,
                extraWeekWaived: false,
                status: newStatus
            }));
        });

        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${loanId}`);
        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/pendientes');

        return {
            success: true,
            message: `Semana extra restablecida para ${clientName}.`
        };
    } catch (error: any) {
        console.error('Error in restoreExtraWeekPenaltyAction:', error);
        return { success: false, message: `Error al restablecer la semana extra: ${error.message}` };
    }
}

/**
 * Sincroniza y recalcula automáticamente la liquidación de una promotora
 * a partir de una semana específica hacia adelante en promotoraSettlements, precapturas y weeklyClosures.
 */
export async function syncPromotoraSettlementsFromWeek(
    promotoraId: string,
    fromWeekDateStr: string,
    options?: { forceRefreshMetrics?: boolean }
) {
    try {
        if (!promotoraId || !fromWeekDateStr) return;

        // 1. Obtener settlements guardados para esta promotora
        const settlementsCol = collection(db, 'promotoraSettlements');
        const q = query(
            settlementsCol, 
            where('promotoraId', '==', promotoraId)
        );
        const settlementsSnap = await getDocs(q);
        const allSettlements = settlementsSnap.docs.map(d => ({ id: d.id, ...d.data() } as PromotoraSettlement));
        
        // Semanas a partir de fromWeekDateStr
        const targetSettlements = allSettlements
            .filter(s => s.weekDate && s.weekDate >= fromWeekDateStr)
            .sort((a, b) => a.weekDate.localeCompare(b.weekDate));

        // Si la semana objetivo no tenía registro guardado, agregarla a la lista de sincronización
        if (!targetSettlements.some(s => s.weekDate === fromWeekDateStr)) {
            targetSettlements.unshift({
                id: `${promotoraId}_${fromWeekDateStr}`,
                promotoraId,
                weekDate: fromWeekDateStr,
                debeEntregar: 0,
                falla: 0,
                efectivo: 0,
                recuperado: 0,
                total: 0,
                diferencia: 0,
                deuda: 0,
                venta: 0,
                comicion: 0,
                comicionPercent: 0,
                supervision: 0,
                supervisionPercent: 0,
                abonoSemanal: 0,
                adelEnt: 0,
                adelSal: 0,
                isClosed: false,
            });
        }

        // 2. Traer préstamos de la promotora, planes y configuración
        const [loansSnap, plansSnap, config, promSnap] = await Promise.all([
            getDocs(query(collection(db, 'loans'), where('promotoraId', '==', promotoraId))),
            getDocs(collection(db, 'loanPlans')),
            getAppConfig(),
            getDoc(doc(db, 'promotoras', promotoraId))
        ]);

        const loans = loansSnap.docs.map(d => ({ id: d.id, ...d.data() } as Loan));
        const loanPlans = plansSnap.docs.map(d => ({ id: d.id, ...d.data() } as LoanPlan));
        const promotoraData = promSnap.exists() ? (promSnap.data() as Promotora) : null;
        const promotoraName = promotoraData?.name || 'Promotora';
        const localidadId = promotoraData?.localidadId;

        let plazaId: string | undefined;
        if (localidadId) {
            const locSnap = await getDoc(doc(db, 'localidades', localidadId));
            if (locSnap.exists()) {
                plazaId = (locSnap.data() as Localidad).plazaId;
            }
        }

        const nowIso = new Date().toISOString();
        let currentPrevSettlement: PromotoraSettlement | null = null;

        // Para la primera semana objetivo, buscar la liquidación de la semana anterior
        const firstWeekDate = targetSettlements[0].weekDate;
        const prevFirstWeekStr = getPreviousSaturdayStr(firstWeekDate);
        const prevFirstSnap = await getDoc(doc(db, 'promotoraSettlements', `${promotoraId}_${prevFirstWeekStr}`));
        if (prevFirstSnap.exists()) {
            currentPrevSettlement = prevFirstSnap.data() as PromotoraSettlement;
        }

        const batch = writeBatch(db);
        let batchCount = 0;

        for (const curS of targetSettlements) {
            const wDate = curS.weekDate;
            const prevWeekStr = getPreviousSaturdayStr(wDate);

            if (!currentPrevSettlement || currentPrevSettlement.weekDate !== prevWeekStr) {
                const prevSnap = await getDoc(doc(db, 'promotoraSettlements', `${promotoraId}_${prevWeekStr}`));
                currentPrevSettlement = prevSnap.exists() ? (prevSnap.data() as PromotoraSettlement) : null;
            }

            // Buscar precaptura si existe plazaId
            let precapturaRef = null;
            let precapturaData: Precaptura | null = null;
            if (plazaId) {
                precapturaRef = doc(db, 'precapturas', `${plazaId}_${wDate}`);
                const pSnap = await getDoc(precapturaRef);
                if (pSnap.exists()) {
                    precapturaData = pSnap.data() as Precaptura;
                }
            }

            const rawPrecapturaRow = precapturaData?.rows?.[promotoraId];
            // Sanitizar precapturaRow para que los campos derivados de préstamos siempre se recalculen en vivo
            const precapturaRow = rawPrecapturaRow
                ? {
                    ...rawPrecapturaRow,
                    falla: undefined,
                    debeEntregar: undefined,
                    adelantosEntrantes: undefined,
                    adelantosSalientes: undefined,
                    recuperado: undefined,
                    totalEntregar: undefined,
                    diferencia: undefined,
                }
                : undefined;

            const savedSettlementForCalc = options?.forceRefreshMetrics
                ? {
                    ...curS,
                    isClosed: false,
                    debeEntregar: undefined,
                    falla: undefined,
                    adelEnt: undefined,
                    adelSal: undefined,
                    recuperado: undefined,
                    efectivo: undefined,
                    total: undefined,
                    diferencia: undefined,
                    deuda: undefined,
                }
                : curS;

            const computed = computePromotoraWeekMetrics({
                promotoraId,
                promotoraName,
                targetWeekStr: wDate,
                loans,
                loanPlans,
                config,
                prevSettlement: currentPrevSettlement,
                precapturaRow,
                savedSettlement: savedSettlementForCalc,
            });

            const updatedSettlement: PromotoraSettlement = {
                ...curS,
                ...computed,
                isClosed: curS.isClosed ?? false,
                updatedAt: nowIso,
            };

            const sRef = doc(db, 'promotoraSettlements', curS.id);
            batch.set(sRef, cleanFirestoreData(updatedSettlement), { merge: true });
            batchCount++;

            // Si hay precaptura, mantener la fila sincronizada
            if (precapturaRef && precapturaData && rawPrecapturaRow) {
                const updatedRow = {
                    ...rawPrecapturaRow,
                    debeEntregar: computed.debeEntregar,
                    adelantosEntrantes: computed.adelEnt,
                    adelantosSalientes: computed.adelSal,
                    recuperado: computed.recuperado,
                    falla: computed.falla,
                    efectivo: computed.efectivo,
                    totalEntregar: computed.total,
                    diferencia: computed.diferencia,
                    venta: computed.venta,
                    comision: computed.comicion,
                    supervision: computed.supervision,
                };
                batch.update(precapturaRef, {
                    [`rows.${promotoraId}`]: cleanFirestoreData(updatedRow),
                    updatedAt: nowIso,
                });
                batchCount++;
            }

            // Actualizar la referencia de previous para la siguiente iteración de semana
            currentPrevSettlement = updatedSettlement;

            // Actualizar weeklyClosures si existe cierre de esa semana
            const closureRef = doc(db, 'weeklyClosures', wDate);
            const closureSnap = await getDoc(closureRef);
            if (closureSnap.exists() && plazaId) {
                const cData = closureSnap.data() as WeeklyClosure;
                const pClosure = cData.plazaClosures?.[plazaId];
                if (pClosure) {
                    const locsSnap = await getDocs(query(collection(db, 'localidades'), where('plazaId', '==', plazaId)));
                    const locIds = locsSnap.docs.map(d => d.id);
                    const plazaPromIds = new Set<string>();
                    for (let i = 0; i < locIds.length; i += 30) {
                        const locChunk = locIds.slice(i, i + 30);
                        const pSnap = await getDocs(query(collection(db, 'promotoras'), where('localidadId', 'in', locChunk)));
                        pSnap.docs.forEach(d => plazaPromIds.add(d.id));
                    }

                    const weekSettlementsSnap = await getDocs(
                        query(collection(db, 'promotoraSettlements'), where('weekDate', '==', wDate))
                    );

                    let sumDebe = 0;
                    let sumCobrado = 0;
                    let sumFalla = 0;
                    let sumRecuperado = 0;
                    let sumVenta = 0;
                    let sawUpdatedPromotora = false;

                    weekSettlementsSnap.docs.forEach((docSnap) => {
                        if (!plazaPromIds.has(docSnap.data().promotoraId)) return;
                        const sData = docSnap.id === updatedSettlement.id
                            ? (sawUpdatedPromotora = true, updatedSettlement)
                            : (docSnap.data() as PromotoraSettlement);
                        sumDebe += Number(sData.debeEntregar) || 0;
                        sumCobrado += Number(sData.total) || 0;
                        sumFalla += Number(sData.falla) || 0;
                        sumRecuperado += Number(sData.recuperado) || 0;
                        sumVenta += Number(sData.venta) || 0;
                    });

                    if (!sawUpdatedPromotora && plazaPromIds.has(promotoraId)) {
                        sumDebe += Number(updatedSettlement.debeEntregar) || 0;
                        sumCobrado += Number(updatedSettlement.total) || 0;
                        sumFalla += Number(updatedSettlement.falla) || 0;
                        sumRecuperado += Number(updatedSettlement.recuperado) || 0;
                        sumVenta += Number(updatedSettlement.venta) || 0;
                    }

                    const updatedPlazaClosures = {
                        ...(cData.plazaClosures || {}),
                        [plazaId]: {
                            ...pClosure,
                            totalDebeEntregar: sumDebe,
                            totalCobrado: sumCobrado,
                            totalFalla: sumFalla,
                            totalRecuperado: sumRecuperado,
                            totalVenta: sumVenta,
                        }
                    };

                    batch.update(closureRef, {
                        plazaClosures: updatedPlazaClosures,
                        updatedAt: nowIso,
                    });
                    batchCount++;
                }
            }
        }

        if (batchCount > 0) {
            await batch.commit();
        }

        revalidateTag(CACHE_TAG_CLOSURES);
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');

    } catch (err: any) {
        console.error('Error in syncPromotoraSettlementsFromWeek:', err);
    }
}

export async function payOffLoanAction(loanId: string, userId?: string) {
    try {
        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);
        let targetPromotoraId: string | undefined;
        const result = await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, "loans", loanId);
            const loanDoc = await transaction.get(loanRef);
            const configRef = doc(db, 'config', 'main');
            const configSnap = await transaction.get(configRef);
            const configData = configSnap.data() as AppConfig | undefined;
            const penaltyThreshold = getExtraWeekThreshold(configData);
            
            if (!loanDoc.exists()) {
                throw new Error("Préstamo no encontrado.");
            }

            const loan = loanDoc.data() as Loan;
            targetPromotoraId = loan.promotoraId;
            const client = await getClient(loan.clientId);
            const loanPlan = await getLoanPlan(loan.loanPlanId);
            
            if (!loanPlan) {
                throw new Error("Plan de préstamo no encontrado.");
            }

            const weeklyPayment = (loan.amount / 1000) * loanPlan.weeklyPaymentRate;
            const loanStartDate = parseFirestoreDate(loan.startDate);
            const currentLoanWeek = Math.max(0, getCurrentLoanWeekNumber(loanStartDate, activeWeekInfo.activeWeekDate));
            
            const baseTerm = loanPlan.termInWeeks;
            const isExpired = currentLoanWeek > baseTerm;

            const currentPayments = (loan.payments || []).map(p => ({
                ...p,
                date: parseFirestoreDate(p.date).toISOString()
            }));

            const hasPenalty = doesLoanHavePenalty({ ...loan, payments: currentPayments }, baseTerm, weeklyPayment, penaltyThreshold, activeWeekInfo.activeWeekDate);
            const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
            
            const totalExpected = totalTerm * weeklyPayment;
            const totalPaid = currentPayments.reduce((acc, p) => acc + p.amount, 0);
            const settlementAmount = Math.max(0, totalExpected - totalPaid);
            
            const totalPaidInBaseTerm = currentPayments
                .filter(p => p.weekNumber >= 1 && p.weekNumber <= baseTerm && !p.isReverted)
                .reduce((sum, p) => sum + p.amount, 0);
            const finalStatus: Loan['status'] = (isExpired && totalPaidInBaseTerm < (baseTerm * weeklyPayment)) ? 'Pagado desde CV' : 'Paid Off';

            if (settlementAmount <= 0) {
                transaction.update(loanRef, { status: finalStatus });
                return { success: true, message: "Este préstamo ya estaba liquidado." };
            }

            // Registrar los pagos de las semanas restantes como Adelantos Entrantes
            const newPayments = [...currentPayments];
            let remainingToDistribute = settlementAmount;

            const liquidationWeekStr = activeWeekInfo.activeWeekStr;
            for (let w = 1; w <= totalTerm; w++) {
                const existingIndex = newPayments.findIndex(p => p.weekNumber === w);
                const currentPaid = existingIndex >= 0 ? newPayments[existingIndex].amount : 0;
                const needed = Math.max(0, weeklyPayment - currentPaid);
                if (needed > 0 && remainingToDistribute > 0) {
                    const payAmount = Math.min(needed, remainingToDistribute);
                    remainingToDistribute -= payAmount;
                    const existingP = existingIndex >= 0 ? newPayments[existingIndex] : null;
                    const isAdv = existingP ? Boolean(existingP.isAdvance || existingP.paymentType === 'adelanto_entrante' || w > currentLoanWeek) : (w > currentLoanWeek);
                    if (existingIndex >= 0) {
                        const updatedP: Payment = {
                            ...existingP!,
                            amount: currentPaid + payAmount,
                            isAdvance: isAdv,
                            isAccumulated: true,
                            paymentType: isAdv ? 'adelanto_entrante' : (existingP!.paymentType || 'regular'),
                        };
                        const regDate = isAdv ? (liquidationWeekStr || existingP!.registeredWeekDate) : existingP!.registeredWeekDate;
                        if (isAdv && regDate) {
                            updatedP.registeredWeekDate = regDate;
                        } else {
                            delete updatedP.registeredWeekDate;
                        }
                        newPayments[existingIndex] = updatedP;
                    } else {
                        const newP: Payment = {
                            date: new Date().toISOString(),
                            amount: payAmount,
                            weekNumber: w,
                            isAdvance: isAdv,
                            isAccumulated: true,
                            paymentType: isAdv ? 'adelanto_entrante' : 'regular',
                        };
                        if (isAdv && liquidationWeekStr) {
                            newP.registeredWeekDate = liquidationWeekStr;
                        }
                        newPayments.push(newP);
                    }
                } else if (existingIndex >= 0) {
                    newPayments[existingIndex] = {
                        ...newPayments[existingIndex],
                        isAccumulated: true
                    };
                }
            }

            if (remainingToDistribute > 0) {
                newPayments.push({
                    date: new Date().toISOString(),
                    amount: remainingToDistribute,
                    weekNumber: OVERFLOW_WEEK_NUMBER,
                    isAdvance: true,
                    isAccumulated: true,
                    paymentType: 'adelanto_entrante',
                    registeredWeekDate: liquidationWeekStr
                });
            }
            
            const walletRef = doc(db, 'wallet', 'main');
            const walletTransactionRef = doc(collection(db, 'walletTransactions'));
            transaction.set(walletTransactionRef, {
                type: 'credit',
                amount: settlementAmount,
                date: new Date(),
                description: `Liquidación total de préstamo de ${client?.name || 'N/A'}.`,
                loanId: loanId,
                clientId: loan.clientId,
                userId: userId || null,
            });
            transaction.set(walletRef, { balance: increment(settlementAmount) }, { merge: true });

            transaction.update(loanRef, cleanFirestoreData({
                payments: newPayments,
                status: finalStatus,
                hasPenalty: hasPenalty ? true : false,
            }));
            
            return { success: true, message: "Préstamo liquidado con éxito." };
        });

        if (targetPromotoraId && activeWeekInfo.activeWeekStr) {
            await syncPromotoraSettlementsFromWeek(targetPromotoraId, activeWeekInfo.activeWeekStr);
        }

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/pendientes');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${loanId}`);
        revalidatePath('/inicio/bitacora');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');

        return result;

    } catch (error: any) {
        console.error('Error paying off loan:', error);
        return { success: false, message: `Error al liquidar el préstamo: ${error.message}` };
    }
}

export async function condoneLoanAction(
    loanId: string,
    params: { reason: string; notes?: string; hideFromSheets?: boolean; userId?: string; userName?: string }
) {
    try {
        const cleanReason = (params.reason || '').trim();
        if (!cleanReason) {
            return { success: false, message: 'Debes seleccionar o escribir el motivo de condonación.' };
        }
        const cleanNotes = (params.notes || '').trim();

        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);
        let targetPromotoraId: string | undefined;
        let targetClientId: string | undefined;
        let condonedAmountResult = 0;

        const result = await runTransaction(db, async (transaction) => {
            const loanRef = doc(db, 'loans', loanId);
            const loanDoc = await transaction.get(loanRef);
            const configRef = doc(db, 'config', 'main');
            const configSnap = await transaction.get(configRef);
            const configData = configSnap.data() as AppConfig | undefined;
            const penaltyThreshold = getExtraWeekThreshold(configData);

            if (!loanDoc.exists()) {
                throw new Error('Préstamo no encontrado.');
            }

            const loan = loanDoc.data() as Loan;
            if (loan.status === 'Condonado') {
                throw new Error('Este préstamo ya se encuentra condonado.');
            }
            if (loan.status === 'Paid Off' || loan.status === 'Pagado desde CV') {
                throw new Error('Este préstamo ya está liquidado.');
            }

            targetPromotoraId = loan.promotoraId;
            targetClientId = loan.clientId;
            const client = await getClient(loan.clientId);
            const loanPlan = await getLoanPlan(loan.loanPlanId);
            if (!loanPlan) {
                throw new Error('Plan de préstamo no encontrado.');
            }

            const weeklyPayment = (loan.amount / 1000) * loanPlan.weeklyPaymentRate;
            const baseTerm = loanPlan.termInWeeks;
            const currentPayments = (loan.payments || []).map((p) => ({
                ...p,
                date: parseFirestoreDate(p.date).toISOString(),
            }));
            const hasPenalty = doesLoanHavePenalty(
                { ...loan, payments: currentPayments },
                baseTerm,
                weeklyPayment,
                penaltyThreshold,
                activeWeekInfo.activeWeekDate
            );
            const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
            const totalExpected = Math.round(totalTerm * weeklyPayment * 100) / 100;
            const totalPaid = Math.round(
                currentPayments
                    .filter((p) => !p.isReverted)
                    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100
            ) / 100;
            const condonedAmount = Math.max(0, Math.round((totalExpected - totalPaid) * 100) / 100);
            condonedAmountResult = condonedAmount;

            const actor = (params.userName || params.userId || 'ADMIN').trim().toUpperCase();
            const nowIso = new Date().toISOString();
            const condonedWeekDate = activeWeekInfo.activeWeekStr;
            const hideFromSheets = Boolean(params.hideFromSheets);

            // NO se modifican pagos ni wallet/main: no entra efectivo a caja por condonación.
            transaction.update(loanRef, cleanFirestoreData({
                status: 'Condonado',
                previousStatus: loan.status === 'Overdue' ? 'Overdue' : 'Active',
                condonedAt: nowIso,
                condonedBy: actor,
                condonedReason: cleanReason,
                condonedNotes: cleanNotes || undefined,
                condonedAmount,
                condonedWeekDate,
                condonedHideFromSheets: hideFromSheets,
            }));

            const amountLabel = new Intl.NumberFormat('es-MX', {
                style: 'currency',
                currency: 'MXN',
            }).format(condonedAmount);
            const visibilityNote = hideFromSheets ? 'Oculto de hojas, PDF y Debe.' : 'Visible en hoja de semana con saldo $0.';
            const auditRef = doc(collection(db, 'walletTransactions'));
            transaction.set(auditRef, {
                type: 'credit',
                amount: 0,
                date: new Date(),
                description: `Condonación de préstamo (sin movimiento de caja) de ${client?.name || 'N/A'} — Motivo: ${cleanReason}. Saldo condonado: ${amountLabel}. ${visibilityNote}${cleanNotes ? ` Observaciones: ${cleanNotes}.` : ''} Autorizado por: ${actor}.`,
                loanId,
                clientId: loan.clientId,
                userId: params.userId || null,
            });

            return {
                success: true,
                condonedAmount,
                message: `Préstamo condonado por "${cleanReason}". Saldo condonado: ${amountLabel} (el cliente ya no adeuda nada y no se afectó caja).`,
            };
        });

        if (targetPromotoraId && activeWeekInfo.activeWeekStr) {
            await syncPromotoraSettlementsFromWeek(targetPromotoraId, activeWeekInfo.activeWeekStr);
        }

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/pendientes');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/clientes');
        if (targetClientId) revalidatePath(`/inicio/clientes/${targetClientId}`);
        revalidatePath('/inicio/bitacora');
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');
        revalidatePath('/inicio/avales');
        revalidatePath('/inicio/control');

        return { ...result, condonedAmount: condonedAmountResult };
    } catch (error: any) {
        console.error('Error condoning loan:', error);
        return { success: false, message: `Error al condonar el préstamo: ${error.message}` };
    }
}

export async function updateLoanCondonationVisibilityAction(
    loanId: string,
    hideFromSheets: boolean,
    actor?: { userId?: string; userName?: string }
) {
    try {
        const loanRef = doc(db, 'loans', loanId);
        const snap = await getDoc(loanRef);
        if (!snap.exists()) {
            return { success: false, message: 'Préstamo no encontrado.' };
        }
        const loan = snap.data() as Loan;
        if (loan.status !== 'Condonado') {
            return { success: false, message: 'Este préstamo no está condonado.' };
        }

        await updateDoc(loanRef, {
            condonedHideFromSheets: Boolean(hideFromSheets),
        });

        const activeWeekInfo = await resolveActiveWeekForLoanId(loanId);
        if (loan.promotoraId && activeWeekInfo.activeWeekStr) {
            await syncPromotoraSettlementsFromWeek(loan.promotoraId, activeWeekInfo.activeWeekStr);
        }

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/clientes');
        revalidatePath(`/inicio/clientes/${loan.clientId}`);
        revalidatePath('/inicio/debes');
        revalidatePath('/inicio/resumen');
        revalidatePath('/inicio/cierre-semanal');
        revalidatePath('/inicio/precaptura');
        revalidatePath('/inicio/control');

        const who = (actor?.userName || actor?.userId || '').trim();
        return {
            success: true,
            message: hideFromSheets
                ? `Préstamo ocultado de hojas de semana, PDF y Debe${who ? ` (${who})` : ''}.`
                : `Préstamo visible nuevamente en la hoja de semana con saldo $0${who ? ` (${who})` : ''}.`,
        };
    } catch (error: any) {
        console.error('Error updating condonation visibility:', error);
        return { success: false, message: `Error al actualizar visibilidad: ${error.message}` };
    }
}

export async function accumulateAssumedPaymentsAction(
    loanIds: string[], 
    userId?: string, 
    cutoffDateStr?: string,
    overdueAbonos?: { loanId: string; amount: number; gestor?: string }[]
) {
    try {
        const isTinyOverdueOnly = loanIds.length === 0 && (overdueAbonos?.length || 0) <= 5;
        const [plansSnap, clientsList, configSnap, closureCtx, promToPlazaMap] = await Promise.all([
            getDocs(collection(db, 'loanPlans')),
            isTinyOverdueOnly ? Promise.resolve([] as Client[]) : getCachedClients(),
            getDoc(doc(db, 'config', 'main')),
            fetchClosureContext(),
            isTinyOverdueOnly ? Promise.resolve(new Map<string, string>()) : buildPromotoraToPlazaMap(),
        ]);
        const loanPlans = plansSnap.docs.map(d => ({ id: d.id, ...d.data() } as LoanPlan));
        const clientByIdMap = new Map<string, Client>(clientsList.map(c => [c.id, c]));
        const penaltyThreshold = getExtraWeekThreshold(configSnap.data() as AppConfig | undefined);

        let totalAccumulated = 0;
        let count = 0;
        let overdueCount = 0;

        const mexicoNow = getMexicoNow();
        const requestedCutoffStr = cutoffDateStr ? toWeekStr(cutoffDateStr) : undefined;
        const explicitReferenceDate = requestedCutoffStr ? getWeekSaturdayDate(requestedCutoffStr) : undefined;

        // Particionar loanIds en bloques seguros (CHUNK_SIZE = 40) para garantizar
        // que no se exceda el límite de 500 operaciones por transacción de Firestore
        const CHUNK_SIZE = 40;
        const chunks: string[][] = [];
        for (let i = 0; i < loanIds.length; i += CHUNK_SIZE) {
            chunks.push(loanIds.slice(i, i + CHUNK_SIZE));
        }

        // Si loanIds está vacío pero vienen overdueAbonos (ej. abonos individuales de cartera vencida)
        if (chunks.length === 0 && (overdueAbonos || []).length > 0) {
            chunks.push([]);
        }

        for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
            const chunk = chunks[chunkIdx];
            // Procesar los overdueAbonos en el último chunk (o único chunk)
            const chunkOverdue = (chunkIdx === chunks.length - 1) ? (overdueAbonos || []) : [];

            await runTransaction(db, async (transaction) => {
                const walletRef = doc(db, 'wallet', 'main');
                
                const loanSnapshots = chunk.length > 0 
                    ? await Promise.all(chunk.map(id => transaction.get(doc(db, 'loans', id))))
                    : [];

                let chunkAccumulated = 0;
                let chunkCount = 0;
                let chunkOverdueCount = 0;

                const updateOps: { ref: any, data: any }[] = [];
                const txOps: any[] = [];

                for (const loanSnap of loanSnapshots) {
                    if (!loanSnap.exists()) continue;

                    const loan = loanSnap.data() as Loan;
                    const plan = loanPlans.find(p => p.id === loan.loanPlanId);
                    if (!plan) continue;

                    const client = clientByIdMap.get(loan.clientId);
                    const weeklyPayment = (loan.amount / 1000) * plan.weeklyPaymentRate;
                    const loanStartDate = parseFirestoreDate(loan.startDate);
                    const loanStartSat = getSaturdayOfWeek(loanStartDate);

                    const loanPlazaId = promToPlazaMap.get(loan.promotoraId || '') || '';
                    const plazaActiveWeekStr = getActiveOperationalWeekForPlaza(
                        loanPlazaId,
                        closureCtx.closures,
                        mexicoNow,
                        closureCtx.closureStartWeek
                    );
                    const plazaActiveWeekDate = getWeekSaturdayDate(plazaActiveWeekStr);
                    if (requestedCutoffStr && requestedCutoffStr > plazaActiveWeekStr) {
                        throw new Error(`La semana ${formatWeekLabelDMY(requestedCutoffStr)} aún no está habilitada para la plaza de ${client?.name || 'este préstamo'}. Primero debes cerrar la semana ${formatWeekLabelDMY(plazaActiveWeekStr)} en Cierre Semanal.`);
                    }
                    const effectiveRefDate = explicitReferenceDate || plazaActiveWeekDate;
                    
                    // Si se especificó fecha de corte, ignorar préstamos con fecha de inicio posterior a esa fecha
                    if (cutoffDateStr && loanStartSat.getTime() > effectiveRefDate.getTime()) {
                        continue;
                    }

                    // La semana hasta la cual se debe llenar se calcula en base a la semana activa de la plaza,
                    // garantizando que NUNCA se adelanten pagos más allá de la semana operativa habilitada
                    const realCurrentLoanWeek = getCurrentLoanWeekNumber(loanStartDate, plazaActiveWeekDate);
                    const targetLoanWeek = getCurrentLoanWeekNumber(loanStartDate, effectiveRefDate);
                    const currentWeekToFill = Math.max(0, Math.min(targetLoanWeek, realCurrentLoanWeek, plan.termInWeeks));
                    
                    const currentPayments = loan.payments || [];
                    let hasChanges = false;
                    const loanStartWeekStr = formatDateToYMD(loanStartSat);
                    const newPayments = currentPayments.map(p => {
                        if (p.isReverted) return p;
                        const isAssumedOrRecovered = Boolean(
                            p.paymentType === 'assumed' ||
                            p.paymentType === 'recovered' ||
                            p.isRecovered
                        );
                        const weekSatMs = loanStartSat.getTime() + (p.weekNumber * 7 * 24 * 3600 * 1000);
                        const pCollectionDate = getPaymentCollectionDate(p);
                        const regTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : weekSatMs;
                        const isAdv = !isAssumedOrRecovered && Boolean(p.isAdvance || p.paymentType === 'adelanto_entrante' || regTime < weekSatMs);

                        if (p.weekNumber <= currentWeekToFill && !p.isAccumulated) {
                            hasChanges = true;
                            return { 
                                ...p, 
                                isAccumulated: true,
                                isAdvance: isAdv,
                                paymentType: isAdv ? 'adelanto_entrante' : (p.paymentType || 'regular')
                            };
                        }
                        if (isAdv && (!p.isAdvance || p.paymentType !== 'adelanto_entrante')) {
                            hasChanges = true;
                            return {
                                ...p,
                                isAdvance: true,
                                paymentType: 'adelanto_entrante'
                            };
                        }
                        return p;
                    });

                    for (let w = 1; w <= currentWeekToFill; w++) {
                        const existingIndex = newPayments.findIndex(p => p.weekNumber === w);
                        const assumedDueDateIso = `${addWeeksToWeekStr(loanStartWeekStr, w)}T00:00:00.000Z`;
                        if (existingIndex >= 0) {
                            if (newPayments[existingIndex].isReverted) {
                                newPayments[existingIndex] = {
                                    date: assumedDueDateIso,
                                    amount: weeklyPayment,
                                    weekNumber: w,
                                    isAccumulated: true,
                                    paymentType: 'assumed'
                                };
                                chunkAccumulated += weeklyPayment;
                                chunkCount++;
                                hasChanges = true;

                                txOps.push({
                                    type: 'credit',
                                    amount: weeklyPayment,
                                    date: new Date(),
                                    description: `Abono asumido (Hoja) de ${client?.name || 'N/A'} - Sem ${w}`,
                                    loanId: loanSnap.id,
                                    clientId: loan.clientId,
                                    userId: userId || null
                                });
                            }
                        } else {
                            newPayments.push({
                                date: assumedDueDateIso,
                                amount: weeklyPayment,
                                weekNumber: w,
                                isAccumulated: true,
                                paymentType: 'assumed'
                            });
                            chunkAccumulated += weeklyPayment;
                            chunkCount++;
                            hasChanges = true;

                            txOps.push({
                                type: 'credit',
                                amount: weeklyPayment,
                                date: new Date(),
                                description: `Abono asumido (Hoja) de ${client?.name || 'N/A'} - Sem ${w}`,
                                loanId: loanSnap.id,
                                clientId: loan.clientId,
                                userId: userId || null
                            });
                        }
                    }

                    // REGLA DINÁMICA DE CARTERA VENCIDA Y LIQUIDACIÓN AUTOMÁTICA
                    const baseTerm = plan.termInWeeks;
                    const hasPenalty = doesLoanHavePenalty({ ...loan, payments: newPayments }, baseTerm, weeklyPayment, penaltyThreshold, plazaActiveWeekDate);
                    
                    const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
                    const totalExpected = totalTerm * weeklyPayment;
                    const newTotalPaid = newPayments.reduce((acc, p) => acc + (p.isReverted ? 0 : p.amount), 0);
                    const balance = Math.max(0, totalExpected - newTotalPaid);

                    const isExpired = realCurrentLoanWeek > baseTerm + 1;
                    const totalPaidInBaseTerm = newPayments
                        .filter(p => p.weekNumber >= 1 && p.weekNumber <= baseTerm && !p.isReverted)
                        .reduce((sum, p) => sum + p.amount, 0);

                    let newStatus = loan.status;
                    if (balance <= 0) {
                        newStatus = (isExpired && totalPaidInBaseTerm < (baseTerm * weeklyPayment)) ? 'Pagado desde CV' : 'Paid Off';
                    } else {
                        newStatus = (isExpired || realCurrentLoanWeek > totalTerm + 1) ? 'Overdue' : 'Active';
                    }

                    const penaltyChanged = (hasPenalty ? true : false) !== (loan.hasPenalty ? true : false);
                    if (hasChanges || newStatus !== loan.status || penaltyChanged) {
                        updateOps.push({ 
                            ref: loanSnap.ref, 
                            data: { 
                                payments: newPayments, 
                                status: newStatus,
                                hasPenalty: hasPenalty ? true : false
                            } 
                        });
                    }
                }

                // PROCESAR ABONOS DE CARTERA VENCIDA (Si fueron ingresados en la parte inferior de la hoja)
                const validOverdueAbonos = chunkOverdue.filter(a => a.amount > 0);
                if (validOverdueAbonos.length > 0) {
                    const overdueSnaps = await Promise.all(
                        validOverdueAbonos.map(a => transaction.get(doc(db, 'loans', a.loanId)))
                    );

                    for (let i = 0; i < validOverdueAbonos.length; i++) {
                        const abonoItem = validOverdueAbonos[i];
                        const oSnap = overdueSnaps[i];
                        if (!oSnap.exists()) continue;

                        const oLoan = oSnap.data() as Loan;
                        const oPlan = loanPlans.find(p => p.id === oLoan.loanPlanId);
                        if (!oPlan) continue;
                        const oClient = clientByIdMap.get(oLoan.clientId) || (await getClient(oLoan.clientId));

                        let oPlazaId = promToPlazaMap.get(oLoan.promotoraId || '') || '';
                        if (!oPlazaId && oLoan.promotoraId) {
                            const promSnap = await getDoc(doc(db, 'promotoras', oLoan.promotoraId));
                            const locId = promSnap.exists() ? (promSnap.data() as Promotora)?.localidadId : undefined;
                            if (locId) {
                                const locSnap = await getDoc(doc(db, 'localidades', locId));
                                if (locSnap.exists()) oPlazaId = (locSnap.data() as Localidad)?.plazaId || '';
                            }
                        }
                        const cvPaymentWeekDateStr = getActiveOperationalWeekForPlaza(
                            oPlazaId,
                            closureCtx.closures,
                            mexicoNow,
                            closureCtx.closureStartWeek
                        );
                        const oActiveWeekDate = getWeekSaturdayDate(cvPaymentWeekDateStr);
                        if (requestedCutoffStr && requestedCutoffStr > cvPaymentWeekDateStr) {
                            throw new Error(`La semana ${formatWeekLabelDMY(requestedCutoffStr)} aún no está habilitada para la plaza de ${oClient?.name || 'este préstamo'}. Primero debes cerrar la semana ${formatWeekLabelDMY(cvPaymentWeekDateStr)}.`);
                        }

                        const wp = (oLoan.amount / 1000) * oPlan.weeklyPaymentRate;
                        const baseTerm = oPlan.termInWeeks;
                        let remaining = abonoItem.amount;
                        const updatedPayments = [...(oLoan.payments || [])];

                        // 1. Cubrir semanas atrasadas/fallos
                        for (let w = 1; w <= baseTerm; w++) {
                            if (remaining <= 0) break;
                            const idx = updatedPayments.findIndex(p => p.weekNumber === w);
                            if (idx >= 0) {
                                const p = updatedPayments[idx];
                                if (!p.isReverted && p.amount < wp) {
                                    const needed = wp - p.amount;
                                    const toAdd = Math.min(needed, remaining);
                                    updatedPayments[idx] = {
                                        ...p,
                                        amount: p.amount + toAdd,
                                        isRecovered: true,
                                        isAccumulated: true,
                                        paymentType: 'recovered',
                                        registeredWeekDate: cvPaymentWeekDateStr
                                    };
                                    remaining -= toAdd;
                                }
                            } else {
                                const toPay = Math.min(wp, remaining);
                                updatedPayments.push({
                                    date: new Date().toISOString(),
                                    amount: toPay,
                                    weekNumber: w,
                                    isRecovered: true,
                                    isAccumulated: true,
                                    paymentType: 'recovered',
                                    registeredWeekDate: cvPaymentWeekDateStr
                                });
                                remaining -= toPay;
                            }
                        }

                        // 2. Si aún sobra, cubrir semana de penalización (máximo 1 semana extra; excedente a entrada única)
                        let penaltyLoopCount = 0;
                        if (wp > 0) {
                            while (remaining > 0 && penaltyLoopCount < 2) {
                                penaltyLoopCount++;
                                const maxW = Math.max(0, ...updatedPayments.map(p => p.weekNumber));
                                const nextW = Math.max(baseTerm + 1, maxW + 1);
                                const toPay = penaltyLoopCount === 1 ? Math.min(wp, remaining) : remaining;
                                updatedPayments.push({
                                    date: new Date().toISOString(),
                                    amount: toPay,
                                    weekNumber: penaltyLoopCount === 1 ? nextW : OVERFLOW_WEEK_NUMBER,
                                    isRecovered: true,
                                    isAccumulated: true,
                                    paymentType: 'recovered',
                                    registeredWeekDate: cvPaymentWeekDateStr
                                });
                                remaining -= toPay;
                            }
                        }

                        // 3. Recalcular saldo y status
                        const newTotalPaid = updatedPayments.filter(p => !p.isReverted).reduce((sum, p) => sum + p.amount, 0);
                        const hasPenalty = doesLoanHavePenalty({ ...oLoan, payments: updatedPayments }, baseTerm, wp, penaltyThreshold, oActiveWeekDate);
                        const totalExpected = (baseTerm + (hasPenalty ? 1 : 0)) * wp;
                        const newBalance = Math.max(0, totalExpected - newTotalPaid);
                        const newStatus: Loan['status'] = newBalance <= 0 ? 'Pagado desde CV' : 'Overdue';

                        const updateData: any = {
                            payments: updatedPayments,
                            status: newStatus,
                            hasPenalty: hasPenalty ? true : false
                        };
                        if (abonoItem.gestor) {
                            updateData.gestor = abonoItem.gestor;
                        }

                        updateOps.push({ ref: oSnap.ref, data: updateData });

                        txOps.push({
                            type: 'credit',
                            amount: abonoItem.amount,
                            date: new Date(),
                            description: `Abono Cartera Vencida (Hoja) de ${oClient?.name || 'Cliente'} ($${abonoItem.amount})`,
                            loanId: oSnap.id,
                            clientId: oLoan.clientId,
                            userId: userId || null
                        });

                        chunkAccumulated += abonoItem.amount;
                        chunkOverdueCount++;
                    }
                }
                
                updateOps.forEach(op => transaction.update(op.ref, cleanFirestoreData(op.data)));
                txOps.forEach(op => {
                    const txRef = doc(collection(db, 'walletTransactions'));
                    transaction.set(txRef, op);
                });

                if (chunkAccumulated > 0) {
                    transaction.set(walletRef, { balance: increment(chunkAccumulated) }, { merge: true });
                }

                totalAccumulated += chunkAccumulated;
                count += chunkCount;
                overdueCount += chunkOverdueCount;
            });
        }

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/pendientes');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/bitacora');
        let message = `Se formalizaron ${count} abonos asumidos`;
        if (overdueCount > 0) {
            message += ` y se descontaron ${overdueCount} abonos de Cartera Vencida`;
        }
        message += ` por un total de ${new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(totalAccumulated)}.`;
        
        return { success: true, count, totalAccumulated, message };
    } catch (error: any) {
        console.error('Error accumulating payments:', error);
        return { success: false, message: `Error: ${error.message}` };
    }
}

export async function applyCarteraVencidaAbonoAction(
    loanId: string, 
    amount: number, 
    gestor?: string, 
    userId?: string
) {
    return await accumulateAssumedPaymentsAction([], userId, undefined, [{ loanId, amount, gestor }]);
}

export async function revertPaymentsForWeekAction(loanIds: string[], weekNumber: number, userId?: string) {
    try {
        let totalToSubtract = 0;
        let count = 0;

        await runTransaction(db, async (transaction) => {
            const walletRef = doc(db, 'wallet', 'main');
            
            const loanSnapshots = await Promise.all(
                loanIds.map(id => transaction.get(doc(db, 'loans', id)))
            );

            for (const loanSnap of loanSnapshots) {
                if (!loanSnap.exists()) continue;

                const loan = loanSnap.data() as Loan;
                const currentPayments = loan.payments || [];
                
                const paymentToRevert = currentPayments.find(p => p.weekNumber === weekNumber);
                
                if (paymentToRevert) {
                    totalToSubtract += paymentToRevert.amount;
                    count++;

                    const updatedPayments = [
                        ...currentPayments.filter(p => p.weekNumber !== weekNumber),
                        {
                            date: paymentToRevert.date || new Date().toISOString(),
                            amount: 0,
                            weekNumber: weekNumber,
                            isReverted: true
                        }
                    ];
                    
                    let newStatus = loan.status;
                    if (newStatus === 'Paid Off' || newStatus === 'Pagado desde CV') {
                        newStatus = 'Active'; 
                    }

                    transaction.update(loanSnap.ref, cleanFirestoreData({ 
                        payments: updatedPayments,
                        status: newStatus
                    }));
                }
            }

            if (totalToSubtract > 0) {
                const auditTxRef = doc(collection(db, 'walletTransactions'));
                transaction.set(auditTxRef, {
                    type: 'debit',
                    amount: totalToSubtract,
                    date: new Date(),
                    description: `REVERSIÓN SEMANAL (Cristobal): Se quitaron ${count} pagos de la Semana ${weekNumber}.`,
                    userId: userId || null
                });
                
                transaction.set(walletRef, { balance: increment(-totalToSubtract) }, { merge: true });
            }
        });

        revalidatePath('/inicio/prestamos');
        revalidatePath('/inicio/pendientes');
        revalidatePath('/inicio/cartera-vencida');
        revalidatePath('/inicio/bitacora');
        return { success: true, message: `Se revirtieron ${count} abonos. Saldo de cartera ajustado en -${new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(totalToSubtract)}.` };
    } catch (error: any) {
        console.error('Error reverting payments:', error);
        return { success: false, message: `Error al revertir pagos: ${error.message}` };
    }
}
