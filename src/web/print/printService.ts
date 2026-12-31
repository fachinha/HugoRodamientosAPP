/**
 * Programa de impresión de la PC ("Hugo Impresion"): recibe cada documento y lo manda siempre a la misma
 * impresora, sin preguntar. Se activa por PC en Configuración > Impresoras y viene apagado: apagado, todo
 * se imprime con el navegador como siempre. Si el programa falla nunca se imprime solo por otro lado:
 * se avisa y decide quien está en la caja.
 */
import { fitTicketHtml, printHtml } from './printHtml';

export type PrintKind = 'ticket' | 'a4';

export interface PrintDocument {
  kind: PrintKind;
  title: string;
  /** Documento HTML completo, con estilos e imágenes adentro. */
  html: string;
}

/** Cómo quedó: sin imprimir (se puede reintentar) o en duda (hay que mirar la impresora). */
export type PrintJobState = 'printing' | 'done' | 'failed' | 'doubt';

export interface PrintJob extends PrintDocument {
  id: string;
  state: PrintJobState;
  message: string | null;
}

export interface PrintServiceHealth {
  version: string | null;
  dryRun: boolean;
  printers: { ticket: boolean; a4: boolean };
}

const KEY = 'rh_print_service';
const BASE_URL = 'http://127.0.0.1:17717';
/** Chrome puede estar mostrando el permiso de red local: hay que dar tiempo a que lo acepten. */
const HEALTH_TIMEOUT_MS = 30_000;
const PRINT_TIMEOUT_MS = 120_000;
const DONE_VISIBLE_MS = 4_000;

export const PRINTER_LABELS: Record<PrintKind, string> = { ticket: 'la ticketera', a4: 'la impresora grande' };

const NOT_RUNNING =
  'El programa de impresión no responde. Fijate que "Hugo Impresion" esté abierto en esta PC y, si Chrome pide permiso para la red local, tocá Permitir.';
const LOOK_FIRST = 'Fijate en la impresora si salió antes de imprimir de nuevo.';

export function isPrintServiceOn(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function setPrintServiceOn(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    /* sin almacenamiento: queda como estaba */
  }
}

async function call(path: string, timeoutMs: number, body?: unknown): Promise<{ status: number; data: any }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch(BASE_URL + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      signal: abort.signal,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  } finally {
    clearTimeout(timer);
  }
}

/** Consulta el programa; null = no está abierto o Chrome no deja llegar. */
export async function checkPrintService(): Promise<PrintServiceHealth | null> {
  try {
    const { status, data } = await call('/health', HEALTH_TIMEOUT_MS);
    if (status !== 200 || !data?.ok) return null;
    return {
      version: data.version != null ? String(data.version) : null,
      dryRun: !!data.dryRun,
      printers: { ticket: !!data.printers?.ticket, a4: !!data.printers?.a4 },
    };
  } catch {
    return null;
  }
}

type Outcome = { state: Exclude<PrintJobState, 'printing'>; message: string | null };

const errorText = (data: any): string | null => {
  const e = data?.error;
  const text = typeof e === 'string' ? e : (e?.message ?? data?.message);
  return typeof text === 'string' && text.trim() ? text.trim() : null;
};

async function send(job: PrintJob): Promise<Outcome> {
  const health = await checkPrintService();
  if (!health) return { state: 'failed', message: NOT_RUNNING };
  if (!health.printers[job.kind]) {
    return { state: 'failed', message: `Windows no encuentra ${PRINTER_LABELS[job.kind]}. Fijate que esté prendida y conectada.` };
  }
  try {
    const { status, data } = await call('/print', PRINT_TIMEOUT_MS, { jobId: job.id, kind: job.kind, title: job.title, html: job.html });
    if (status === 200) {
      if (data?.duplicate) return { state: 'done', message: 'Ya se había impreso.' };
      return { state: 'done', message: health.dryRun ? 'El programa está en modo prueba: no sale papel.' : null };
    }
    const text = errorText(data);
    if (status === 409 || status === 504 || text?.startsWith('Error interno')) return { state: 'doubt', message: LOOK_FIRST };
    return { state: 'failed', message: text ?? 'El programa de impresión no pudo imprimir.' };
  } catch {
    // Se cortó o tardó demasiado después de mandarlo: pudo haber salido.
    return { state: 'doubt', message: LOOK_FIRST };
  }
}

// ---------------------------------------------------------------------------
// Trabajos en pantalla (los muestra PrintJobs)
// ---------------------------------------------------------------------------
let jobs: PrintJob[] = [];
const listeners = new Set<() => void>();

const publish = (next: PrintJob[]) => {
  jobs = next;
  listeners.forEach((l) => l());
};
const patch = (id: string, change: Partial<PrintJob>) => publish(jobs.map((j) => (j.id === id ? { ...j, ...change } : j)));

export const getPrintJobs = () => jobs;
export const subscribePrintJobs = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const dismissPrintJob = (id: string) => publish(jobs.filter((j) => j.id !== id));

// De a uno: dos documentos seguidos salen en el orden en que se mandaron.
let queue: Promise<unknown> = Promise.resolve();

function run(job: PrintJob): void {
  queue = queue.then(async () => {
    const outcome = await send(job);
    patch(job.id, outcome);
    if (outcome.state === 'done') setTimeout(() => dismissPrintJob(job.id), DONE_VISIBLE_MS);
  });
}

function start(doc: PrintDocument): void {
  // Doble clic en "Imprimir": el mismo documento que ya se está imprimiendo no se manda dos veces.
  if (jobs.some((j) => j.state === 'printing' && j.kind === doc.kind && j.html === doc.html)) return;
  const job: PrintJob = { ...doc, id: crypto.randomUUID(), state: 'printing', message: null };
  // Un aviso anterior del mismo documento ya no hace falta.
  publish([...jobs.filter((j) => j.state === 'printing' || j.title !== doc.title), job]);
  run(job);
}

/** El programa también recibe el ticket con su largo justo. */
async function startFitted(doc: PrintDocument): Promise<void> {
  start({ ...doc, html: await fitTicketHtml(doc.html).catch(() => doc.html) });
}

/** Reintento de uno que no salió: mismo número de trabajo, así el programa no lo imprime dos veces. */
export function retryPrintJob(id: string): void {
  const job = jobs.find((j) => j.id === id);
  if (!job || job.state !== 'failed') return;
  patch(id, { state: 'printing', message: null });
  run(job);
}

/** Quien está en la caja miró la impresora y no salió: es una impresión nueva. */
export function reprintJob(id: string): void {
  const job = jobs.find((j) => j.id === id);
  if (!job || job.state === 'printing') return;
  dismissPrintJob(id);
  start({ kind: job.kind, title: job.title, html: job.html });
}

/** Salida de emergencia: el diálogo de impresión de Chrome. Solo si lo piden con el botón. */
export function printJobInBrowser(id: string): void {
  const job = jobs.find((j) => j.id === id);
  if (!job || job.state === 'printing') return;
  dismissPrintJob(id);
  void printHtml(job.html);
}

/** Imprime un documento en la impresora que le toca o, con el programa apagado, con el navegador. */
export function printDocument(doc: PrintDocument): void {
  if (isPrintServiceOn()) void startFitted(doc);
  else void printHtml(doc.html);
}

/** Página de prueba de Configuración: va por el programa aunque todavía esté apagado. */
export const printTest = (doc: PrintDocument) => void startFitted(doc);
