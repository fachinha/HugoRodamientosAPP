import type { ServiceContext } from '../env';

export interface ResolvedOpenAiConfig {
  apiKey: string;
  model: string;
  source: 'env' | 'db';
}

/**
 * Obtiene la API Key de OpenAI desde variables de entorno (`OPENAI_API_KEY`)
 * o desde la tabla `settings` configurada por el Administrador en el panel.
 */
export async function resolveOpenAiConfig(
  ctx: Pick<ServiceContext, 'db' | 'openaiApiKey' | 'openaiModel'>,
): Promise<ResolvedOpenAiConfig | null> {
  let dbKey = '';
  let dbModel = '';

  try {
    const rows = await ctx.db
      .prepare("SELECT key, value FROM settings WHERE key IN ('openai_api_key', 'openai_model')")
      .all<{ key: string; value: string }>();

    for (const r of rows.results || []) {
      let val = r.value;
      try {
        val = JSON.parse(r.value);
      } catch {
        // texto plano
      }
      if (r.key === 'openai_api_key' && typeof val === 'string') {
        dbKey = val.trim();
      }
      if (r.key === 'openai_model' && typeof val === 'string') {
        dbModel = val.trim();
      }
    }
  } catch {
    // ignorar si aún no existe
  }

  // Si el admin guardó una clave en Configuración, tiene prioridad para poder rotarla sin consola;
  // si no, usa el secreto OPENAI_API_KEY de Cloudflare.
  if (dbKey && dbKey.startsWith('sk-')) {
    return {
      apiKey: dbKey,
      model: dbModel || ctx.openaiModel || 'gpt-4o-mini',
      source: 'db',
    };
  }

  const envKey = (ctx.openaiApiKey || '').trim();
  if (envKey && envKey.startsWith('sk-')) {
    return {
      apiKey: envKey,
      model: dbModel || ctx.openaiModel || 'gpt-4o-mini',
      source: 'env',
    };
  }

  return null;
}

export function maskApiKey(key: string | null | undefined): string | null {
  if (!key || key.length < 10) return null;
  return `${key.slice(0, 7)}...${key.slice(-4)}`;
}

/**
 * Ejecuta una consulta estructurada en formato JSON contra OpenAI Chat Completions (`gpt-4o-mini` / `gpt-4o`).
 */
export async function callOpenAiJson<T = any>(params: {
  apiKey: string;
  model?: string;
  systemPrompt?: string;
  userPrompt: string;
  pdfBase64?: string;
  imageBase64?: string;
  imageMediaType?: string;
  timeoutMs?: number;
}): Promise<{ data: T; modelUsed: string }> {
  const model = params.model || 'gpt-4o-mini';
  const messages: any[] = [];

  if (params.systemPrompt) {
    messages.push({ role: 'system', content: params.systemPrompt });
  }

  if (params.imageBase64) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: params.userPrompt },
        {
          type: 'image_url',
          image_url: {
            url: `data:${params.imageMediaType || 'image/jpeg'};base64,${params.imageBase64}`,
          },
        },
      ],
    });
  } else if (params.pdfBase64) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: params.userPrompt },
        {
          type: 'file',
          file: {
            filename: 'factura.pdf',
            file_data: `data:application/pdf;base64,${params.pdfBase64}`,
          },
        },
      ],
    });
  } else {
    messages.push({ role: 'user', content: params.userPrompt });
  }

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      response_format: { type: 'json_object' },
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(params.timeoutMs || 15000),
  });

  if (!res.ok) {
    const errTxt = await res.text();
    let msg = `OpenAI (${model}) devolvió código ${res.status}`;
    try {
      const parsed = JSON.parse(errTxt);
      if (parsed?.error?.message) msg = `OpenAI (${model}): ${parsed.error.message}`;
    } catch {
      // mantener msg
    }
    throw new Error(msg);
  }

  const body: any = await res.json();
  const content = body?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error(`OpenAI (${model}) no devolvió contenido.`);
  }

  return {
    data: JSON.parse(content) as T,
    modelUsed: body?.model || model,
  };
}
