import crypto from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { addDoc, collection, doc, documentId, getDoc, getDocs, query, updateDoc, where, writeBatch } from 'firebase/firestore';
import { z } from 'zod';
import { db } from '@/lib/firebase';
import { registerPaymentAction, manualAdjustPaymentAction } from '@/app/inicio/actions';
import { addGastoAction } from '@/app/inicio/gastos/actions';
import {
  accumulatePlazaPaymentsUntilWeekAction,
  executePlazaClosureAction,
  reopenPlazaClosureAction,
} from '@/app/inicio/cierre-semanal/actions';
import { inspectLoanPendingAccumulation, summarizePlazaPendingAccumulation } from '@/lib/accumulation-utils';
import {
  addWeeksToWeekStr,
  formatWeekLabelDMY,
  getActiveOperationalWeekForPlaza,
  getClosureStartWeek,
  getLaterClosedWeeksForPlaza,
  getPreviousOpenWeeksForPlaza,
  getWeekSaturdayDate,
  isPlazaClosedInClosure,
  toWeekStr,
} from '@/lib/closure-utils';
import { getAppConfig, getLoanPlans, getLocalidades, getPersonal, getPlazas, getPromotoras, getWeeklyClosures } from '@/lib/firestore-data';
import { computePromotoraWeekMetrics, getPreviousSaturdayStr, indexLoanPlans } from '@/lib/settlement-calculator';
import {
  buildWeeklySheetDesign1Doc,
  buildWeeklySheetDesign2Doc,
  computeWeekPaymentStatus,
  loadPdfLogoData,
  type JsPDFWithAutoTable,
} from '@/lib/weekly-sheet-pdf';
import { buildDebeConsolidatedDoc } from '@/lib/debe-sheet-pdf';
import { buildDeterminacionFondosDoc } from '@/lib/determinacion-fondos-pdf';
import type {
  Client,
  Loan,
  LoanPlan,
  Localidad,
  Plaza,
  Precaptura,
  PrecapturaGasto,
  PrecapturaRow,
  Promotora,
  PromotoraSettlement,
  WeeklyClosure,
} from '@/lib/types';
import {
  calculatePromotoraWeeklyDebeAndAbonosSalientes,
  calculateWeeklyQuota,
  doesLoanHavePenalty,
  getCurrentLoanWeekNumber,
  getExtraWeekThreshold,
  getMexicoNow,
  getPaymentCollectionDate,
  getSaturdayOfWeek,
  isLoanHiddenFromSheets,
  normalizePersonName,
  parseEndorsement,
  parseLocalDate,
} from '@/lib/utils';
import {
  McpToolError,
  checkMcpRateLimit,
  formatMcpError,
  formatMcpSuccess,
  getIdempotentResult,
  normalizeText,
  paginate,
  roundMoney,
  saveIdempotentResult,
  toIsoString,
  writeMcpAuditLog,
} from '@/lib/mcp/security';

const STATUS_ES: Record<Loan['status'], string> = {
  Active: 'ACTIVO',
  Overdue: 'VENCIDO',
  'Paid Off': 'LIQUIDADO',
  'Pagado desde CV': 'PAGADO_DESDE_CV',
  Condonado: 'CONDONADO',
};

// Runtime Zod validation schemas (independent of SDK's internal zod v4 compat layer)
const buscarClienteSchema = z.object({
  nombre: z.string().min(2),
  incluir_liquidados: z.boolean().optional().default(true),
  page: z.number().int().min(1).optional().default(1),
  limit: z.number().int().min(1).max(200).optional().default(20),
});

const listarPlazasGruposSchema = z.object({
  plaza: z.string().optional(),
  localidad: z.string().optional(),
  grupo: z.string().optional(),
  page: z.number().int().min(1).optional().default(1),
  limit: z.number().int().min(1).max(200).optional().default(50),
});

const hojaVentaSchema = z.object({
  grupo: z.string().min(1),
  semana: z.string().min(10),
  plaza: z.string().optional(),
  incluir_liquidados: z.boolean().optional().default(true),
  page: z.number().int().min(1).optional().default(1),
  limit: z.number().int().min(1).max(200).optional().default(50),
});

const hojaVentaPdfSchema = z.object({
  grupo: z.string().optional(),
  semana: z.string().min(10),
  plaza: z.string().optional(),
  tipo: z.enum(['venta', 'debe', 'determinacion_fondos']).optional().default('venta'),
  alcance: z.enum(['grupo', 'plaza_completa']).optional().default('grupo'),
});

const debeSemanaSchema = z.object({
  plaza: z.string().min(1),
  semana: z.string().min(10),
  page: z.number().int().min(1).optional().default(1),
  limit: z.number().int().min(1).max(200).optional().default(50),
});

const personSchema = z.object({
  nombre: z.string().min(2),
  telefono: z.string().optional().default(''),
  email: z.string().optional().default(''),
  calle: z.string().optional().default(''),
  colonia: z.string().optional().default(''),
  codigo_postal: z.string().optional().default(''),
  ciudad: z.string().optional().default(''),
  garantia: z.string().optional().default(''),
});

const capturarPrestamoSchema = z.object({
  cliente: personSchema,
  aval: personSchema.omit({ email: true }),
  monto: z.number().positive(),
  plan: z.string().min(1),
  plaza: z.string().min(1),
  grupo: z.string().min(1),
  semana: z.string().min(10),
  autorizar_limite_aval: z.boolean().optional().default(false),
  autorizado_por: z.string().optional().default('MCP'),
  idempotency_key: z.string().min(4).max(128),
});

const registrarFalloSchema = z.object({
  grupo: z.string().min(1),
  semana: z.string().min(10),
  cliente: z.string().min(1),
  monto_recibido: z.number().min(0).optional().default(0),
  detalle: z.string().optional().default(''),
  plaza: z.string().optional(),
  idempotency_key: z.string().min(4).max(128),
});

const registrarRecuperadoSchema = z.object({
  grupo: z.string().min(1),
  semana: z.string().min(10),
  cliente: z.string().min(1),
  monto: z.number().positive(),
  semana_numero: z.number().int().min(1).optional(),
  detalle: z.string().optional().default(''),
  plaza: z.string().optional(),
  idempotency_key: z.string().min(4).max(128),
});

const registrarGastoSchema = z.object({
  grupo: z.string().min(1),
  semana: z.string().min(10),
  concepto: z.string().min(2),
  importe: z.number().positive(),
  observaciones: z.string().optional().default(''),
  detalle: z.string().optional().default(''),
  plaza: z.string().optional(),
  idempotency_key: z.string().min(4).max(128),
});

const cerrarSemanaSchema = z.object({
  plaza: z.string().min(1),
  semana: z.string().min(10),
  idempotency_key: z.string().min(4).max(128),
  confirmar: z.boolean(),
});

const acumularPagosSchema = z.object({
  plaza: z.string().min(1),
  semana: z.string().min(10),
  idempotency_key: z.string().min(4).max(128),
  confirmar: z.boolean(),
});

const reabrirSemanaSchema = z.object({
  plaza: z.string().min(1),
  semana: z.string().min(10),
  idempotency_key: z.string().min(4).max(128),
  confirmar: z.boolean(),
});

const personJsonSchema = (includeEmail: boolean) => ({
  type: 'object',
  properties: {
    nombre: { type: 'string', minLength: 2, description: 'Nombre completo.' },
    telefono: { type: 'string', description: 'Teléfono de contacto.' },
    ...(includeEmail ? { email: { type: 'string', description: 'Correo electrónico opcional.' } } : {}),
    calle: { type: 'string', description: 'Calle y número.' },
    colonia: { type: 'string', description: 'Colonia.' },
    codigo_postal: { type: 'string', description: 'Código postal.' },
    ciudad: { type: 'string', description: 'Ciudad/municipio.' },
    garantia: { type: 'string', description: 'Garantías registradas.' },
  },
  required: ['nombre'],
  additionalProperties: false,
});

export const MCP_TOOLS_CATALOG = [
  {
    name: 'buscar_cliente',
    title: 'Buscar Cliente',
    description:
      'Busca clientes por nombre completo o parcial (sin distinguir acentos/mayúsculas). Devuelve datos del cliente, aval, préstamos, saldos, fallos y deuda/exposición como aval.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        nombre: { type: 'string', minLength: 2, description: 'Nombre completo o parcial del cliente.' },
        incluir_liquidados: { type: 'boolean', default: true, description: 'Incluir préstamos liquidados.' },
        page: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
      },
      required: ['nombre'],
      additionalProperties: false,
    },
  },
  {
    name: 'listar_plazas_grupos',
    title: 'Listar Plazas y Grupos',
    description:
      'Lista plazas, localidades, grupos/promotoras, planes y la semana operativa activa de cada plaza. Soporta filtros y paginación sobre grupos.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        plaza: { type: 'string', description: 'ID o nombre parcial de plaza.' },
        localidad: { type: 'string', description: 'ID o nombre parcial de localidad.' },
        grupo: { type: 'string', description: 'ID o nombre parcial de grupo/promotora.' },
        page: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hoja_venta',
    title: 'Hoja de Venta',
    description:
      'Devuelve los préstamos de un grupo y semana específicos con sus abonos, fallas, adelantos y recuperados semana por semana.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        grupo: { type: 'string', description: 'ID o nombre del grupo/promotora.' },
        semana: { type: 'string', description: 'Fecha ISO de la semana (YYYY-MM-DD). Se normaliza al sábado.' },
        plaza: { type: 'string', description: 'ID o nombre de plaza opcional para desambiguar.' },
        incluir_liquidados: { type: 'boolean', default: true },
        page: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      required: ['grupo', 'semana'],
      additionalProperties: false,
    },
  },
  {
    name: 'hoja_venta_pdf',
    title: 'Hoja de Venta o Debe en PDF',
    description:
      'Genera el PDF oficial idéntico al que descarga el sistema. Soporta alcance "grupo" (por defecto, requiere grupo + semana) y alcance "plaza_completa" (requiere plaza + semana, consolida todos los grupos de la plaza en un solo PDF). Tipos: "venta" (Hoja de Semana Diseño 1 o 2), "debe" (Reporte Consolidado de Debes) y "determinacion_fondos" (REPORTE OPERATIVO SEMANAL / DETERMINACION DE FONDOS con Relación de Gastos, Fondo, A Entregar, Extras y Gran Total). Devuelve el archivo en Base64.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        alcance: {
          type: 'string',
          enum: ['grupo', 'plaza_completa'],
          default: 'grupo',
          description: '"grupo" (un grupo específico; requiere grupo) o "plaza_completa" (toda la plaza en un solo PDF; requiere plaza).',
        },
        grupo: {
          type: 'string',
          description: 'ID o nombre del grupo/promotora. Obligatorio cuando alcance es "grupo"; opcional cuando es "plaza_completa".',
        },
        semana: { type: 'string', description: 'Fecha ISO de la semana (YYYY-MM-DD). Se normaliza al sábado.' },
        plaza: {
          type: 'string',
          description: 'ID o nombre de la plaza. Obligatorio cuando alcance es "plaza_completa"; opcional para desambiguar cuando alcance es "grupo".',
        },
        tipo: {
          type: 'string',
          enum: ['venta', 'debe', 'determinacion_fondos'],
          default: 'venta',
          description: '"venta" (hoja semanal oficial), "debe" (Reporte Consolidado de Debes) o "determinacion_fondos" (REPORTE OPERATIVO SEMANAL / DETERMINACION DE FONDOS oficial de la operación).',
        },
      },
      required: ['semana'],
      additionalProperties: false,
    },
  },
  {
    name: 'debe_semana',
    title: 'Debe de la Semana',
    description:
      'Devuelve totales de debe, falla, cobrado, venta, adelantos y recuperado de una plaza en una semana dada, con desglose paginado por grupo.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        plaza: { type: 'string', description: 'ID o nombre de la plaza.' },
        semana: { type: 'string', description: 'Fecha ISO de la semana (YYYY-MM-DD). Se normaliza al sábado.' },
        page: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      required: ['plaza', 'semana'],
      additionalProperties: false,
    },
  },
  {
    name: 'capturar_prestamo',
    title: 'Capturar Préstamo',
    description:
      'Crea un préstamo validando monto múltiplo de 500, plan, plaza, grupo, semana operativa y límite de aval. Actualiza fichas existentes de cliente y aval. Soporta idempotency_key para evitar duplicados.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        cliente: personJsonSchema(true),
        aval: personJsonSchema(false),
        monto: { type: 'number', exclusiveMinimum: 0, description: 'Monto en MXN (múltiplo de 500).' },
        plan: { type: 'string', description: 'ID o nombre del plan.' },
        plaza: { type: 'string', description: 'ID o nombre de la plaza.' },
        grupo: { type: 'string', description: 'ID o nombre del grupo/promotora.' },
        semana: { type: 'string', description: 'Semana operativa ISO (YYYY-MM-DD).' },
        autorizar_limite_aval: { type: 'boolean', default: false, description: 'Autoriza exceder el límite de aval y lo deja en bitácora.' },
        autorizado_por: { type: 'string', default: 'MCP', description: 'Nombre o agente que autoriza el límite de aval.' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128, description: 'Llave única de idempotencia.' },
      },
      required: ['cliente', 'aval', 'monto', 'plan', 'plaza', 'grupo', 'semana', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'registrar_fallo',
    title: 'Registrar Fallo',
    description:
      'Registra un fallo total ($0) o parcial (< cuota semanal) para un cliente y semana de cuota en un grupo. Requiere idempotency_key.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        grupo: { type: 'string', description: 'ID o nombre del grupo/promotora.' },
        semana: { type: 'string', description: 'Fecha ISO de la semana de cuota (YYYY-MM-DD).' },
        cliente: { type: 'string', description: 'Nombre del cliente, clientId o loan_id.' },
        monto_recibido: { type: 'number', minimum: 0, default: 0, description: '0 = fallo total, menor a cuota = fallo parcial.' },
        detalle: { type: 'string', description: 'Notas o motivo del fallo.' },
        plaza: { type: 'string', description: 'ID o nombre de plaza opcional para desambiguar.' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128 },
      },
      required: ['grupo', 'semana', 'cliente', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'registrar_recuperado',
    title: 'Registrar Recuperado',
    description:
      'Registra la recuperación de un pago atrasado o parcial de un cliente en un grupo, atribuyendo el ingreso a la semana indicada. Requiere idempotency_key.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        grupo: { type: 'string', description: 'ID o nombre del grupo/promotora.' },
        semana: { type: 'string', description: 'Fecha ISO de la semana en que ingresó el dinero recuperado (YYYY-MM-DD).' },
        cliente: { type: 'string', description: 'Nombre del cliente, clientId o loan_id.' },
        monto: { type: 'number', exclusiveMinimum: 0, description: 'Monto recuperado (> 0).' },
        semana_numero: { type: 'integer', minimum: 1, description: 'Semana atrasada (S1..S15). Si se omite, toma la falla más antigua.' },
        detalle: { type: 'string', description: 'Notas o detalle de la recuperación.' },
        plaza: { type: 'string', description: 'ID o nombre de plaza opcional para desambiguar.' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128 },
      },
      required: ['grupo', 'semana', 'cliente', 'monto', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'registrar_gasto',
    title: 'Registrar Gasto',
    description:
      'Registra un gasto operativo para una semana y plaza/grupo. Requiere concepto, importe positivo e idempotency_key.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        grupo: { type: 'string', description: 'ID o nombre del grupo/promotora (determina la plaza y se anota en observaciones).' },
        semana: { type: 'string', description: 'Fecha ISO de la semana (YYYY-MM-DD).' },
        concepto: { type: 'string', minLength: 2, description: 'Concepto del gasto.' },
        importe: { type: 'number', exclusiveMinimum: 0, description: 'Importe en MXN (> 0).' },
        observaciones: { type: 'string', description: 'Observaciones adicionales.' },
        detalle: { type: 'string', description: 'Detalle del gasto.' },
        plaza: { type: 'string', description: 'ID o nombre de plaza opcional para desambiguar.' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128 },
      },
      required: ['grupo', 'semana', 'concepto', 'importe', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'acumular_pagos',
    title: 'Acumular Pagos de Plaza',
    description:
      'Ejecuta exactamente la misma acumulación de pagos de Operación > Cierre Semanal para una plaza hasta la semana indicada (paso previo obligatorio antes de cerrar_semana cuando hay PAGOS_PENDIENTES_POR_ACUMULAR). Con confirmar=false (dry-run) no modifica nada y devuelve resumen previo con conteos, monto y si quedará lista para cerrar_semana. Con confirmar=true acumula en lotes, verifica pendientes restantes y deja registro en bitácora indicando MCP. Soporta idempotency_key sin duplicar abonos.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        plaza: { type: 'string', description: 'Nombre exacto de la plaza.' },
        semana: { type: 'string', description: 'Fecha ISO hasta la que se acumula (YYYY-MM-DD).' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128, description: 'Llave única por operación.' },
        confirmar: { type: 'boolean', description: 'false = resumen previo (dry-run) sin cambios; true = ejecutar acumulación real.' },
      },
      required: ['plaza', 'semana', 'idempotency_key', 'confirmar'],
      additionalProperties: false,
    },
  },
  {
    name: 'cerrar_semana',
    title: 'Cerrar Semana de Plaza',
    description:
      'Cierra la semana operativa activa de una plaza usando exactamente la misma lógica, validaciones y cálculos de congelación que Operación > Cierre Semanal. Con confirmar=false (dry-run) no cierra nada y devuelve un resumen previo con totales. Con confirmar=true cierra, avanza la semana activa y deja registro en bitácora indicando MCP. Soporta idempotency_key sin doble cierre.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        plaza: { type: 'string', description: 'Nombre exacto de la plaza.' },
        semana: { type: 'string', description: 'Fecha ISO de la semana a cerrar (YYYY-MM-DD).' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128, description: 'Llave única por operación.' },
        confirmar: { type: 'boolean', description: 'false = resumen previo (dry-run) sin cambios; true = ejecutar cierre real.' },
      },
      required: ['plaza', 'semana', 'idempotency_key', 'confirmar'],
      additionalProperties: false,
    },
  },
  {
    name: 'reabrir_semana',
    title: 'Reabrir Semana de Plaza',
    description:
      'Reabre únicamente la semana cerrada más reciente de una plaza usando la misma lógica que Cierre Semanal, solo si la semana activa actual no tiene préstamos capturados ni movimientos registrados (si los tiene, devuelve error SEMANA_ACTIVA_CON_MOVIMIENTOS y nunca borra nada). Con confirmar=false devuelve resumen previo y viabilidad; con confirmar=true reabre y deja registro en bitácora indicando MCP.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        plaza: { type: 'string', description: 'Nombre exacto de la plaza.' },
        semana: { type: 'string', description: 'Fecha ISO de la semana cerrada a reabrir (YYYY-MM-DD).' },
        idempotency_key: { type: 'string', minLength: 4, maxLength: 128, description: 'Llave única por operación.' },
        confirmar: { type: 'boolean', description: 'false = resumen previo y viabilidad sin cambios; true = ejecutar reapertura real.' },
      },
      required: ['plaza', 'semana', 'idempotency_key', 'confirmar'],
      additionalProperties: false,
    },
  },
] as const;

