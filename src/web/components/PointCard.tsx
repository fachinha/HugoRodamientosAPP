import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Smartphone } from 'lucide-react';
import { apiFetch } from '../api/client';
import type { PointConfig, PointTerminal } from '../../shared/point';

const btn =
  'inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer active:scale-96';

/** "NEWLAND_N950__N950NCB801293324" se muestra como "N950 · N950NCB801293324". */
const terminalName = (id: string) => {
  const [type, serial] = id.split('__');
  return serial ? `${type.split('_').pop()} · ${serial}` : id;
};

/** Vincula el posnet Point Smart de Mercado Pago con la caja. */
export const PointCard: React.FC = () => {
  const [config, setConfig] = useState<PointConfig | null>(null);
  const [terminals, setTerminals] = useState<PointTerminal[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const cfg = await apiFetch<PointConfig>('/point/config');
      setConfig(cfg);
      if (cfg.hasToken) setTerminals((await apiFetch<{ items: PointTerminal[] }>('/point/terminals')).items);
    } catch (err: any) {
      setError(err?.message || 'No se pudo consultar Mercado Pago.');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const select = async (terminalId: string | null) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const cfg = await apiFetch<PointConfig>('/point/terminal', { method: 'PUT', body: JSON.stringify({ terminalId }) });
      setNotice(cfg.warning ?? (terminalId ? 'Quedó vinculado. Apagá y prendé el posnet para que tome el cambio.' : 'Quedó desvinculado. Apagá y prendé el posnet para volver a cobrar suelto.'));
      await load();
    } catch (err: any) {
      setError(err?.message || 'No se pudo vincular.');
      setBusy(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-5 rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Posnet de Mercado Pago</h2>
          <p className="mt-1 text-sm text-slate-600">
            Con el posnet vinculado, al cobrar con Mercado Pago el importe aparece solo en la pantalla y la venta se registra cuando se aprueba.
          </p>
        </div>
        <button type="button" className={btn} disabled={busy} onClick={load}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          Actualizar
        </button>
      </div>

      {config && !config.hasToken && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          Falta cargar el Access Token de Mercado Pago en el servidor. Mientras tanto se cobra como siempre.
        </p>
      )}

      {terminals && terminals.length === 0 && (
        <p className="text-sm text-slate-700">
          No aparece ningún posnet en esta cuenta. Prendelo, escaneá su QR con la app de Mercado Pago y elegí la sucursal y la caja. Después tocá Actualizar.
        </p>
      )}

      {terminals && terminals.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
          {terminals.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <Smartphone className="h-5 w-5 shrink-0 text-slate-500" />
                <div className="min-w-0">
                  <p className="break-all text-sm font-semibold text-slate-900">{terminalName(t.id)}</p>
                  <p className={`text-sm ${t.selected && t.mode === 'PDV' ? 'text-emerald-700' : 'text-slate-600'}`}>
                    {t.selected ? (t.mode === 'PDV' ? 'Vinculado a la caja' : 'Elegido, pero no está en modo Punto de Venta: vinculalo de nuevo') : 'Sin vincular'}
                  </p>
                </div>
              </div>
              {t.selected && t.mode === 'PDV' ? (
                <button type="button" className={btn} disabled={busy} onClick={() => select(null)}>
                  Desvincular
                </button>
              ) : (
                <button type="button" className={btn} disabled={busy} onClick={() => select(t.id)}>
                  Vincular
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {notice && (
        <p role="status" className="flex items-start gap-2 text-sm text-slate-900">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="flex items-start gap-2 text-sm text-rose-700">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
};
