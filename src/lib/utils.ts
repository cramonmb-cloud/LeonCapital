import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

const MEXICO_YMD_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Mexico_City',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const MEXICO_NOW_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Mexico_City',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hour12: false,
});

const MAX_DATE_CACHE_SIZE = 10000;
const mexicoYmdByMsCache = new Map<number, [number, number, number]>();
const saturdayMsByStringCache = new Map<string, number>();
const saturdayMsByInputMsCache = new Map<number, number>();
const YMD_PREFIX_REGEX = /^(\d{4})-(\d{2})-(\d{2})/;

function getMexicoYMDFromDate(d: Date): [number, number, number] {
  const ms = d.getTime();
  // Si fue guardada como medianoche UTC (ej. 2026-07-04T00:00:00.000Z en Timestamps de Firestore)
  // los primeros 10 caracteres representan la fecha original sin sesgo horario
  if (ms % 86400000 === 0) {
    return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
  }

  const cached = mexicoYmdByMsCache.get(ms);
  if (cached) return cached;

  const mexicoString = MEXICO_YMD_FORMATTER.format(d);
  const year = parseInt(mexicoString.slice(0, 4), 10);
  const month = parseInt(mexicoString.slice(5, 7), 10);
  const day = parseInt(mexicoString.slice(8, 10), 10);
  const tuple: [number, number, number] = [year, month, day];
  if (mexicoYmdByMsCache.size >= MAX_DATE_CACHE_SIZE) {
    mexicoYmdByMsCache.clear();
  }
  mexicoYmdByMsCache.set(ms, tuple);
  return tuple;
}

function getInputMs(dateInput: any): number | null {
  if (typeof dateInput?.toDate === 'function') {
    return dateInput.toDate().getTime();
  }
  if (dateInput?.seconds !== undefined && typeof dateInput.seconds === 'number') {
    return dateInput.seconds * 1000;
  }
  if (dateInput instanceof Date) {
    return dateInput.getTime();
  }
  const parsed = new Date(dateInput);
  return parsed.getTime();
}

/**
 * Parsea una fecha en formato string, Date o Timestamp garantizando que no se desfase por zona horaria.
 */
export function parseLocalDate(dateInput: any): Date {
  if (!dateInput) return getMexicoNow();

  if (typeof dateInput === 'string') {
    const match = dateInput.match(YMD_PREFIX_REGEX);
    if (match) {
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      return new Date(year, month, day, 12, 0, 0, 0);
    }
  }

  const ms = getInputMs(dateInput);
  if (ms !== null && !isNaN(ms)) {
    const [year, month, day] = getMexicoYMDFromDate(new Date(ms));
    return new Date(year, month - 1, day, 12, 0, 0, 0);
  }

  return new Date();
}

function getSaturdayTimestamp(dateInput: any = new Date()): number {
  if (!dateInput) {
    return computeSaturdayTimestampFromParsed(getMexicoNow());
  }

  if (typeof dateInput === 'string') {
    const cached = saturdayMsByStringCache.get(dateInput);
    if (cached !== undefined) return cached;
    const parsed = parseLocalDate(dateInput);
    const satMs = computeSaturdayTimestampFromParsed(parsed);
    if (saturdayMsByStringCache.size >= MAX_DATE_CACHE_SIZE) {
      saturdayMsByStringCache.clear();
    }
    saturdayMsByStringCache.set(dateInput, satMs);
    return satMs;
  }

  const ms = getInputMs(dateInput);
  if (ms !== null && !isNaN(ms)) {
    const cached = saturdayMsByInputMsCache.get(ms);
    if (cached !== undefined) return cached;
    const [py, pm, pd] = getMexicoYMDFromDate(new Date(ms));
    const parsed = new Date(py, pm - 1, pd, 12, 0, 0, 0);
    const satMs = computeSaturdayTimestampFromParsed(parsed);
    if (saturdayMsByInputMsCache.size >= MAX_DATE_CACHE_SIZE) {
      saturdayMsByInputMsCache.clear();
    }
    saturdayMsByInputMsCache.set(ms, satMs);
    return satMs;
  }

  return computeSaturdayTimestampFromParsed(parseLocalDate(dateInput));
}

function computeSaturdayTimestampFromParsed(parsed: Date): number {
  // 1. Obtener la fecha en formato YYYY-MM-DD en la zona horaria de México
  const mexicoString = MEXICO_YMD_FORMATTER.format(parsed);
  const year = parseInt(mexicoString.slice(0, 4), 10);
  const month = parseInt(mexicoString.slice(5, 7), 10);
  const day = parseInt(mexicoString.slice(8, 10), 10);

  // 2. Lógica: Sábado es el día 0 de la nueva semana operativa
  // Sun(0) -> -1, Mon(1) -> -2, ..., Fri(5) -> -6, Sat(6) -> -0
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const diff = (dayOfWeek + 1) % 7;

  return new Date(year, month - 1, day - diff, 0, 0, 0, 0).getTime();
}