function formatEndorsementString(aval: {
  nombre: string;
  calle?: string;
  colonia?: string;
  codigo_postal?: string;
  ciudad?: string;
  telefono?: string;
  garantia?: string;
}): string {
  const name = aval.nombre.trim().toUpperCase();
  const details: string[] = [];
  if (aval.calle?.trim()) details.push(aval.calle.trim().toUpperCase());
  if (aval.colonia?.trim()) details.push(aval.colonia.trim().toUpperCase());
  if (aval.codigo_postal?.trim()) details.push(aval.codigo_postal.trim().toUpperCase());
  if (aval.ciudad?.trim()) details.push(aval.ciudad.trim().toUpperCase());
  if (aval.telefono?.trim()) details.push(`Tel: ${aval.telefono.trim().toUpperCase()}`);
  if (aval.garantia?.trim()) details.push(`Garantía: ${aval.garantia.trim().toUpperCase()}`);
  return details.length > 0 ? `${name} (${details.join(', ')})` : name;
}

function normalizeLoan(id: string, data: any): Loan {
  return {
    id,
    clientId: data.clientId || '',
    loanPlanId: data.loanPlanId || '',
    promotoraId: data.promotoraId || undefined,
    amount: Number(data.amount) || 0,
    startDate: toIsoString(data.startDate) || new Date().toISOString(),
    status: data.status || 'Active',
    payments: Array.isArray(data.payments)
      ? data.payments.map((p: any) => ({
          ...p,
          amount: Number(p?.amount) || 0,
          weekNumber: Number(p?.weekNumber) || 0,
          date: toIsoString(p?.date) || '',
          registeredWeekDate: p?.registeredWeekDate ? toWeekStr(p.registeredWeekDate) : undefined,
        }))
      : [],
    createdAt: toIsoString(data.createdAt) || undefined,
    gestor: data.gestor || undefined,
    hasPenalty: Boolean(data.hasPenalty),
    extraWeekWaived: Boolean(data.extraWeekWaived),
  };
}

function normalizeWeekInput(weekInput: string): string {
  const trimmed = String(weekInput || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    throw new McpToolError('INVALID_WEEK', `Formato de semana inválido "${trimmed}". Usa formato ISO YYYY-MM-DD.`);
  }
  return toWeekStr(trimmed);
}

function resolvePlaza(plazas: Plaza[], queryVal: string): Plaza {
  const clean = queryVal.trim();
  const norm = normalizeText(clean);
  const byId = plazas.find((p) => p.id === clean);
  if (byId) return byId;
  const exact = plazas.find((p) => normalizeText(p.name) === norm);
  if (exact) return exact;
  const partial = plazas.filter((p) => normalizeText(p.name).includes(norm));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new McpToolError('AMBIGUOUS_PLAZA', `Varias plazas coinciden con "${queryVal}".`, {
      coincidencias: partial.map((p) => ({ id: p.id, nombre: p.name })),
    });
  }
  throw new McpToolError('PLAZA_NOT_FOUND', `No se encontró la plaza "${queryVal}".`);
}

function resolvePlazaExact(plazas: Plaza[], queryVal: string): Plaza {
  const clean = String(queryVal || '').trim();
  const norm = normalizeText(clean);
  if (!norm) {
    throw new McpToolError('PLAZA_NO_EXISTE', 'Debes especificar el nombre exacto de la plaza.');
  }
  const exact = plazas.find((p) => normalizeText(p.name) === norm);
  if (exact) return exact;
  throw new McpToolError('PLAZA_NO_EXISTE', `La plaza "${clean}" no existe. Verifica el nombre exacto.`, {
    plazas_disponibles: plazas.map((p) => p.name).sort((a, b) => a.localeCompare(b, 'es')),
  });
}

function resolveGroup(
  promotoras: Promotora[],
  localidades: Localidad[],
  queryVal: string,
  plazaIdFilter?: string
): Promotora {
  const locById = new Map(localidades.map((l) => [l.id, l]));
  const scoped = plazaIdFilter
    ? promotoras.filter((p) => locById.get(p.localidadId)?.plazaId === plazaIdFilter)
    : promotoras;

  const clean = queryVal.trim();
  const norm = normalizeText(clean);
  const byId = scoped.find((p) => p.id === clean);
  if (byId) return byId;

  const exact = scoped.filter((p) => normalizeText(p.name) === norm);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new McpToolError('AMBIGUOUS_GROUP', `Varios grupos coinciden con "${queryVal}". Especifica plaza.`, {
      coincidencias: exact.map((p) => ({
        id: p.id,
        nombre: p.name,
        localidad: locById.get(p.localidadId)?.name || '',
      })),
    });
  }

  const partial = scoped.filter((p) => normalizeText(p.name).includes(norm));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new McpToolError('AMBIGUOUS_GROUP', `Varios grupos coinciden con "${queryVal}". Especifica ID o plaza.`, {
      coincidencias: partial.map((p) => ({
        id: p.id,
        nombre: p.name,
        localidad: locById.get(p.localidadId)?.name || '',
      })),
    });
  }

  throw new McpToolError('GROUP_NOT_FOUND', `No se encontró el grupo/promotora "${queryVal}".`);
}

function resolvePlan(plans: LoanPlan[], queryVal: string): LoanPlan {
  const clean = queryVal.trim();
  const norm = normalizeText(clean);
  const byId = plans.find((p) => p.id === clean);
  if (byId) return byId;
  const exact = plans.find((p) => normalizeText(p.name) === norm);
  if (exact) return exact;
  const partial = plans.filter((p) => normalizeText(p.name).includes(norm));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new McpToolError('AMBIGUOUS_PLAN', `Varios planes coinciden con "${queryVal}".`, {
      coincidencias: partial.map((p) => ({ id: p.id, nombre: p.name })),
    });
  }
  throw new McpToolError('PLAN_NOT_FOUND', `No se encontró el plan "${queryVal}".`);
}

async function fetchMetadata() {
  const [config, plazas, localidades, promotoras, loanPlans, closures] = await Promise.all([
    getAppConfig(),
    getPlazas(),
    getLocalidades(),
    getPromotoras(),
    getLoanPlans(),
    getWeeklyClosures(),
  ]);
  return { config, plazas, localidades, promotoras, loanPlans, closures };
}

function computeLoanSummary(
  loan: Loan,
  plan: LoanPlan | undefined,
  config: any,
  referenceDate: Date
) {
  const baseTerm = plan?.termInWeeks || 0;
  const weeklyQuota = plan ? calculateWeeklyQuota(loan.amount, plan.weeklyPaymentRate, config) : 0;
  const threshold = getExtraWeekThreshold(config);
  const hasPenalty = plan ? doesLoanHavePenalty(loan, baseTerm, weeklyQuota, threshold, referenceDate) : Boolean(loan.hasPenalty);
  const totalTerm = baseTerm + (hasPenalty ? 1 : 0);
  const currentWeek = getCurrentLoanWeekNumber(loan.startDate, referenceDate);
  const loanStartWeek = toWeekStr(loan.startDate);

  const activePayments = (loan.payments || []).filter((p) => !p.isReverted);
  const totalPaid = roundMoney(activePayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
  const totalExpected = roundMoney(totalTerm * weeklyQuota);
  const saldo = loan.status === 'Condonado' ? 0 : roundMoney(Math.max(0, totalExpected - totalPaid));

  const fallos: Array<{
    semana_numero: number;
    fecha_cuota: string;
    cuota_esperada: number;
    pagado: number;
    monto_fallo: number;
  }> = [];

  if (loan.status !== 'Condonado') {
    for (let w = 1; w <= Math.min(totalTerm, Math.max(0, currentWeek)); w++) {
      const pay = activePayments.find((p) => Number(p.weekNumber) === w);
      if (!pay || pay.paymentType === 'assumed') continue;
      const paid = roundMoney(Number(pay.amount) || 0);
      if (paid < weeklyQuota) {
        const dueDateStr = addWeeksToWeekStr(loanStartWeek, w);
        fallos.push({
          semana_numero: w,
          fecha_cuota: `${dueDateStr}T00:00:00.000Z`,
          cuota_esperada: weeklyQuota,
          pagado: paid,
          monto_fallo: roundMoney(weeklyQuota - paid),
        });
      }
    }
  }

  return {
    cuota_semanal: weeklyQuota,
    plazo_semanas: baseTerm,
    total_semanas: totalTerm,
    tiene_semana_extra: hasPenalty,
    semana_actual_prestamo: Math.max(0, currentWeek),
    total_esperado: totalExpected,
    total_pagado: totalPaid,
    saldo,
    fallos,
    total_fallos: fallos.length,
    monto_total_fallos: roundMoney(fallos.reduce((s, f) => s + f.monto_fallo, 0)),
  };
}

function parseOrThrow<T>(schema: z.ZodType<T>, rawArgs: unknown): T {
  const parsed = schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    throw new McpToolError('INVALID_PARAMS', 'Parámetros inválidos para la herramienta.', {
      errores: parsed.error.issues.map((i) => ({
        campo: i.path.join('.') || '(raíz)',
        mensaje: i.message,
      })),
    });
  }
  return parsed.data;
}

async function runWriteTool(
  toolName: string,
  params: Record<string, unknown>,
  idempotencyKey: string,
  context: { clientIp: string; rateLimitKey: string },
  handler: () => Promise<Record<string, unknown>>
) {
  const startedAt = Date.now();
  const rl = checkMcpRateLimit(`write:${context.rateLimitKey}`, 20, 60_000);
  if (!rl.ok) {
    const err = new McpToolError(
      'RATE_LIMIT_EXCEEDED',
      `Límite de escrituras excedido. Reintenta en ${rl.retryAfterSec}s.`,
      { retry_after_sec: rl.retryAfterSec }
    );
    await writeMcpAuditLog({
      tool: toolName,
      params,
      ok: false,
      errorCode: err.code,
      errorMessage: err.message,
      idempotencyKey,
      clientIp: context.clientIp,
      durationMs: Date.now() - startedAt,
    });
    return formatMcpError(err);
  }

  try {
    const cached = await getIdempotentResult<Record<string, unknown>>(toolName, idempotencyKey);
    if (cached) {
      const replayed = { ...cached, idempotente_reutilizado: true };
      await writeMcpAuditLog({
        tool: toolName,
        params,
        ok: true,
        result: replayed,
        idempotencyKey,
        replayed: true,
        clientIp: context.clientIp,
        durationMs: Date.now() - startedAt,
      });
      return formatMcpSuccess(replayed);
    }

    const result = await handler();
    await saveIdempotentResult(toolName, idempotencyKey, result);
    const finalPayload = { ...result, idempotente_reutilizado: false };

    await writeMcpAuditLog({
      tool: toolName,
      params,
      ok: true,
      result: finalPayload,
      idempotencyKey,
      replayed: false,
      clientIp: context.clientIp,
      durationMs: Date.now() - startedAt,
    });

    return formatMcpSuccess(finalPayload);
  } catch (err) {
    const errorCode = err instanceof McpToolError ? err.code : 'INTERNAL_ERROR';
    const errorMessage = err instanceof Error ? err.message : 'Error interno.';
    await writeMcpAuditLog({
      tool: toolName,
      params,
      ok: false,
      errorCode,
      errorMessage,
      idempotencyKey,
      clientIp: context.clientIp,
      durationMs: Date.now() - startedAt,
    });
    return formatMcpError(err);
  }
}

async function runRateLimitedAuditOnly(
  toolName: string,
  params: Record<string, unknown>,
  idempotencyKey: string,
  context: { clientIp: string; rateLimitKey: string },
  handler: () => Promise<Record<string, unknown>>
) {
  const startedAt = Date.now();
  const rl = checkMcpRateLimit(`write:${context.rateLimitKey}`, 20, 60_000);
  if (!rl.ok) {
    const err = new McpToolError(
      'RATE_LIMIT_EXCEEDED',
      `Límite de solicitudes excedido. Reintenta en ${rl.retryAfterSec}s.`,
      { retry_after_sec: rl.retryAfterSec }
    );
    await writeMcpAuditLog({
      tool: toolName,
      params,
      ok: false,
      errorCode: err.code,
      errorMessage: err.message,
      idempotencyKey,
      clientIp: context.clientIp,
      durationMs: Date.now() - startedAt,
    });
    return formatMcpError(err);
  }

  try {
    const result = await handler();
    await writeMcpAuditLog({
      tool: toolName,
      params,
      ok: true,
      result,
      idempotencyKey,
      replayed: false,
      clientIp: context.clientIp,
      durationMs: Date.now() - startedAt,
    });
    return formatMcpSuccess(result);
  } catch (err) {
    const errorCode = err instanceof McpToolError ? err.code : 'INTERNAL_ERROR';
    const errorMessage = err instanceof Error ? err.message : 'Error interno.';
    await writeMcpAuditLog({
      tool: toolName,
      params,
      ok: false,
      errorCode,
      errorMessage,
      idempotencyKey,
      clientIp: context.clientIp,
      durationMs: Date.now() - startedAt,
    });
    return formatMcpError(err);
  }
}

function sanitizeLivePrecapturaRowForClosure(rawPrecapturaRow?: Partial<PrecapturaRow> | null) {
  if (!rawPrecapturaRow) return undefined;
  return {
    ...rawPrecapturaRow,
    falla: undefined,
    debeEntregar: undefined,
    adelantosEntrantes: undefined,
    adelantosSalientes: undefined,
    recuperado: undefined,
    totalEntregar: undefined,
    diferencia: undefined,
    venta:
      rawPrecapturaRow.venta !== undefined && Number(rawPrecapturaRow.venta) > 0
        ? rawPrecapturaRow.venta
        : undefined,
  };
}

function sanitizeLiveSavedSettlementForClosure(curSettlement?: PromotoraSettlement | null) {
  if (!curSettlement) return undefined;
  return {
    ...curSettlement,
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
    venta:
      curSettlement.venta !== undefined && Number(curSettlement.venta) > 0
        ? curSettlement.venta
        : undefined,
  };
}

async function fetchLoansForPromotoras(promIds: string[]): Promise<Loan[]> {
  const uniqueIds = Array.from(new Set(promIds.filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const loans: Loan[] = [];
  for (let i = 0; i < uniqueIds.length; i += 30) {
    const chunk = uniqueIds.slice(i, i + 30);
    const snap = await getDocs(query(collection(db, 'loans'), where('promotoraId', 'in', chunk)));
    snap.docs.forEach((d) => loans.push(normalizeLoan(d.id, d.data())));
  }
  return loans;
}

function getPlazaPromotorasScoped(plazaId: string, localidades: Localidad[], promotoras: Promotora[]) {
  const locIds = new Set(localidades.filter((l) => l.plazaId === plazaId).map((l) => l.id));
  return promotoras
    .filter((p) => locIds.has(p.localidadId))
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'es'));
}

async function computePlazaClosureTotalsAndPending(params: {
  plazaObj: Plaza;
  weekStr: string;
  config: any;
  localidades: Localidad[];
  promotoras: Promotora[];
  loanPlans: LoanPlan[];
}) {
  const { plazaObj, weekStr, config, localidades, promotoras, loanPlans } = params;
  const plazaProms = getPlazaPromotorasScoped(plazaObj.id, localidades, promotoras);
  const promIds = plazaProms.map((p) => p.id);
  const prevWeekStr = getPreviousSaturdayStr(weekStr);

  const [loans, precapturaSnap, curSetSnap, prevSetSnap] = await Promise.all([
    fetchLoansForPromotoras(promIds),
    getDoc(doc(db, 'precapturas', `${plazaObj.id}_${weekStr}`)),
    getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', '==', weekStr))),
    getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', '==', prevWeekStr))),
  ]);

  const curSetMap = new Map<string, PromotoraSettlement>();
  curSetSnap.docs.forEach((d) => {
    const data = d.data() as PromotoraSettlement;
    if (data.promotoraId) curSetMap.set(data.promotoraId, data);
  });
  const prevSetMap = new Map<string, PromotoraSettlement>();
  prevSetSnap.docs.forEach((d) => {
    const data = d.data() as PromotoraSettlement;
    if (data.promotoraId) prevSetMap.set(data.promotoraId, data);
  });

  const loanPlansMap = indexLoanPlans(loanPlans);
  const targetCutoffSat = getWeekSaturdayDate(weekStr);
  const pendingAccumulation = summarizePlazaPendingAccumulation(loans, loanPlansMap, targetCutoffSat, config);
  const precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
  const nowRef = getMexicoNow();

  let venta = 0;
  let fallos = 0;
  let recuperados = 0;
  let adelantos = 0;
  let debe = 0;

  for (const prom of plazaProms) {
    const pLoans = loans.filter((l) => l.promotoraId === prom.id);
    const computed = computePromotoraWeekMetrics({
      promotoraId: prom.id,
      promotoraName: prom.name,
      targetWeekStr: weekStr,
      loans: [],
      promotoraLoans: pLoans,
      loanPlans,
      loanPlansMap,
      nowRef,
      config,
      prevSettlement: prevSetMap.get(prom.id) || null,
      precapturaRow: sanitizeLivePrecapturaRowForClosure(precapturaData?.rows?.[prom.id]),
      savedSettlement: sanitizeLiveSavedSettlementForClosure(curSetMap.get(prom.id) || null),
    });
    venta += Number(computed.venta) || 0;
    fallos += Number(computed.falla) || 0;
    recuperados += Number(computed.recuperado) || 0;
    adelantos += Number(computed.adelEnt) || 0;
    debe += Number(computed.debeEntregar) || 0;
  }

  return {
    totalPromotoras: plazaProms.length,
    pendingAccumulation,
    totales: {
      venta: roundMoney(venta),
      fallos: roundMoney(fallos),
      recuperados: roundMoney(recuperados),
      adelantos: roundMoney(adelantos),
      debe: roundMoney(debe),
    },
  };
}

