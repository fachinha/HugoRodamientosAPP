import React, { useState } from 'react';
import { Check, Loader2, Upload } from 'lucide-react';
import { apiFetch } from '../api/client';
import { readTableFromFile } from '../lib/readTable';
import { formatARS } from '../../shared/money';
import { tableToLegacyHistoryRows, type LegacyHistoryRow } from '../../shared/legacyHistoryImport';

const CHUNK = 1000;

interface Summary {
  rows: number;
  documents: number;
  lines: number;
  invoices: number;
  creditNotes: number;
  debitNotes: number;
  quotes: number;
  linkedDocuments: number;
  finalConsumerDocuments: number;
  unlinkedDocuments: number;
  unlinkedCodes: number[];
  linesWithProduct: number;
  minDate: string | null;
  maxDate: string | null;
  salesTotalCents: number;
}

const empty = (): Summary => ({
  rows: 0, documents: 0, lines: 0, invoices: 0, creditNotes: 0, debitNotes: 0, quotes: 0, linkedDocuments: 0, finalConsumerDocuments: 0,
  unlinkedDocuments: 0, unlinkedCodes: [], linesWithProduct: 0, minDate: null, maxDate: null, salesTotalCents: 0,
});

function merge(a: Summary, b: Summary): Summary {
  const min = [a.minDate, b.minDate].filter(Boolean).sort()[0] ?? null;
  const max = [a.maxDate, b.maxDate].filter(Boolean).sort().pop() ?? null;
  return {
    rows: a.rows + b.rows,
    documents: a.documents + b.documents,
    lines: a.lines + b.lines,
    invoices: a.invoices + b.invoices,
    creditNotes: a.creditNotes + b.creditNotes,
    debitNotes: a.debitNotes + b.debitNotes,
    quotes: a.quotes + b.quotes,
    linkedDocuments: a.linkedDocuments + b.linkedDocuments,
    finalConsumerDocuments: a.finalConsumerDocuments + b.finalConsumerDocuments,
    unlinkedDocuments: a.unlinkedDocuments + b.unlinkedDocuments,
    unlinkedCodes: [...new Set([...a.unlinkedCodes, ...b.unlinkedCodes])].slice(0, 30),
    linesWithProduct: a.linesWithProduct + b.linesWithProduct,
    minDate: min,
    maxDate: max,
    salesTotalCents: a.salesTotalCents + b.salesTotalCents,
  };
}

/** Parte las filas en tandas de hasta 1000 sin cortar un comprobante entre dos tandas. */
function chunksByDocument(rows: LegacyHistoryRow[]): LegacyHistoryRow[][] {
  const byDoc = new Map<string, LegacyHistoryRow[]>();
  for (const r of rows) byDoc.set(r.docKey, [...(byDoc.get(r.docKey) ?? []), r]);
  const out: LegacyHistoryRow[][] = [];
  let cur: LegacyHistoryRow[] = [];
  for (const group of byDoc.values()) {
    if (cur.length && cur.length + group.length > CHUNK) {
      out.push(cur);
      cur = [];
    }
    cur.push(...group.slice(0, CHUNK));
  }
  if (cur.length) out.push(cur);
  return out;
}

const n = (v: number) => v.toLocaleString('es-AR');

