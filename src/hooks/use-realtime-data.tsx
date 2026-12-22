'use client';

import { useState, useEffect } from 'react';
import { collection, onSnapshot, DocumentData, Query } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import type { Loan, Client, LoanPlan, Plaza, Localidad, Promotora, AppUser, AppConfig, PromotoraSettlement, Personal, WeeklyClosure } from '@/lib/types';
import { errorEmitter } from '@/firebase/error-emitter';
import { FirestorePermissionError, type SecurityRuleContext } from '@/firebase/errors';

interface RealtimeData {
    loans: Loan[];
    clients: Client[];
    loanPlans: LoanPlan[];
    plazas: Plaza[];
    localidades: Localidad[];
    promotoras: Promotora[];
    promotoraSettlements: PromotoraSettlement[];
    weeklyClosures: WeeklyClosure[];
    users: AppUser[];
    personal: Personal[];
    config: AppConfig | null;
}

function normalizeRealtimeDoc<T>(docId: string, rawData: DocumentData): T {
    const data: Record<string, any> = { ...rawData };
    for (const key in data) {
        const val = data[key];
        if (val && typeof val === 'object') {
            if (typeof val.toDate === 'function') {
                data[key] = val.toDate().toISOString();
            } else if (typeof val.seconds === 'number') {
                data[key] = new Date(val.seconds * 1000).toISOString();
            }
        }
        if (key === 'payments' && Array.isArray(data[key])) {
            data[key] = data[key].map((p: any) => {
                if (p?.date && typeof p.date === 'object') {
                    if (typeof p.date.toDate === 'function') {
                        return { ...p, date: p.date.toDate().toISOString() };
                    } else if (typeof p.date.seconds === 'number') {
                        return { ...p, date: new Date(p.date.seconds * 1000).toISOString() };
                    }
                }
                return p;
            });
        }
    }
    return { id: docId, ...data } as T;
}

const initialData: RealtimeData = {
    loans: [],
    clients: [],
    loanPlans: [],
    plazas: [],
    localidades: [],
    promotoras: [],
    promotoraSettlements: [],
    weeklyClosures: [],
    users: [],
    personal: [],
    config: null,
};

export interface UseRealtimeDataOptions {
    enabledCollections?: Array<keyof RealtimeData>;
    queries?: Partial<Record<keyof RealtimeData, Query<DocumentData, DocumentData>>>;
    deps?: any[];
}

export function useRealtimeData(
    initialProps?: Partial<RealtimeData>,
    options?: UseRealtimeDataOptions
) {
  const [data, setData] = useState<RealtimeData>(() => ({
    ...initialData,
    ...initialProps
  }));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // We serialize the enabledCollections and query keys to use in the useEffect dependency array
  const enabledCollectionsSerialized = options?.enabledCollections?.join(',') || '';
  const queryKeysSerialized = options?.queries ? Object.keys(options.queries).join(',') : '';
  const depsSerialized = JSON.stringify(options?.deps || []);

  useEffect(() => {
    const baseCollections = {
        loans: collection(db, 'loans'),
        clients: collection(db, 'clients'),
        loanPlans: collection(db, 'loanPlans'),
        plazas: collection(db, 'plazas'),
        localidades: collection(db, 'localidades'),
        promotoras: collection(db, 'promotoras'),
        promotoraSettlements: collection(db, 'promotoraSettlements'),
        weeklyClosures: collection(db, 'weeklyClosures'),
        users: collection(db, 'users'),
        personal: collection(db, 'personal'),
        config: collection(db, 'config'),
    };

    const enabled = options?.enabledCollections || (Object.keys(baseCollections) as Array<keyof RealtimeData>);

    const unsubscribers = Object.entries(baseCollections)
      .filter(([key]) => enabled.includes(key as keyof RealtimeData))
      .map(([key, defaultCollRef]) => {
        const collRef = (options?.queries?.[key as keyof RealtimeData]) || defaultCollRef;
        const docsMap = new Map<string, any>();
        let initialized = false;

        return onSnapshot(collRef, 
          (snapshot) => {
              const changes = snapshot.docChanges();
              if (initialized && changes.length === 0) {
                  setLoading(false);
                  return;
              }

              for (let i = 0; i < changes.length; i++) {
                  const change = changes[i];
                  if (change.type === 'removed') {
                      docsMap.delete(change.doc.id);
                  } else {
                      docsMap.set(change.doc.id, normalizeRealtimeDoc(change.doc.id, change.doc.data()));
                  }
              }
              initialized = true;

              setData(prevData => {
                  const newData = { ...prevData };
                  if (key === 'config') {
                      const mainDoc = docsMap.get('main');
                      newData.config = mainDoc ? (mainDoc as AppConfig) : null;
                  } else {
                      const values = Array.from(docsMap.values());
                      if (key === 'loans') newData.loans = values as Loan[];
                      else if (key === 'clients') newData.clients = values as Client[];
                      else if (key === 'loanPlans') newData.loanPlans = values as LoanPlan[];
                      else if (key === 'plazas') newData.plazas = values as Plaza[];
                      else if (key === 'localidades') newData.localidades = values as Localidad[];
                      else if (key === 'promotoras') newData.promotoras = values as Promotora[];
                      else if (key === 'promotoraSettlements') newData.promotoraSettlements = values as PromotoraSettlement[];
                      else if (key === 'weeklyClosures') newData.weeklyClosures = values as WeeklyClosure[];
                      else if (key === 'users') newData.users = values as AppUser[];
                      else if (key === 'personal') newData.personal = values as Personal[];
                  }
                  return newData;
              });
              setLoading(false);
          },
          async (err) => {
            const path = 'path' in collRef ? (collRef as any).path : `${key} (query)`;
            const permissionError = new FirestorePermissionError({
              path: path,
              operation: 'list',
            } satisfies SecurityRuleContext);
            
            errorEmitter.emit('permission-error', permissionError);
            setError(permissionError);
            setLoading(false);
          }
        );
      });

    if (unsubscribers.length === 0) {
      setLoading(false);
    }

    return () => {
      unsubscribers.forEach(unsubscribe => unsubscribe());
    };
  }, [enabledCollectionsSerialized, queryKeysSerialized, depsSerialized]);

  return { data, loading, error };
}