async function inspectActiveWeekMovementsForPlaza(params: {
  plazaObj: Plaza;
  activeWeekStr: string;
  localidades: Localidad[];
  promotoras: Promotora[];
}) {
  const { plazaObj, activeWeekStr, localidades, promotoras } = params;
  const plazaProms = getPlazaPromotorasScoped(plazaObj.id, localidades, promotoras);
  const promById = new Map(plazaProms.map((p) => [p.id, p]));
  const promIds = plazaProms.map((p) => p.id);

  const [loans, precapturaSnap] = await Promise.all([
    fetchLoansForPromotoras(promIds),
    getDoc(doc(db, 'precapturas', `${plazaObj.id}_${activeWeekStr}`)),
  ]);

  const prestamosMuestra: Array<{ loan_id: string; grupo: string; monto: number; fecha_inicio: string }> = [];
  let prestamosCount = 0;

  const pagosMuestra: Array<{ loan_id: string; grupo: string; semana_numero: number; monto: number; tipo: string; fecha: string }> = [];
  let pagosCount = 0;

  for (const loan of loans) {
    const groupName = promById.get(loan.promotoraId || '')?.name || loan.promotoraId || '';
    if (toWeekStr(loan.startDate) === activeWeekStr) {
      prestamosCount++;
      if (prestamosMuestra.length < 5) {
        prestamosMuestra.push({
          loan_id: loan.id,
          grupo: groupName,
          monto: roundMoney(loan.amount),
          fecha_inicio: toWeekStr(loan.startDate),
        });
      }
    }

    for (const p of loan.payments || []) {
      if (p.isReverted || p.paymentType === 'assumed') continue;
      const paymentWeek = p.registeredWeekDate
        ? toWeekStr(p.registeredWeekDate)
        : p.date
          ? toWeekStr(getPaymentCollectionDate(p))
          : '';
      if (paymentWeek === activeWeekStr) {
        pagosCount++;
        if (pagosMuestra.length < 5) {
          pagosMuestra.push({
            loan_id: loan.id,
            grupo: groupName,
            semana_numero: Number(p.weekNumber) || 0,
            monto: roundMoney(Number(p.amount) || 0),
            tipo: String(p.paymentType || 'regular'),
            fecha: paymentWeek,
          });
        }
      }
    }
  }

  const precapturaData = precapturaSnap.exists() ? (precapturaSnap.data() as Precaptura) : null;
  const gastos = Array.isArray(precapturaData?.gastos) ? precapturaData!.gastos! : [];
  const gastosMuestra = gastos.slice(0, 5).map((g) => ({
    id: g.id,
    concepto: g.concepto,
    importe: roundMoney(Number(g.importe) || 0),
  }));

  const totalMovimientos = prestamosCount + pagosCount + gastos.length;
  return {
    totalMovimientos,
    prestamosCount,
    pagosCount,
    gastosCount: gastos.length,
    detalle: {
      prestamos_capturados: prestamosCount,
      pagos_registrados: pagosCount,
      gastos_registrados: gastos.length,
      ...(prestamosMuestra.length > 0 ? { muestras_prestamos: prestamosMuestra } : {}),
      ...(pagosMuestra.length > 0 ? { muestras_pagos: pagosMuestra } : {}),
      ...(gastosMuestra.length > 0 ? { muestras_gastos: gastosMuestra } : {}),
    },
  };
}

function simulateActiveWeekAfterClosureChange(
  plazaId: string,
  weekStr: string,
  closures: WeeklyClosure[],
  closureStartWeek: string,
  mode: 'close' | 'reopen'
): string {
  const simulated = closures.map((c) => {
    const cKey = /^\d{4}-\d{2}-\d{2}$/.test(c?.weekDate || c?.id || '')
      ? c.weekDate || c.id
      : toWeekStr(c.weekDate || c.id);
    if (cKey !== weekStr) return c;
    const prevIds = Array.isArray(c.closedPlazaIds) ? c.closedPlazaIds : [];
    if (mode === 'close') {
      return { ...c, closedPlazaIds: Array.from(new Set([...prevIds, plazaId])) };
    }
    return { ...c, isGlobalClosed: false, closedPlazaIds: prevIds.filter((id) => id !== plazaId) };
  });

  if (mode === 'close' && !simulated.some((c) => toWeekStr(c.weekDate || c.id) === weekStr)) {
    simulated.push({
      id: weekStr,
      weekDate: weekStr,
      isGlobalClosed: false,
      closedPlazaIds: [plazaId],
    });
  }

  return getActiveOperationalWeekForPlaza(plazaId, simulated, getMexicoNow(), closureStartWeek);
}

async function writeSystemBitacoraMcpEntry(description: string): Promise<boolean> {
  try {
    await addDoc(collection(db, 'walletTransactions'), {
      type: 'credit',
      amount: 0,
      date: new Date(),
      description,
      userId: 'mcp',
    });
    return true;
  } catch (err) {
    console.error('Failed to write MCP bitácora entry:', err);
    return false;
  }
}

export async function handleBuscarCliente(rawArgs: unknown) {
  const { nombre, incluir_liquidados, page, limit } = parseOrThrow(buscarClienteSchema, rawArgs);
  const cleanQuery = normalizePersonName(nombre);
  const [{ config, plazas, localidades, promotoras, loanPlans, closures }, clientsSnap, loansSnap] =
    await Promise.all([
      fetchMetadata(),
      getDocs(collection(db, 'clients')),
      getDocs(collection(db, 'loans')),
    ]);

  const planMap = indexLoanPlans(loanPlans);
  const promMap = new Map(promotoras.map((p) => [p.id, p]));
  const locMap = new Map(localidades.map((l) => [l.id, l]));
  const plazaMap = new Map(plazas.map((p) => [p.id, p]));
  const closureStartWeek = getClosureStartWeek(config);
  const mexicoNow = getMexicoNow();

  const allClients: Client[] = clientsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Client, 'id'>) }));
  const clientById = new Map(allClients.map((c) => [c.id, c]));
  const allLoans = loansSnap.docs.map((d) => normalizeLoan(d.id, d.data()));

  const matched = allClients
    .filter((c) => normalizePersonName(c.name).includes(cleanQuery))
    .sort((a, b) => {
      const na = normalizePersonName(a.name);
      const nb = normalizePersonName(b.name);
      const ra = na === cleanQuery ? 0 : na.startsWith(cleanQuery) ? 1 : 2;
      const rb = nb === cleanQuery ? 0 : nb.startsWith(cleanQuery) ? 1 : 2;
      return ra - rb || na.localeCompare(nb, 'es');
    });

  const paged = paginate(matched, page, limit);
  const activeWeekByPlaza = new Map<string, Date>();
  plazas.forEach((p) => {
    const w = getActiveOperationalWeekForPlaza(p.id, closures, mexicoNow, closureStartWeek);
    activeWeekByPlaza.set(p.id, getWeekSaturdayDate(w));
  });

  const resultados = paged.items.map((client) => {
    const parsedAval = parseEndorsement(client.endorsement || '');
    const clientLoans = allLoans
      .filter((l) => l.clientId === client.id)
      .filter((l) => incluir_liquidados || l.status === 'Active' || l.status === 'Overdue')
      .sort((a, b) => b.startDate.localeCompare(a.startDate))
      .map((loan) => {
        const prom = loan.promotoraId ? promMap.get(loan.promotoraId) : undefined;
        const loc = prom ? locMap.get(prom.localidadId) : undefined;
        const plaza = loc ? plazaMap.get(loc.plazaId) : undefined;
        const refDate = (plaza && activeWeekByPlaza.get(plaza.id)) || mexicoNow;
        const plan = planMap.get(loan.loanPlanId);
        const summary = computeLoanSummary(loan, plan, config, refDate);
        return {
          id: loan.id,
          estado: STATUS_ES[loan.status],
          status_raw: loan.status,
          monto: roundMoney(loan.amount),
          fecha_inicio: toIsoString(loan.startDate),
          plan: plan ? { id: plan.id, nombre: plan.name, plazo_semanas: plan.termInWeeks } : null,
          plaza: plaza ? { id: plaza.id, nombre: plaza.name } : null,
          localidad: loc ? { id: loc.id, nombre: loc.name } : null,
          grupo: prom ? { id: prom.id, nombre: prom.name } : null,
          ...summary,
        };
      });

    const targetNormName = normalizeText(client.name);
    const backedLoans: Array<{
      cliente_id: string;
      cliente_nombre: string;
      prestamo_id: string;
      estado: string;
      plaza: string;
      localidad: string;
      grupo: string;
      saldo: number;
      cuota_semanal: number;
      monto_fallos: number;
    }> = [];
    const backedClientIds = new Set<string>();

    for (const loan of allLoans) {
      if (loan.clientId === client.id) continue;
      if (loan.status !== 'Active' && loan.status !== 'Overdue') continue;
      const otherClient = clientById.get(loan.clientId);
      if (!otherClient?.endorsement) continue;
      const otherAvalName = normalizeText(parseEndorsement(otherClient.endorsement).name);
      if (!otherAvalName || otherAvalName !== targetNormName) continue;

      const prom = loan.promotoraId ? promMap.get(loan.promotoraId) : undefined;
      const loc = prom ? locMap.get(prom.localidadId) : undefined;
      const plaza = loc ? plazaMap.get(loc.plazaId) : undefined;
      const refDate = (plaza && activeWeekByPlaza.get(plaza.id)) || mexicoNow;
      const plan = planMap.get(loan.loanPlanId);
      const summary = computeLoanSummary(loan, plan, config, refDate);
      backedClientIds.add(otherClient.id);
      backedLoans.push({
        cliente_id: otherClient.id,
        cliente_nombre: otherClient.name,
        prestamo_id: loan.id,
        estado: STATUS_ES[loan.status],
        plaza: plaza?.name || '',
        localidad: loc?.name || '',
        grupo: prom?.name || '',
        saldo: summary.saldo,
        cuota_semanal: summary.cuota_semanal,
        monto_fallos: summary.monto_total_fallos,
      });
    }

    const maxGuarantorClients = Number(config?.maxGuarantorClients) || 0;
    return {
      cliente: {
        id: client.id,
        nombre: client.name,
        telefono: client.phone || '',
        email: client.email || '',
        calle: client.street || '',
        colonia: client.neighborhood || '',
        codigo_postal: client.postalCode || '',
        ciudad: client.city || '',
        garantia: client.guarantee || '',
      },
      aval: {
        nombre: parsedAval.name,
        telefono: parsedAval.phone,
        calle: parsedAval.street,
        colonia: parsedAval.neighborhood,
        codigo_postal: parsedAval.postalCode,
        ciudad: parsedAval.city,
        garantias: parsedAval.guarantees,
        texto_original: client.endorsement || '',
      },
      resumen: {
        total_prestamos: clientLoans.length,
        prestamos_activos: clientLoans.filter((l) => l.status_raw === 'Active' || l.status_raw === 'Overdue').length,
        total_pagado: roundMoney(clientLoans.reduce((s, l) => s + l.total_pagado, 0)),
        saldo_total: roundMoney(clientLoans.reduce((s, l) => s + l.saldo, 0)),
        total_fallos: clientLoans.reduce((s, l) => s + l.total_fallos, 0),
        monto_total_fallos: roundMoney(clientLoans.reduce((s, l) => s + l.monto_total_fallos, 0)),
      },
      prestamos: clientLoans,
      como_aval: {
        debe_como_aval: roundMoney(backedLoans.reduce((s, b) => s + b.saldo, 0)),
        clientes_respaldados_activos: backedClientIds.size,
        prestamos_activos_como_aval: backedLoans.length,
        limite_aval: maxGuarantorClients,
        excede_limite: maxGuarantorClients > 0 && backedClientIds.size >= maxGuarantorClients,
        clientes_respaldados: backedLoans,
      },
    };
  });

  return formatMcpSuccess({
    ok: true,
    fecha_consulta: new Date().toISOString(),
    query: nombre,
    resultados,
    pagination: paged.pagination,
  });
}

export async function handleListarPlazasGrupos(rawArgs: unknown) {
  const { plaza, localidad, grupo, page, limit } = parseOrThrow(listarPlazasGruposSchema, rawArgs);
  const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
  const closureStartWeek = getClosureStartWeek(config);
  const mexicoNow = getMexicoNow();

  const normPlaza = plaza ? normalizeText(plaza) : '';
  const normLoc = localidad ? normalizeText(localidad) : '';
  const normGroup = grupo ? normalizeText(grupo) : '';

  const plazasFiltered = plazas
    .filter((p) => !plaza || p.id === plaza || normalizeText(p.name).includes(normPlaza))
    .map((p) => {
      const activeWeek = getActiveOperationalWeekForPlaza(p.id, closures, mexicoNow, closureStartWeek);
      return {
        id: p.id,
        nombre: p.name,
        semana_activa: `${activeWeek}T00:00:00.000Z`,
        semana_activa_ymd: activeWeek,
      };
    });
  const plazaIdSet = new Set(plazasFiltered.map((p) => p.id));
  const plazaById = new Map(plazasFiltered.map((p) => [p.id, p]));

  const localidadesFiltered = localidades
    .filter((l) => plazaIdSet.has(l.plazaId))
    .filter((l) => !localidad || l.id === localidad || normalizeText(l.name).includes(normLoc))
    .map((l) => ({
      id: l.id,
      nombre: l.name,
      plaza_id: l.plazaId,
      plaza_nombre: plazaById.get(l.plazaId)?.nombre || '',
    }));
  const locIdSet = new Set(localidadesFiltered.map((l) => l.id));
  const locById = new Map(localidadesFiltered.map((l) => [l.id, l]));

  const gruposAll = promotoras
    .filter((g) => locIdSet.has(g.localidadId))
    .filter((g) => !grupo || g.id === grupo || normalizeText(g.name).includes(normGroup))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'))
    .map((g) => {
      const loc = locById.get(g.localidadId);
      const pl = loc ? plazaById.get(loc.plaza_id) : undefined;
      return {
        id: g.id,
        nombre: g.name,
        promotora_id: g.id,
        promotora_nombre: g.name,
        localidad_id: g.localidadId,
        localidad_nombre: loc?.nombre || '',
        plaza_id: loc?.plaza_id || '',
        plaza_nombre: pl?.nombre || '',
        semana_activa: pl?.semana_activa || null,
      };
    });

  const pagedGrupos = paginate(gruposAll, page, limit);

  return formatMcpSuccess({
    ok: true,
    negocio: config?.appName || null,
    project_id: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || null,
    planes: loanPlans.map((pl) => ({
      id: pl.id,
      nombre: pl.name,
      plazo_semanas: pl.termInWeeks,
      tasa_semanal_por_mil: pl.weeklyPaymentRate,
    })),
    plazas: plazasFiltered,
    localidades: localidadesFiltered,
    grupos: pagedGrupos.items,
    pagination: pagedGrupos.pagination,
  });
}