/** Importa de GestionFE las facturas, notas de crédito y presupuestos de los clientes, para verlos en su ficha. */
export const LegacyHistoryImportCard: React.FC = () => {
  const [chunks, setChunks] = useState<LegacyHistoryRow[][]>([]);
  const [skipped, setSkipped] = useState({ finalConsumer: 0, invalid: 0 });
  const [preview, setPreview] = useState<Summary | null>(null);
  const [result, setResult] = useState<Summary | null>(null);
  const [progress, setProgress] = useState<{ phase: string; done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (path: 'preview' | 'commit', list: LegacyHistoryRow[][], phase: string) => {
    let acc = empty();
    for (let i = 0; i < list.length; i++) {
      setProgress({ phase, done: i, total: list.length });
      const res = await apiFetch<Summary>(`/imports/legacy-history/${path}`, {
        method: 'POST',
        body: JSON.stringify({ rows: list[i] }),
      });
      acc = merge(acc, res);
    }
    return acc;
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPreview(null);
    setResult(null);
    setError(null);
    try {
      const parsed = tableToLegacyHistoryRows(await readTableFromFile(file));
      if (!parsed.rows.length) throw new Error('El archivo no tiene comprobantes de clientes con ficha.');
      const list = chunksByDocument(parsed.rows);
      setChunks(list);
      setSkipped({ finalConsumer: parsed.skippedFinalConsumer, invalid: parsed.invalid });
      setPreview(await run('preview', list, 'Revisando'));
    } catch (err: any) {
      setError(err?.message || 'No se pudo leer el archivo.');
      setChunks([]);
    } finally {
      setProgress(null);
    }
  };

  const handleCommit = async () => {
    setError(null);
    try {
      setResult(await run('commit', chunks, 'Cargando'));
      setPreview(null);
      setChunks([]);
    } catch (err: any) {
      setError(`Se cortó la carga: ${err.message}. Podés volver a cargar el mismo archivo: no se duplica nada.`);
    } finally {
      setProgress(null);
    }
  };

  const s = result ?? preview;

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-6 space-y-4">
      <div>
        <h3 className="text-sm font-bold text-slate-900">Historial de clientes desde GestionFE</h3>
        <p className="text-xs text-slate-500">
          Carga las facturas, notas de crédito y presupuestos (letra X) para la ficha de cada cliente y las métricas (las ventas
          a Consumidor Final cuentan solo para las métricas). No toca la caja, el stock ni las cuentas corrientes. Se puede
          volver a cargar sin duplicar.
        </p>
      </div>

      <div className="border-2 border-dashed border-slate-300 rounded-xl p-6 text-center hover:bg-slate-50/50 transition-colors">
        <Upload className="h-7 w-7 text-slate-400 mx-auto mb-2" />
        <label className="cursor-pointer text-xs font-semibold text-orange-600 hover:underline block">
          <span>Elegir el historial (.csv)</span>
          <input type="file" accept=".csv, .xlsx" onChange={handleFile} className="hidden" />
        </label>
      </div>

      {progress && (
        <div className="flex items-center gap-2 p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700">
          <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
          <span>
            {progress.phase} tanda {n(progress.done + 1)} de {n(progress.total)}…
          </span>
        </div>
      )}

      {error && <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs">{error}</div>}

      {s && (
        <div
          className={`p-3 rounded-xl border text-xs space-y-1 ${result ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-slate-50 border-slate-200 text-slate-700'}`}
        >
          {result && (
            <p className="flex items-center gap-1.5 font-bold">
              <Check className="h-4 w-4" /> Historial cargado.
            </p>
          )}
          <ul className="space-y-0.5">
            <li>
              {n(s.documents)} comprobantes ({n(s.lines)} renglones) del {s.minDate ?? '-'} al {s.maxDate ?? '-'}
            </li>
            <li>
              Facturas {n(s.invoices)} · Notas de crédito {n(s.creditNotes)} · Notas de débito {n(s.debitNotes)} · Presupuestos {n(s.quotes)}
            </li>
            <li>Vendido (facturas menos notas de crédito): {formatARS(s.salesTotalCents)}</li>
            <li>
              Con cliente del sistema: {n(s.linkedDocuments)} · Consumidor Final: {n(s.finalConsumerDocuments)}
              {s.unlinkedDocuments > 0 &&
                ` · sin cliente: ${n(s.unlinkedDocuments)} (números de GestionFE ${s.unlinkedCodes.slice(0, 12).join(', ')}${s.unlinkedCodes.length > 12 ? '…' : ''}; se guardan igual)`}
            </li>
            <li>Renglones unidos a un artículo: {n(s.linesWithProduct)} de {n(s.lines)}</li>
            {!result && (skipped.finalConsumer > 0 || skipped.invalid > 0) && (
              <li className="text-slate-500">
                Se saltean {n(skipped.finalConsumer)} filas de presupuestos a Consumidor Final
                {skipped.invalid > 0 && ` y ${n(skipped.invalid)} filas con datos que no se pudieron leer`}.
              </li>
            )}
          </ul>
        </div>
      )}

      {preview && !result && (
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              setPreview(null);
              setChunks([]);
            }}
            className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold cursor-pointer active:scale-96"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={handleCommit}
            disabled={!!progress}
            className="px-3 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-lg text-xs font-bold cursor-pointer active:scale-96 disabled:opacity-50"
          >
            Cargar historial
          </button>
        </div>
      )}
    </div>
  );
};
