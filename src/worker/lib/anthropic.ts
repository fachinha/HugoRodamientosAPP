import type { ServiceContext } from '../env';

export interface ResolvedAnthropicConfig {
  apiKey: string;
  invoiceModel: string;
  copilotModel: string;
  source: 'env' | 'db';
}

export const ANTHROPIC_INVOICE_MODELS = [
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5-20251001',
];

export const ANTHROPIC_FAST_MODELS = [
  'claude-haiku-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-4-5-20251001',
  'claude-sonnet-4-6',
];

/**
 * Resuelve la clave de Anthropic (Claude) desde `settings` en la base o desde el secreto `ANTHROPIC_API_KEY`.
 */
export async function resolveAnthropicConfig(
  ctx: Pick<ServiceContext, 'db' | 'anthropicApiKey' | 'anthropicModel'>,
): Promise<ResolvedAnthropicConfig | null> {
  let dbKey = '';
  let dbModel = '';

  try {
    const rows = await ctx.db
      .prepare("SELECT key, value FROM settings WHERE key IN ('anthropic_api_key', 'anthropic_model')")
      .all<{ key: string; value: string }>();

    for (const r of rows.results || []) {
      let val = r.value;
      try {
        val = JSON.parse(r.value);
      } catch {
        // texto plano
      }
      if (r.key === 'anthropic_api_key' && typeof val === 'string') {
        dbKey = val.trim();
      }
      if (r.key === 'anthropic_model' && typeof val === 'string') {
        dbModel = val.trim();
      }
    }
  } catch {
    // ignorar si aún no existe
  }

  if (dbKey && dbKey.startsWith('sk-ant-')) {
    return {
      apiKey: dbKey,
      invoiceModel: dbModel || ctx.anthropicModel || 'claude-sonnet-5-5',
      copilotModel: 'claude-haiku-5-5',
      source: 'db',
    };
  }

  const envKey = (ctx.anthropicApiKey || '').trim();
  if (envKey && envKey.startsWith('sk-ant-')) {
    return {
      apiKey: envKey,
      invoiceModel: dbModel || ctx.anthropicModel || 'claude-sonnet-5-5',
      copilotModel: 'claude-haiku-5-5',
      source: 'env',
    };
  }

  return null;
}

/**
 * Ejecuta una extracción estructurada garantizada en JSON usando Anthropic Messages API (`tool_choice` forzado),
 * soportando tanto texto extraído como documentos PDF escaneados nativos en base64.
 */
export async function callAnthropicStructured<T = any>(params: {
  apiKey: string;
  candidateModels?: string[];
  systemPrompt?: string;
  userPrompt: string;
  pdfBase64?: string;
  imageBase64?: string;
  imageMediaType?: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  toolName: string;
  toolDescription: string;
  inputSchema: Record<string, any>;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<{ data: T; modelUsed: string }> {
  const models = params.candidateModels && params.candidateModels.length > 0
    ? params.candidateModels
    : ANTHROPIC_FAST_MODELS;

  const userContent: any[] = [];
  if (params.pdfBase64) {
    userContent.push({
      type: 'document',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: params.pdfBase64,
      },
    });
  }
  if (params.imageBase64) {
    userContent.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: params.imageMediaType || 'image/jpeg',
        data: params.imageBase64,
      },
    });
  }
  userContent.push({
    type: 'text',
    text: `${params.userPrompt}\n\nIMPORTANTE: Debés responder invocando obligatoriamente la herramienta "${params.toolName}" con el objeto estructurado resultante.`,
  });

  let lastError = 'No se pudo conectar con Anthropic Claude';

  for (const model of models) {
    let res: Response;
    try {
      const requestBody: Record<string, any> = {
        model,
        max_tokens: params.maxTokens || 8192,
        system: params.systemPrompt || undefined,
        messages: [{ role: 'user', content: userContent }],
        tools: [
          {
            name: params.toolName,
            description: params.toolDescription,
            input_schema: params.inputSchema,
          },
        ],
        tool_choice: { type: 'auto' },
      };
      if (model === 'claude-sonnet-5-5') {
        requestBody.thinking = { type: 'between_tools' };
      }

      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': params.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(params.timeoutMs || 35000),
      });
    } catch (err: any) {
      lastError = `Error de red con Claude (${model}): ${err.message}`;
      continue;
    }

    if (!res.ok) {
      const errTxt = await res.text();
      let msg = `Claude (${model}) respondió con código ${res.status}`;
      try {
        const parsed = JSON.parse(errTxt);
        if (parsed?.error?.message) {
          msg = `Claude (${model}): ${parsed.error.message}`;
        }
      } catch {
        // mantener msg
      }
      if (res.status === 404 || res.status === 429 || res.status === 503 || res.status === 529) {
        lastError = msg;
        continue;
      }
      throw new Error(msg);
    }

    const body: any = await res.json();
    const toolBlock = (body?.content || []).find(
      (b: any) => b?.type === 'tool_use' && b?.name === params.toolName,
    );

    if (toolBlock && toolBlock.input) {
      return {
        data: toolBlock.input as T,
        modelUsed: body?.model || model,
      };
    }

    lastError = `Claude (${model}) no devolvió datos estructurados.`;
  }

  throw new Error(lastError);
}