export async function handleHojaVenta(rawArgs: unknown) {
  const { grupo, semana, plaza, incluir_liquidados, page, limit } = parseOrThrow(hojaVentaSchema, rawArgs);
  const weekStr = normalizeWeekInput(semana);
  const weekSatMs = getWeekSaturdayDate(weekStr).getTime();
  const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
  const plazaObj = plaza ? resolvePlaza(plazas, plaza) : undefined;
  const prom = resolveGroup(promotoras, localidades, grupo, plazaObj?.id);
  const loc = localidades.find((l) => l.id === prom.localidadId);
  const resolvedPlaza = loc ? plazas.find((p) => p.id === loc.plazaId) : undefined;

  const closureStartWeek = getClosureStartWeek(config);
  const activeWeekStr = resolvedPlaza
    ? getActiveOperationalWeekForPlaza(resolvedPlaza.id, closures, getMexicoNow(), closureStartWeek)
    : weekStr;
  const activeWeekDate = getWeekSaturdayDate(activeWeekStr);

  const [loansSnap, clientsSnap] = await Promise.all([
    getDocs(query(collection(db, 'loans'), where('promotoraId', '==', prom.id))),
    getDocs(collection(db, 'clients')),
  ]);
  const clientMap = new Map(clientsSnap.docs.map((d) => [d.id, { id: d.id, ...(d.data() as Omit<Client, 'id'>) }]));
  const planMap = indexLoanPlans(loanPlans);

  const weekLoans = loansSnap.docs
    .map((d) => normalizeLoan(d.id, d.data()))
    .filter((l) => !isLoanHiddenFromSheets(l))
    .filter((l) => getSaturdayOfWeek(parseLocalDate(l.startDate)).getTime() === weekSatMs)
    .filter((l) => incluir_liquidados || l.status === 'Active' || l.status === 'Overdue')
    .sort((a, b) => (clientMap.get(a.clientId)?.name || '').localeCompare(clientMap.get(b.clientId)?.name || '', 'es'));

  let sumColocado = 0;
  let sumAbonos = 0;
  let sumFallas = 0;
  let sumAdelantos = 0;
  let sumRecuperados = 0;

  const enriched = weekLoans.map((loan) => {
    const client = clientMap.get(loan.clientId);
    const plan = planMap.get(loan.loanPlanId);
    const summary = computeLoanSummary(loan, plan, config, activeWeekDate);
    const currentLoanWeek = getCurrentLoanWeekNumber(loan.startDate, activeWeekDate);
    const weeklyQuota = summary.cuota_semanal;
    const loanStartWeek = toWeekStr(loan.startDate);
    sumColocado += loan.amount;

    const semanas = Array.from({ length: summary.total_semanas || 0 }, (_, idx) => {
      const wk = idx + 1;
      const dueDateStr = addWeeksToWeekStr(loanStartWeek, wk);
      const dueSatMs = getWeekSaturdayDate(dueDateStr).getTime();
      const pay = loan.payments.find((p) => Number(p.weekNumber) === wk && !p.isReverted);

      let estado: 'PAGADO' | 'PARCIAL' | 'FALLA' | 'ADELANTO' | 'RECUPERADO' | 'ASUMIDO' | 'PENDIENTE' = 'PENDIENTE';
      let abono = 0;
      let falla = 0;
      let adelanto = 0;
      let recuperado = 0;
      let fechaCobroIso: string | null = null;

      if (pay) {
        const colDate = getPaymentCollectionDate(pay);
        const colSatMs = colDate ? getSaturdayOfWeek(colDate).getTime() : dueSatMs;
        fechaCobroIso = pay.registeredWeekDate ? `${pay.registeredWeekDate}T00:00:00.000Z` : toIsoString(pay.date);

        const isAssumed = pay.paymentType === 'assumed';
        const isRec = Boolean(pay.isRecovered || pay.paymentType === 'recovered');
        const isAdv = !isAssumed && !isRec && Boolean(
          pay.isAdvance ||
          pay.paymentType === 'adelanto_entrante' ||
          colSatMs < dueSatMs ||
          (wk > currentLoanWeek && pay.amount > 0)
        );

        if (isAssumed) {
          estado = 'ASUMIDO';
          abono = roundMoney(pay.amount);
        } else if (isAdv) {
          estado = 'ADELANTO';
          adelanto = roundMoney(pay.amount);
          abono = roundMoney(pay.amount);
        } else if (isRec) {
          estado = 'RECUPERADO';
          recuperado = roundMoney(pay.amount);
          abono = roundMoney(pay.amount);
          if (pay.amount < weeklyQuota) falla = roundMoney(weeklyQuota - pay.amount);
        } else if (pay.amount >= weeklyQuota) {
          estado = 'PAGADO';
          abono = roundMoney(pay.amount);
        } else if (pay.amount > 0) {
          estado = 'PARCIAL';
          abono = roundMoney(pay.amount);
          falla = roundMoney(weeklyQuota - pay.amount);
        } else {
          estado = 'FALLA';
          falla = weeklyQuota;
        }
      } else if (wk < currentLoanWeek) {
        estado = 'ASUMIDO';
        abono = weeklyQuota;
      }

      sumAbonos += abono;
      sumFallas += falla;
      sumAdelantos += adelanto;
      sumRecuperados += recuperado;

      return {
        semana_numero: wk,
        fecha_cuota: `${dueDateStr}T00:00:00.000Z`,
        estado,
        abono,
        falla,
        adelanto,
        recuperado,
        es_asumido: estado === 'ASUMIDO',
        es_acumulado: Boolean(pay?.isAccumulated),
        fecha_cobro_iso: fechaCobroIso,
      };
    });

    const parsedAval = parseEndorsement(client?.endorsement || '');
    return {
      id: loan.id,
      estado: STATUS_ES[loan.status],
      monto: roundMoney(loan.amount),
      cuota_semanal: weeklyQuota,
      plan: plan ? { id: plan.id, nombre: plan.name, plazo_semanas: plan.termInWeeks } : null,
      fecha_inicio: toIsoString(loan.startDate),
      total_pagado: summary.total_pagado,
      saldo: summary.saldo,
      cliente: client ? { id: client.id, nombre: client.name, telefono: client.phone || '', garantia: client.guarantee || '' } : null,
      aval: { nombre: parsedAval.name, telefono: parsedAval.phone, garantias: parsedAval.guarantees },
      semanas,
    };
  });

  const paged = paginate(enriched, page, limit);
  return formatMcpSuccess({
    ok: true,
    grupo: { id: prom.id, nombre: prom.name },
    localidad: loc ? { id: loc.id, nombre: loc.name } : null,
    plaza: resolvedPlaza ? { id: resolvedPlaza.id, nombre: resolvedPlaza.name } : null,
    semana: `${weekStr}T00:00:00.000Z`,
    semana_ymd: weekStr,
    semana_activa_plaza: `${activeWeekStr}T00:00:00.000Z`,
    resumen: {
      total_prestamos: weekLoans.length,
      total_colocado: roundMoney(sumColocado),
      total_abonos: roundMoney(sumAbonos),
      total_fallas: roundMoney(sumFallas),
      total_adelantos: roundMoney(sumAdelantos),
      total_recuperados: roundMoney(sumRecuperados),
    },
    prestamos: paged.items,
    pagination: paged.pagination,
  });
}

function sanitizePdfFilePart(value: string): string {
  const cleaned = normalizeText(value)
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'SIN_DATO';
}

function formatWeekDDMMYY(weekStr: string): string {
  const d = getWeekSaturdayDate(weekStr);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(-2);
  return `${dd}-${mm}-${yy}`;
}