/**
 * Calcula el sábado correspondiente a la semana operativa de una fecha dada,
 * forzando el cálculo al horario de la Ciudad de México.
 * La semana cambia a las 00:00 del sábado (hora CDMX).
 */
export function getSaturdayOfWeek(dateInput: any = new Date()): Date {
  return new Date(getSaturdayTimestamp(dateInput));
}

/**
 * Calcula el número de semana operativa de abono de un préstamo (1-indexado).
 * Relativo a la fecha de referencia (por defecto hora CDMX actual).
 * Cambia exactamente a las 00:00:00 del sábado (hora CDMX).
 * La Semana 1 (S1) corresponde al primer sábado de abono (+7 días del sábado de registro).
 */
export function getCurrentLoanWeekNumber(startDateInput: any, referenceDate: Date = getMexicoNow()): number {
  const startSatMs = getSaturdayTimestamp(startDateInput);
  const currentSatMs = getSaturdayTimestamp(referenceDate);
  const diffWeeks = Math.round((currentSatMs - startSatMs) / 604800000);
  return Math.max(0, diffWeeks);
}

/**
 * Obtiene la fecha actual normalizada al horario de la Ciudad de México
 * para cálculos consistentes en el servidor y cliente.
 */
export function getMexicoNow(): Date {
  const parts = MEXICO_NOW_FORMATTER.formatToParts(new Date());

  const map: any = {};
  for (let i = 0; i < parts.length; i++) {
    map[parts[i].type] = parts[i].value;
  }

  return new Date(
    parseInt(map.year, 10),
    parseInt(map.month, 10) - 1,
    parseInt(map.day, 10),
    parseInt(map.hour, 10),
    parseInt(map.minute, 10),
    parseInt(map.second, 10)
  );
}

export function generateColorPalette(numColors: number): string[] {
  const colors = [
    '#3b82f6', // blue-500
    '#22c55e', // green-500
    '#f97316', // orange-500
    '#8b5cf6', // violet-500
    '#ec4899', // pink-500
    '#10b981', // emerald-500
    '#f59e0b', // amber-500
    '#6366f1', // indigo-500
  ];

  if (numColors <= colors.length) {
    return colors.slice(0, numColors);
  }

  const extendedPalette: string[] = [...colors];
  for (let i = colors.length; i < numColors; i++) {
    const hash = (i.toString()).split('').reduce((acc, char) => char.charCodeAt(0) + ((acc << 5) - acc), 0);
    const h = (hash & 0xFF0000) >> 16;
    const s = (hash & 0x00FF00) >> 8;
    const l = (hash & 0x0000FF);
    extendedPalette.push(`#${('00' + h.toString(16)).slice(-2)}${('00' + s.toString(16)).slice(-2)}${('00' + l.toString(16)).slice(-2)}`);
  }

  return extendedPalette;
}

export interface ParsedEndorsement {
  name: string;
  street: string;
  neighborhood: string;
  postalCode: string;
  city: string;
  phone: string;
  guarantees: string;
}

/**
 * Parsea de forma robusta la cadena compuesta de un aval:
 * "NOMBRE (CALLE, COLONIA, CP, CIUDAD, Tel: TELEFONO, Garantía: GARANTIAS)"
 * asegurando soporte ante saltos de línea (\n), diferentes órdenes o ausencia de espacios.
 */
export function parseEndorsement(endorsementStr: string): ParsedEndorsement {
  if (!endorsementStr) {
    return { name: '', street: '', neighborhood: '', postalCode: '', city: '', phone: '', guarantees: '' };
  }

  const trimmed = endorsementStr.trim();
  const parenIndex = trimmed.indexOf('(');

  if (parenIndex === -1) {
    return {
      name: trimmed.toUpperCase(),
      street: '',
      neighborhood: '',
      postalCode: '',
      city: '',
      phone: '',
      guarantees: ''
    };
  }

  const name = trimmed.substring(0, parenIndex).trim().toUpperCase();

  // Contenido dentro del paréntesis
  let inside = trimmed.substring(parenIndex + 1).trim();
  if (inside.endsWith(')')) {
    inside = inside.substring(0, inside.length - 1).trim();
  }

  // Extraer teléfono (Tel: ...)
  let phone = '';
  const phoneMatch = inside.match(/Tel(?:[eé]fono)?:\s*([^,]+)/i);
  if (phoneMatch) {
    phone = phoneMatch[1].trim().toUpperCase();
    inside = inside.replace(phoneMatch[0], '');
  }

  // Extraer garantías (Garantía: ...)
  let guarantees = '';
  const guaranteeMatch = inside.match(/Garant[ií]a:\s*([\s\S]+)$/i);
  if (guaranteeMatch) {
    guarantees = guaranteeMatch[1].trim().toUpperCase();
    inside = inside.replace(guaranteeMatch[0], '');
  }

  // Dar formato con saltos de línea a garantías si vienen continuas (ej. 1.- ALGO2.- OTRO)
  if (guarantees) {
    guarantees = guarantees.replace(/(\d+\.-)/g, '\n$1').trim();
  }

  // Limpiar y separar partes de la dirección
  const addressParts = inside
    .split(',')
    .map(p => p.trim().toUpperCase())
    .filter(p => p !== '' && !p.startsWith('TEL') && !p.startsWith('GARANT'));

  let street = addressParts[0] || '';
  let neighborhood = addressParts[1] || '';
  let postalCode = addressParts[2] || '';
  let city = addressParts[3] || '';

  // Si el código postal no son números (4 o 5 dígitos) y no hay ciudad asignada
  if (postalCode && !/^\d{4,5}$/.test(postalCode) && !city) {
    city = postalCode;
    postalCode = '';
  }

  if (addressParts.length > 4 && !city) {
    city = addressParts.slice(3).join(', ');
  }

  return { name, street, neighborhood, postalCode, city, phone, guarantees };
}

