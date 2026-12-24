import crypto from 'node:crypto';
import { addDoc, collection, doc, getDoc, setDoc, Timestamp } from 'firebase/firestore';
import { db } from '@/lib/firebase';

export class McpToolError extends Error {
  code: string;
  details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
    this.details = details;
  }
}

export function normalizeText(value?: string | null): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase();
}

export function toIsoString(input: any): string | null {
  if (!input) return null;
  if (input instanceof Timestamp) return input.toDate().toISOString();
  if (typeof input?.toDate === 'function') return input.toDate().toISOString();
  if (input instanceof Date) return isNaN(input.getTime()) ? null : input.toISOString();
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00.000Z`;
    const d = new Date(trimmed);
    return isNaN(d.getTime()) ? trimmed : d.toISOString();
  }
  const d = new Date(input);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function roundMoney(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function paginate<T>(items: T[], page = 1, limit = 50) {
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(totalPages, Math.max(1, Math.floor(Number(page) || 1)));
  const start = (safePage - 1) * safeLimit;
  const slice = items.slice(start, start + safeLimit);
  return {
    items: slice,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
      hasMore: safePage < totalPages,
      nextPage: safePage < totalPages ? safePage + 1 : null,
    },
  };
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

const MCP_SECRET_CACHE_TTL_MS = 20_000;

export interface McpSecretDoc {
  keyHash: string;
  keyPrefix: string;
  enabled: boolean;
  createdAt: string;
  rotatedAt: string;
  createdBy: string;
  updatedAt?: string;
  updatedBy?: string;
}

let cachedMcpSecret: { data: McpSecretDoc | null; expiresAt: number } | null = null;

export function generateMcpApiKey(): string {
  return `cc_${crypto.randomBytes(24).toString('hex')}`;
}

export function hashMcpApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(Buffer.from(rawKey, 'utf8')).digest('hex');
}

export function getMcpKeyPrefix(rawKey: string): string {
  return rawKey.slice(0, 11);
}

export function invalidateMcpSecretCache(): void {
  cachedMcpSecret = null;
}

export async function getMcpSecretDoc(bypassCache = false): Promise<McpSecretDoc | null> {
  const now = Date.now();
  if (!bypassCache && cachedMcpSecret && cachedMcpSecret.expiresAt > now) {
    return cachedMcpSecret.data;
  }

  const snap = await getDoc(doc(db, 'systemSecrets', 'mcp'));
  const data = snap.exists() ? (snap.data() as McpSecretDoc) : null;
  cachedMcpSecret = { data, expiresAt: now + MCP_SECRET_CACHE_TTL_MS };
  return data;
}

export async function validateMcpBearerToken(request: Request): Promise<
  | { ok: true; keyHash: string; source: 'env' | 'firestore' }
  | { ok: false; status: number; code: string; message: string }
> {
  const authHeader = request.headers.get('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Se requiere encabezado Authorization: Bearer <CLAVE_MCP>.',
    };
  }

  const provided = match[1].trim();
  const providedDigest = crypto.createHash('sha256').update(Buffer.from(provided, 'utf8')).digest();

  const envKey = process.env.MCP_API_KEY?.trim();
  if (envKey) {
    const expectedDigest = crypto.createHash('sha256').update(Buffer.from(envKey, 'utf8')).digest();
    if (!crypto.timingSafeEqual(providedDigest, expectedDigest)) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_API_KEY',
        message: 'API key inválida.',
      };
    }
    return {
      ok: true,
      keyHash: providedDigest.toString('hex').slice(0, 12),
      source: 'env',
    };
  }

  let secretDoc: McpSecretDoc | null = null;
  try {
    secretDoc = await getMcpSecretDoc();
  } catch (err) {
    console.error('Failed to read MCP secret from Firestore:', err);
    return {
      ok: false,
      status: 503,
      code: 'MCP_AUTH_UNAVAILABLE',
      message: 'No se pudo validar la clave MCP en este momento.',
    };
  }

  if (!secretDoc?.keyHash) {
    return {
      ok: false,
      status: 401,
      code: 'MCP_API_KEY_NOT_CONFIGURED',
      message: 'Autenticación MCP no configurada. Genera una clave en Ajustes → Agente IA (MCP) o define MCP_API_KEY.',
    };
  }

  if (!secretDoc.enabled) {
    return {
      ok: false,
      status: 401,
      code: 'MCP_DISABLED',
      message: 'La integración MCP está desactivada en Ajustes.',
    };
  }

  const storedHashHex = String(secretDoc.keyHash).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(storedHashHex)) {
    return {
      ok: false,
      status: 401,
      code: 'MCP_KEY_CORRUPTED',
      message: 'La clave MCP almacenada no es válida. Genera una nueva desde Ajustes.',
    };
  }

  const storedDigest = Buffer.from(storedHashHex, 'hex');
  if (!crypto.timingSafeEqual(providedDigest, storedDigest)) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_API_KEY',
      message: 'API key inválida.',
    };
  }

  return {
    ok: true,
    keyHash: storedHashHex.slice(0, 12),
    source: 'firestore',
  };
}

type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();

export function checkMcpRateLimit(
  bucketKey: string,
  maxRequests = 60,
  windowMs = 60_000
): { ok: true; remaining: number } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }

  const existing = rateBuckets.get(bucketKey);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: maxRequests - 1 };
  }

  if (existing.count >= maxRequests) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }

  existing.count += 1;
  return { ok: true, remaining: Math.max(0, maxRequests - existing.count) };
}

function getIdempotencyDocId(tool: string, idempotencyKey: string): string {
  const digest = crypto.createHash('sha256').update(`${tool}:${idempotencyKey}`).digest('hex').slice(0, 40);
  return `${tool}_${digest}`;
}

export async function getIdempotentResult<T = Record<string, unknown>>(
  tool: string,
  idempotencyKey: string
): Promise<T | null> {
  const cleanKey = idempotencyKey.trim();
  if (!cleanKey) return null;
  const docId = getIdempotencyDocId(tool, cleanKey);
  const snap = await getDoc(doc(db, 'mcpIdempotency', docId));
  if (!snap.exists()) return null;
  const data = snap.data();
  return (data?.result as T) || null;
}

export async function saveIdempotentResult(
  tool: string,
  idempotencyKey: string,
  result: Record<string, unknown>
): Promise<void> {
  const cleanKey = idempotencyKey.trim();
  if (!cleanKey) return;
  const docId = getIdempotencyDocId(tool, cleanKey);
  await setDoc(doc(db, 'mcpIdempotency', docId), {
    tool,
    idempotencyKey: cleanKey,
    result: stripUndefined(result),
    createdAt: new Date().toISOString(),
  });
}

function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => stripUndefined(v)) as unknown as T;
  if (typeof value === 'object' && !(value instanceof Date) && !(value instanceof Timestamp)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

function sanitizeAuditParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (/password|token|secret|api_?key|authorization/i.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v !== undefined) {
      out[k] = stripUndefined(v);
    }
  }
  return out;
}

export async function writeMcpAuditLog(entry: {
  tool: string;
  params: Record<string, unknown>;
  ok: boolean;
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  idempotencyKey?: string;
  replayed?: boolean;
  clientIp?: string;
  durationMs?: number;
}): Promise<void> {
  try {
    await addDoc(
      collection(db, 'mcpAuditLogs'),
      stripUndefined({
        tool: entry.tool,
        timestamp: new Date().toISOString(),
        params: sanitizeAuditParams(entry.params),
        ok: entry.ok,
        result: entry.result,
        errorCode: entry.errorCode,
        errorMessage: entry.errorMessage,
        idempotencyKey: entry.idempotencyKey,
        replayed: Boolean(entry.replayed),
        clientIp: entry.clientIp || 'unknown',
        durationMs: entry.durationMs ?? 0,
      })
    );
  } catch (err) {
    console.error('Failed to write MCP audit log:', err);
  }
}

export function formatMcpSuccess(payload: Record<string, unknown>) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(stripUndefined(payload)),
      },
    ],
  };
}

export function formatMcpError(err: unknown) {
  const code = err instanceof McpToolError ? err.code : 'INTERNAL_ERROR';
  const message =
    err instanceof Error ? err.message : 'Ocurrió un error inesperado al ejecutar la herramienta.';
  const details = err instanceof McpToolError ? err.details : undefined;

  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          stripUndefined({
            ok: false,
            error: {
              code,
              message,
              ...(details ? { details } : {}),
            },
          })
        ),
      },
    ],
  };
}