function formatWeekDDMMYYYY(weekStr: string): string {
  const d = getWeekSaturdayDate(weekStr);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

export async function handleHojaVentaPdf(rawArgs: unknown) {
  const { grupo, semana, plaza, tipo, alcance } = parseOrThrow(hojaVentaPdfSchema, rawArgs);
  const weekStr = normalizeWeekInput(semana);
  const weekSatMs = getWeekSaturdayDate(weekStr).getTime();
  const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();

  const showPdfLogo = Boolean(config?.weeklySheetShowLogo);
  const pdfLogoUrl = config?.weeklySheetLogoUrl ?? '';
  const businessName = (config?.appName || 'CREDICONTROL').trim().toUpperCase();
  const dateTag = formatWeekDDMMYY(weekStr);
  const dateTag4 = formatWeekDDMMYYYY(weekStr);
  const closureStartWeek = getClosureStartWeek(config);

  // --- ALCANCE: PLAZA COMPLETA ---
  if (alcance === 'plaza_completa') {
    if (!plaza || !plaza.trim()) {
      throw new McpToolError(
        'MISSING_PARAMETER',
        'El parámetro "plaza" es obligatorio cuando alcance es "plaza_completa".'
      );
    }

    const plazaObj = resolvePlaza(plazas, plaza);
    const plazaName = plazaObj.name;
    const plazaPart = sanitizePdfFilePart(plazaName);
    const plazaLocs = localidades.filter((l) => l.plazaId === plazaObj.id);
    const locMap = new Map(plazaLocs.map((l) => [l.id, l]));
    const multiLocalidad = plazaLocs.length > 1;

    const plazaProms = promotoras
      .filter((p) => locMap.has(p.localidadId))
      .sort((a, b) => {
        const locA = locMap.get(a.localidadId)?.name || '';
        const locB = locMap.get(b.localidadId)?.name || '';
        const cmpLoc = locA.localeCompare(locB, 'es');
        if (cmpLoc !== 0) return cmpLoc;
        return a.name.localeCompare(b.name, 'es');
      });

    if (plazaProms.length === 0) {
      throw new McpToolError(
        'NO_GROUPS_FOR_PLAZA',
        `La plaza "${plazaName}" no tiene grupos registrados.`
      );
    }

    const promIds = plazaProms.map((p) => p.id);
    const allPlazaLoans: Loan[] = [];
    for (let i = 0; i < promIds.length; i += 30) {
      const chunk = promIds.slice(i, i + 30);
      const snap = await getDocs(query(collection(db, 'loans'), where('promotoraId', 'in', chunk)));
      snap.docs.forEach((d) => {
        const normalized = normalizeLoan(d.id, d.data());
        if (!isLoanHiddenFromSheets(normalized)) allPlazaLoans.push(normalized);
      });
    }

    const plazaWeekLoans = allPlazaLoans.filter(
      (l) => getSaturdayOfWeek(parseLocalDate(l.startDate)).getTime() === weekSatMs
    );
    const totalColocadoPlaza = roundMoney(plazaWeekLoans.reduce((sum, l) => sum + (Number(l.amount) || 0), 0));

    if (tipo === 'determinacion_fondos') {
      const calculatedItems = plazaProms
        .map((prom) => {
          const locName = locMap.get(prom.localidadId)?.name || 'DESCONOCIDA';
          const result = calculatePromotoraWeeklyDebeAndAbonosSalientes(
            prom.id,
            weekStr,
            allPlazaLoans,
            loanPlans,
            config
          );
          return {
            promotoraName: prom.name,
            localidadId: prom.localidadId,
            localidadName: locName,
            debeEntregar: result.totalDebeEntregar,
            abonosSalientes: result.totalAbonosSalientes,
            cuotaBase: result.totalExpectedQuota,
            semExt: result.totalSemExt,
            abonosEntrantes: result.totalAbonosEntrantes,
          };
        })
        .filter(
          (item) =>
            item.debeEntregar > 0 ||
            item.abonosSalientes > 0 ||
            item.semExt > 0 ||
            item.abonosEntrantes > 0
        );

      if (calculatedItems.length === 0) {
        throw new McpToolError(
          'NO_LOANS_FOR_WEEK',
          `La plaza "${plazaName}" no cuenta con cuotas activas ni abonos para la semana ${weekStr}.`
        );
      }

      const totals = {
        debe_entregar: roundMoney(calculatedItems.reduce((s, i) => s + i.debeEntregar, 0)),
        cuota_base: roundMoney(calculatedItems.reduce((s, i) => s + i.cuotaBase, 0)),
        abonos_entrantes: roundMoney(calculatedItems.reduce((s, i) => s + i.abonosEntrantes, 0)),
        abonos_salientes: roundMoney(calculatedItems.reduce((s, i) => s + i.abonosSalientes, 0)),
        semana_extra: roundMoney(calculatedItems.reduce((s, i) => s + i.semExt, 0)),
      };

      const doc = await buildDeterminacionFondosDoc({
        items: calculatedItems,
        localidades: plazaLocs.map((l) => ({ id: l.id, name: l.name })),
        layoutMode: 'combined',
        plazaName,
        selectedWeek: weekStr,
        businessName,
        showLogo: showPdfLogo,
        logoUrl: pdfLogoUrl,
      });

      const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
      const filename = `DETERMINACION_FONDOS_${plazaPart}_${dateTag4}.pdf`;

      return formatMcpSuccess({
        ok: true,
        alcance: 'plaza_completa',
        tipo: 'determinacion_fondos',
        filename,
        content_type: 'application/pdf',
        pdf_base64: pdfBuffer.toString('base64'),
        pdf_size_bytes: pdfBuffer.byteLength,
        plaza: { id: plazaObj.id, nombre: plazaName },
        semana: `${weekStr}T00:00:00.000Z`,
        semana_ymd: weekStr,
        total_grupos: calculatedItems.length,
        total_prestamos: plazaWeekLoans.length,
        total_colocado: totalColocadoPlaza,
        totales: totals,
      });
    }

    if (tipo === 'debe') {
      const prevWeekStr = getPreviousSaturdayStr(weekStr);
      const [curSetSnap, prevSetSnap] = await Promise.all([
        getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', '==', weekStr))),
        getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', '==', prevWeekStr))),
      ]);
      const curSetMap = new Map<string, PromotoraSettlement>();
      curSetSnap.docs.forEach((d) => {
        const data = d.data() as PromotoraSettlement;
        curSetMap.set(data.promotoraId, data);
      });
      const prevSetMap = new Map<string, PromotoraSettlement>();
      prevSetSnap.docs.forEach((d) => {
        const data = d.data() as PromotoraSettlement;
        prevSetMap.set(data.promotoraId, data);
      });

      const planMap = indexLoanPlans(loanPlans);
      const nowRef = getMexicoNow();

      const rows = plazaProms
        .map((prom) => {
          const locName = locMap.get(prom.localidadId)?.name || 'N/A';
          const pLoans = allPlazaLoans.filter((l) => l.promotoraId === prom.id);
          const metrics = computePromotoraWeekMetrics({
            promotoraId: prom.id,
            promotoraName: prom.name,
            targetWeekStr: weekStr,
            loans: [],
            promotoraLoans: pLoans,
            loanPlans,
            loanPlansMap: planMap,
            nowRef,
            config,
            prevSettlement: prevSetMap.get(prom.id) || null,
            savedSettlement: curSetMap.get(prom.id) || null,
          });
          const hasActivity =
            pLoans.some((l) => getSaturdayOfWeek(parseLocalDate(l.startDate)).getTime() === weekSatMs) ||
            metrics.debeEntregar > 0 ||
            metrics.falla > 0 ||
            metrics.efectivo > 0 ||
            metrics.recuperado > 0 ||
            metrics.venta > 0 ||
            metrics.adelEnt > 0 ||
            metrics.adelSal > 0 ||
            (metrics.semExt || 0) > 0;
          if (!hasActivity) return null;

          return {
            promotoraName: multiLocalidad ? `${locName} - ${prom.name}` : prom.name,
            comicionPercent: metrics.comicionPercent || 0,
            supervisionPercent: metrics.supervisionPercent || 0,
            debeEntregar: metrics.debeEntregar,
            falla: metrics.falla,
            efectivo: metrics.efectivo,
            recuperado: metrics.recuperado,
            total: metrics.total,
            diferencia: metrics.diferencia,
            venta: metrics.venta,
            comicion: metrics.comicion,
            supervision: metrics.supervision || 0,
            adelEnt: metrics.adelEnt || 0,
            adelSal: metrics.adelSal || 0,
            semExt: metrics.semExt || 0,
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);

      if (rows.length === 0) {
        throw new McpToolError(
          'NO_LOANS_FOR_WEEK',
          `La plaza "${plazaName}" no tiene préstamos ni cobros registrados para la semana ${weekStr}.`
        );
      }

      const totals = {
        debeEntregar: rows.reduce((s, r) => s + r.debeEntregar, 0),
        falla: rows.reduce((s, r) => s + r.falla, 0),
        efectivo: rows.reduce((s, r) => s + r.efectivo, 0),
        recuperado: rows.reduce((s, r) => s + r.recuperado, 0),
        total: rows.reduce((s, r) => s + r.total, 0),
        diferencia: rows.reduce((s, r) => s + r.diferencia, 0),
        venta: rows.reduce((s, r) => s + r.venta, 0),
        comicion: rows.reduce((s, r) => s + r.comicion, 0),
        supervision: rows.reduce((s, r) => s + r.supervision, 0),
        adelEnt: rows.reduce((s, r) => s + r.adelEnt, 0),
        adelSal: rows.reduce((s, r) => s + r.adelSal, 0),
        semExt: rows.reduce((s, r) => s + r.semExt, 0),
        percentFalla: 0,
      };
      totals.percentFalla = totals.debeEntregar > 0 ? (totals.falla / totals.debeEntregar) * 100 : 0;

      const doc = await buildDebeConsolidatedDoc({
        rows,
        totals,
        plazaName,
        localidadName: 'TODAS',
        selectedWeek: weekStr,
        businessName,
        showLogo: showPdfLogo,
        logoUrl: pdfLogoUrl,
      });

      const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
      const filename = `${plazaPart}_PlazaCompleta_Debe_${dateTag}.pdf`;

      return formatMcpSuccess({
        ok: true,
        alcance: 'plaza_completa',
        tipo: 'debe',
        filename,
        content_type: 'application/pdf',
        pdf_base64: pdfBuffer.toString('base64'),
        pdf_size_bytes: pdfBuffer.byteLength,
        plaza: { id: plazaObj.id, nombre: plazaName },
        semana: `${weekStr}T00:00:00.000Z`,
        semana_ymd: weekStr,
        total_grupos: rows.length,
        total_prestamos: plazaWeekLoans.length,
        total_colocado: totalColocadoPlaza,
        totales: {
          debe_entregar: roundMoney(totals.debeEntregar),
          falla: roundMoney(totals.falla),
          efectivo: roundMoney(totals.efectivo),
          recuperado: roundMoney(totals.recuperado),
          total_a_entregar: roundMoney(totals.total),
          diferencia: roundMoney(totals.diferencia),
          porcentaje_falla: roundMoney(totals.percentFalla),
          venta: roundMoney(totals.venta),
          comision: roundMoney(totals.comicion),
          supervision: roundMoney(totals.supervision),
          adelantos_entrantes: roundMoney(totals.adelEnt),
          adelantos_salientes: roundMoney(totals.adelSal),
          semana_extra: roundMoney(totals.semExt),
        },
      });
    }

    // alcance === 'plaza_completa' && tipo === 'venta'
    const groupsWithLoans = plazaProms
      .map((prom) => ({
        prom,
        loc: locMap.get(prom.localidadId),
        weekLoans: plazaWeekLoans.filter((l) => l.promotoraId === prom.id),
      }))
      .filter((item) => item.weekLoans.length > 0);

    if (groupsWithLoans.length === 0) {
      throw new McpToolError(
        'NO_LOANS_FOR_WEEK',
        `La plaza "${plazaName}" no tiene préstamos registrados para la semana ${weekStr}.`
      );
    }

    const activeWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, getMexicoNow(), closureStartWeek);
    const activeWeekDate = getWeekSaturdayDate(activeWeekStr);

    const [clientsSnap, personalList, preloadedLogo] = await Promise.all([
      getDocs(collection(db, 'clients')),
      getPersonal(),
      showPdfLogo && pdfLogoUrl ? loadPdfLogoData(pdfLogoUrl) : Promise.resolve(null),
    ]);
    const clientMap = new Map(clientsSnap.docs.map((d) => [d.id, { id: d.id, ...(d.data() as Omit<Client, 'id'>) }]));
    const planMap = indexLoanPlans(loanPlans);
    const extraWeekThreshold = getExtraWeekThreshold(config);
    const activeDesign = config?.weeklySheetDesign === 'design2' ? 'design2' : 'design1';
    const filename = `${plazaPart}_PlazaCompleta_Venta_${dateTag}.pdf`;

    const getClient = (clientId: string) => clientMap.get(clientId);
    const getWeeklyPaymentAmount = (loan: Loan) => {
      const plan = planMap.get(loan.loanPlanId);
      return plan ? calculateWeeklyQuota(loan.amount, plan.weeklyPaymentRate, config) : 0;
    };
    const getCurrentLoanWeekNumberForLoan = (loan: Loan) =>
      getCurrentLoanWeekNumber(loan.startDate, activeWeekDate);

    let combinedDoc: JsPDFWithAutoTable | undefined;
    for (const item of groupsWithLoans) {
      const sortedGroupLoans = [...item.weekLoans].sort((a, b) =>
        (clientMap.get(a.clientId)?.name || '').localeCompare(clientMap.get(b.clientId)?.name || '', 'es')
      );
      const loansWithPenalty: Record<string, boolean> = {};
      let latestVencimientoDate = new Date(0);

      sortedGroupLoans.forEach((loan) => {
        const lp = planMap.get(loan.loanPlanId);
        if (lp) {
          const weeklyQuota = calculateWeeklyQuota(loan.amount, lp.weeklyPaymentRate, config);
          if (doesLoanHavePenalty(loan, lp.termInWeeks, weeklyQuota, extraWeekThreshold, activeWeekDate)) {
            loansWithPenalty[loan.id] = true;
          }
          const loanSat = getSaturdayOfWeek(parseLocalDate(loan.startDate));
          const termInWeeks = lp.termInWeeks + (loansWithPenalty[loan.id] ? 1 : 0);
          const lastPaymentDay = new Date(
            loanSat.getFullYear(),
            loanSat.getMonth(),
            loanSat.getDate() + termInWeeks * 7
          );
          if (lastPaymentDay > latestVencimientoDate) latestVencimientoDate = lastPaymentDay;
        }
      });

      const groupTotalAmount = roundMoney(sortedGroupLoans.reduce((s, l) => s + (Number(l.amount) || 0), 0));
      const getWeekPaymentStatus = (loan: Loan, weekNumber: number, currentLoanWeek: number) =>
        computeWeekPaymentStatus({
          loan,
          loanPlans,
          loansWithPenalty,
          weeklyPaymentAmount: getWeeklyPaymentAmount(loan),
          activePlazaWeekDate: activeWeekDate,
          weekNumber,
          currentLoanWeek,
        });
      const isLoanHighlighted = (loan: Loan) => {
        const plan = planMap.get(loan.loanPlanId);
        return Boolean(plan?.highlight || item.prom.highlight || item.loc?.highlight || plazaObj.highlight);
      };

      if (activeDesign === 'design2') {
        const assigned = item.prom.personalId
          ? personalList.find((per) => per.id === item.prom.personalId)
          : undefined;
        const ejecutivoName = assigned
          ? `${assigned.nombre} ${assigned.apellidoPaterno} ${assigned.apellidoMaterno || ''}`.trim().toUpperCase()
          : '';
        combinedDoc = await buildWeeklySheetDesign2Doc({
          loans: sortedGroupLoans,
          loanPlans,
          selectedWeek: weekStr,
          plazaName,
          localidadName: item.loc?.name || 'N/A',
          promotoraName: item.prom.name,
          ejecutivoName,
          supervisorName: '',
          businessName,
          showLogo: showPdfLogo,
          logoUrl: pdfLogoUrl,
          totalAmount: groupTotalAmount,
          latestVencimientoDate,
          loansWithPenalty,
          getClient,
          getWeeklyPaymentAmount,
          getWeekPaymentStatus,
          getCurrentLoanWeekNumberForLoan,
          isLoanHighlighted,
          fileName: filename,
          existingDoc: combinedDoc,
          preloadedLogo,
        });
      } else {
        combinedDoc = await buildWeeklySheetDesign1Doc({
          loans: sortedGroupLoans,
          loanPlans,
          selectedWeek: weekStr,
          activePlazaWeekDate: activeWeekDate,
          plazaName,
          localidadName: item.loc?.name || 'N/A',
          promotoraName: item.prom.name,
          showLogo: showPdfLogo,
          logoUrl: pdfLogoUrl,
          totalAmount: groupTotalAmount,
          latestVencimientoDate,
          loansWithPenalty,
          getClient,
          getWeeklyPaymentAmount,
          getWeekPaymentStatus,
          getCurrentLoanWeekNumberForLoan,
          isLoanHighlighted,
          existingDoc: combinedDoc,
          preloadedLogo,
        });
      }
    }

    const pdfBuffer = Buffer.from(combinedDoc!.output('arraybuffer'));
    return formatMcpSuccess({
      ok: true,
      alcance: 'plaza_completa',
      tipo: 'venta',
      diseno: activeDesign,
      filename,
      content_type: 'application/pdf',
      pdf_base64: pdfBuffer.toString('base64'),
      pdf_size_bytes: pdfBuffer.byteLength,
      plaza: { id: plazaObj.id, nombre: plazaName },
      semana: `${weekStr}T00:00:00.000Z`,
      semana_ymd: weekStr,
      total_grupos: groupsWithLoans.length,
      grupos_incluidos: groupsWithLoans.map((g) => ({
        id: g.prom.id,
        nombre: g.prom.name,
        localidad: g.loc?.name || 'N/A',
        total_prestamos: g.weekLoans.length,
        total_colocado: roundMoney(g.weekLoans.reduce((s, l) => s + (Number(l.amount) || 0), 0)),
      })),
      total_prestamos: plazaWeekLoans.length,
      total_colocado: totalColocadoPlaza,
      totales: {
        total_grupos: groupsWithLoans.length,
        total_prestamos: plazaWeekLoans.length,
        total_colocado: totalColocadoPlaza,
      },
    });
  }

  // --- ALCANCE: GRUPO (POR DEFECTO) ---
  if (!grupo || !grupo.trim()) {
    throw new McpToolError(
      'MISSING_PARAMETER',
      'El parámetro "grupo" es obligatorio cuando alcance es "grupo".'
    );
  }

  const plazaObj = plaza ? resolvePlaza(plazas, plaza) : undefined;
  const prom = resolveGroup(promotoras, localidades, grupo, plazaObj?.id);
  const loc = localidades.find((l) => l.id === prom.localidadId);
  const resolvedPlaza = loc ? plazas.find((p) => p.id === loc.plazaId) : undefined;

  const plazaName = resolvedPlaza?.name || 'N/A';
  const localidadName = loc?.name || 'N/A';
  const promotoraName = prom.name;

  const activeWeekStr = resolvedPlaza
    ? getActiveOperationalWeekForPlaza(resolvedPlaza.id, closures, getMexicoNow(), closureStartWeek)
    : weekStr;
  const activeWeekDate = getWeekSaturdayDate(activeWeekStr);

  const loansSnap = await getDocs(query(collection(db, 'loans'), where('promotoraId', '==', prom.id)));
  const allGroupLoans = loansSnap.docs
    .map((d) => normalizeLoan(d.id, d.data()))
    .filter((l) => !isLoanHiddenFromSheets(l));
  const weekLoans = allGroupLoans.filter(
    (l) => getSaturdayOfWeek(parseLocalDate(l.startDate)).getTime() === weekSatMs
  );
  const totalColocado = roundMoney(weekLoans.reduce((sum, l) => sum + (Number(l.amount) || 0), 0));

  const plazaPart = sanitizePdfFilePart(plazaName);
  const grupoPart = sanitizePdfFilePart(promotoraName);

  if (tipo === 'determinacion_fondos') {
    const result = calculatePromotoraWeeklyDebeAndAbonosSalientes(
      prom.id,
      weekStr,
      allGroupLoans,
      loanPlans,
      config
    );
    const hasActivity =
      result.totalDebeEntregar > 0 ||
      result.totalAbonosSalientes > 0 ||
      result.totalSemExt > 0 ||
      result.totalAbonosEntrantes > 0;

    if (!hasActivity) {
      throw new McpToolError(
        'NO_LOANS_FOR_WEEK',
        `El grupo "${promotoraName}" no cuenta con cuotas activas ni abonos para la semana ${weekStr}.`
      );
    }

    const item = {
      promotoraName,
      localidadId: loc?.id || 'sin_localidad',
      localidadName,
      debeEntregar: result.totalDebeEntregar,
      abonosSalientes: result.totalAbonosSalientes,
      cuotaBase: result.totalExpectedQuota,
      semExt: result.totalSemExt,
      abonosEntrantes: result.totalAbonosEntrantes,
    };

    const doc = await buildDeterminacionFondosDoc({
      items: [item],
      localidades: [{ id: item.localidadId, name: localidadName }],
      layoutMode: 'separate',
      plazaName,
      selectedWeek: weekStr,
      businessName,
      showLogo: showPdfLogo,
      logoUrl: pdfLogoUrl,
    });

    const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
    const filename = `DETERMINACION_FONDOS_${plazaPart}_${grupoPart}_${dateTag4}.pdf`;

    return formatMcpSuccess({
      ok: true,
      alcance: 'grupo',
      tipo: 'determinacion_fondos',
      filename,
      content_type: 'application/pdf',
      pdf_base64: pdfBuffer.toString('base64'),
      pdf_size_bytes: pdfBuffer.byteLength,
      grupo: { id: prom.id, nombre: promotoraName },
      plaza: resolvedPlaza ? { id: resolvedPlaza.id, nombre: plazaName } : null,
      localidad: loc ? { id: loc.id, nombre: localidadName } : null,
      semana: `${weekStr}T00:00:00.000Z`,
      semana_ymd: weekStr,
      total_grupos: 1,
      total_prestamos: weekLoans.length,
      total_colocado: totalColocado,
      totales: {
        debe_entregar: roundMoney(item.debeEntregar),
        cuota_base: roundMoney(item.cuotaBase),
        abonos_entrantes: roundMoney(item.abonosEntrantes),
        abonos_salientes: roundMoney(item.abonosSalientes),
        semana_extra: roundMoney(item.semExt),
      },
    });
  }

  if (tipo === 'debe') {
    const prevWeekStr = getPreviousSaturdayStr(weekStr);
    const [curSetSnap, prevSetSnap] = await Promise.all([
      getDocs(query(collection(db, 'promotoraSettlements'), where('promotoraId', '==', prom.id), where('weekDate', '==', weekStr))),
      getDocs(query(collection(db, 'promotoraSettlements'), where('promotoraId', '==', prom.id), where('weekDate', '==', prevWeekStr))),
    ]);
    const savedSettlement = curSetSnap.empty ? null : (curSetSnap.docs[0].data() as PromotoraSettlement);
    const prevSettlement = prevSetSnap.empty ? null : (prevSetSnap.docs[0].data() as PromotoraSettlement);
    const planMap = indexLoanPlans(loanPlans);

    const metrics = computePromotoraWeekMetrics({
      promotoraId: prom.id,
      promotoraName: prom.name,
      targetWeekStr: weekStr,
      loans: [],
      promotoraLoans: allGroupLoans,
      loanPlans,
      loanPlansMap: planMap,
      nowRef: getMexicoNow(),
      config,
      prevSettlement,
      savedSettlement,
    });

    const hasActivity =
      weekLoans.length > 0 ||
      metrics.debeEntregar > 0 ||
      metrics.falla > 0 ||
      metrics.efectivo > 0 ||
      metrics.recuperado > 0 ||
      metrics.venta > 0 ||
      metrics.adelEnt > 0 ||
      metrics.adelSal > 0 ||
      (metrics.semExt || 0) > 0;

    if (!hasActivity) {
      throw new McpToolError(
        'NO_LOANS_FOR_WEEK',
        `El grupo "${promotoraName}" no tiene préstamos ni cobros registrados para la semana ${weekStr}.`
      );
    }

    const row = {
      promotoraName,
      comicionPercent: metrics.comicionPercent || 0,
      supervisionPercent: metrics.supervisionPercent || 0,
      debeEntregar: metrics.debeEntregar,
      falla: metrics.falla,
      efectivo: metrics.efectivo,
      recuperado: metrics.recuperado,
      total: metrics.total,
      diferencia: metrics.diferencia,
      venta: metrics.venta,
      comicion: metrics.comicion,
      supervision: metrics.supervision || 0,
      adelEnt: metrics.adelEnt || 0,
      adelSal: metrics.adelSal || 0,
      semExt: metrics.semExt || 0,
    };
    const totals = {
      debeEntregar: row.debeEntregar,
      falla: row.falla,
      efectivo: row.efectivo,
      recuperado: row.recuperado,
      total: row.total,
      diferencia: row.diferencia,
      percentFalla: row.debeEntregar > 0 ? (row.falla / row.debeEntregar) * 100 : 0,
      venta: row.venta,
      comicion: row.comicion,
      supervision: row.supervision,
      adelEnt: row.adelEnt,
      adelSal: row.adelSal,
      semExt: row.semExt,
    };

    const doc = await buildDebeConsolidatedDoc({
      rows: [row],
      totals,
      plazaName,
      localidadName,
      selectedWeek: weekStr,
      businessName,
      showLogo: showPdfLogo,
      logoUrl: pdfLogoUrl,
    });

    const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
    const filename = `${plazaPart}_${grupoPart}_HojaDebe_${dateTag}.pdf`;

    return formatMcpSuccess({
      ok: true,
      alcance: 'grupo',
      tipo: 'debe',
      filename,
      content_type: 'application/pdf',
      pdf_base64: pdfBuffer.toString('base64'),
      pdf_size_bytes: pdfBuffer.byteLength,
      grupo: { id: prom.id, nombre: promotoraName },
      plaza: resolvedPlaza ? { id: resolvedPlaza.id, nombre: plazaName } : null,
      localidad: loc ? { id: loc.id, nombre: localidadName } : null,
      semana: `${weekStr}T00:00:00.000Z`,
      semana_ymd: weekStr,
      total_prestamos: weekLoans.length,
      total_colocado: totalColocado,
      resumen_debe: {
        debe_entregar: roundMoney(row.debeEntregar),
        falla: roundMoney(row.falla),
        efectivo: roundMoney(row.efectivo),
        recuperado: roundMoney(row.recuperado),
        total_a_entregar: roundMoney(row.total),
        diferencia: roundMoney(row.diferencia),
        venta: roundMoney(row.venta),
      },
    });
  }

  // tipo === 'venta'
  if (weekLoans.length === 0) {
    throw new McpToolError(
      'NO_LOANS_FOR_WEEK',
      `El grupo "${promotoraName}" no tiene préstamos registrados para la semana ${weekStr}.`
    );
  }

  const [clientsSnap, personalList] = await Promise.all([
    getDocs(collection(db, 'clients')),
    getPersonal(),
  ]);
  const clientMap = new Map(clientsSnap.docs.map((d) => [d.id, { id: d.id, ...(d.data() as Omit<Client, 'id'>) }]));
  const planMap = indexLoanPlans(loanPlans);

  const sortedWeekLoans = [...weekLoans].sort((a, b) =>
    (clientMap.get(a.clientId)?.name || '').localeCompare(clientMap.get(b.clientId)?.name || '', 'es')
  );

  const loansWithPenalty: Record<string, boolean> = {};
  const extraWeekThreshold = getExtraWeekThreshold(config);
  sortedWeekLoans.forEach((loan) => {
    const lp = planMap.get(loan.loanPlanId);
    if (lp) {
      const weeklyQuota = calculateWeeklyQuota(loan.amount, lp.weeklyPaymentRate, config);
      if (doesLoanHavePenalty(loan, lp.termInWeeks, weeklyQuota, extraWeekThreshold, activeWeekDate)) {
        loansWithPenalty[loan.id] = true;
      }
    }
  });

  let latestVencimientoDate = new Date(0);
  sortedWeekLoans.forEach((loan) => {
    const loanPlan = planMap.get(loan.loanPlanId);
    if (loanPlan) {
      const loanSat = getSaturdayOfWeek(parseLocalDate(loan.startDate));
      const termInWeeks = loanPlan.termInWeeks + (loansWithPenalty[loan.id] ? 1 : 0);
      const lastPaymentDay = new Date(
        loanSat.getFullYear(),
        loanSat.getMonth(),
        loanSat.getDate() + termInWeeks * 7
      );
      if (lastPaymentDay > latestVencimientoDate) {
        latestVencimientoDate = lastPaymentDay;
      }
    }
  });

  const getClient = (clientId: string) => clientMap.get(clientId);
  const getWeeklyPaymentAmount = (loan: Loan) => {
    const plan = planMap.get(loan.loanPlanId);
    return plan ? calculateWeeklyQuota(loan.amount, plan.weeklyPaymentRate, config) : 0;
  };
  const getWeekPaymentStatus = (loan: Loan, weekNumber: number, currentLoanWeek: number) =>
    computeWeekPaymentStatus({
      loan,
      loanPlans,
      loansWithPenalty,
      weeklyPaymentAmount: getWeeklyPaymentAmount(loan),
      activePlazaWeekDate: activeWeekDate,
      weekNumber,
      currentLoanWeek,
    });
  const getCurrentLoanWeekNumberForLoan = (loan: Loan) =>
    getCurrentLoanWeekNumber(loan.startDate, activeWeekDate);
  const isLoanHighlighted = (loan: Loan) => {
    const plan = planMap.get(loan.loanPlanId);
    if (plan?.highlight) return true;
    if (prom.highlight) return true;
    if (loc?.highlight) return true;
    if (resolvedPlaza?.highlight) return true;
    return false;
  };

  const activeDesign = config?.weeklySheetDesign === 'design2' ? 'design2' : 'design1';
  const filename = `${plazaPart}_${grupoPart}_HojaVenta_${dateTag}.pdf`;

  let pdfDoc;
  if (activeDesign === 'design2') {
    const assigned = prom.personalId ? personalList.find((per) => per.id === prom.personalId) : undefined;
    const ejecutivoName = assigned
      ? `${assigned.nombre} ${assigned.apellidoPaterno} ${assigned.apellidoMaterno || ''}`.trim().toUpperCase()
      : '';
    pdfDoc = await buildWeeklySheetDesign2Doc({
      loans: sortedWeekLoans,
      loanPlans,
      selectedWeek: weekStr,
      plazaName,
      localidadName,
      promotoraName,
      ejecutivoName,
      supervisorName: '',
      businessName,
      showLogo: showPdfLogo,
      logoUrl: pdfLogoUrl,
      totalAmount: totalColocado,
      latestVencimientoDate,
      loansWithPenalty,
      getClient,
      getWeeklyPaymentAmount,
      getWeekPaymentStatus,
      getCurrentLoanWeekNumberForLoan,
      isLoanHighlighted,
      fileName: filename,
    });
  } else {
    pdfDoc = await buildWeeklySheetDesign1Doc({
      loans: sortedWeekLoans,
      loanPlans,
      selectedWeek: weekStr,
      activePlazaWeekDate: activeWeekDate,
      plazaName,
      localidadName,
      promotoraName,
      showLogo: showPdfLogo,
      logoUrl: pdfLogoUrl,
      totalAmount: totalColocado,
      latestVencimientoDate,
      loansWithPenalty,
      getClient,
      getWeeklyPaymentAmount,
      getWeekPaymentStatus,
      getCurrentLoanWeekNumberForLoan,
      isLoanHighlighted,
    });
  }

  const pdfBuffer = Buffer.from(pdfDoc.output('arraybuffer'));
  return formatMcpSuccess({
    ok: true,
    alcance: 'grupo',
    tipo: 'venta',
    diseno: activeDesign,
    filename,
    content_type: 'application/pdf',
    pdf_base64: pdfBuffer.toString('base64'),
    pdf_size_bytes: pdfBuffer.byteLength,
    grupo: { id: prom.id, nombre: promotoraName },
    plaza: resolvedPlaza ? { id: resolvedPlaza.id, nombre: plazaName } : null,
    localidad: loc ? { id: loc.id, nombre: localidadName } : null,
    semana: `${weekStr}T00:00:00.000Z`,
    semana_ymd: weekStr,
    total_prestamos: sortedWeekLoans.length,
    total_colocado: totalColocado,
  });
}

export async function handleDebeSemana(rawArgs: unknown) {
  const { plaza, semana, page, limit } = parseOrThrow(debeSemanaSchema, rawArgs);
  const weekStr = normalizeWeekInput(semana);
  const prevWeekStr = getPreviousSaturdayStr(weekStr);
  const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
  const plazaObj = resolvePlaza(plazas, plaza);
  const plazaLocs = localidades.filter((l) => l.plazaId === plazaObj.id);
  const locMap = new Map(plazaLocs.map((l) => [l.id, l]));
  const plazaProms = promotoras
    .filter((p) => locMap.has(p.localidadId))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));

  const promIds = plazaProms.map((p) => p.id);
  const loans: Loan[] = [];
  for (let i = 0; i < promIds.length; i += 30) {
    const chunk = promIds.slice(i, i + 30);
    if (chunk.length === 0) continue;
    const snap = await getDocs(query(collection(db, 'loans'), where('promotoraId', 'in', chunk)));
    snap.docs.forEach((d) => loans.push(normalizeLoan(d.id, d.data())));
  }

  const [curSetSnap, prevSetSnap] = await Promise.all([
    getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', '==', weekStr))),
    getDocs(query(collection(db, 'promotoraSettlements'), where('weekDate', '==', prevWeekStr))),
  ]);
  const curSetMap = new Map<string, PromotoraSettlement>();
  curSetSnap.docs.forEach((d) => {
    const data = d.data() as PromotoraSettlement;
    curSetMap.set(data.promotoraId, data);
  });
  const prevSetMap = new Map<string, PromotoraSettlement>();
  prevSetSnap.docs.forEach((d) => {
    const data = d.data() as PromotoraSettlement;
    prevSetMap.set(data.promotoraId, data);
  });

  const closure = closures.find((c) => toWeekStr(c.weekDate || c.id) === weekStr);
  const isClosed = isPlazaClosedInClosure(closure, plazaObj.id);
  const planMap = indexLoanPlans(loanPlans);
  const nowRef = getMexicoNow();

  const rows = plazaProms.map((prom) => {
    const pLoans = loans.filter((l) => l.promotoraId === prom.id);
    const metrics = computePromotoraWeekMetrics({
      promotoraId: prom.id,
      promotoraName: prom.name,
      targetWeekStr: weekStr,
      loans: [],
      promotoraLoans: pLoans,
      loanPlans,
      loanPlansMap: planMap,
      nowRef,
      config,
      prevSettlement: prevSetMap.get(prom.id) || null,
      savedSettlement: curSetMap.get(prom.id) || null,
    });
    return {
      grupo_id: prom.id,
      grupo_nombre: prom.name,
      localidad: locMap.get(prom.localidadId)?.name || '',
      cerrada: Boolean(curSetMap.get(prom.id)?.isClosed),
      debe: roundMoney(metrics.debeEntregar),
      falla: roundMoney(metrics.falla),
      efectivo: roundMoney(metrics.efectivo),
      recuperado: roundMoney(metrics.recuperado),
      cobrado: roundMoney(metrics.total),
      diferencia: roundMoney(metrics.diferencia),
      venta: roundMoney(metrics.venta),
      adelantos_entrantes: roundMoney(metrics.adelEnt),
      adelantos_salientes: roundMoney(metrics.adelSal),
      semana_extra: roundMoney(metrics.semExt || 0),
    };
  });

  const totalDebe = roundMoney(rows.reduce((s, r) => s + r.debe, 0));
  const totalFalla = roundMoney(rows.reduce((s, r) => s + r.falla, 0));
  const totalCobrado = roundMoney(rows.reduce((s, r) => s + r.cobrado, 0));
  const paged = paginate(rows, page, limit);

  return formatMcpSuccess({
    ok: true,
    plaza: { id: plazaObj.id, nombre: plazaObj.name },
    semana: `${weekStr}T00:00:00.000Z`,
    semana_ymd: weekStr,
    estado_cierre: isClosed ? 'CERRADA' : 'ABIERTA',
    totales: {
      debe: totalDebe,
      falla: totalFalla,
      cobrado: totalCobrado,
      efectivo: roundMoney(rows.reduce((s, r) => s + r.efectivo, 0)),
      recuperado: roundMoney(rows.reduce((s, r) => s + r.recuperado, 0)),
      venta: roundMoney(rows.reduce((s, r) => s + r.venta, 0)),
      adelantos_entrantes: roundMoney(rows.reduce((s, r) => s + r.adelantos_entrantes, 0)),
      adelantos_salientes: roundMoney(rows.reduce((s, r) => s + r.adelantos_salientes, 0)),
      semana_extra: roundMoney(rows.reduce((s, r) => s + r.semana_extra, 0)),
      porcentaje_falla: totalDebe > 0 ? roundMoney((totalFalla / totalDebe) * 100) : 0,
    },
    grupos: paged.items,
    pagination: paged.pagination,
  });
}

