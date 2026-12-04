import { Errors } from '../lib/errors';
import type { InvoiceParsedHeader } from '../../shared/schemas';
import { extractText } from 'unpdf';
import { callOpenAiJson } from '../lib/openai';
import { callAnthropicStructured, ANTHROPIC_INVOICE_MODELS } from '../lib/anthropic';

const CANDIDATE_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
];

export class GeminiService {
  private customModel?: string;
  private openaiApiKey?: string;
  private openaiModel?: string;
  private anthropicApiKey?: string;
  private anthropicModel?: string;

  constructor(
    private apiKey?: string,
    model?: string,
    openaiConfig?: { apiKey: string; model?: string } | null,
    anthropicConfig?: { apiKey: string; invoiceModel?: string } | null,
  ) {
    this.customModel = model?.trim() || undefined;
    this.openaiApiKey = openaiConfig?.apiKey?.trim() || undefined;
    this.openaiModel = openaiConfig?.model?.trim() || undefined;
    this.anthropicApiKey = anthropicConfig?.apiKey?.trim() || undefined;
    this.anthropicModel = anthropicConfig?.invoiceModel?.trim() || undefined;
  }

  /**
   * Procesa un archivo PDF de factura comercial priorizando Claude (Anthropic), luego OpenAI o Gemini.
   */
  async extractInvoiceFromPdf(pdfBytes: Uint8Array | ArrayBuffer): Promise<InvoiceParsedHeader> {
    const hasAnthropic = Boolean(this.anthropicApiKey && this.anthropicApiKey.startsWith('sk-ant-'));
    const hasOpenAi = Boolean(this.openaiApiKey && this.openaiApiKey.startsWith('sk-'));
    const hasGemini = Boolean(this.apiKey && this.apiKey.trim() !== '' && this.apiKey !== 'tu-gemini-api-key-aqui');

    if (!hasAnthropic && !hasOpenAi && !hasGemini) {
      throw Errors.badRequest(
        'No hay ninguna API Key de IA configurada. Cargá tu clave de Claude (Anthropic) u OpenAI desde Configuración -> Parámetros del negocio.',
      );
    }

    // Hacemos una copia independiente para evitar que pdfjs-dist transfiera o desmonte (detach) el buffer
    const bytesCopy = pdfBytes instanceof Uint8Array
      ? new Uint8Array(pdfBytes)
      : new Uint8Array(pdfBytes.slice(0));

    // 1. Intentar extracción de texto directo para evitar saturación de clusters visuales
    let extractedText = '';
    try {
      const bufferForUnpdf = bytesCopy.buffer.slice(0);
      const { text } = await extractText(new Uint8Array(bufferForUnpdf));
      extractedText = (Array.isArray(text) ? text.join('\n') : text || '').trim();
    } catch {
      extractedText = '';
    }

    const promptInstructions = `Sos un sistema experto en auditoría contable y compras de repuestos, retenes y rodamientos para el comercio 'Rodamientos Hugo' (San Carlos de Bariloche, Argentina).
Analizá exhaustivamente este documento de factura de compra comercial (comprobante emitido por distribuidores como SKF, Movimiento Mecánico, Alfa Rodamientos, ICEPAR, Cedisa, etc.) y extraé de forma estricta todos los datos del encabezado y cada uno de los ítems facturados.

Reglas críticas de cálculo financiero y moneda:
1. TODOS los importes monetarios deben devolverse en CENTAVOS ENTEROS (pesos multiplicados por 100 y redondeados, sin decimales).
2. Si un ítem tiene descuento o bonificación por línea (ej: 20% o 55%), y además la factura tiene un descuento global al pie (ej: 25% por pronto pago o comercial), el "netUnitCostCents" DEBE reflejar el costo unitario neto real efectivo que Hugo paga por cada unidad (antes de IVA y percepciones).
3. Fecha: Formato ISO YYYY-MM-DD. Si en la factura figura DD/MM/AAAA, convertila a YYYY-MM-DD.
4. Número de factura: Incluir punto de venta y número con guion (ej: "0004-00149959" o "0008-00271167").
5. Clasificá "lineType" como "product" para rulemanes, retenes, correas, crucetas y piezas mecánicas; o "charge" para conceptos no inventariables (flete, transporte, recargos o seguros).
6. Identificación de código y marca: El 'supplierCode' es el código o número de catálogo de parte/pieza (ej: '6711', 'CR1163', '6204-2RSH/C3', 'TR1100', '8399POL /7942.5', '6PK1820', 'VKM 31041'). La 'brand' es el fabricante o marca (ej: 'DBH', 'SKF', 'ETM', 'MICHELIN'). Si en el texto el código aparece pegado a un importe precedente (ej: '16.531,486711 DBH' -> el importe es 16.531,48 y el código de pieza es '6711'), separalo correctamente sin incluir el número monetario en el código.`;

    // 1. Prioridad máxima: Claude (Anthropic) con esquema estructurado garantizado + soporte nativo de PDF escaneado
    if (hasAnthropic && this.anthropicApiKey) {
      const candidateModels = this.anthropicModel
        ? [this.anthropicModel, ...ANTHROPIC_INVOICE_MODELS.filter((m) => m !== this.anthropicModel)]
        : ANTHROPIC_INVOICE_MODELS;

      try {
        const res = await callAnthropicStructured<InvoiceParsedHeader>({
          apiKey: this.anthropicApiKey,
          candidateModels,
          userPrompt:
            extractedText.length > 80
              ? `${promptInstructions}\n\nCONTENIDO TEXTUAL DE LA FACTURA:\n${extractedText}`
              : `${promptInstructions}\n\nAnalizá visualmente el documento PDF adjunto y extraé todos los datos del comprobante y sus renglones.`,
          pdfBase64: extractedText.length > 80 ? undefined : Buffer.from(bytesCopy).toString('base64'),
          toolName: 'registrar_factura_proveedor',
          toolDescription: 'Devuelve el encabezado e ítems estructurados de la factura comercial del proveedor.',
          inputSchema: {
            type: 'object',
            properties: {
              supplierName: { type: 'string' },
              supplierCuit: { type: 'string' },
              invoiceType: { type: 'string' },
              invoiceNumber: { type: 'string' },
              invoiceDate: { type: 'string' },
              subtotalNetCents: { type: 'integer' },
              taxCents: { type: 'integer' },
              totalCents: { type: 'integer' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    supplierCode: { type: 'string' },
                    description: { type: 'string' },
                    brand: { type: ['string', 'null'] },
                    quantity: { type: 'integer' },
                    listPriceCents: { type: 'integer' },
                    discountPercent: { type: 'number' },
                    netUnitCostCents: { type: 'integer' },
                    totalNetCents: { type: 'integer' },
                    lineType: { type: 'string', enum: ['product', 'charge'] },
                  },
                  required: ['supplierCode', 'description', 'quantity', 'netUnitCostCents', 'lineType'],
                },
              },
            },
            required: ['supplierName', 'invoiceNumber', 'invoiceDate', 'items'],
          },
          maxTokens: 8192,
          timeoutMs: 45000,
        });

        const parsed = res.data;
        parsed.invoiceType = parsed.invoiceType || 'A';
        parsed.subtotalNetCents = Math.round(parsed.subtotalNetCents || 0);
        parsed.taxCents = Math.round(parsed.taxCents || 0);
        parsed.totalCents = Math.round(parsed.totalCents || 0);
        parsed.items = (parsed.items || []).map((it) => ({
          ...it,
          quantity: Math.max(1, Math.round(it.quantity || 1)),
          listPriceCents: Math.round(it.listPriceCents || it.netUnitCostCents || 0),
          discountPercent: Number(it.discountPercent || 0),
          netUnitCostCents: Math.round(it.netUnitCostCents || 0),
          totalNetCents: Math.round(
            it.totalNetCents || Math.round(it.netUnitCostCents || 0) * Math.max(1, Math.round(it.quantity || 1)),
          ),
          lineType: it.lineType === 'charge' ? 'charge' : 'product',
        }));
        return parsed;
      } catch (claudeErr: any) {
        if (!hasOpenAi && !hasGemini) {
          throw Errors.badRequest(claudeErr.message || 'Error al procesar la factura con Claude.');
        }
      }
    }

    // Si hay API Key de OpenAI configurada, procesamos directamente con GPT (gpt-4o-mini / gpt-4o)
    if (hasOpenAi && this.openaiApiKey) {
      const jsonSchemaHint = `Devolvé estrictamente un objeto JSON con estas claves exactas:
{
  "supplierName": "string",
  "supplierCuit": "string",
  "invoiceType": "A",
  "invoiceNumber": "0001-00000001",
  "invoiceDate": "YYYY-MM-DD",
  "subtotalNetCents": 0,
  "taxCents": 0,
  "totalCents": 0,
  "items": [
    {
      "supplierCode": "string",
      "description": "string",
      "brand": "string o null",
      "quantity": 1,
      "listPriceCents": 0,
      "discountPercent": 0,
      "netUnitCostCents": 0,
      "totalNetCents": 0,
      "lineType": "product"
    }
  ]
}`;
      try {
        const res = await callOpenAiJson<InvoiceParsedHeader>({
          apiKey: this.openaiApiKey,
          model: this.openaiModel || 'gpt-4o-mini',
          userPrompt:
            extractedText.length > 50
              ? `${promptInstructions}\n\n${jsonSchemaHint}\n\nCONTENIDO TEXTUAL DE LA FACTURA:\n${extractedText}`
              : `${promptInstructions}\n\n${jsonSchemaHint}`,
          pdfBase64: extractedText.length > 50 ? undefined : Buffer.from(bytesCopy).toString('base64'),
          timeoutMs: 25000,
        });
        const parsed = res.data;
        parsed.invoiceType = parsed.invoiceType || 'A';
        parsed.subtotalNetCents = parsed.subtotalNetCents || 0;
        parsed.taxCents = parsed.taxCents || 0;
        parsed.totalCents = parsed.totalCents || 0;
        parsed.items = (parsed.items || []).map((it) => ({
          ...it,
          quantity: Math.max(1, Math.round(it.quantity || 1)),
          listPriceCents: Math.round(it.listPriceCents || it.netUnitCostCents || 0),
          discountPercent: Number(it.discountPercent || 0),
          netUnitCostCents: Math.round(it.netUnitCostCents || 0),
          totalNetCents: Math.round(
            it.totalNetCents || Math.round(it.netUnitCostCents || 0) * Math.max(1, Math.round(it.quantity || 1)),
          ),
          lineType: it.lineType === 'charge' ? 'charge' : 'product',
        }));
        return parsed;
      } catch (openAiErr: any) {
        if (!hasGemini) {
          throw Errors.badRequest(openAiErr.message || 'Error al procesar la factura con OpenAI.');
        }
      }
    }

    // Si pudimos extraer el texto digital (vector PDF), enviamos texto que consume pocos tokens y evita 503
    let parts: any[];
    if (extractedText.length > 50) {
      parts = [
        {
          text: `${promptInstructions}\n\nCONTENIDO TEXTUAL DE LA FACTURA:\n${extractedText}`,
        },
      ];
    } else {
      const base64Data = Buffer.from(bytesCopy).toString('base64');
      parts = [
        { text: promptInstructions },
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: base64Data,
          },
        },
      ];
    }

    const payload = {
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            supplierName: { type: 'STRING' },
            supplierCuit: { type: 'STRING' },
            invoiceType: { type: 'STRING' },
            invoiceNumber: { type: 'STRING' },
            invoiceDate: { type: 'STRING' },
            subtotalNetCents: { type: 'INTEGER' },
            taxCents: { type: 'INTEGER' },
            totalCents: { type: 'INTEGER' },
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  supplierCode: { type: 'STRING' },
                  description: { type: 'STRING' },
                  brand: { type: 'STRING', nullable: true },
                  quantity: { type: 'INTEGER' },
                  listPriceCents: { type: 'INTEGER' },
                  discountPercent: { type: 'NUMBER' },
                  netUnitCostCents: { type: 'INTEGER' },
                  totalNetCents: { type: 'INTEGER' },
                  lineType: { type: 'STRING', enum: ['product', 'charge'] },
                },
                required: ['supplierCode', 'description', 'quantity', 'netUnitCostCents', 'lineType'],
              },
            },
          },
          required: ['supplierName', 'invoiceNumber', 'invoiceDate', 'items'],
        },
      },
    };

    const modelsToTry = this.customModel
      ? [this.customModel, ...CANDIDATE_MODELS.filter((m) => m !== this.customModel)]
      : CANDIDATE_MODELS;

    let lastError = 'No se pudo conectar con los modelos de Gemini';

    for (const currentModel of modelsToTry) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(currentModel)}:generateContent`;
      let response: Response;
      try {
        response = await fetch(`${endpoint}?key=${encodeURIComponent(this.apiKey || '')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } catch (err: any) {
        lastError = `Error de red al conectar con Google Gemini (${currentModel}): ${err.message}`;
        continue;
      }

      if (!response.ok) {
        const errText = await response.text();
        let errMsg = `Gemini API (${currentModel}) respondió con código ${response.status}`;
        try {
          const parsedErr = JSON.parse(errText);
          if (parsedErr?.error?.message) {
            errMsg = `Error de Gemini (${currentModel}): ${parsedErr.error.message}`;
          }
        } catch {
          // mantener errMsg
        }

        // Si el modelo está congestionado (503), rate-limited (429) o no disponible (404), probamos automáticamente el siguiente modelo
        if (response.status === 503 || response.status === 429 || response.status === 404) {
          lastError = errMsg;
          continue;
        }

        throw Errors.badRequest(errMsg);
      }

      const data: any = await response.json();
      const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!candidateText) {
        lastError = `La IA (${currentModel}) no devolvió contenido para la factura procesada.`;
        continue;
      }

      try {
        const parsed = JSON.parse(candidateText) as InvoiceParsedHeader;
        // Normalizaciones básicas defensivas
        parsed.invoiceType = parsed.invoiceType || 'A';
        parsed.subtotalNetCents = parsed.subtotalNetCents || 0;
        parsed.taxCents = parsed.taxCents || 0;
        parsed.totalCents = parsed.totalCents || 0;
        parsed.items = (parsed.items || []).map((it) => ({
          ...it,
          quantity: Math.max(1, Math.round(it.quantity || 1)),
          netUnitCostCents: Math.max(0, Math.round(it.netUnitCostCents || 0)),
          listPriceCents: Math.max(0, Math.round(it.listPriceCents || it.netUnitCostCents || 0)),
          totalNetCents: Math.round(it.totalNetCents || it.netUnitCostCents * it.quantity),
          lineType: it.lineType === 'charge' ? 'charge' : 'product',
        }));
        return parsed;
      } catch (e: any) {
        lastError = `Error al parsear el resultado JSON de la factura con ${currentModel}: ${e.message}`;
        continue;
      }
    }

    throw Errors.badRequest(lastError);
  }
}