/**
 * Obtiene el número mínimo de fallos requeridos para activar la semana extra de penalización.
 * Si no está configurado o es menor a 1, el valor predeterminado es 2.
 */
export function getExtraWeekThreshold(config?: { extraWeekMissedThreshold?: number } | null): number {
  if (config && typeof config.extraWeekMissedThreshold === 'number' && config.extraWeekMissedThreshold >= 1) {
    return Math.floor(config.extraWeekMissedThreshold);
  }
  return 2;
}

/**
 * Determina si una semana específica contó como fallo u omisión en el historial del préstamo:
 * REGLA ESTRICTA:
 * - Si el pago está PENDIENTE o ASUMIDO, NO es fallo.
 * - Solo es fallo si quedó registrado como tal como fallo y acumulado.
 */
export function isWeekMissedOrRecovered(
  payment: { amount?: number; isReverted?: boolean; isRecovered?: boolean; paymentType?: string; isAccumulated?: boolean } | undefined | null,
  weeklyPayment: number,
  weekNumber?: number,
  currentLoanWeek?: number
): boolean {
  if (payment && !payment.isReverted) {
    if (payment.paymentType === 'assumed') return false;
    const pAmount = (payment.amount === null || payment.amount === undefined || isNaN(payment.amount)) ? 0 : payment.amount;
    if (pAmount < weeklyPayment && payment.isAccumulated) {
      return true;
    }
    if ((payment.isRecovered || payment.paymentType === 'recovered') && payment.isAccumulated) {
      return true;
    }
    return false;
  }
  // Si no tiene pago, está PENDIENTE, NO es fallo
  return false;
}

/**
 * Determina si a un préstamo le aplica la semana extra de penalización (+1 semana).
 * REGLA ESTRICTA:
 * 1. Solo se activa si los fallos registrados como tal y acumulados alcanzan el umbral configurado (missedCount >= threshold).
 * 2. Si el pago está pendiente o asumido, NO es fallo y por tanto no activa la semana extra.
 * 3. Si el préstamo está liquidado ('Paid Off'), NO tiene penalización.
 */
export function isLoanClosedStatus(status?: string): boolean {
  return status === 'Paid Off' || status === 'Pagado desde CV' || status === 'Condonado';
}

export function isLoanHiddenFromSheets(
  loan?: { status?: string; condonedHideFromSheets?: boolean } | null
): boolean {
  return Boolean(loan && loan.status === 'Condonado' && loan.condonedHideFromSheets);
}

export function doesLoanHavePenalty(
  loan: { startDate: any; payments?: any[]; hasPenalty?: boolean; amount?: number; status?: string; extraWeekWaived?: boolean },
  baseTerm: number,
  weeklyPayment: number,
  threshold: number = 2,
  referenceDate: Date = getMexicoNow()
): boolean {
  if (loan.status === 'Paid Off' || loan.status === 'Pagado desde CV' || loan.status === 'Condonado') return false;
  if (loan.extraWeekWaived) return false;

  const payments = loan.payments || [];
  let missedCount = 0;

  const firstByWeek = new Map<number, any>();
  for (let idx = 0; idx < payments.length; idx++) {
    const pay = payments[idx];
    const wk = pay?.weekNumber;
    if (typeof wk === 'number' && wk >= 1 && wk <= baseTerm && !firstByWeek.has(wk)) {
      firstByWeek.set(wk, pay);
    }
  }

  for (const p of firstByWeek.values()) {
    if (!p.isReverted && p.paymentType !== 'assumed') {
      const pAmount = (p.amount === null || p.amount === undefined || isNaN(p.amount)) ? 0 : p.amount;
      if (p.isAccumulated && (pAmount < weeklyPayment || p.isRecovered || p.paymentType === 'recovered')) {
        missedCount++;
        if (missedCount >= threshold) return true;
      }
    }
    // Si no hay pago (p es undefined o isReverted), está PENDIENTE, NO cuenta como fallo acumulado
  }

  return missedCount >= threshold;
}

