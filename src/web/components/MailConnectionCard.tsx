import React, { useEffect, useState } from 'react';
import { Mail, Loader2, CheckCircle2, AlertTriangle } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';

interface MailConfig {
  configured: boolean;
  sender: string;
  connectedEmail: string | null;
  canConnect: boolean;
}

/** Conexión de la cuenta de Gmail del negocio para enviar presupuestos automáticamente. */
export const MailConnectionCard: React.FC = () => {
  const [cfg, setCfg] = useState<MailConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = () => apiFetch<MailConfig>('/mail/config').then(setCfg).catch(() => setCfg(null));

  useEffect(() => {
    load();
    const params = new URLSearchParams(window.location.search);
    const g = params.get('gmail');
    if (g === 'ok') setMsg({ ok: true, text: 'Gmail conectado. Los presupuestos ya se pueden enviar automáticamente.' });
    if (g === 'error') setMsg({ ok: false, text: params.get('msg') || 'No se pudo conectar Gmail.' });
    if (g) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  const connect = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const { url } = await apiFetch<{ url: string }>('/mail/oauth/start');
      window.location.href = url;
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiClientError ? e.message : 'No se pudo iniciar la conexión.' });
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm('¿Desconectar Gmail? Los presupuestos dejarán de enviarse automáticamente.')) return;
    await apiFetch('/mail/disconnect', { method: 'POST' }).catch(() => undefined);
    load();
  };

  if (!cfg) return null;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="flex items-start gap-3">
        <div className="p-2 bg-orange-50 text-orange-600 rounded-lg">
          <Mail className="h-5 w-5" />
        </div>
        <div className="text-xs">
          <p className="font-bold text-slate-900 text-sm">Mail del negocio</p>
          {cfg.configured ? (
            <p className="text-slate-600">
              Conectado: <strong>{cfg.connectedEmail ?? cfg.sender}</strong>. Los presupuestos se envían desde esta cuenta.
            </p>
          ) : cfg.canConnect ? (
            <p className="text-slate-600">Conectá la cuenta de Gmail del negocio para enviar presupuestos automáticamente.</p>
          ) : (
            <p className="text-slate-500">Falta la configuración inicial de Google en el servidor (ver docs/mail-gmail.md).</p>
          )}
          {msg && (
            <p className={`mt-1 flex items-center gap-1 ${msg.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
              {msg.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
              <span>{msg.text}</span>
            </p>
          )}
        </div>
      </div>
      {cfg.canConnect && (
        <div className="flex gap-2">
          {cfg.configured && cfg.connectedEmail && (
            <button type="button" onClick={disconnect} className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold text-slate-700 cursor-pointer active:scale-96">
              Desconectar
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={connect}
            className="px-4 py-2 bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer active:scale-96"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
            <span>{cfg.configured ? 'Volver a conectar' : 'Conectar Gmail'}</span>
          </button>
        </div>
      )}
    </div>
  );
};
