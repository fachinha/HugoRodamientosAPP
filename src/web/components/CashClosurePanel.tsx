import React, { useEffect, useState } from 'react';
import { Lock, Loader2, AlertTriangle, Check, CheckCircle2, Clock, Monitor, RotateCcw, Trash2 } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS, parseMoneyToCents } from '../../shared/money';
import { formatDateTime } from '../../shared/time';
import { formatYmd } from '../../shared/accountAging';
import { canApproveCash } from '../../shared/roles';
import type { CashSummary, CashClosureRecord } from '../../shared/cash';
import { getTerminalId, setTerminalId } from '../offline/terminal';
import { useOfflineSync } from '../offline/OfflineSyncProvider';
import { useAuth } from '../context/AuthContext';
import { listOutbox, discardOutboxSale, type OutboxSale } from '../offline/outbox';

interface SyncIssue {
  id: number;
  saleId: number;
  kind: string;
  detail: string;
  terminalId: string | null;
  userName: string;
  createdAt: string;
}

const differenceText = (cents: number) =>
  cents === 0 ? 'Sin diferencia' : `${cents > 0 ? 'Sobran' : 'Faltan'} ${formatARS(Math.abs(cents))}`;
const differenceCls = (cents: number) => (cents === 0 ? 'text-slate-700' : cents > 0 ? 'text-emerald-700' : 'text-rose-700');

const money = (v: string) => Math.max(0, parseMoneyToCents(v || '0') ?? 0);
const inputCls = 'w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-sm font-mono bg-white focus:outline-none focus:border-orange-500';