export async function handleCapturarPrestamo(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(capturarPrestamoSchema, rawArgs);
  return runWriteTool('capturar_prestamo', args, args.idempotency_key, context, async () => {
    if (!Number.isFinite(args.monto) || args.monto <= 0 || args.monto % 500 !== 0) {
      throw new McpToolError('INVALID_AMOUNT', `El monto (${args.monto}) debe ser un número positivo múltiplo de 500.`);
    }

    const weekStr = normalizeWeekInput(args.semana);
    const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
    const planObj = resolvePlan(loanPlans, args.plan);
    const plazaObj = resolvePlaza(plazas, args.plaza);
    const groupObj = resolveGroup(promotoras, localidades, args.grupo, plazaObj.id);
    const locObj = localidades.find((l) => l.id === groupObj.localidadId);

    const activeWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, getMexicoNow(), getClosureStartWeek(config));
    if (weekStr > activeWeekStr) {
      throw new McpToolError(
        'WEEK_NOT_ENABLED',
        `La semana ${weekStr} aún no está habilitada para la plaza ${plazaObj.name}. Semana activa: ${activeWeekStr}.`,
        { semana_activa: `${activeWeekStr}T00:00:00.000Z` }
      );
    }

    const [clientsSnap, loansSnap] = await Promise.all([
      getDocs(collection(db, 'clients')),
      getDocs(collection(db, 'loans')),
    ]);
    const allClients: Client[] = clientsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Client, 'id'>) }));
    const allLoans = loansSnap.docs.map((d) => normalizeLoan(d.id, d.data()));

    const clientNameNorm = normalizePersonName(args.cliente.nombre);
    const avalNameNorm = normalizePersonName(args.aval.nombre);
    const existingClient = allClients.find((c) => normalizePersonName(c.name) === clientNameNorm);
    const endorsementStr = formatEndorsementString(args.aval);

    const maxGuarantorClients = Number(config?.maxGuarantorClients) || 0;
    const backedClientIds = new Set<string>();
    const backedDetails: Array<{ cliente: string; prestamo_id: string; estado: string }> = [];
    for (const l of allLoans) {
      if (existingClient && l.clientId === existingClient.id) continue;
      if (l.status !== 'Active' && l.status !== 'Overdue') continue;
      const c = allClients.find((cl) => cl.id === l.clientId);
      if (!c?.endorsement) continue;
      if (normalizePersonName(parseEndorsement(c.endorsement).name) === avalNameNorm) {
        backedClientIds.add(c.id);
        backedDetails.push({ cliente: c.name, prestamo_id: l.id, estado: STATUS_ES[l.status] });
      }
    }

    const exceedsLimit = maxGuarantorClients > 0 && backedClientIds.size >= maxGuarantorClients;
    if (exceedsLimit && !args.autorizar_limite_aval) {
      throw new McpToolError(
        'GUARANTOR_LIMIT_EXCEEDED',
        `El aval "${args.aval.nombre.toUpperCase()}" ya respalda a ${backedClientIds.size} cliente(s) activo(s) (límite: ${maxGuarantorClients}). Envía autorizar_limite_aval: true para autorizar.`,
        {
          limite_aval: maxGuarantorClients,
          clientes_respaldados_activos: backedClientIds.size,
          clientes_respaldados: backedDetails,
        }
      );
    }

    let clientId = '';
    const clientPayload = {
      name: args.cliente.nombre.trim().toUpperCase(),
      phone: (args.cliente.telefono || existingClient?.phone || '').trim(),
      email: (args.cliente.email || existingClient?.email || '').trim(),
      street: (args.cliente.calle || existingClient?.street || '').trim().toUpperCase(),
      neighborhood: (args.cliente.colonia || existingClient?.neighborhood || '').trim().toUpperCase(),
      postalCode: (args.cliente.codigo_postal || existingClient?.postalCode || '').trim(),
      city: (args.cliente.ciudad || existingClient?.city || '').trim().toUpperCase(),
      guarantee: (args.cliente.garantia || existingClient?.guarantee || '').trim().toUpperCase(),
      endorsement: endorsementStr,
    };

    if (existingClient) {
      clientId = existingClient.id;
      await updateDoc(doc(db, 'clients', clientId), clientPayload);
    } else {
      const ref = await addDoc(collection(db, 'clients'), {
        ...clientPayload,
        avatarUrl: `https://picsum.photos/seed/${crypto.randomBytes(6).toString('hex')}/40/40`,
      });
      clientId = ref.id;
    }

    const syncBatch = writeBatch(db);
    let syncedCount = 0;
    for (const other of allClients) {
      if (other.id === clientId || !other.endorsement) continue;
      const otherAvalNorm = normalizeText(parseEndorsement(other.endorsement).name);
      if (otherAvalNorm === avalNameNorm && other.endorsement !== endorsementStr) {
        syncBatch.update(doc(db, 'clients', other.id), { endorsement: endorsementStr });
        syncedCount++;
      }
    }
    if (syncedCount > 0) {
      await syncBatch.commit();
    }

    const mexicoNow = getMexicoNow();
    const startSatIso = `${weekStr}T00:00:00.000Z`;
    const loanDocRef = await addDoc(collection(db, 'loans'), {
      clientId,
      promotoraId: groupObj.id,
      loanPlanId: planObj.id,
      amount: args.monto,
      startDate: startSatIso,
      status: 'Active',
      payments: [],
      createdAt: mexicoNow.toISOString(),
    });

    if (exceedsLimit && args.autorizar_limite_aval) {
      const authName = (args.autorizado_por || 'MCP').trim().toUpperCase();
      await addDoc(collection(db, 'walletTransactions'), {
        type: 'debit',
        amount: args.monto,
        date: new Date(),
        description: `AUTORIZACIÓN DE LÍMITE DE AVAL [MCP: ${authName}] — Crédito de $${args.monto.toLocaleString('es-MX')} (${planObj.name}) para ${clientPayload.name} con aval ${args.aval.nombre.trim().toUpperCase()} (Límite superado).`,
        loanId: loanDocRef.id,
        clientId,
        userId: 'mcp',
      });
    }

    return {
      ok: true,
      id: loanDocRef.id,
      estado: 'ACTIVO',
      cliente_id: clientId,
      cliente_actualizado: Boolean(existingClient),
      aval_nombre: args.aval.nombre.trim().toUpperCase(),
      aval_fichas_sincronizadas: syncedCount,
      monto: args.monto,
      cuota_semanal: calculateWeeklyQuota(args.monto, planObj.weeklyPaymentRate, config),
      plan: { id: planObj.id, nombre: planObj.name, plazo_semanas: planObj.termInWeeks },
      plaza: { id: plazaObj.id, nombre: plazaObj.name },
      localidad: locObj ? { id: locObj.id, nombre: locObj.name } : null,
      grupo: { id: groupObj.id, nombre: groupObj.name },
      semana: startSatIso,
      limite_aval_superado: exceedsLimit,
      autorizacion_aval: exceedsLimit ? (args.autorizado_por || 'MCP').trim().toUpperCase() : null,
      created_at: mexicoNow.toISOString(),
    };
  });
}

export async function handleRegistrarFallo(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(registrarFalloSchema, rawArgs);
  return runWriteTool('registrar_fallo', args, args.idempotency_key, context, async () => {
    const weekStr = normalizeWeekInput(args.semana);
    const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
    const plazaFilter = args.plaza ? resolvePlaza(plazas, args.plaza) : undefined;
    const groupObj = resolveGroup(promotoras, localidades, args.grupo, plazaFilter?.id);
    const locObj = localidades.find((l) => l.id === groupObj.localidadId);
    const plazaObj = locObj ? plazas.find((p) => p.id === locObj.plazaId) : undefined;

    if (plazaObj) {
      const activeWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, getMexicoNow(), getClosureStartWeek(config));
      if (weekStr > activeWeekStr) {
        throw new McpToolError(
          'WEEK_NOT_ENABLED',
          `La semana ${weekStr} no está habilitada para la plaza ${plazaObj.name}. Semana activa: ${activeWeekStr}.`
        );
      }
    }

    const [loansSnap, clientsSnap] = await Promise.all([
      getDocs(query(collection(db, 'loans'), where('promotoraId', '==', groupObj.id))),
      getDocs(collection(db, 'clients')),
    ]);
    const clientMap = new Map(clientsSnap.docs.map((d) => [d.id, { id: d.id, ...(d.data() as Omit<Client, 'id'>) }]));
    const targetNorm = normalizeText(args.cliente);
    const groupLoans = loansSnap.docs.map((d) => normalizeLoan(d.id, d.data()));

    const matchedLoan =
      groupLoans.find((l) => l.id === args.cliente) ||
      groupLoans.find((l) => l.clientId === args.cliente && (l.status === 'Active' || l.status === 'Overdue')) ||
      groupLoans.find((l) => {
        const c = clientMap.get(l.clientId);
        return c && normalizeText(c.name).includes(targetNorm) && (l.status === 'Active' || l.status === 'Overdue');
      });

    if (!matchedLoan) {
      throw new McpToolError('LOAN_NOT_FOUND', `No se encontró un préstamo activo para "${args.cliente}" en el grupo ${groupObj.name}.`);
    }

    const plan = indexLoanPlans(loanPlans).get(matchedLoan.loanPlanId);
    if (!plan) throw new McpToolError('PLAN_NOT_FOUND', 'El plan del préstamo no existe.');

    const weeklyQuota = calculateWeeklyQuota(matchedLoan.amount, plan.weeklyPaymentRate, config);
    const montoRecibido = args.monto_recibido ?? 0;
    if (montoRecibido >= weeklyQuota) {
      throw new McpToolError(
        'INVALID_AMOUNT',
        `El monto recibido (${montoRecibido}) debe ser estrictamente menor a la cuota semanal (${weeklyQuota}) para registrarse como fallo.`
      );
    }

    const targetSat = getWeekSaturdayDate(weekStr);
    const weekNumber = getCurrentLoanWeekNumber(matchedLoan.startDate, targetSat);
    const hasPenalty = doesLoanHavePenalty(matchedLoan, plan.termInWeeks, weeklyQuota, getExtraWeekThreshold(config), targetSat);
    const maxWeek = plan.termInWeeks + (hasPenalty ? 1 : 0);

    if (weekNumber < 1 || weekNumber > maxWeek) {
      throw new McpToolError(
        'WEEK_OUT_OF_RANGE',
        `La semana ${weekStr} corresponde a la semana #${weekNumber} del préstamo, fuera del rango válido (1..${maxWeek}).`
      );
    }

    const res = await registerPaymentAction(matchedLoan.id, targetSat, montoRecibido, weekNumber, 'mcp');
    if (!res.success) throw new McpToolError('PAYMENT_FAILED', res.message);

    const client = clientMap.get(matchedLoan.clientId);
    return {
      ok: true,
      loan_id: matchedLoan.id,
      cliente: client ? { id: client.id, nombre: client.name } : null,
      grupo: { id: groupObj.id, nombre: groupObj.name },
      semana: `${weekStr}T00:00:00.000Z`,
      semana_numero: weekNumber,
      cuota_semanal: weeklyQuota,
      monto_recibido: roundMoney(montoRecibido),
      monto_fallo: roundMoney(weeklyQuota - montoRecibido),
      detalle: args.detalle || '',
      registrado_en: new Date().toISOString(),
    };
  });
}