export interface LoanWeeklyDebeBreakdown {
  expectedQuota: number;
  abonoSaliente: number;
  netDebe: number;
  isActive: boolean;
  targetWeekNumber: number;
}

/**
 * Obtiene la fecha operativa (semana) en la que se recaudó físicamente un pago.
 * Prioriza `registeredWeekDate` (semana real de cobro) sobre `date` (vencimiento de la cuota),
 * de modo que los adelantos a cuotas futuras se atribuyan a la semana en que ingresó el dinero.
 */
export function getPaymentCollectionDate(payment?: {
  registeredWeekDate?: string;
  date?: any;
  paymentType?: string;
} | null): Date | null {
  if (!payment) return null;
  if (payment.registeredWeekDate) {
    return parseLocalDate(payment.registeredWeekDate);
  }
  if (payment.date) {
    // Los timestamps reales con hora explícita (ej. "2026-12-19T04:57:33.731Z" = 22:57 MX del viernes 18)
    // no deben truncarse a su fecha UTC; convertir al huso horario de México para asignar su semana real.
    if (
      payment.paymentType !== 'assumed' &&
      typeof payment.date === 'string' &&
      /^\d{4}-\d{2}-\d{2}T(?!00:00:00|12:00:00)\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(payment.date)
    ) {
      const instant = new Date(payment.date);
      if (!isNaN(instant.getTime())) {
        return instant;
      }
    }
    return parseLocalDate(payment.date);
  }
  return null;
}

/**
 * Calcula los abonos recuperados recaudados en la semana operativa indicada para un préstamo.
 * Suma únicamente abonos marcados explícitamente como `recovered` cuya fecha real de cobro
 * corresponde a la semana evaluada.
 */
export function calculateLoanRecuperadoForWeek(
  loan: { status?: string; payments?: any[] },
  loanPlan: { termInWeeks: number } | undefined,
  targetWeekSaturdayDate: Date | string,
  targetWeekNumber: number,
  expectedForLoan: number
): number {
  const targetDate = typeof targetWeekSaturdayDate === 'string'
    ? parseLocalDate(targetWeekSaturdayDate)
    : targetWeekSaturdayDate;
  const weekTime = getSaturdayOfWeek(targetDate).getTime();

  let recuperado = 0;
  (loan.payments || []).forEach(p => {
    if (p.isReverted || !p.amount || p.amount <= 0) return;

    const isExplicitRec = Boolean(p.isRecovered || p.paymentType === 'recovered');
    if (!isExplicitRec) return;

    const pCollectionDate = getPaymentCollectionDate(p);
    const pSatTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : 0;
    if (pSatTime !== weekTime) return;

    if (!p.weekNumber || p.weekNumber !== targetWeekNumber || expectedForLoan === 0) {
      const recAmount = (typeof p.recoveredAmount === 'number' && p.recoveredAmount >= 0)
        ? p.recoveredAmount
        : p.amount;
      recuperado += recAmount;
    }
  });

  return recuperado;
}

/**
 * Calcula los adelantos entrantes recaudados para un préstamo en la semana operativa indicada.
 */
