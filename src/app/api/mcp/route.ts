import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  checkMcpRateLimit,
  getClientIp,
  validateMcpBearerToken,
} from '@/lib/mcp/security';
import { createMcpServer } from '@/lib/mcp/tools';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function jsonError(status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: status === 401 ? -32001 : status === 429 ? -32002 : -32000,
        message,
        data: { code },
      },
      id: null,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(extraHeaders || {}),
      },
    }
  );
}

async function handleMcpRequest(request: Request): Promise<Response> {
  const auth = await validateMcpBearerToken(request);
  if (!auth.ok) {
    return jsonError(auth.status, auth.code, auth.message, {
      'WWW-Authenticate': 'Bearer realm="credicontrol-mcp"',
    });
  }

  const clientIp = getClientIp(request);
  const rateLimitKey = `${auth.keyHash}:${clientIp}`;
  const rl = checkMcpRateLimit(`req:${rateLimitKey}`, 60, 60_000);
  if (!rl.ok) {
    return jsonError(
      429,
      'RATE_LIMIT_EXCEEDED',
      `Demasiadas solicitudes. Reintenta en ${rl.retryAfterSec} segundos.`,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  // Stateless Streamable HTTP transport (ideal for Vercel Serverless Functions)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  const server = createMcpServer({ clientIp, rateLimitKey });
  await server.connect(transport);

  try {
    const response = await transport.handleRequest(request);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export async function POST(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

export async function GET(request: Request): Promise<Response> {
  const auth = await validateMcpBearerToken(request);
  if (!auth.ok) {
    return jsonError(auth.status, auth.code, auth.message, {
      'WWW-Authenticate': 'Bearer realm="credicontrol-mcp"',
    });
  }
  return jsonError(405, 'METHOD_NOT_ALLOWED', 'Este endpoint MCP opera en modo Streamable HTTP sin estado; utiliza POST.');
}

export async function DELETE(request: Request): Promise<Response> {
  const auth = await validateMcpBearerToken(request);
  if (!auth.ok) {
    return jsonError(auth.status, auth.code, auth.message, {
      'WWW-Authenticate': 'Bearer realm="credicontrol-mcp"',
    });
  }
  return jsonError(405, 'METHOD_NOT_ALLOWED', 'No se usan sesiones persistentes en este servidor MCP sin estado.');
}