export async function handleRegistrarRecuperado(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(registrarRecuperadoSchema, rawArgs);
  return runWriteTool('registrar_recuperado', args, args.idempotency_key, context, async () => {
    const weekStr = normalizeWeekInput(args.semana);
    const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
    const plazaFilter = args.plaza ? resolvePlaza(plazas, args.plaza) : undefined;
    const groupObj = resolveGroup(promotoras, localidades, args.grupo, plazaFilter?.id);
    const locObj = localidades.find((l) => l.id === groupObj.localidadId);
    const plazaObj = locObj ? plazas.find((p) => p.id === locObj.plazaId) : undefined;

    if (plazaObj) {
      const activeWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, getMexicoNow(), getClosureStartWeek(config));
      if (weekStr > activeWeekStr) {
        throw new McpToolError(
          'WEEK_NOT_ENABLED',
          `La semana ${weekStr} no está habilitada para la plaza ${plazaObj.name}. Semana activa: ${activeWeekStr}.`
        );
      }
    }

    const [loansSnap, clientsSnap] = await Promise.all([
      getDocs(query(collection(db, 'loans'), where('promotoraId', '==', groupObj.id))),
      getDocs(collection(db, 'clients')),
    ]);
    const clientMap = new Map(clientsSnap.docs.map((d) => [d.id, { id: d.id, ...(d.data() as Omit<Client, 'id'>) }]));
    const targetNorm = normalizeText(args.cliente);
    const groupLoans = loansSnap.docs.map((d) => normalizeLoan(d.id, d.data()));

    const matchedLoan =
      groupLoans.find((l) => l.id === args.cliente) ||
      groupLoans.find((l) => l.clientId === args.cliente) ||
      groupLoans.find((l) => {
        const c = clientMap.get(l.clientId);
        return c && normalizeText(c.name).includes(targetNorm);
      });

    if (!matchedLoan) {
      throw new McpToolError('LOAN_NOT_FOUND', `No se encontró el préstamo para "${args.cliente}" en el grupo ${groupObj.name}.`);
    }

    const plan = indexLoanPlans(loanPlans).get(matchedLoan.loanPlanId);
    if (!plan) throw new McpToolError('PLAN_NOT_FOUND', 'El plan del préstamo no existe.');
    const weeklyQuota = calculateWeeklyQuota(matchedLoan.amount, plan.weeklyPaymentRate, config);

    let targetWeekNumber = args.semana_numero;
    if (!targetWeekNumber) {
      const missed = matchedLoan.payments
        .filter((p) => !p.isReverted && p.paymentType !== 'assumed' && p.amount < weeklyQuota)
        .sort((a, b) => a.weekNumber - b.weekNumber);
      if (missed.length === 0) {
        throw new McpToolError('NO_MISSED_WEEK', 'No se encontró una semana con fallo previo; especifica semana_numero.');
      }
      targetWeekNumber = missed[0].weekNumber;
    }

    const existingPay = matchedLoan.payments.find((p) => Number(p.weekNumber) === targetWeekNumber && !p.isReverted);
    const newTotalForWeek = roundMoney((existingPay?.amount || 0) + args.monto);

    const res = await manualAdjustPaymentAction(
      matchedLoan.id,
      targetWeekNumber,
      'recuperado',
      newTotalForWeek,
      'mcp',
      weekStr
    );
    if (!res.success) throw new McpToolError('RECOVERY_FAILED', res.message);

    const client = clientMap.get(matchedLoan.clientId);
    return {
      ok: true,
      loan_id: matchedLoan.id,
      cliente: client ? { id: client.id, nombre: client.name } : null,
      grupo: { id: groupObj.id, nombre: groupObj.name },
      semana_ingreso: `${weekStr}T00:00:00.000Z`,
      semana_numero_recuperada: targetWeekNumber,
      monto_recuperado: roundMoney(args.monto),
      total_acumulado_semana: newTotalForWeek,
      detalle: args.detalle || '',
      registrado_en: new Date().toISOString(),
    };
  });
}

export async function handleRegistrarGasto(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(registrarGastoSchema, rawArgs);
  return runWriteTool('registrar_gasto', args, args.idempotency_key, context, async () => {
    const weekStr = normalizeWeekInput(args.semana);
    const { plazas, localidades, promotoras } = await fetchMetadata();
    const plazaFilter = args.plaza ? resolvePlaza(plazas, args.plaza) : undefined;
    const groupObj = resolveGroup(promotoras, localidades, args.grupo, plazaFilter?.id);
    const locObj = localidades.find((l) => l.id === groupObj.localidadId);
    const plazaObj = locObj ? plazas.find((p) => p.id === locObj.plazaId) : plazaFilter;

    if (!plazaObj) {
      throw new McpToolError('PLAZA_NOT_FOUND', `No se pudo resolver la plaza del grupo "${groupObj.name}".`);
    }

    const noteParts = [`Grupo: ${groupObj.name}`];
    if (args.detalle?.trim()) noteParts.push(args.detalle.trim());
    if (args.observaciones?.trim()) noteParts.push(args.observaciones.trim());

    const gasto: PrecapturaGasto = {
      id: `mcp_${crypto.randomBytes(6).toString('hex')}`,
      concepto: args.concepto.trim().toUpperCase(),
      importe: roundMoney(args.importe),
      observaciones: noteParts.join(' | '),
    };

    const res = await addGastoAction(plazaObj.id, weekStr, gasto, plazaObj.name, 'MCP');
    if (!res.success) throw new McpToolError('EXPENSE_FAILED', res.message);

    return {
      ok: true,
      id: gasto.id,
      plaza: { id: plazaObj.id, nombre: plazaObj.name },
      grupo: { id: groupObj.id, nombre: groupObj.name },
      semana: `${weekStr}T00:00:00.000Z`,
      concepto: gasto.concepto,
      importe: gasto.importe,
      observaciones: gasto.observaciones,
      registrado_en: new Date().toISOString(),
    };
  });
}

export async function handleAcumularPagos(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(acumularPagosSchema, rawArgs);

  const parseStrictWeekInput = (weekInput: string): string => {
    const trimmed = String(weekInput || '').trim();
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
    if (!match) {
      throw new McpToolError('SEMANA_INVALIDA', `Fecha de semana inválida "${trimmed}". Usa formato ISO YYYY-MM-DD.`);
    }
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (
      isNaN(check.getTime()) ||
      check.getUTCFullYear() !== y ||
      check.getUTCMonth() !== m - 1 ||
      check.getUTCDate() !== d
    ) {
      throw new McpToolError('SEMANA_INVALIDA', `La fecha "${trimmed}" no es una fecha de calendario válida.`);
    }
    return toWeekStr(trimmed);
  };

  const inspectAccumulationState = async () => {
    const weekStr = parseStrictWeekInput(args.semana);
    const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
    const plazaObj = resolvePlazaExact(plazas, args.plaza);
    const closureStartWeek = getClosureStartWeek(config);
    const nowMx = getMexicoNow();
    const calendarSatStr = toWeekStr(getSaturdayOfWeek(nowMx));
    const maxClosableWeek = addWeeksToWeekStr(calendarSatStr, 1);

    if (weekStr > maxClosableWeek) {
      throw new McpToolError(
        'SEMANA_INVALIDA',
        `No se pueden acumular pagos para la semana futura ${weekStr} (${formatWeekLabelDMY(weekStr)}) en la plaza "${plazaObj.name}". Máximo permitido: ${maxClosableWeek} (${formatWeekLabelDMY(maxClosableWeek)}).`,
        { plaza: plazaObj.name, semana_solicitada: weekStr, maximo_permitido: maxClosableWeek }
      );
    }

    const plazaActiveWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, nowMx, closureStartWeek);
    if (weekStr > plazaActiveWeekStr) {
      throw new McpToolError(
        'SEMANA_INVALIDA',
        `La semana ${weekStr} (${formatWeekLabelDMY(weekStr)}) es futura respecto a la semana activa de la plaza "${plazaObj.name}" (${plazaActiveWeekStr}, ${formatWeekLabelDMY(plazaActiveWeekStr)}). Primero debes cerrar la semana activa.`,
        { plaza: plazaObj.name, semana_solicitada: weekStr, semana_activa_actual: plazaActiveWeekStr }
      );
    }

    const plazaProms = getPlazaPromotorasScoped(plazaObj.id, localidades, promotoras);
    const promById = new Map(plazaProms.map((p) => [p.id, p]));
    const promIds = plazaProms.map((p) => p.id);
    const loans = await fetchLoansForPromotoras(promIds);
    const loanPlansMap = indexLoanPlans(loanPlans);
    const penaltyThreshold = getExtraWeekThreshold(config);
    const cutoffSat = getWeekSaturdayDate(weekStr);
    const activePlazaSat = getWeekSaturdayDate(plazaActiveWeekStr);

    let pendingLoansCount = 0;
    let pendingPaymentsCount = 0;
    let missingAssumedTotal = 0;
    let unflaggedExistingTotal = 0;
    let pendingAssumedAmount = 0;
    let hasLaterPendingAtActiveWeek = false;
    const omittedLoans: Loan[] = [];

    for (const loan of loans) {
      const plan = loanPlansMap.get(loan.loanPlanId);
      if (!plan) {
        if (
          loan.status !== 'Paid Off' &&
          loan.status !== 'Pagado desde CV' &&
          loan.status !== 'Condonado' &&
          getSaturdayOfWeek(loan.startDate).getTime() <= cutoffSat.getTime()
        ) {
          omittedLoans.push(loan);
        }
        continue;
      }

      const pending = inspectLoanPendingAccumulation(loan, plan, cutoffSat, penaltyThreshold, activePlazaSat);
      if (pending) {
        pendingLoansCount++;
        pendingPaymentsCount += pending.totalPendingCount;
        missingAssumedTotal += pending.missingAssumedCount;
        unflaggedExistingTotal += pending.unflaggedExistingCount;
        pendingAssumedAmount += pending.assumedAmount;
      }

      if (weekStr < plazaActiveWeekStr && !hasLaterPendingAtActiveWeek) {
        const pendingAtActive = inspectLoanPendingAccumulation(
          loan,
          plan,
          activePlazaSat,
          penaltyThreshold,
          activePlazaSat
        );
        if (pendingAtActive) {
          const targetAtCutoff = pending?.currentWeekToFill ?? 0;
          if (pendingAtActive.currentWeekToFill > targetAtCutoff) {
            hasLaterPendingAtActiveWeek = true;
          }
        }
      }
    }

    const omitidos: Array<{ loan_id: string; cliente: string; grupo: string; motivo: string }> = [];
    if (omittedLoans.length > 0) {
      const omittedClientIds = Array.from(new Set(omittedLoans.map((l) => l.clientId).filter(Boolean)));
      const clientNamesById = new Map<string, string>();
      for (let i = 0; i < omittedClientIds.length; i += 30) {
        const chunk = omittedClientIds.slice(i, i + 30);
        if (chunk.length === 0) continue;
        const cSnap = await getDocs(query(collection(db, 'clients'), where(documentId(), 'in', chunk)));
        cSnap.docs.forEach((d) => {
          const data = d.data() as Client;
          clientNamesById.set(d.id, data?.name || 'N/A');
        });
      }
      for (const l of omittedLoans) {
        omitidos.push({
          loan_id: l.id,
          cliente: clientNamesById.get(l.clientId) || l.clientId || 'N/A',
          grupo: promById.get(l.promotoraId || '')?.name || l.promotoraId || 'N/A',
          motivo: `Plan de préstamo no encontrado (${l.loanPlanId || 'sin plan'}). Se omite igual que en la interfaz.`,
        });
      }
    }

    const listaParaCerrarDespues = weekStr === plazaActiveWeekStr ? true : !hasLaterPendingAtActiveWeek;

    return {
      weekStr,
      plazaObj,
      plazaActiveWeekStr,
      config,
      promIds,
      loanPlansMap,
      cutoffSat,
      activePlazaSat,
      pendingLoansCount,
      pendingPaymentsCount,
      missingAssumedTotal,
      unflaggedExistingTotal,
      pendingAssumedAmount: roundMoney(pendingAssumedAmount),
      listaParaCerrarDespues,
      omitidos,
    };
  };

  if (!args.confirmar) {
    return runRateLimitedAuditOnly('acumular_pagos', args, args.idempotency_key, context, async () => {
      const state = await inspectAccumulationState();
      const yaAcumulado = state.pendingLoansCount === 0;
      const mensaje = yaAcumulado
        ? `Todos los pagos de "${state.plazaObj.name}" hasta el ${formatWeekLabelDMY(state.weekStr)} ya estaban acumulados.`
        : `Resumen previo listo. Se acumularán ${state.pendingLoansCount} préstamo(s) (${state.missingAssumedTotal} abono(s) asumido(s) nuevo(s) y ${state.unflaggedExistingTotal} abono(s) existente(s) por marcar) por $${state.pendingAssumedAmount.toLocaleString('es-MX')}. Envía confirmar=true para ejecutar.`;

      return {
        ok: true,
        dry_run: true,
        confirmado: false,
        plaza: state.plazaObj.name,
        plaza_id: state.plazaObj.id,
        semana: state.weekStr,
        semana_activa_plaza: state.plazaActiveWeekStr,
        ya_estaba_acumulado: yaAcumulado,
        prestamos_a_acumular: state.pendingLoansCount,
        abonos_a_acumular: state.pendingPaymentsCount,
        abonos_asumidos_nuevos: state.missingAssumedTotal,
        abonos_existentes_por_marcar: state.unflaggedExistingTotal,
        monto_total_a_acumular: state.pendingAssumedAmount,
        lista_para_cerrar_despues: state.listaParaCerrarDespues,
        ...(state.omitidos.length > 0 ? { omitidos: state.omitidos } : {}),
        mensaje,
      };
    });
  }

  return runWriteTool('acumular_pagos', args, args.idempotency_key, context, async () => {
    const state = await inspectAccumulationState();
    const completedAtIso = new Date().toISOString();

    if (state.pendingLoansCount === 0) {
      const bitacoraOk = await writeSystemBitacoraMcpEntry(
        `ACUMULACIÓN DE PAGOS VÍA MCP — Plaza: ${state.plazaObj.name} (${state.plazaObj.id}) | Semana: ${state.weekStr} | Préstamos acumulados: 0 | Abonos asumidos acumulados: 0 | Abonos existentes marcados: 0 | Monto total acumulado: $0 | Pendientes restantes: 0 (ya estaba acumulado) | Fecha/Hora: ${completedAtIso} | IdempotencyKey: ${args.idempotency_key}.`
      );
      return {
        ok: true,
        plaza: state.plazaObj.name,
        plaza_id: state.plazaObj.id,
        semana: state.weekStr,
        prestamos_acumulados: 0,
        abonos_acumulados: 0,
        abonos_existentes_marcados: 0,
        monto_total_acumulado: 0,
        pagos_pendientes_restantes: 0,
        abonos_pendientes_restantes: 0,
        lista_para_cerrar: state.listaParaCerrarDespues,
        ...(state.omitidos.length > 0 ? { omitidos: state.omitidos } : {}),
        fecha_hora: completedAtIso,
        bitacora_registrada: bitacoraOk,
        mensaje: `Todos los pagos hasta el ${formatWeekLabelDMY(state.weekStr)} ya estaban acumulados.`,
      };
    }

    const MAX_CHUNKS = 25;
    let totalLoansProcessed = 0;
    let totalPaymentsAccumulated = 0;
    let totalAccumulated = 0;
    let prevRemaining = state.pendingLoansCount;
    let lastMessage = '';

    for (let iter = 0; iter < MAX_CHUNKS; iter++) {
      const chunkRes = await accumulatePlazaPaymentsUntilWeekAction({
        plazaId: state.plazaObj.id,
        weekDate: state.weekStr,
        userId: 'mcp',
        maxLoansPerCall: 160,
      });

      if (!chunkRes.success) {
        throw new McpToolError(
          'ACCUMULATION_FAILED',
          chunkRes.message || 'Error al acumular pagos de la plaza.',
          {
            plaza: state.plazaObj.name,
            semana: state.weekStr,
            progreso_parcial: {
              prestamos_acumulados: totalLoansProcessed,
              abonos_acumulados: totalPaymentsAccumulated,
              monto_total_acumulado: roundMoney(totalAccumulated),
              pendientes_reportados: chunkRes.remainingLoansCount,
            },
          }
        );
      }

      totalLoansProcessed += Number(chunkRes.loansProcessed) || 0;
      totalPaymentsAccumulated += Number(chunkRes.paymentsAccumulated) || 0;
      totalAccumulated += Number(chunkRes.totalAccumulated) || 0;
      lastMessage = chunkRes.message || lastMessage;

      if (!chunkRes.hasMore) break;

      if (chunkRes.loansProcessed === 0 && chunkRes.remainingLoansCount >= prevRemaining) {
        throw new McpToolError(
          'ACCUMULATION_FAILED',
          `La acumulación se detuvo sin avanzar (${chunkRes.remainingLoansCount} préstamo(s) pendiente(s)).`,
          {
            plaza: state.plazaObj.name,
            semana: state.weekStr,
            progreso_parcial: {
              prestamos_acumulados: totalLoansProcessed,
              abonos_acumulados: totalPaymentsAccumulated,
              monto_total_acumulado: roundMoney(totalAccumulated),
            },
          }
        );
      }
      prevRemaining = chunkRes.remainingLoansCount;
    }

    // Re-verify remaining pending payments directly against Firestore
    const loansAfter = await fetchLoansForPromotoras(state.promIds);
    const remainingAfter = summarizePlazaPendingAccumulation(
      loansAfter,
      state.loanPlansMap,
      state.cutoffSat,
      state.config,
      state.activePlazaSat
    );
    const finalCompletedAtIso = new Date().toISOString();
    const roundedTotal = roundMoney(totalAccumulated);

    const bitacoraOk = await writeSystemBitacoraMcpEntry(
      `ACUMULACIÓN DE PAGOS VÍA MCP — Plaza: ${state.plazaObj.name} (${state.plazaObj.id}) | Semana: ${state.weekStr} | Préstamos acumulados: ${totalLoansProcessed} | Abonos asumidos acumulados: ${totalPaymentsAccumulated} | Abonos existentes marcados: ${state.unflaggedExistingTotal} | Monto total acumulado: $${roundedTotal.toLocaleString('es-MX')} | Pendientes restantes: ${remainingAfter.pendingLoansCount} | Fecha/Hora: ${finalCompletedAtIso} | IdempotencyKey: ${args.idempotency_key}.`
    );

    const readyToClose =
      state.weekStr === state.plazaActiveWeekStr && remainingAfter.pendingLoansCount === 0;

    return {
      ok: true,
      plaza: state.plazaObj.name,
      plaza_id: state.plazaObj.id,
      semana: state.weekStr,
      prestamos_acumulados: totalLoansProcessed,
      abonos_acumulados: totalPaymentsAccumulated,
      abonos_existentes_marcados: state.unflaggedExistingTotal,
      monto_total_acumulado: roundedTotal,
      pagos_pendientes_restantes: remainingAfter.pendingLoansCount,
      abonos_pendientes_restantes: remainingAfter.pendingPaymentsCount,
      lista_para_cerrar: readyToClose,
      ...(state.omitidos.length > 0 ? { omitidos: state.omitidos } : {}),
      fecha_hora: finalCompletedAtIso,
      bitacora_registrada: bitacoraOk,
      mensaje:
        remainingAfter.pendingLoansCount === 0
          ? `Se acumularon ${totalLoansProcessed} préstamo(s) (${totalPaymentsAccumulated} abono(s) asumido(s) por $${roundedTotal.toLocaleString('es-MX')} y ${state.unflaggedExistingTotal} abono(s) existente(s) marcado(s)) hasta el ${formatWeekLabelDMY(state.weekStr)}. Sin pendientes restantes.`
          : `${lastMessage} Quedan ${remainingAfter.pendingLoansCount} préstamo(s) pendiente(s) por acumular.`,
    };
  });
}