export function calculateLoanAdelantoEntranteForWeek(
  loan: { startDate: any; status?: string; payments?: any[]; condonedHideFromSheets?: boolean },
  targetWeekSaturdayDate: Date | string,
  targetWeekNumber?: number,
  baseTerm?: number
): number {
  if (isLoanHiddenFromSheets(loan)) return 0;
  const targetDate = typeof targetWeekSaturdayDate === 'string'
    ? parseLocalDate(targetWeekSaturdayDate)
    : targetWeekSaturdayDate;
  const weekTime = getSaturdayOfWeek(targetDate).getTime();
  const loanSaturdayTime = getSaturdayOfWeek(parseLocalDate(loan.startDate)).getTime();
  const effectiveTargetWeek = (targetWeekNumber && targetWeekNumber > 0)
    ? targetWeekNumber
    : getCurrentLoanWeekNumber(loan.startDate, targetDate);

  const isExtraWeek = (w: any) =>
    Boolean(baseTerm && baseTerm > 0 && typeof w === 'number' && w > baseTerm && w !== 999);

  if (loanSaturdayTime === weekTime) {
    const advPaymentsInStartWeek = (loan.payments || []).filter(p => {
      if (p.isReverted || isExtraWeek(p.weekNumber) || !(p.isAdvance || p.paymentType === 'adelanto_entrante')) return false;
      const pCollectionDate = getPaymentCollectionDate(p);
      return pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() === weekTime : true;
    });

    if (advPaymentsInStartWeek.length === 0) return 0;

    if (loan.status === 'Paid Off' || loan.status === 'Pagado desde CV') {
      return (loan.payments || [])
        .filter(p => {
          if (p.isReverted || isExtraWeek(p.weekNumber)) return false;
          const pCollectionDate = getPaymentCollectionDate(p);
          return pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() === weekTime : true;
        })
        .reduce((sum, p) => sum + p.amount, 0);
    }

    return advPaymentsInStartWeek.reduce((sum, p) => sum + p.amount, 0);
  }

  let adelEnt = 0;
  (loan.payments || []).forEach(p => {
    if (p.isReverted || p.paymentType === 'assumed') return;
    if (isExtraWeek(p.weekNumber)) return;

    const pCollectionDate = getPaymentCollectionDate(p);
    const pSatTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : 0;
    if (pSatTime !== weekTime) return;

    const hasValidWeekNum = typeof p.weekNumber === 'number' && p.weekNumber > 0;
    const isFutureWeek = (hasValidWeekNum && effectiveTargetWeek > 0)
      ? (p.weekNumber > effectiveTargetWeek)
      : Boolean(p.isAdvance || p.paymentType === 'adelanto_entrante');

    if (isFutureWeek && (p.isAdvance || p.paymentType === 'adelanto_entrante' || (hasValidWeekNum && p.weekNumber > effectiveTargetWeek))) {
      adelEnt += p.amount;
    }
  });

  return adelEnt;
}

/**
 * Calcula los abonos a Semana Extra (weekNumber >= termInWeeks + 1, excluyendo 999)
 * efectivamente ingresados en la semana operativa indicada, incluso si ese pago liquidó el crédito.
 */
export function calculateLoanSemanaExtraCollectedInWeek(
  loan: { status?: string; condonedHideFromSheets?: boolean; payments?: any[] },
  loanPlan: { termInWeeks: number } | undefined,
  targetWeekSaturdayDate: Date | string
): number {
  if (isLoanHiddenFromSheets(loan)) return 0;
  if (!loanPlan || !loan.payments || loan.payments.length === 0) return 0;
  const targetDate = typeof targetWeekSaturdayDate === 'string'
    ? parseLocalDate(targetWeekSaturdayDate)
    : targetWeekSaturdayDate;
  const weekTime = getSaturdayOfWeek(targetDate).getTime();
  const extraWeekNumber = loanPlan.termInWeeks + 1;

  let paidAmount = 0;
  loan.payments.forEach((p) => {
    if (p.isReverted || p.paymentType === 'assumed') return;
    const isExtraWeekPayment = typeof p.weekNumber === 'number' && p.weekNumber >= extraWeekNumber && p.weekNumber !== 999;
    if (!isExtraWeekPayment) return;
    const amount = Number(p.amount) || 0;
    if (amount <= 0) return;
    const pDate = getPaymentCollectionDate(p);
    if (!pDate) return;
    if (getSaturdayOfWeek(pDate).getTime() === weekTime) {
      paidAmount += amount;
    }
  });
  return paidAmount;
}

/**
 * Calcula el desglose de cuota semanal, abonos salientes y debe neto de un préstamo para una semana dada.
 * Un Abono Saliente es aquel pago que corresponde a la semana evaluada pero que fue registrado
 * previamente como un adelanto (Adelanto Entrante en una semana anterior).
 * Si el préstamo tiene penalización de semana extra, su plazo efectivo se extiende a baseTerm + 1.
 */
export function shouldRoundWeeklyQuota(config?: { roundWeeklyQuota?: boolean } | null): boolean {
  return config?.roundWeeklyQuota ?? true;
}

export function shouldIncludeAbonosSalientesInDebe(config?: { debeIncludeAbonosSalientes?: boolean } | null): boolean {
  return Boolean(config?.debeIncludeAbonosSalientes);
}

export function calculateWeeklyQuota(
  amount: number | undefined,
  weeklyPaymentRate: number | undefined,
  config?: { roundWeeklyQuota?: boolean } | null
): number {
  const exact = ((Number(amount) || 0) / 1000) * (Number(weeklyPaymentRate) || 0);
  return shouldRoundWeeklyQuota(config) ? Math.round(exact) : Math.round(exact * 100) / 100;
}

