export type Client = {
  id: string;
  name: string;
  email: string;
  phone: string;
  street: string;
  neighborhood: string;
  postalCode: string;
  city: string;
  guarantee: string;
  endorsement: string;
  avatarUrl: string;
};

export type LoanPlan = {
  id: string;
  name: string;
  description: string;
  termInWeeks: number;
  weeklyPaymentRate: number; 
  highlight?: boolean;
  isDefault?: boolean;
};

export type Payment = {
  date: string;
  amount: number;
  weekNumber: number;
  isRecovered?: boolean;
  isReverted?: boolean;
  isAdvance?: boolean;
  isAccumulated?: boolean;
  paymentType?: 'regular' | 'recovered' | 'adelanto_entrante' | 'assumed';
  registeredWeekDate?: string;
  recoveredAmount?: number;
};

export type Loan = {
  id: string;
  clientId: string;
  loanPlanId: string;
  promotoraId?: string;
  amount: number;
  startDate: string;
  status: 'Active' | 'Overdue' | 'Paid Off' | 'Pagado desde CV' | 'Condonado';
  payments: Payment[];
  createdAt?: string;
  gestor?: string;
  hasPenalty?: boolean;
  extraWeekWaived?: boolean;
  previousStatus?: 'Active' | 'Overdue';
  condonedAt?: string;
  condonedBy?: string;
  condonedReason?: string;
  condonedNotes?: string;
  condonedAmount?: number;
  condonedWeekDate?: string;
  condonedHideFromSheets?: boolean;
};

export type Wallet = {
    id: string;
    balance: number;
}

export type WalletTransaction = {
    id: string;
    type: 'credit' | 'debit';
    amount: number;
    date: string;
    description: string;
    loanId?: string;
    clientId?: string;
    userId?: string;
};

export type Plaza = {
    id: string;
    name: string;
    highlight?: boolean;
};

export type Localidad = {
    id: string;
    name: string;
    plazaId: string;
    highlight?: boolean;
};

export type Promotora = {
    id: string;
    name: string;
    localidadId: string;
    personalId?: string;
    highlight?: boolean;
};

export type PromotoraSettlement = {
    id: string; // promotoraId_weekDate
    promotoraId: string;
    weekDate: string; // Saturday ISO string
    debeEntregar: number;
    falla: number;
    efectivo: number;
    recuperado: number;
    total: number;
    diferencia: number;
    deuda: number;
    venta: number;
    comicion: number;
    comicionPercent?: number;
    supervision?: number;
    supervisionPercent?: number;
    abonoSemanal: number;
    adelEnt: number;
    adelSal: number;
    semExt?: number;
    isClosed?: boolean;
    closedAt?: string;
    closedBy?: string;
    updatedAt?: string;
    updatedBy?: string;
};

export type PlazaClosureSummary = {
    closedAt?: string;
    closedBy?: string;
    totalPromotoras: number;
    totalDebeEntregar: number;
    totalCobrado: number;
    totalFalla: number;
    totalRecuperado: number;
    totalVenta: number;
};

export type WeeklyClosure = {
    id: string; // weekDate (YYYY-MM-DD)
    weekDate: string; // Saturday date string
    isGlobalClosed: boolean;
    closedPlazaIds: string[];
    plazaClosures?: Record<string, PlazaClosureSummary>;
    globalClosedAt?: string;
    globalClosedBy?: string;
    createdAt?: string;
    updatedAt?: string;
    updatedBy?: string;
};

export type PrecapturaGasto = {
    id: string;
    concepto: string;
    importe: number;
    observaciones?: string;
};

export type PrecapturaRow = {
    promotoraId: string;
    promotoraName: string;
    comicionPercent: number; // % Com
    supervisionPercent: number; // % Sup
    debeEntregar: number; // Debe Entregar
    falla: number; // Falla (manual)
    recuperado: number; // Recuperado (manual)
    totalEntregar: number; // Total a Entregar: debeEntregar - falla + recuperado
    diferencia: number; // Diferencia: totalEntregar - debeEntregar
    porcentajeFalla: number; // % Falla: (falla / debeEntregar) * 100
    venta: number; // Venta (manual)
    comision: number; // Comision: venta * (% Com / 100)
    supervision: number; // Supervision: venta * (% Sup / 100)
    adelantosEntrantes: number; // Adelantos Entrante
    adelantosSalientes: number; // Adelantos Saliente
    semanaExtra: number; // Sem. Extra (manual)
};

