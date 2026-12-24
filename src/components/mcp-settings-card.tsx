'use client';

import { useEffect, useState, useCallback } from 'react';
import {
  Bot,
  Check,
  Copy,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/hooks/use-auth';
import {
  generateMcpApiKeyAction,
  getMcpKeyStatusAction,
  toggleMcpEnabledAction,
  type McpKeyStatus,
} from '@/app/inicio/ajustes/actions';

const READ_TOOLS = [
  'buscar_cliente',
  'listar_plazas_grupos',
  'hoja_venta',
  'debe_semana',
];

const WRITE_TOOLS = [
  'capturar_prestamo',
  'registrar_fallo',
  'registrar_recuperado',
  'registrar_gasto',
];

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-MX', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function McpSettingsCard() {
  const { toast } = useToast();
  const { appUser } = useAuth();

  const [status, setStatus] = useState<McpKeyStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isToggling, setIsToggling] = useState(false);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'endpoint' | 'key' | 'curl' | null>(null);
  const [endpointUrl, setEndpointUrl] = useState('/api/mcp');

  useEffect(() => {
    if (typeof window !== 'undefined') {
      setEndpointUrl(`${window.location.origin}/api/mcp`);
    }
  }, []);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getMcpKeyStatusAction();
      if (res.success && res.status) {
        setStatus(res.status);
      } else {
        toast({
          variant: 'destructive',
          title: 'Error al cargar MCP',
          description: res.message || 'No se pudo consultar el estado de la integración.',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleCopy = async (value: string, field: 'endpoint' | 'key' | 'curl') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
      toast({
        title: 'Copiado',
        description:
          field === 'key'
            ? 'Clave MCP copiada al portapapeles. Guárdala en un lugar seguro.'
            : field === 'endpoint'
              ? 'URL del endpoint copiada.'
              : 'Comando curl copiado.',
      });
    } catch {
      toast({
        variant: 'destructive',
        title: 'No se pudo copiar',
        description: 'Selecciona y copia el texto manualmente.',
      });
    }
  };

  const handleGenerate = async () => {
    setIsGenerating(true);
    try {
      const res = await generateMcpApiKeyAction(appUser?.username || 'ADMIN');
      if (res.success && res.apiKey && res.status) {
        setStatus(res.status);
        setRevealedKey(res.apiKey);
        toast({
          title: 'Clave MCP lista',
          description: 'Cópiala ahora: por seguridad no volverá a mostrarse al salir o recargar.',
        });
      } else {
        toast({
          variant: 'destructive',
          title: 'Error',
          description: res.message,
        });
      }
    } finally {
      setIsGenerating(false);
    }
  };

  const handleToggle = async (checked: boolean) => {
    setIsToggling(true);
    try {
      const res = await toggleMcpEnabledAction(checked, appUser?.username || 'ADMIN');
      if (res.success && res.status) {
        setStatus(res.status);
        toast({
          title: checked ? 'MCP activado' : 'MCP desactivado',
          description: res.message,
        });
      } else {
        toast({
          variant: 'destructive',
          title: 'Error',
          description: res.message,
        });
      }
    } finally {
      setIsToggling(false);
    }
  };

  const curlSnippet = `curl -X POST "${endpointUrl}" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -H "Authorization: Bearer <TU_CLAVE_MCP>" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`;

  const renderStatusBadge = () => {
    if (!status) return null;
    if (status.envOverrideActive) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 px-3 py-1 text-xs font-bold">
          <ShieldAlert className="h-3.5 w-3.5" />
          Variable de entorno activa
        </span>
      );
    }
    if (!status.configured) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200 px-3 py-1 text-xs font-bold">
          Sin configurar
        </span>
      );
    }
    if (status.enabled) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 px-3 py-1 text-xs font-bold">
          <ShieldCheck className="h-3.5 w-3.5" />
          Activo
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-100 text-rose-800 border border-rose-200 px-3 py-1 text-xs font-bold">
        Desactivado
      </span>
    );
  };

  return (
    <div className="grid gap-6 max-w-4xl">
      <Card className="shadow-lg border-primary/15 overflow-hidden">
        <CardHeader className="bg-primary/5 border-b">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-xl">
                <Bot className="h-5 w-5 text-primary" /> Integración MCP (Agente IA)
              </CardTitle>
              <CardDescription>
                Genera y administra la clave de acceso propia de este sistema para conectar tu agente de IA externo por HTTPS.
              </CardDescription>
            </div>
            {!loading && renderStatusBadge()}
          </div>
        </CardHeader>

        <CardContent className="pt-6 space-y-6">
          {loading ? (
            <div className="flex items-center justify-center py-10 text-muted-foreground gap-2 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" />
              Consultando estado de MCP...
            </div>
          ) : (
            <>
              {status?.envOverrideActive && (
                <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                  <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-bold">Prioridad de variable de entorno MCP_API_KEY</p>
                    <p className="text-xs leading-relaxed">
                      Este despliegue tiene definida la variable <code>MCP_API_KEY</code> en el servidor (Vercel/.env), por lo que esa clave tiene prioridad sobre la generada aquí. Para usar únicamente el generador de Ajustes, elimina <code>MCP_API_KEY</code> en Vercel y vuelve a desplegar.
                    </p>
                  </div>
                </div>
              )}

              {/* Endpoint URL */}
              <div className="space-y-2">
                <label className="text-xs font-black uppercase tracking-wider text-muted-foreground">
                  URL del Endpoint MCP (Streamable HTTP)
                </label>
                <div className="flex items-center gap-2">
                  <code className="flex-1 rounded-lg border bg-muted/40 px-3 py-2.5 text-xs sm:text-sm font-mono break-all">
                    {endpointUrl}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-10 px-3 shrink-0"
                    onClick={() => handleCopy(endpointUrl, 'endpoint')}
                  >
                    {copiedField === 'endpoint' ? (
                      <Check className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <Copy className="h-4 w-4" />
                    )}
                    <span className="ml-1.5 hidden sm:inline">Copiar</span>
                  </Button>
                </div>
              </div>

              {/* Estado / Toggle y metadatos */}
              <div className="rounded-2xl border bg-card p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="space-y-0.5">
                    <h3 className="font-bold text-sm">Permitir acceso del agente IA</h3>
                    <p className="text-xs text-muted-foreground">
                      Desactívalo en cualquier momento para bloquear el acceso remoto sin borrar la clave.
                    </p>
                  </div>
                  <Switch
                    checked={Boolean(status?.enabled)}
                    disabled={!status?.configured || isToggling || Boolean(status?.envOverrideActive)}
                    onCheckedChange={handleToggle}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3 border-t text-xs">
                  <div className="rounded-lg bg-muted/30 p-3 space-y-0.5">
                    <p className="text-[10px] font-bold uppercase text-muted-foreground">Clave activa</p>
                    <p className="font-mono font-bold text-foreground">
                      {status?.keyPrefix ? `${status.keyPrefix}••••••••` : 'Ninguna'}
                    </p>
                  </div>
                  <div className="rounded-lg bg-muted/30 p-3 space-y-0.5">
                    <p className="text-[10px] font-bold uppercase text-muted-foreground">Última rotación</p>
                    <p className="font-semibold text-foreground">
                      {formatDateTime(status?.rotatedAt || null)}
                    </p>
                  </div>
                  <div className="rounded-lg bg-muted/30 p-3 space-y-0.5">
                    <p className="text-[10px] font-bold uppercase text-muted-foreground">Generada por</p>
                    <p className="font-semibold text-foreground">
                      {status?.createdBy || '—'}
                    </p>
                  </div>
                </div>
              </div>

              {/* One-time reveal banner */}
              {revealedKey && (
                <div className="rounded-2xl border-2 border-emerald-300 bg-emerald-50 p-5 space-y-3 animate-in fade-in-50 duration-300">
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <h4 className="font-black text-sm text-emerald-900 flex items-center gap-1.5">
                        <KeyRound className="h-4 w-4" /> Tu nueva clave MCP (se muestra solo una vez)
                      </h4>
                      <p className="text-xs text-emerald-800">
                        Cópiala y pégala en la configuración de tu agente IA. Por seguridad solo guardamos su huella cifrada (SHA-256), así que no volverá a aparecer al recargar.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-emerald-800 hover:bg-emerald-100 h-8 px-2 shrink-0"
                      onClick={() => setRevealedKey(null)}
                    >
                      <EyeOff className="h-4 w-4 mr-1" />
                      Ocultar
                    </Button>
                  </div>
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <code className="flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-2.5 text-xs font-mono break-all text-slate-900 select-all">
                      {revealedKey}
                    </code>
                    <Button
                      type="button"
                      className="bg-emerald-700 hover:bg-emerald-800 text-white font-bold h-10 px-4 shrink-0"
                      onClick={() => handleCopy(revealedKey, 'key')}
                    >
                      {copiedField === 'key' ? (
                        <Check className="h-4 w-4 mr-1.5" />
                      ) : (
                        <Copy className="h-4 w-4 mr-1.5" />
                      )}
                      Copiar clave
                    </Button>
                  </div>
                </div>
              )}

              {/* Generate / Rotate Action */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                <p className="text-xs text-muted-foreground max-w-lg">
                  Cada sistema conectado a su propio proyecto Firebase guarda su propia clave independiente en <code>systemSecrets/mcp</code> (solo el hash SHA-256).
                </p>

                {status?.configured ? (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        type="button"
                        disabled={isGenerating}
                        className="font-bold h-10 px-5 shrink-0"
                      >
                        {isGenerating ? (
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        ) : (
                          <RefreshCw className="mr-2 h-4 w-4" />
                        )}
                        Rotar clave MCP
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent className="rounded-2xl">
                      <AlertDialogHeader>
                        <AlertDialogTitle>¿Generar una nueva clave MCP?</AlertDialogTitle>
                        <AlertDialogDescription>
                          La clave actual (<code>{status.keyPrefix}••••••••</code>) dejará de funcionar de inmediato y tendrás que actualizarla en tu agente IA.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancelar</AlertDialogCancel>
                        <AlertDialogAction onClick={handleGenerate}>
                          Sí, rotar clave
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                ) : (
                  <Button
                    type="button"
                    disabled={isGenerating}
                    onClick={handleGenerate}
                    className="font-bold h-10 px-5 shrink-0"
                  >
                    {isGenerating ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <KeyRound className="mr-2 h-4 w-4" />
                    )}
                    Generar clave MCP
                  </Button>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Herramientas y prueba rápida */}
      <Card className="shadow-sm border-slate-200">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Terminal className="h-4 w-4 text-primary" /> Herramientas disponibles y prueba rápida
          </CardTitle>
          <CardDescription className="text-xs">
            No se exponen herramientas de borrado ni de cierre de semana. Todas las escrituras quedan auditadas en <code>mcpAuditLogs</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="rounded-xl border p-3.5 space-y-2 bg-muted/20">
              <p className="font-bold text-foreground">Solo lectura (4)</p>
              <div className="flex flex-wrap gap-1.5">
                {READ_TOOLS.map((t) => (
                  <code key={t} className="rounded bg-background border px-2 py-0.5 text-[11px]">
                    {t}
                  </code>
                ))}
              </div>
            </div>
            <div className="rounded-xl border p-3.5 space-y-2 bg-muted/20">
              <p className="font-bold text-foreground">Escritura auditada (4)</p>
              <div className="flex flex-wrap gap-1.5">
                {WRITE_TOOLS.map((t) => (
                  <code key={t} className="rounded bg-background border px-2 py-0.5 text-[11px]">
                    {t}
                  </code>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                Ejemplo curl (tools/list)
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => handleCopy(curlSnippet, 'curl')}
              >
                {copiedField === 'curl' ? (
                  <Check className="h-3.5 w-3.5 mr-1 text-emerald-600" />
                ) : (
                  <Copy className="h-3.5 w-3.5 mr-1" />
                )}
                Copiar curl
              </Button>
            </div>
            <pre className="rounded-xl bg-slate-950 text-slate-100 p-4 text-[11px] leading-relaxed overflow-x-auto font-mono">
              {curlSnippet}
            </pre>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
