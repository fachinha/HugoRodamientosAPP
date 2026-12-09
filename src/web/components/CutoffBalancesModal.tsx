import React, { useState } from 'react';
import * as XLSX from 'xlsx';
import { X, Upload, Loader2, CheckCircle2, AlertTriangle, Scale } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS, parseMoneyToCents } from '../../shared/money';
import type { CutoffBalancesResult } from '../../shared/current-accounts';

interface ParsedRow {
  legacyId: string | number | null;
  name: string;
  cuit: string | null;
  balanceCents: number;
}

/**
 * Lee el listado "Saldos de Cuenta Corriente de Clientes" exportado de GestionFE10
 * (columnas Cliente, Nombre, Saldo, ..., CUIT). Acepta .xls viejo, .xlsx o .csv.
 */
function parseGestionFeBalances(data: ArrayBuffer): ParsedRow[] {
  const wb = XLSX.read(data, { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: null });
  const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
  const headerIdx = matrix.findIndex((r) => r.some((c) => norm(c) === 'nombre') && r.some((c) => norm(c) === 'saldo'));
  if (headerIdx < 0) throw new Error('No encontré las columnas "Nombre" y "Saldo" en la planilla.');
  const header = matrix[headerIdx].map(norm);
  const col = (n: string) => header.indexOf(n);
  const iId = col('cliente');
  const iName = col('nombre');
  const iSaldo = col('saldo');
  const iCuit = col('cuit');
  const rows: ParsedRow[] = [];
  for (const r of matrix.slice(headerIdx + 1)) {
    const name = String(r[iName] ?? '').trim();
    if (!name || name.toLowerCase() === 'consumidor final') continue;
    const raw = r[iSaldo];
    const cents = typeof raw === 'number' ? Math.round(raw * 100) : parseMoneyToCents(String(raw ?? ''));
    if (cents === null || Number.isNaN(cents)) continue;
    rows.push({
      legacyId: iId >= 0 ? ((r[iId] as string | number | null) ?? null) : null,
      name: name.slice(0, 150),
      cuit: iCuit >= 0 && r[iCuit] ? String(r[iCuit]).trim().slice(0, 25) : null,
      balanceCents: cents,
    });
  }
  return rows;
}

const todayIso = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

export const CutoffBalancesModal: React.FC<{ onClose: () => void; onApplied: () => void }> = ({ onClose, onApplied }) => {
  const [rows, setRows] = useState<ParsedRow[]>([]);
  const [fileName, setFileName] = useState('');
  const [cutoffDate, setCutoffDate] = useState(todayIso());
  const [preview, setPreview] = useState<CutoffBalancesResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const onFile = async (file: File) => {
    setError(null);
    setPreview(null);
    try {
      const parsed = parseGestionFeBalances(await file.arrayBuffer());
      if (parsed.length === 0) throw new Error('La planilla no tiene clientes con saldo.');
      setRows(parsed);
      setFileName(file.name);
    } catch (e) {
      setRows([]);
      setError((e as Error).message);
    }
  };

  const run = async (commit: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<CutoffBalancesResult>('/current-accounts/cutoff-balances', {
        method: 'POST',
        body: JSON.stringify({ cutoffDate, commit, rows }),
      });
      setPreview(res);
      if (commit) onApplied();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : 'No se pudo procesar la planilla.');
    } finally {
      setBusy(false);
    }
  };

  const changes = preview?.rows.filter((r) => r.action !== 'none') ?? [];
  const visible = showAll ? preview?.rows ?? [] : changes;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-stretch md:items-center justify-center p-0 md:p-4 z-50">
      <div className="bg-white md:rounded-2xl shadow-2xl w-full max-w-4xl flex flex-col h-full md:h-auto md:max-h-[92vh]">
        <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Scale className="h-5 w-5 text-orange-600" />
            <h3 className="text-base font-bold text-slate-900">Saldos de corte desde GestionFE</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg active:scale-96 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          <p className="text-xs text-slate-600">
            En GestionFE exportá <strong>Saldos de Cuenta Corriente de Clientes</strong> a Excel el día del cambio. El sistema compara
            cada saldo con el actual y registra solo la diferencia como ajuste. Si lo aplicás dos veces no duplica nada.
          </p>
          <div className="grid sm:grid-cols-3 gap-3">
            <label className="sm:col-span-2 flex items-center gap-2 px-3 py-2.5 border-2 border-dashed border-slate-300 rounded-xl text-xs text-slate-600 cursor-pointer hover:border-orange-400">
              <Upload className="h-4 w-4 text-orange-600" />
              <span className="truncate">{fileName || 'Elegí el .xls / .xlsx exportado de GestionFE'}</span>
              <input type="file" accept=".xls,.xlsx,.csv" className="hidden" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
            </label>
            <label className="space-y-0.5">
              <span className="text-[11px] font-semibold text-slate-500">Fecha de los saldos</span>
              <input type="date" value={cutoffDate} onChange={(e) => setCutoffDate(e.target.value)} className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs" />
            </label>
          </div>

          {rows.length > 0 && !preview && (
            <p className="text-xs text-slate-700">
              {rows.length} clientes leídos · Saldo total a cobrar según GestionFE:{' '}
              <strong>{formatARS(rows.reduce((a, r) => a + Math.max(0, r.balanceCents), 0))}</strong>
            </p>
          )}

          {preview && (
            <div className="space-y-2">
              <div className={`flex items-start gap-2 p-3 rounded-xl text-xs ${preview.committed ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}>
                {preview.committed ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <AlertTriangle className="h-4 w-4 shrink-0" />}
                <span>
                  {preview.committed ? 'Ajustes aplicados. ' : 'Vista previa, todavía no se guardó nada. '}
                  {preview.totals.adjustmentsCount} clientes con ajuste
                  {preview.totals.newCustomers > 0 ? ` (${preview.totals.newCustomers} clientes nuevos)` : ''} · A cobrar al corte:{' '}
                  <strong>{formatARS(preview.totals.targetReceivableCents)}</strong>
                </span>
              </div>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
                <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
                <span>Mostrar también los que ya coinciden</span>
              </label>
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-500 text-[11px] uppercase">
                    <tr>
                      <th className="px-3 py-2 text-left">Cliente</th>
                      <th className="px-3 py-2 text-left">Coincidencia</th>
                      <th className="px-3 py-2 text-right">Saldo actual</th>
                      <th className="px-3 py-2 text-right">Saldo GestionFE</th>
                      <th className="px-3 py-2 text-right">Ajuste</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visible.slice(0, 500).map((r, i) => (
                      <tr key={`${r.name}-${i}`}>
                        <td className="px-3 py-1.5 font-medium text-slate-900">{r.name}</td>
                        <td className="px-3 py-1.5 text-slate-500">
                          {r.matchedBy === 'cuit' ? 'Por CUIT' : r.matchedBy === 'name' ? 'Por nombre' : 'Cliente nuevo'}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono">{formatARS(r.currentBalanceCents)}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{formatARS(r.targetBalanceCents)}</td>
                        <td className={`px-3 py-1.5 text-right font-mono font-bold ${r.adjustmentCents > 0 ? 'text-rose-700' : r.adjustmentCents < 0 ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {r.action === 'none' ? '-' : formatARS(r.adjustmentCents)}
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
            disabled={rows.length === 0 || busy}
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
            <span>Aplicar ajustes</span>
          </button>
        </div>
      </div>
    </div>
  );
};