export const CashClosurePanel: React.FC<{ date: string; isAdmin: boolean; refreshKey: number }> = ({ date, isAdmin, refreshKey }) => {
  const offline = useOfflineSync();
  const { user } = useAuth();
  const [terminal, setTerminal] = useState(getTerminalId());
  const [editingTerminal, setEditingTerminal] = useState(false);
  const [summary, setSummary] = useState<CashSummary | null>(null);
  const [opening, setOpening] = useState('');
  const [withdrawals, setWithdrawals] = useState('');
  const [counted, setCounted] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<OutboxSale[]>([]);
  const [issues, setIssues] = useState<SyncIssue[]>([]);
  const canApprove = canApproveCash(user);
  const [pending, setPending] = useState<CashClosureRecord[]>([]);

  const load = async () => {
    setError(null);
    try {
      setSummary(await apiFetch<CashSummary>(`/cash/summary?date=${date}&terminalId=${encodeURIComponent(terminal)}&userId=${user?.id ?? ''}`));
    } catch (e) {
      setSummary(null);
      if (!(e instanceof ApiClientError && e.code === 'NETWORK_ERROR')) setError((e as Error).message);
    }
    try {
      setFailed((await listOutbox()).filter((o) => o.status === 'error'));
    } catch {
      setFailed([]);
    }
    if (canApprove) {
      apiFetch<{ items: CashClosureRecord[] }>('/cash/closures/pending')
        .then((r) => setPending(r.items))
        .catch(() => setPending([]));
    }
    if (isAdmin) {
      apiFetch<{ items: SyncIssue[] }>('/sync-issues')
        .then((r) => setIssues(r.items))
        .catch(() => setIssues([]));
    }
  };

  useEffect(() => {
    load();
  }, [date, terminal, refreshKey, offline.pendingSales, offline.failedSales]);

  const myClosure: CashClosureRecord | undefined = summary?.closures.find((c) => c.terminalId === terminal && c.userId === user?.id);
  const expected = summary ? money(opening) + summary.cashSalesCents + summary.cashReceiptsCents - money(withdrawals) : 0;
  const difference = counted.trim() ? money(counted) - expected : null;

  const close = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch<CashClosureRecord>('/cash/closures', {
        method: 'POST',
        body: JSON.stringify({
          businessDate: date,
          terminalId: terminal,
          openingCents: money(opening),
          withdrawalsCents: money(withdrawals),
          countedCents: money(counted),
          notes: notes.trim() || null,
        }),
      });
      await load();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : 'No se pudo cerrar la caja.');
    } finally {
      setBusy(false);
    }
  };

  const resolveIssue = async (id: number) => {
    await apiFetch(`/sync-issues/${id}/resolve`, { method: 'POST' }).catch(() => undefined);
    setIssues((prev) => prev.filter((i) => i.id !== id));
  };

  return (
    <div className="space-y-4">
      {canApprove && pending.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-xl">
          <h3 className="px-4 pt-4 pb-3 text-sm font-bold text-slate-900 flex items-center gap-2">
            <Clock className="h-4 w-4 text-orange-600" />
            <span>Cierres que esperan el OK ({pending.length})</span>
          </h3>
          <ul className="divide-y divide-slate-100 border-t border-slate-100">
            {pending.map((c) => (
              <PendingClosure key={c.id} closure={c} own={c.userId === user?.id && user?.role !== 'admin'} onDone={load} />
            ))}
          </ul>
        </section>
      )}

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Lock className="h-4 w-4 text-orange-600" />
            <span>Cierre de caja</span>
          </h3>
          <div className="flex items-center gap-2 text-xs text-slate-600">
            <Monitor className="h-4 w-4 text-slate-400" />
            {editingTerminal ? (
              <input
                autoFocus
                defaultValue={terminal}
                onBlur={(e) => {
                  setTerminal(setTerminalId(e.target.value));
                  setEditingTerminal(false);
                }}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                className="px-2 py-1 border border-orange-400 rounded text-xs w-32"
              />
            ) : (
              <button type="button" onClick={() => setEditingTerminal(true)} className="font-semibold text-slate-800 underline decoration-dotted cursor-pointer">
                {terminal}
              </button>
            )}
          </div>
        </div>

        {!offline.online && <p className="text-xs text-amber-800">El cierre necesita conexión para leer las ventas de todas las PC.</p>}

        {summary && myClosure && (
          <div className={`flex items-start gap-2 p-3 rounded-lg text-xs ${myClosure.approvedAt ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}>
            {myClosure.approvedAt ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <Clock className="h-4 w-4 shrink-0" />}
            <span>
              Caja cerrada el {formatDateTime(myClosure.createdAt)}. Esperado {formatARS(myClosure.expectedCents)}, contado{' '}
              {formatARS(myClosure.countedCents)}, diferencia{' '}
              <strong className={myClosure.differenceCents === 0 ? '' : myClosure.differenceCents > 0 ? 'text-emerald-700' : 'text-rose-700'}>
                {formatARS(myClosure.differenceCents)}
              </strong>
              .
              <strong className="block mt-0.5">
                {myClosure.approvedAt
                  ? `Aprobado por ${myClosure.approvedByName} el ${formatDateTime(myClosure.approvedAt)}.`
                  : 'Falta el OK del dueño o del encargado.'}
              </strong>
              {myClosure.approvalNote && <span className="block">Nota: {myClosure.approvalNote}</span>}
            </span>
          </div>
        )}

        {summary && !myClosure && (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="space-y-0.5">
                <p className="text-slate-500">Ventas en efectivo (tuyas, en esta PC)</p>
                <p className="font-mono font-bold text-slate-900 text-sm">{formatARS(summary.cashSalesCents)}</p>
              </div>
              <div className="space-y-0.5">
                <p className="text-slate-500">Cobros de cta. cte. y señas en efectivo</p>
                <p className="font-mono font-bold text-slate-900 text-sm">{formatARS(summary.cashReceiptsCents)}</p>
              </div>
              <div className="space-y-0.5">
                <p className="text-slate-500">Ventas totales</p>
                <p className="font-mono font-bold text-slate-900 text-sm">
                  {formatARS(summary.totalCents)} · {summary.salesCount}
                </p>
              </div>
              <div className="space-y-0.5">
                <p className="text-slate-500">Hechas sin conexión</p>
                <p className="font-mono font-bold text-slate-900 text-sm">{summary.offlineSalesCount}</p>
              </div>
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <label className="space-y-0.5">
                <span className="text-[11px] font-semibold text-slate-500">Fondo inicial</span>
                <input value={opening} onChange={(e) => setOpening(e.target.value)} inputMode="decimal" placeholder="0" className={inputCls} />
              </label>
              <label className="space-y-0.5">
                <span className="text-[11px] font-semibold text-slate-500">Retiros / pagos con efectivo</span>
                <input value={withdrawals} onChange={(e) => setWithdrawals(e.target.value)} inputMode="decimal" placeholder="0" className={inputCls} />
              </label>
              <label className="space-y-0.5">
                <span className="text-[11px] font-semibold text-slate-500">Efectivo contado</span>
                <input value={counted} onChange={(e) => setCounted(e.target.value)} inputMode="decimal" placeholder="0" className={inputCls} />
              </label>
              <div className="space-y-0.5 text-xs">
                <p className="text-[11px] font-semibold text-slate-500">Esperado / diferencia</p>
                <p className="font-mono font-bold text-slate-900 text-sm">{formatARS(expected)}</p>
                {difference !== null && (
                  <p className={`font-mono font-bold ${difference === 0 ? 'text-slate-500' : difference > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                    {difference > 0 ? 'Sobra ' : difference < 0 ? 'Falta ' : 'Sin diferencia '}
                    {difference !== 0 ? formatARS(Math.abs(difference)) : ''}
                  </p>
                )}
              </div>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notas (ej: retiro para pagar flete)" className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-xs" />
              <button
                type="button"
                disabled={busy || !counted.trim() || !offline.online || offline.pendingSales > 0}
                onClick={close}
                className="px-5 py-2 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-96"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
                <span>Cerrar caja</span>
              </button>
            </div>
            {offline.pendingSales > 0 && (
              <p className="text-[11px] text-amber-800">Esperá a que suban las {offline.pendingSales} venta(s) hechas sin conexión antes de cerrar.</p>
            )}
          </>
        )}

        {summary && canApprove && summary.closures.length > 0 && (
          <div className="overflow-x-auto border-t border-slate-100 pt-3">
            <p className="text-[11px] font-semibold text-slate-500 mb-1.5">Cierres del día</p>
            <table className="w-full text-xs">
              <thead className="text-slate-400 text-[10px] uppercase">
                <tr>
                  <th className="text-left py-1">Cajero</th>
                  <th className="text-left py-1">PC</th>
                  <th className="text-right py-1">Esperado</th>
                  <th className="text-right py-1">Contado</th>
                  <th className="text-right py-1">Diferencia</th>
                  <th className="text-left py-1 pl-4">OK</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.closures.map((c) => (
                  <tr key={c.id}>
                    <td className="py-1">{c.userName}</td>
                    <td className="py-1">{c.terminalId}</td>
                    <td className="py-1 text-right font-mono">{formatARS(c.expectedCents)}</td>
                    <td className="py-1 text-right font-mono">{formatARS(c.countedCents)}</td>
                    <td className={`py-1 text-right font-mono font-bold ${c.differenceCents < 0 ? 'text-rose-700' : c.differenceCents > 0 ? 'text-emerald-700' : ''}`}>
                      {formatARS(c.differenceCents)}
                    </td>
                    <td className="py-1 pl-4">
                      {c.approvedAt ? (
                        <>
                          <span className="font-semibold text-emerald-700">{c.approvedByName}</span>
                          <span className="text-slate-500"> · {formatDateTime(c.approvedAt)}</span>
                          {c.approvalNote && <span className="block text-slate-500">{c.approvalNote}</span>}
                        </>
                      ) : (
                        <span className="font-semibold text-amber-800">Pendiente</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {error && (
          <p className="flex items-center gap-1.5 text-xs text-rose-700">
            <AlertTriangle className="h-4 w-4" />
            <span>{error}</span>
          </p>
        )}
      </div>

      {failed.length > 0 && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 space-y-2">
          <h3 className="text-sm font-bold text-rose-900">Ventas sin conexión que no se pudieron subir</h3>
          {failed.map((f) => (
            <div key={f.idempotencyKey} className="flex flex-wrap items-center justify-between gap-2 text-xs bg-white rounded-lg p-2.5 border border-rose-100">
              <div>
                <p className="font-semibold text-slate-900">
                  {formatDateTime(f.createdAt)} · {formatARS(f.totalCents)} · {f.userName}
                </p>
                <p className="text-rose-700">{f.lastError}</p>
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={async () => {
                    const { idbPut } = await import('../offline/idb');
                    await idbPut('outbox', { ...f, status: 'pending' });
                    await offline.syncNow();
                  }}
                  className="px-2.5 py-1 border border-slate-300 rounded text-[11px] font-semibold flex items-center gap-1 cursor-pointer active:scale-96"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Reintentar</span>
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (!window.confirm('¿Descartar esta venta? No se va a registrar en el sistema.')) return;
                      await discardOutboxSale(f.idempotencyKey);
                      await offline.refreshCounts();
                      load();
                    }}
                    className="px-2.5 py-1 border border-rose-300 text-rose-700 rounded text-[11px] font-semibold flex items-center gap-1 cursor-pointer active:scale-96"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>Descartar</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {isAdmin && issues.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-2">
          <h3 className="text-sm font-bold text-amber-900">Diferencias de stock y precio para revisar ({issues.length})</h3>
          {issues.slice(0, 50).map((i) => (
            <div key={i.id} className="flex items-start justify-between gap-2 text-xs bg-white rounded-lg p-2.5 border border-amber-100">
              <span className="text-slate-800">
                {i.detail}
                <span className="text-slate-400"> · {i.terminalId ?? 'PC'} · {i.userName}</span>
              </span>
              <button type="button" onClick={() => resolveIssue(i.id)} className="shrink-0 px-2.5 py-1 border border-slate-300 rounded text-[11px] font-semibold cursor-pointer active:scale-96">
                Revisado
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

/** Un cierre para revisar: de dónde sale lo esperado, lo contado y el botón para dar el OK. */
const PendingClosure: React.FC<{ closure: CashClosureRecord; own: boolean; onDone: () => Promise<void> }> = ({ closure: c, own, onDone }) => {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/cash/closures/${c.id}/approve`, { method: 'POST', body: JSON.stringify({ note: note.trim() || null }) });
      await onDone();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : 'No se pudo aprobar el cierre.');
      setBusy(false);
    }
  };

  const rows: [string, string][] = [
    ['Fondo inicial', formatARS(c.openingCents)],
    ['Ventas en efectivo', formatARS(c.cashSalesCents)],
    ['Cta. cte. y señas', formatARS(c.cashReceiptsCents)],
    ['Retiros', c.withdrawalsCents ? `- ${formatARS(c.withdrawalsCents)}` : formatARS(0)],
    ['Esperado', formatARS(c.expectedCents)],
    ['Contado', formatARS(c.countedCents)],
  ];

  return (
    <li className="p-4 space-y-3 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-semibold text-slate-900">
          {c.userName} · {formatYmd(c.businessDate)} · {c.terminalId}
        </p>
        <p className={`text-sm font-bold ${differenceCls(c.differenceCents)}`}>{differenceText(c.differenceCents)}</p>
      </div>
      <dl className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-slate-500">{label}</dt>
            <dd className="font-mono font-semibold text-slate-900">{value}</dd>
          </div>
        ))}
      </dl>
      {c.notes && <p className="text-slate-700">Nota del cajero: {c.notes}</p>}
      {own ? (
        <p className="text-slate-600">Es tu propio cierre: lo tiene que aprobar el dueño u otro encargado.</p>
      ) : (
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            aria-label="Nota de la revisión"
            placeholder="Nota (opcional): se recontó, se descuenta del fondo..."
            className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-orange-500"
          />
          <button
            type="button"
            disabled={busy}
            onClick={approve}
            className="px-5 py-2 bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-96"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            <span>Dar el OK</span>
          </button>
        </div>
      )}
      {error && <p className="text-rose-700">{error}</p>}
    </li>
  );
};