export type Precaptura = {
    id: string; // `${plazaId}_${weekDate}`
    plazaId: string;
    plazaName?: string;
    weekDate: string; // YYYY-MM-DD
    isClosed?: boolean; // Pendiente de cierre (false = pendiente, true = cerrado)
    fondo?: number;
    acumularSupervision?: boolean;
    observaciones?: string;
    rows?: Record<string, Partial<PrecapturaRow>>;
    gastos?: PrecapturaGasto[];
    updatedAt?: string;
    updatedBy?: string;
};

export type GastoConcept = {
    id: string;
    concepto: string;
    count?: number;
    lastUsedAt?: string;
};

export type UserPermissions = {
    dashboard: boolean;
    clients: boolean;
    consultarCliente: boolean;
    loans: boolean;
    overduePortfolio: boolean;
    carteraVencida: boolean;
    wallet: boolean;
    plans: boolean;
    settings: boolean;
    editClients: boolean;
    control: boolean;
    debes: boolean;
    imprenta: boolean;
    avales: boolean;
    precaptura: boolean;
    cierreSemanal: boolean;
    resumen: boolean;
    aguinaldos?: boolean;
    prestamosPagLiq?: boolean;
    unlockLoans?: boolean;
    gastos?: boolean;
    // Granular settings
    manageUsers: boolean;
    manageZones: boolean;
    manageMigration: boolean;
    managePlans: boolean;
    manageSystem: boolean;
    manageMaintenance: boolean;
    manageAvisos: boolean;
    managePersonal: boolean;
    // Mobile
    showMobileNavBar: boolean;
    mobileSections: string[];
};

export type AppUser = {
    id: string;
    username: string;
    role: 'admin' | 'supervisor';
    permissions: UserPermissions;
    password?: string;
    assignedPlazaIds?: string[];
    assignedLocalidadIds?: string[];
    personalId?: string;
    lastActive?: string;
    currentSection?: string;
    forceLogout?: boolean;
};

export type WhatsAppTemplates = {
    client: string;
    aval: string;
};

export type AppConfig = {
  appName?: string;
  logoUrl?: string;
  pwaLogoUrl?: string;
  logoFormat?: 'square' | 'horizontal';
  logoHeightHeader?: number;
  logoWidthHeader?: number;
  logoHeightDashboard?: number;
  logoWidthDashboard?: number;
  logoHeightLogin?: number;
  logoWidthLogin?: number;
  whatsappTemplate?: string; // Mantener por compatibilidad con default client
  whatsappTemplates?: Record<string, WhatsAppTemplates>; // PlazaId -> Templates
  menuConfig?: Record<string, 'operacion' | 'administracion' | 'gestion'>;
  menuOrder?: string[];
  operacionColor?: string;
  administracionColor?: string;
  gestionColor?: string;
  staffTypes?: string[];
  loginCoverUrl?: string;
  loginTitle?: string;
  loginSubtitle?: string;
  imgbbApiKey?: string;
  imprentaIframeUrl?: string;
  maxGuarantorClients?: number;
  guarantorAuthCode?: string;
  guarantorAuthCodeUpdatedAt?: string;
  extraWeekMissedThreshold?: number;
  roundWeeklyQuota?: boolean;
  debeIncludeAbonosSalientes?: boolean;
  closureStartWeek?: string;
  weeklySheetDesign?: 'design1' | 'design2';
  weeklySheetShowLogo?: boolean;
  weeklySheetLogoUrl?: string;
};

export type Aviso = {
  id: string;
  title: string;
  description: string;
  imageUrl?: string;
  createdAt: string; // ISO string
  createdBy: string; // Username
  readBy: string[]; // List of usernames who marked Enterado
  active: boolean;
};

export type Personal = {
  id: string;
  tipoPersonal: string; // Seleccionado del catálogo
  nombre: string;
  apellidoPaterno: string;
  apellidoMaterno: string;
  domicilio: string; // Calle y número
  colonia: string;
  codigoPostal: string;
  celular: string;
  entregoDocumentacion: boolean;
  firmoDocumentacion: boolean;
  fechaNacimiento: string; // YYYY-MM-DD
  fechaIngreso: string; // YYYY-MM-DD
  genero: 'H' | 'M';
  estadoNacimiento: string; // Código de 2 caracteres del estado mexicano
  curp: string; // CURP de 18 caracteres
  createdAt: string; // ISO String
  registeredBy?: string; // Username of the user who registered this employee
  promotoraId?: string; // ID de la promotora asignada
};