export async function handleCerrarSemana(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(cerrarSemanaSchema, rawArgs);

  const executeValidationAndPreview = async () => {
    const weekStr = normalizeWeekInput(args.semana);
    const { config, plazas, localidades, promotoras, loanPlans, closures } = await fetchMetadata();
    const plazaObj = resolvePlazaExact(plazas, args.plaza);
    const closureStartWeek = getClosureStartWeek(config);
    const nowMx = getMexicoNow();
    const calendarSatStr = toWeekStr(getSaturdayOfWeek(nowMx));
    const maxClosableWeek = addWeeksToWeekStr(calendarSatStr, 1);

    const closureForWeek = closures.find((c) => toWeekStr(c.weekDate || c.id) === weekStr);
    if (isPlazaClosedInClosure(closureForWeek, plazaObj.id)) {
      throw new McpToolError(
        'SEMANA_YA_CERRADA',
        `La semana ${weekStr} (${formatWeekLabelDMY(weekStr)}) ya se encuentra cerrada para la plaza "${plazaObj.name}". No se realizó ningún cambio.`,
        { plaza: plazaObj.name, semana: weekStr, estado: 'CERRADA' }
      );
    }

    const activeWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, nowMx, closureStartWeek);
    if (weekStr !== activeWeekStr) {
      const openPrevious = getPreviousOpenWeeksForPlaza(plazaObj.id, weekStr, closures, closureStartWeek);
      let message: string;
      if (weekStr > maxClosableWeek) {
        message = `No se puede cerrar la semana futura ${weekStr} (${formatWeekLabelDMY(weekStr)}) para la plaza "${plazaObj.name}". La semana activa actual es ${activeWeekStr} (${formatWeekLabelDMY(activeWeekStr)}) y el máximo permitido es ${maxClosableWeek}.`;
      } else if (weekStr > activeWeekStr) {
        message = `La semana ${weekStr} (${formatWeekLabelDMY(weekStr)}) no es la semana activa de la plaza "${plazaObj.name}". Debes cerrar primero la semana activa ${activeWeekStr} (${formatWeekLabelDMY(activeWeekStr)}).`;
      } else {
        message = `La semana ${weekStr} (${formatWeekLabelDMY(weekStr)}) no es la semana activa actual de la plaza "${plazaObj.name}". La semana activa actual es ${activeWeekStr} (${formatWeekLabelDMY(activeWeekStr)}).`;
      }
      throw new McpToolError('SEMANA_NO_ES_LA_ACTIVA', message, {
        plaza: plazaObj.name,
        semana_solicitada: weekStr,
        semana_activa_actual: activeWeekStr,
        maximo_permitido: maxClosableWeek,
        ...(openPrevious.length > 0 ? { semanas_anteriores_abiertas: openPrevious } : {}),
      });
    }

    const summary = await computePlazaClosureTotalsAndPending({
      plazaObj,
      weekStr,
      config,
      localidades,
      promotoras,
      loanPlans,
    });
    const nextActiveWeekStr = simulateActiveWeekAfterClosureChange(
      plazaObj.id,
      weekStr,
      closures,
      closureStartWeek,
      'close'
    );

    return { weekStr, plazaObj, localidades, promotoras, closures, closureStartWeek, summary, nextActiveWeekStr };
  };

  if (!args.confirmar) {
    return runRateLimitedAuditOnly('cerrar_semana', args, args.idempotency_key, context, async () => {
      const { weekStr, plazaObj, summary, nextActiveWeekStr } = await executeValidationAndPreview();
      const pending = summary.pendingAccumulation;
      const viable = pending.pendingLoansCount === 0;
      const bloqueo = viable
        ? null
        : {
            codigo: 'PAGOS_PENDIENTES_POR_ACUMULAR',
            mensaje: `No se puede cerrar la semana ${formatWeekLabelDMY(weekStr)} para "${plazaObj.name}" porque aún tiene ${pending.pendingLoansCount} préstamo(s) (${pending.pendingPaymentsCount} abono(s)) sin acumular hasta esa fecha. Acumula primero los pagos de la plaza desde la interfaz.`,
          };

      return {
        ok: true,
        dry_run: true,
        confirmado: false,
        viable,
        bloqueo,
        plaza: plazaObj.name,
        plaza_id: plazaObj.id,
        semana_a_cerrar: weekStr,
        semana_siguiente_activa: nextActiveWeekStr,
        venta: summary.totales.venta,
        fallos: summary.totales.fallos,
        recuperados: summary.totales.recuperados,
        adelantos: summary.totales.adelantos,
        debe: summary.totales.debe,
        totales: summary.totales,
        total_grupos: summary.totalPromotoras,
        pagos_pendientes_por_acumular: {
          prestamos: pending.pendingLoansCount,
          abonos: pending.pendingPaymentsCount,
        },
        mensaje: viable
          ? `Resumen previo listo. Envía confirmar=true para cerrar la semana ${weekStr} de "${plazaObj.name}".`
          : bloqueo!.mensaje,
      };
    });
  }

  return runWriteTool('cerrar_semana', args, args.idempotency_key, context, async () => {
    const { weekStr, plazaObj, localidades, promotoras, closures, closureStartWeek, summary } =
      await executeValidationAndPreview();
    const pending = summary.pendingAccumulation;
    if (pending.pendingLoansCount > 0) {
      throw new McpToolError(
        'PAGOS_PENDIENTES_POR_ACUMULAR',
        `No se puede cerrar la semana ${formatWeekLabelDMY(weekStr)} para la plaza "${plazaObj.name}" porque aún tiene ${pending.pendingLoansCount} préstamo(s) (${pending.pendingPaymentsCount} abono(s)) sin acumular hasta esa fecha. Acumula primero los pagos de la plaza.`,
        {
          plaza: plazaObj.name,
          semana: weekStr,
          prestamos_pendientes: pending.pendingLoansCount,
          abonos_pendientes: pending.pendingPaymentsCount,
        }
      );
    }

    const closeResult = await executePlazaClosureAction({
      plazaId: plazaObj.id,
      weekDate: weekStr,
      username: 'MCP',
    });
    if (!closeResult.success) {
      throw new McpToolError('CLOSURE_FAILED', closeResult.message || 'No se pudo cerrar la semana.');
    }

    // Read frozen settlement totals persisted by executePlazaClosureAction
    const plazaPromIds = new Set(getPlazaPromotorasScoped(plazaObj.id, localidades, promotoras).map((p) => p.id));
    let frozenTotals = summary.totales;
    try {
      const frozenSnap = await getDocs(
        query(collection(db, 'promotoraSettlements'), where('weekDate', '==', weekStr))
      );
      let venta = 0;
      let fallos = 0;
      let recuperados = 0;
      let adelantos = 0;
      let debe = 0;
      let matched = 0;
      frozenSnap.docs.forEach((d) => {
        const s = d.data() as PromotoraSettlement;
        if (!plazaPromIds.has(s.promotoraId)) return;
        matched++;
        venta += Number(s.venta) || 0;
        fallos += Number(s.falla) || 0;
        recuperados += Number(s.recuperado) || 0;
        adelantos += Number(s.adelEnt) || 0;
        debe += Number(s.debeEntregar) || 0;
      });
      if (matched > 0) {
        frozenTotals = {
          venta: roundMoney(venta),
          fallos: roundMoney(fallos),
          recuperados: roundMoney(recuperados),
          adelantos: roundMoney(adelantos),
          debe: roundMoney(debe),
        };
      }
    } catch (readErr) {
      console.error('Failed to re-read frozen settlement totals after MCP closure:', readErr);
    }

    const closedAtIso = new Date().toISOString();
    const newActiveWeekStr = simulateActiveWeekAfterClosureChange(
      plazaObj.id,
      weekStr,
      closures,
      closureStartWeek,
      'close'
    );
    const bitacoraOk = await writeSystemBitacoraMcpEntry(
      `CIERRE SEMANAL VÍA MCP — Plaza: ${plazaObj.name} (${plazaObj.id}) | Semana cerrada: ${weekStr} | Nueva semana activa: ${newActiveWeekStr} | Venta: $${frozenTotals.venta.toLocaleString('es-MX')} | Fallos: $${frozenTotals.fallos.toLocaleString('es-MX')} | Recuperados: $${frozenTotals.recuperados.toLocaleString('es-MX')} | Adelantos: $${frozenTotals.adelantos.toLocaleString('es-MX')} | Debe: $${frozenTotals.debe.toLocaleString('es-MX')} | Fecha/Hora: ${closedAtIso} | IdempotencyKey: ${args.idempotency_key}.`
    );

    return {
      ok: true,
      plaza: plazaObj.name,
      plaza_id: plazaObj.id,
      semana_cerrada: weekStr,
      estado: 'CERRADA',
      semana_activa_nueva: newActiveWeekStr,
      fecha_hora_cierre: closedAtIso,
      venta: frozenTotals.venta,
      fallos: frozenTotals.fallos,
      recuperados: frozenTotals.recuperados,
      adelantos: frozenTotals.adelantos,
      debe: frozenTotals.debe,
      totales: frozenTotals,
      bitacora_registrada: bitacoraOk,
      mensaje: closeResult.message,
    };
  });
}

export async function handleReabrirSemana(rawArgs: unknown, context: { clientIp: string; rateLimitKey: string }) {
  const args = parseOrThrow(reabrirSemanaSchema, rawArgs);

  const inspectReopenState = async () => {
    const weekStr = normalizeWeekInput(args.semana);
    const { config, plazas, localidades, promotoras, closures } = await fetchMetadata();
    const plazaObj = resolvePlazaExact(plazas, args.plaza);
    const closureStartWeek = getClosureStartWeek(config);
    const nowMx = getMexicoNow();

    const closureForWeek = closures.find((c) => toWeekStr(c.weekDate || c.id) === weekStr);
    if (!isPlazaClosedInClosure(closureForWeek, plazaObj.id)) {
      throw new McpToolError(
        'SEMANA_NO_CERRADA',
        `La semana ${weekStr} (${formatWeekLabelDMY(weekStr)}) no está cerrada para la plaza "${plazaObj.name}". No hay nada que reabrir.`,
        { plaza: plazaObj.name, semana: weekStr, estado: 'ABIERTA' }
      );
    }

    const activeWeekStr = getActiveOperationalWeekForPlaza(plazaObj.id, closures, nowMx, closureStartWeek);
    const laterClosed = getLaterClosedWeeksForPlaza(plazaObj.id, weekStr, closures);
    const latestClosed = laterClosed.length > 0 ? laterClosed[laterClosed.length - 1] : weekStr;

    if (laterClosed.length > 0) {
      return {
        weekStr,
        plazaObj,
        closures,
        closureStartWeek,
        activeWeekStr,
        viable: false,
        bloqueo: {
          codigo: 'SEMANA_NO_ES_LA_MAS_RECIENTE',
          mensaje: `Solo se puede reabrir la semana cerrada más reciente de la plaza "${plazaObj.name}". Existen semanas posteriores cerradas (${laterClosed.map(formatWeekLabelDMY).join(', ')}). Reabre primero desde la semana ${latestClosed} (${formatWeekLabelDMY(latestClosed)}).`,
        },
        movimientos: null,
        laterClosed,
        latestClosed,
      };
    }

    const checkWeekStr = activeWeekStr > weekStr ? activeWeekStr : addWeeksToWeekStr(weekStr, 1);
    const movements = await inspectActiveWeekMovementsForPlaza({
      plazaObj,
      activeWeekStr: checkWeekStr,
      localidades,
      promotoras,
    });

    if (movements.totalMovimientos > 0) {
      return {
        weekStr,
        plazaObj,
        closures,
        closureStartWeek,
        activeWeekStr: checkWeekStr,
        viable: false,
        bloqueo: {
          codigo: 'SEMANA_ACTIVA_CON_MOVIMIENTOS',
          mensaje: `No se puede reabrir la semana ${weekStr} (${formatWeekLabelDMY(weekStr)}) porque la semana activa actual ${checkWeekStr} (${formatWeekLabelDMY(checkWeekStr)}) tiene ${movements.prestamosCount} préstamo(s) capturado(s), ${movements.pagosCount} pago(s)/movimiento(s) y ${movements.gastosCount} gasto(s) registrado(s). Primero hay que mover o borrar esos movimientos desde la interfaz web; el servidor MCP nunca borra movimientos automáticamente.`,
        },
        movimientos: movements.detalle,
        laterClosed: [],
        latestClosed: weekStr,
      };
    }

    return {
      weekStr,
      plazaObj,
      closures,
      closureStartWeek,
      activeWeekStr: checkWeekStr,
      viable: true,
      bloqueo: null,
      movimientos: movements.detalle,
      laterClosed: [],
      latestClosed: weekStr,
    };
  };

  if (!args.confirmar) {
    return runRateLimitedAuditOnly('reabrir_semana', args, args.idempotency_key, context, async () => {
      const state = await inspectReopenState();
      return {
        ok: true,
        dry_run: true,
        confirmado: false,
        plaza: state.plazaObj.name,
        plaza_id: state.plazaObj.id,
        semana_a_reabrir: state.weekStr,
        semana_activa_actual: state.activeWeekStr,
        viable: state.viable,
        bloqueo: state.bloqueo,
        ...(state.movimientos ? { detalle_movimientos: state.movimientos } : {}),
        ...(state.laterClosed.length > 0 ? { semanas_posteriores_cerradas: state.laterClosed } : {}),
        mensaje: state.viable
          ? `La reapertura es viable. Envía confirmar=true para reabrir la semana ${state.weekStr} de "${state.plazaObj.name}".`
          : state.bloqueo!.mensaje,
      };
    });
  }

  return runWriteTool('reabrir_semana', args, args.idempotency_key, context, async () => {
    const state = await inspectReopenState();
    if (!state.viable && state.bloqueo) {
      throw new McpToolError(state.bloqueo.codigo, state.bloqueo.mensaje, {
        plaza: state.plazaObj.name,
        semana_a_reabrir: state.weekStr,
        semana_activa_actual: state.activeWeekStr,
        ...(state.movimientos ? { detalle_movimientos: state.movimientos } : {}),
        ...(state.laterClosed.length > 0 ? { semanas_posteriores_cerradas: state.laterClosed } : {}),
      });
    }

    const reopenResult = await reopenPlazaClosureAction({
      plazaId: state.plazaObj.id,
      weekDate: state.weekStr,
      username: 'MCP',
    });
    if (!reopenResult.success) {
      throw new McpToolError('REOPEN_FAILED', reopenResult.message || 'No se pudo reabrir la semana.');
    }

    const reopenedAtIso = new Date().toISOString();
    const newActiveWeekStr = simulateActiveWeekAfterClosureChange(
      state.plazaObj.id,
      state.weekStr,
      state.closures,
      state.closureStartWeek,
      'reopen'
    );
    const bitacoraOk = await writeSystemBitacoraMcpEntry(
      `REAPERTURA SEMANAL VÍA MCP — Plaza: ${state.plazaObj.name} (${state.plazaObj.id}) | Semana reabierta: ${state.weekStr} | Semana activa: ${newActiveWeekStr} | Semana activa previa: ${state.activeWeekStr} | Fecha/Hora: ${reopenedAtIso} | IdempotencyKey: ${args.idempotency_key}.`
    );

    return {
      ok: true,
      plaza: state.plazaObj.name,
      plaza_id: state.plazaObj.id,
      semana_reabierta: state.weekStr,
      estado: 'ABIERTA',
      semana_activa: newActiveWeekStr,
      fecha_hora_reapertura: reopenedAtIso,
      bitacora_registrada: bitacoraOk,
      mensaje: reopenResult.message,
    };
  });
}

export function createMcpServer(context: { clientIp: string; rateLimitKey: string }): Server {
  const server = new Server(
    { name: 'credicontrol-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: MCP_TOOLS_CATALOG as unknown as Array<Record<string, unknown>> };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = request.params.arguments || {};

    try {
      switch (toolName) {
        case 'buscar_cliente':
          return await handleBuscarCliente(args);
        case 'listar_plazas_grupos':
          return await handleListarPlazasGrupos(args);
        case 'hoja_venta':
          return await handleHojaVenta(args);
        case 'hoja_venta_pdf':
          return await handleHojaVentaPdf(args);
        case 'debe_semana':
          return await handleDebeSemana(args);
        case 'capturar_prestamo':
          return await handleCapturarPrestamo(args, context);
        case 'registrar_fallo':
          return await handleRegistrarFallo(args, context);
        case 'registrar_recuperado':
          return await handleRegistrarRecuperado(args, context);
        case 'registrar_gasto':
          return await handleRegistrarGasto(args, context);
        case 'acumular_pagos':
          return await handleAcumularPagos(args, context);
        case 'cerrar_semana':
          return await handleCerrarSemana(args, context);
        case 'reabrir_semana':
          return await handleReabrirSemana(args, context);
        default:
          throw new McpToolError('TOOL_NOT_FOUND', `Herramienta desconocida: "${toolName}".`);
      }
    } catch (err) {
      return formatMcpError(err);
    }
  });

  return server;
}
