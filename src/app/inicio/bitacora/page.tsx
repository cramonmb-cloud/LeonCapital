import { getWallet, getWalletTransactions } from "@/lib/firestore-data";
import { getCachedClients, getCachedUsers } from "@/lib/server-cache";
import { BitacoraClientPage } from "@/components/bitacora-client-page";
import type { Client, AppUser } from "@/lib/types";

export const dynamic = 'force-dynamic';

export default async function WalletPage() {
    // Consultar únicamente los movimientos de los últimos 31 días inicialmente para carga rápida
    // El usuario puede expandir bajo demanda a los últimos 4 meses desde Bitácora.
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 31);
    cutoffDate.setHours(0, 0, 0, 0);

    const [wallet, transactions, clients, users] = await Promise.all([
        getWallet(),
        getWalletTransactions(cutoffDate),
        getCachedClients(),
        getCachedUsers(),
    ]);

    const lightClients = clients.map((c) => ({ id: c.id, name: c.name } as Client));
    const lightUsers = users.map((u) => ({ id: u.id, username: u.username } as AppUser));

    return (
        <BitacoraClientPage 
            wallet={wallet} 
            transactions={transactions} 
            clients={lightClients} 
            users={lightUsers} 
        />
    );
}

