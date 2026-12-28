import React, { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { KeyRound, Loader2, Trash2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatDateTime } from '../../shared/time';
import {
  AUTH_CODE_MODE_LABELS,
  AUTHORIZED_CHANGE_LABELS,
  SINGLE_CODE_MINUTES,
  type AuthCodeItem,
  type AuthCodeMode,
  type AuthorizedChange,
} from '../../shared/authCodes';

const MODE_HELP: Record<AuthCodeMode, string> = {
  single: `Sirve para una sola operación. Se carga dentro de los ${SINGLE_CODE_MINUTES} minutos.`,
  day: 'Quien lo carga puede hacer cambios hasta que termine el día. Se puede anular antes.',
};

/** Códigos que dan el encargado, el administrativo, el dueño y los administradores, y qué se cambió con ellos. */
export const AuthCodesPage: React.FC = () => {
  const [active, setActive] = useState<AuthCodeItem[]>([]);
  const [history, setHistory] = useState<AuthorizedChange[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState<AuthCodeMode | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const r = await apiFetch<{ active: AuthCodeItem[]; history: AuthorizedChange[] }>('/auth-codes');
      setActive(r.active);
      setHistory(r.history);
    } catch (err: any) {
      setError(err?.message || 'No se pudieron cargar los códigos.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15000);
    return () => window.clearInterval(t);
  }, []);

  const create = async (mode: AuthCodeMode) => {
    setCreating(mode);
    setError(null);
    try {
      await apiFetch('/auth-codes', { method: 'POST', body: JSON.stringify({ mode }) });
      await load();
    } catch (err: any) {
      setError(err?.message || 'No se pudo generar el código.');
    } finally {
      setCreating(null);
    }
  };

  const revoke = async (c: AuthCodeItem) => {
    if (!window.confirm(`¿Anular el código ${c.code}? Deja de servir en el momento.`)) return;
    try {
      await apiFetch(`/auth-codes/${c.id}`, { method: 'DELETE' });
      await load();
    } catch (err: any) {
      setError(err?.message || 'No se pudo anular.');
    }
  };

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Códigos</h1>

      {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}

      <section className="grid gap-3 sm:grid-cols-2">
        {(['single', 'day'] as const).map((mode) => (
          <div key={mode} className="rounded-xl border border-slate-200 bg-white p-4 flex flex-col gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">{AUTH_CODE_MODE_LABELS[mode]}</h2>
              <p className="text-sm text-slate-600 mt-1">{MODE_HELP[mode]}</p>
            </div>
            <button
              type="button"
              onClick={() => create(mode)}
              disabled={creating !== null}
              className={`mt-auto inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold cursor-pointer active:scale-96 transition disabled:opacity-50 ${
                mode === 'single' ? 'bg-orange-600 text-white hover:bg-orange-700' : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
              }`}
            >
              {creating === mode ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
              Generar código
            </button>
          </div>
        ))}
      </section>

      {active.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-900">Códigos para usar</h2>
          <ul className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-100">
            {active.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-5 gap-y-1 px-4 py-3">
                <span className="font-mono text-3xl font-bold tracking-widest text-slate-900 select-all">
                  {c.code.slice(0, 3)} {c.code.slice(3)}
                </span>
                <span className="text-sm text-slate-600 flex-1 min-w-[180px]">
                  {AUTH_CODE_MODE_LABELS[c.mode]} · vence {formatDateTime(c.expiresAt)}
                  {c.usedBy.length > 0 && <span className="block text-slate-500">Lo cargó: {c.usedBy.join(', ')}</span>}
                </span>
                <button
                  type="button"
                  onClick={() => revoke(c)}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-rose-700 hover:bg-rose-50 cursor-pointer active:scale-96"
                >
                  <Trash2 className="h-4 w-4" />
                  Anular
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-base font-semibold text-slate-900">Qué se cambió</h2>
        <div className="rounded-xl border border-slate-200 bg-white overflow-x-auto">
          {loading ? (
            <p className="p-6 text-sm text-slate-500 flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Cargando...
            </p>
          ) : history.length === 0 ? (
            <p className="p-6 text-sm text-slate-500">Todavía no se cambió ningún precio ni movimiento.</p>
          ) : (
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Cuándo</th>
                  <th className="px-4 py-2.5 font-medium">Qué</th>
                  <th className="px-4 py-2.5 font-medium">Lo cambió</th>
                  <th className="px-4 py-2.5 font-medium">Autorizó</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {history.map((h) => {
                  const stillOld = h.kind === 'price' && h.listPriceCents !== null && h.currentPriceCents === h.listPriceCents;
                  return (
                    <tr key={h.id} className="align-top">
                      <td className="px-4 py-2.5 whitespace-nowrap text-slate-600">{formatDateTime(h.createdAt)}</td>
                      <td className="px-4 py-2.5 text-slate-900">
                        <span className="block">
                          <span className="font-medium">{AUTHORIZED_CHANGE_LABELS[h.kind]}:</span> {h.summary}
                        </span>
                        {h.kind === 'price' && h.newPriceCents !== null && (
                          <span className="block text-slate-600">
                            Lista {formatARS(h.listPriceCents ?? 0)}, se usó <strong className="text-slate-900">{formatARS(h.newPriceCents)}</strong>
                            {stillOld && h.productSku && (
                              <Link to={`/products?q=${encodeURIComponent(h.productSku)}`} className="ml-2 text-orange-700 underline underline-offset-2">
                                Corregir en Productos
                              </Link>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-slate-700">{h.userName}</td>
                      <td className="px-4 py-2.5 text-slate-700">{h.withCode ? `${h.approverName} (código)` : h.approverName}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
};