export function getLoanAbonoSalienteForWeek(
  loan: { startDate: any; amount: number; loanPlanId: string; payments?: any[]; hasPenalty?: boolean; status?: string; extraWeekWaived?: boolean; condonedWeekDate?: string; condonedHideFromSheets?: boolean },
  loanPlan: { termInWeeks: number; weeklyPaymentRate: number } | undefined,
  targetWeekSaturdayDate: Date | string,
  config?: { extraWeekMissedThreshold?: number; roundWeeklyQuota?: boolean } | null
): LoanWeeklyDebeBreakdown {
  if (!loanPlan) {
    return { expectedQuota: 0, abonoSaliente: 0, netDebe: 0, isActive: false, targetWeekNumber: 0 };
  }

  const targetDate = typeof targetWeekSaturdayDate === 'string'
    ? parseLocalDate(targetWeekSaturdayDate)
    : targetWeekSaturdayDate;
  const targetSaturdayTime = getSaturdayOfWeek(targetDate).getTime();

  // Si el préstamo fue condonado:
  // - condonedHideFromSheets=true: se excluye totalmente de todas las hojas/Debe.
  // - condonedHideFromSheets=false: deja intactas las semanas históricas previas y quita el adeudo desde condonedWeekDate en adelante.
  if (loan.status === 'Condonado') {
    if (loan.condonedHideFromSheets || !loan.condonedWeekDate) {
      return { expectedQuota: 0, abonoSaliente: 0, netDebe: 0, isActive: false, targetWeekNumber: 0 };
    }
    const condonedSatTime = getSaturdayOfWeek(parseLocalDate(loan.condonedWeekDate)).getTime();
    if (targetSaturdayTime >= condonedSatTime) {
      return { expectedQuota: 0, abonoSaliente: 0, netDebe: 0, isActive: false, targetWeekNumber: 0 };
    }
  }

  const loanStartSat = getSaturdayOfWeek(parseLocalDate(loan.startDate));
  const loanStartSatTime = loanStartSat.getTime();

  // Si la semana consultada es previa al inicio del préstamo
  if (targetSaturdayTime < loanStartSatTime) {
    return { expectedQuota: 0, abonoSaliente: 0, netDebe: 0, isActive: false, targetWeekNumber: 0 };
  }

  const baseTerm = loanPlan.termInWeeks;
  const targetWeekNumber = Math.round((targetSaturdayTime - loanStartSatTime) / (7 * 24 * 3600 * 1000));

  // El Debe Entregar regular solo contempla préstamos activos en sus semanas del plazo base (1 a baseTerm).
  // Si targetWeekNumber > baseTerm, ya concluyó su plazo base (o está en semana extra o en Cartera Vencida).
  if (targetWeekNumber < 1 || targetWeekNumber > baseTerm) {
    return { expectedQuota: 0, abonoSaliente: 0, netDebe: 0, isActive: false, targetWeekNumber: 0 };
  }

  const weeklyQuota = calculateWeeklyQuota(loan.amount, loanPlan.weeklyPaymentRate, config);

  // Buscar pagos registrados para este número de semana que hayan ingresado como adelantos previamente
  let abonoSaliente = 0;
  let hasInWeekRegularPayment = false;
  (loan.payments || []).forEach(p => {
    if (p.isReverted) return;

    let matchesWeek = false;
    if (p.weekNumber && p.weekNumber > 0) {
      matchesWeek = p.weekNumber === targetWeekNumber;
    } else if (p.date) {
      matchesWeek = getSaturdayOfWeek(parseLocalDate(p.date)).getTime() === targetSaturdayTime;
    }

    if (!matchesWeek) return;

    const collectionDate = getPaymentCollectionDate(p);
    const collectionSatTime = collectionDate ? getSaturdayOfWeek(collectionDate).getTime() : targetSaturdayTime;

    // Un pago es Abono Saliente para la semana consultada si ingresó en una semana operativa estrictamente anterior
    // o si fue etiquetado/marcado explícitamente como adelanto (isAdvance || paymentType === 'adelanto_entrante').
    // Los abonos asumidos tempranos nunca deben considerarse adelantos salientes.
    const isEarlyCollection = p.paymentType !== 'assumed' && collectionSatTime < targetSaturdayTime;
    if (p.isAdvance || p.paymentType === 'adelanto_entrante' || isEarlyCollection) {
      abonoSaliente += p.amount;
    } else if (
      collectionSatTime === targetSaturdayTime &&
      !p.isRecovered &&
      p.paymentType !== 'recovered' &&
      p.amount > 0
    ) {
      hasInWeekRegularPayment = true;
    }
  });

  const isLiquidated = loan.status === 'Paid Off' || loan.status === 'Pagado desde CV' || loan.status === 'Condonado';

  // Si el préstamo ya está liquidado (Paid Off o Pagado desde CV), NO tiene abono saliente ni cobro regular
  // recaudado en esta semana operativa, entonces ya no está activo en esta semana.
  if (isLiquidated && abonoSaliente === 0 && !hasInWeekRegularPayment) {
    return { expectedQuota: 0, abonoSaliente: 0, netDebe: 0, isActive: false, targetWeekNumber: 0 };
  }

  // Si está liquidado sin cobro regular en la semana (liquidado previamente mediante abono saliente),
  // su netDebe a entregar es 0; si sí tuvo cobro regular en la semana actual (junto con adelantos que lo liquidaron),
  // conserva su cuota pendiente para Debe Entregar / Efectivo de esta semana.
  const expectedQuota = weeklyQuota;
  const netDebe = (isLiquidated && !hasInWeekRegularPayment)
    ? 0
    : Math.round(Math.max(0, weeklyQuota - abonoSaliente) * 100) / 100;

  return {
    expectedQuota,
    abonoSaliente,
    netDebe,
    isActive: true,
    targetWeekNumber
  };
}

