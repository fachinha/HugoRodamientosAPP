import React, { useState } from 'react';
import * as XLSX from 'xlsx';
import { X, Upload, Loader2, CheckCircle2, AlertTriangle, FileStack } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS } from '../../shared/money';
import {
  tableToCutoffDocuments,
  type CutoffDocumentRow,
  type CutoffDocumentsResult,
} from '../../shared/cutoffDocuments';

/** Lee el CSV/Excel de comprobantes con saldo. El CSV se lee como texto para que las fechas no se vuelvan números. */
async function readTable(file: File): Promise<unknown[][]> {
  const isCsv = /\.(csv|txt)$/i.test(file.name);
  const wb = isCsv
    ? XLSX.read(await file.text(), { type: 'string', raw: true })
    : XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: !isCsv, defval: null });
}

const MATCH_LABEL: Record<string, string> = {
  code: 'Por N° de cliente',
  cuit: 'Por CUIT',
  name: 'Por nombre',
  new: 'Cliente nuevo',
};

export const CutoffDocumentsModal: React.FC<{ onClose: () => void; onApplied: () => void }> = ({ onClose, onApplied }) => {
  const [rows, setRows] = useState<CutoffDocumentRow[]>([]);
  const [skipped, setSkipped] = useState({ invalid: 0, finalConsumer: 0 });
  const [fileName, setFileName] = useState('');
  const [cutoffDate, setCutoffDate] = useState('');
  const [excludeBefore, setExcludeBefore] = useState('');
  const [preview, setPreview] = useState<CutoffDocumentsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [appliedSummary, setAppliedSummary] = useState<string | null>(null);

  const onFile = async (file: File) => {
    setError(null);
    setPreview(null);
    try {
      const { rows: parsed, invalid, skippedFinalConsumer } = tableToCutoffDocuments(await readTable(file));
      if (parsed.length === 0) throw new Error('El archivo no tiene comprobantes con saldo.');
      setRows(parsed);
      setSkipped({ invalid, finalConsumer: skippedFinalConsumer });
      setFileName(file.name);
      // La fecha del corte por defecto: el comprobante más nuevo del archivo.
      if (!cutoffDate) setCutoffDate(parsed.reduce((max, r) => (r.date > max ? r.date : max), parsed[0].date));
    } catch (e) {
      setRows([]);
      setError((e as Error).message);
    }
  };

  const run = async (commit: boolean) => {
    if (commit) {
      const ok = window.confirm(
        'Se van a cargar los comprobantes y a anular los saldos migrados antes (quedan en el historial como "ANU-..."). ¿Seguimos?',
      );
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    setAppliedSummary(null);
    const call = (doCommit: boolean) =>
      apiFetch<CutoffDocumentsResult>('/current-accounts/cutoff-documents', {
        method: 'POST',
        body: JSON.stringify({ cutoffDate, excludeBefore: excludeBefore || null, commit: doCommit, rows }),
      });
    try {
      if (!commit) {
        setPreview(await call(false));
        return;
      }
      // El servidor guarda por partes: se repite hasta que no falte ningún cliente (repetir no duplica).
      let documents = 0;
      let replaced = 0;
      let steps = 0;
      let res = await call(true);
      for (;;) {
        steps += 1;
        documents += res.totals.documents;
        replaced += res.totals.replacedMovements;
        if (res.totals.remainingCustomers <= 0) break;
        if (steps >= 40) throw new Error('El corte no terminó de guardarse. Tocá "Aplicar corte" de nuevo: lo que ya se guardó no se duplica.');
        setProgress(`Guardando por partes… faltan ${res.totals.remainingCustomers} clientes.`);
        res = await call(true);
      }
      setProgress('Verificando…');
      const check = await call(false);
      setPreview({ ...check, committed: true });
      const pendingAfter = check.totals.documents + check.totals.replacedMovements;
      if (pendingAfter > 0) {
        setError(`Quedaron ${check.totals.documents} comprobantes y ${check.totals.replacedMovements} saldos sin procesar. Tocá "Aplicar corte" de nuevo.`);
      } else {
        setAppliedSummary(
          `Corte aplicado completo: se cargaron ${documents} comprobantes y se anularon ${replaced} saldos migrados${steps > 1 ? ` (en ${steps} partes)` : ''}. No queda nada pendiente.`,
        );
      }
      onApplied();
    } catch (e) {
      setError(e instanceof ApiClientError || e instanceof Error ? e.message : 'No se pudo procesar el archivo.');
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const fileTotal = rows.reduce((a, r) => a + r.balanceCents, 0);
  const resultingTotal = preview?.customers.reduce((a, c) => a + c.resultingBalanceCents, 0) ?? 0;
  const currentTotal = preview?.customers.reduce((a, c) => a + c.currentBalanceCents, 0) ?? 0;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-stretch md:items-center justify-center p-0 md:p-4 z-50">
      <div className="bg-white md:rounded-2xl shadow-2xl w-full max-w-5xl flex flex-col h-full md:h-auto md:max-h-[92vh]">
        <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileStack className="h-5 w-5 text-orange-600" />
            <h3 className="text-base font-bold text-slate-900">Corte por comprobante desde GestionFE</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg active:scale-96 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          <p className="text-xs text-slate-600">
            Cargá el archivo de <strong>comprobantes con saldo</strong> que arma la PC1. Cada comprobante entra con su fecha original, así la
            antigüedad de la deuda arranca bien. Los saldos que se migraron antes como un único importe por cliente se anulan (quedan en el
            historial). Si lo aplicás dos veces no duplica nada.
          </p>
          <div className="grid sm:grid-cols-4 gap-3">
            <label className="sm:col-span-2 flex items-center gap-2 px-3 py-2.5 border-2 border-dashed border-slate-300 rounded-xl text-xs text-slate-600 cursor-pointer hover:border-orange-400">
              <Upload className="h-4 w-4 text-orange-600" />
              <span className="truncate">{fileName || 'Elegí el .csv de comprobantes con saldo'}</span>
              <input type="file" accept=".csv,.txt,.xls,.xlsx" className="hidden" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
            </label>
            <label className="space-y-0.5">
              <span className="text-[11px] font-semibold text-slate-500">Fecha de la copia de GestionFE</span>
              <input type="date" value={cutoffDate} onChange={(e) => setCutoffDate(e.target.value)} className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs" />
            </label>
            <label className="space-y-0.5">
              <span className="text-[11px] font-semibold text-slate-500">No cargar anteriores a (opcional)</span>
              <input
                type="date"
                value={excludeBefore}
                onChange={(e) => {
                  setExcludeBefore(e.target.value);
                  setPreview(null);
                }}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs"
              />
            </label>
          </div>

          {rows.length > 0 && !preview && (
            <p className="text-xs text-slate-700">
              {rows.length} comprobantes de {new Set(rows.map((r) => r.customerCode ?? r.customerName)).size} clientes · Saldo neto:{' '}
              <strong>{formatARS(fileTotal)}</strong>
              {skipped.finalConsumer > 0 && ` · ${skipped.finalConsumer} de Consumidor Final no se cargan`}
              {skipped.invalid > 0 && ` · ${skipped.invalid} filas con datos que no se pudieron leer`}
            </p>
          )}

          {progress && (
            <p className="flex items-center gap-2 text-xs text-slate-600">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {progress}
            </p>
          )}

          {preview && (
            <div className="space-y-2">
              <div className={`flex items-start gap-2 p-3 rounded-xl text-xs ${preview.committed ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}>
                {preview.committed ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <AlertTriangle className="h-4 w-4 shrink-0" />}
                <div className="space-y-0.5">
                  <p className="font-semibold">{preview.committed ? (appliedSummary ?? 'Corte aplicado.') : 'Vista previa, todavía no se guardó nada.'}</p>
                  <p>
                    Se cargan {preview.totals.documents} comprobantes por {formatARS(preview.totals.importBalanceCents)}
                    {preview.totals.excludedDocuments > 0 && ` (${preview.totals.excludedDocuments} quedan afuera por la fecha)`}
                    {preview.totals.alreadyImported > 0 && ` · ${preview.totals.alreadyImported} ya estaban cargados`}
                    {preview.totals.newCustomers > 0 && ` · ${preview.totals.newCustomers} clientes nuevos`}.
                  </p>
                  <p>
                    Se anulan {preview.totals.replacedMovements} saldos migrados por {formatARS(preview.totals.replacedCents)}
                    {preview.totals.clearedCustomers > 0 && `; ${preview.totals.clearedCustomers} clientes que no están en el archivo quedan en cero`}.
                  </p>
                  <p>
                    Saldo total: <strong>{formatARS(currentTotal)}</strong> hoy → <strong>{formatARS(resultingTotal)}</strong> después del corte.
                  </p>
                </div>
              </div>
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-500 text-[11px] uppercase">
                    <tr>
                      <th className="px-3 py-2 text-left">Cliente</th>
                      <th className="px-3 py-2 text-left">Coincidencia</th>
                      <th className="px-3 py-2 text-right">Saldo hoy</th>
                      <th className="px-3 py-2 text-right">Se anula</th>
                      <th className="px-3 py-2 text-right">Comprobantes</th>
                      <th className="px-3 py-2 text-right">Queda</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {preview.customers.slice(0, 600).map((c, i) => (
                      <tr key={`${c.name}-${i}`}>
                        <td className="px-3 py-1.5 font-medium text-slate-900">
                          {c.name}
                          {c.customerCode !== null && <span className="text-slate-400 font-normal"> #{c.customerCode}</span>}
                        </td>
                        <td className="px-3 py-1.5 text-slate-500">{c.documents === 0 && c.replacedCents !== 0 ? 'No está en el archivo' : MATCH_LABEL[c.matchedBy]}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{formatARS(c.currentBalanceCents)}</td>
                        <td className="px-3 py-1.5 text-right font-mono text-slate-500">{c.replacedCents ? formatARS(c.replacedCents) : '-'}</td>
                        <td className="px-3 py-1.5 text-right font-mono">
                          {c.documents > 0 ? `${c.documents} · ${formatARS(c.importBalanceCents)}` : '-'}
                        </td>
                        <td className={`px-3 py-1.5 text-right font-mono font-bold ${c.resultingBalanceCents > 0 ? 'text-rose-700' : c.resultingBalanceCents < 0 ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {formatARS(c.resultingBalanceCents)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {error && (
            <p className="flex items-center gap-1.5 text-xs text-rose-700">
              <AlertTriangle className="h-4 w-4" />
              <span>{error}</span>
            </p>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 border border-slate-300 rounded-xl text-xs font-medium text-slate-700 active:scale-96 cursor-pointer">
            Cerrar
          </button>
          <button
            type="button"
            disabled={rows.length === 0 || !cutoffDate || busy}
            onClick={() => run(false)}
            className="px-4 py-2 bg-white border border-orange-300 text-orange-700 rounded-xl text-xs font-semibold disabled:opacity-50 active:scale-96 cursor-pointer"
          >
            Ver vista previa
          </button>
          <button
            type="button"
            disabled={!preview || preview.committed || busy}
            onClick={() => run(true)}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 active:scale-96 cursor-pointer"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            <span>Aplicar corte</span>
          </button>
        </div>
      </div>
    </div>
  );
};