/**
 * Calcula el monto acumulado de abonos a la semana extra que YA SE HAN COBRADO/INGRESADO
 * para un préstamo en la semana consultada.
 * REGLA ESTRICTA:
 * 1. Solo aplica para préstamos que SIGAN ACTIVOS (que aún no vencen y no estén en Cartera Vencida).
 *    Cuando un préstamo supera su plazo total o se marca como Overdue/Paid Off, pasa a Cartera Vencida / Liquidado
 *    y sale de las hojas de semana (Préstamos de la Semana).
 * 2. La semana extra de cobranza solo ocurre en la semana de penalización (weekNumber === baseTerm + 1).
 *    En semanas previas (1..baseTerm) o posteriores (> baseTerm + 1), retorna 0.
 * 3. Solo contabiliza los pagos que YA SE HAN INGRESADO en la columna de semana extra (weekNumber >= baseTerm + 1).
 * 4. NO contabiliza semanas extras pendientes o esperadas sin pago registrado.
 */
export function getLoanSemanaExtraPaidAmountForWeek(
  loan: { startDate: any; amount?: number; loanPlanId: string; payments?: any[]; hasPenalty?: boolean; status?: string; extraWeekWaived?: boolean },
  loanPlan: { termInWeeks: number; weeklyPaymentRate?: number } | undefined,
  targetWeekSaturdayDate: Date | string,
  config?: { extraWeekMissedThreshold?: number; roundWeeklyQuota?: boolean } | null,
  referenceNow?: Date
): number {
  if (!loanPlan || !loan.startDate || !loan.payments || loan.payments.length === 0) return 0;
  if (loan.status === 'Overdue' || loan.status === 'Paid Off' || loan.status === 'Pagado desde CV' || loan.status === 'Condonado') return 0;

  const targetDate = typeof targetWeekSaturdayDate === 'string'
    ? parseLocalDate(targetWeekSaturdayDate)
    : targetWeekSaturdayDate;
  const targetSaturdayTime = getSaturdayOfWeek(targetDate).getTime();

  const loanStartSat = getSaturdayOfWeek(parseLocalDate(loan.startDate));
  const loanStartSatTime = loanStartSat.getTime();

  if (targetSaturdayTime < loanStartSatTime) return 0;

  const baseTerm = loanPlan.termInWeeks;
  const weeklyQuota = calculateWeeklyQuota(loan.amount, loanPlan.weeklyPaymentRate, config);
  const threshold = getExtraWeekThreshold(config);
  const hasPenalty = doesLoanHavePenalty(loan, baseTerm, weeklyQuota, threshold, targetDate);
  const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
  const extraWeekNumber = baseTerm + 1;

  // Si no tiene penalización, no tiene semana extra
  if (!hasPenalty) {
    return 0;
  }

  const targetWeekNumber = Math.round((targetSaturdayTime - loanStartSatTime) / (7 * 24 * 3600 * 1000));

  // La semana extra de cobranza solo se evalúa en su semana activa (targetWeekNumber === extraWeekNumber).
  // Si targetWeekNumber < extraWeekNumber: el préstamo está en semanas regulares (1 a baseTerm).
  // Si targetWeekNumber > extraWeekNumber (o > totalTerm): ya venció, se fue a Cartera Vencida y sale de las hojas de la semana.
  if (targetWeekNumber !== extraWeekNumber || targetWeekNumber > totalTerm) {
    return 0;
  }

  // Verificar que el préstamo no esté vencido actualmente en el sistema (según la fecha de hoy)
  const currentLoanWeek = getCurrentLoanWeekNumber(loan.startDate, referenceNow ?? getMexicoNow());
  if (currentLoanWeek > totalTerm) {
    return 0;
  }

  const extraWeekSaturdayTime = loanStartSatTime + (extraWeekNumber * 7 * 24 * 3600 * 1000);

  let paidAmount = 0;

  loan.payments.forEach(p => {
    if (p.isReverted) return;

    // Solo pagos de semana extra (weekNumber >= extraWeekNumber, excluyendo el identificador de excedente consolidado 999)
    const isExtraWeekPayment = typeof p.weekNumber === 'number' && p.weekNumber >= extraWeekNumber && p.weekNumber !== 999;
    if (!isExtraWeekPayment) return;

    const pAmount = typeof p.amount === 'number' ? p.amount : 0;
    if (pAmount <= 0) return;

    let matchesWeek = false;

    const pDate = getPaymentCollectionDate(p);
    if (pDate) {
      matchesWeek = getSaturdayOfWeek(pDate).getTime() === targetSaturdayTime;
    }

    if (!matchesWeek && extraWeekSaturdayTime === targetSaturdayTime) {
      matchesWeek = true;
    }

    if (matchesWeek) {
      paidAmount += pAmount;
    }
  });

  return paidAmount;
}

/**
 * Determina si un préstamo tuvo abonos cobrados de semana extra en la semana consultada.
 */
export function isLoanInSemanaExtraForWeek(
  loan: { startDate: any; amount: number; loanPlanId: string; payments?: any[]; hasPenalty?: boolean; status?: string; extraWeekWaived?: boolean },
  loanPlan: { termInWeeks: number; weeklyPaymentRate: number } | undefined,
  targetWeekSaturdayDate: Date | string,
  config?: { extraWeekMissedThreshold?: number; roundWeeklyQuota?: boolean } | null
): boolean {
  return getLoanSemanaExtraPaidAmountForWeek(loan, loanPlan, targetWeekSaturdayDate, config) > 0;
}

/**
 * Calcula la sumatoria de cuota base, abonos salientes, debe neto y monto de semana extra cobrada
 * para todos los préstamos de una promotora en una semana operativa determinada.
 */
export function calculatePromotoraWeeklyDebeAndAbonosSalientes(
  promotoraId: string,
  targetWeekSaturdayDate: Date | string,
  loans: Array<{ promotoraId?: string; startDate: any; amount: number; loanPlanId: string; payments?: any[]; hasPenalty?: boolean; status?: string; extraWeekWaived?: boolean; condonedWeekDate?: string; condonedHideFromSheets?: boolean }>,
  loanPlans: Array<{ id: string; termInWeeks: number; weeklyPaymentRate: number }>,
  config?: { extraWeekMissedThreshold?: number; roundWeeklyQuota?: boolean; debeIncludeAbonosSalientes?: boolean } | null
): { totalExpectedQuota: number; totalAbonosSalientes: number; totalDebeEntregar: number; totalSemExt: number; totalAbonosEntrantes: number } {
  const pLoans = loans.filter(l => l.promotoraId === promotoraId && !isLoanHiddenFromSheets(l));
  const includeSalientesInDebe = shouldIncludeAbonosSalientesInDebe(config);
  let totalExpectedQuota = 0;
  let totalAbonosSalientes = 0;
  let totalDebeEntregar = 0;
  let totalSemExt = 0;
  let totalAbonosEntrantes = 0;

  pLoans.forEach(loan => {
    const plan = loanPlans.find(lp => lp.id === loan.loanPlanId);
    // Cálculo automático de Adelantos Entrantes desde los abonos de los préstamos
    totalAbonosEntrantes += calculateLoanAdelantoEntranteForWeek(loan, targetWeekSaturdayDate, undefined, plan?.termInWeeks);

    const breakdown = getLoanAbonoSalienteForWeek(loan, plan, targetWeekSaturdayDate, config);
    if (breakdown.isActive) {
      totalExpectedQuota += breakdown.expectedQuota;
      totalAbonosSalientes += breakdown.abonoSaliente;
      totalDebeEntregar += includeSalientesInDebe ? breakdown.expectedQuota : breakdown.netDebe;
    }
    const extraPaid = getLoanSemanaExtraPaidAmountForWeek(loan, plan, targetWeekSaturdayDate, config);
    totalSemExt += extraPaid;
  });

  return {
    totalExpectedQuota,
    totalAbonosSalientes,
    totalDebeEntregar,
    totalSemExt,
    totalAbonosEntrantes
  };
}

/**
 * Normaliza nombres de personas (clientes / avales) para comparación consistente:
 * - Quita acentos y diacríticos (ej. Ñ -> N, É -> E)
 * - Convierte puntos, comas y demás puntuación en espacio (ej. "MA. PUEBLITO" === "MA PUEBLITO")
 * - Colapsa espacios múltiples y recorta extremos en mayúsculas
 */
export function normalizePersonName(value?: string | null): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Formatea un número telefónico a solo 10 dígitos con formato "000 000 0000".
 * Elimina cualquier carácter no numérico y trunca a 10 dígitos.
 */
export function formatPhoneNumber(value: string | undefined | null): string {
  if (!value) return '';
  const digits = value.replace(/\D/g, '').slice(0, 10);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)} ${digits.slice(3)}`;
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
}
