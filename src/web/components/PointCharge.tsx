import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Smartphone } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatDateTime } from '../../shared/time';
import { isPointFailed, isPointLive, pointFailureText, type PointCharge } from '../../shared/point';
import type { SaleDetail } from '../../worker/services/sales.service';

/** Pide el cobro. Un corte acá no puede terminar en venta sin conexión: el pedido pudo haber llegado al posnet. */
export async function sendToPoint(sale: object): Promise<PointCharge> {
  try {
    return await apiFetch<PointCharge>('/point/charges', { method: 'POST', body: JSON.stringify({ sale }) });
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'NETWORK_ERROR') {
      throw new Error('Se cortó la conexión al mandar el cobro. Mirá el posnet: si aparece el importe, cancelalo ahí antes de cobrar de otra forma.');
    }
    throw err;
  }
}

const btn = 'inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold transition cursor-pointer active:scale-96 disabled:opacity-60';
const secondary = `${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`;
const primary = `${btn} bg-orange-600 text-white hover:bg-orange-700`;

/** Espera el resultado del posnet y registra la venta apenas se aprueba. */
export const PointChargeDialog: React.FC<{
  initial: PointCharge;
  /** Permisos de esta venta (precio o descuento autorizado). */
  tokens: object;
  onDone: (sale: SaleDetail | null, message?: string) => void;
}> = ({ initial, tokens, onDone }) => {
  const [charge, setCharge] = useState(initial);
  const [cancelling, setCancelling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const registering = useRef(false);

  // Consulta mientras el cobro sigue vivo; un corte de internet no lo termina.
  useEffect(() => {
    if (!isPointLive(charge.status)) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      try {
        const next = await apiFetch<PointCharge>(`/point/charges/${charge.id}`);
        if (stop) return;
        setCharge(next);
        setError(null);
      } catch (err: any) {
        if (!stop) setError(err?.message || 'No se pudo consultar el cobro.');
      }
      if (!stop) timer = window.setTimeout(tick, 2500);
    };
    timer = window.setTimeout(tick, 1500);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [charge.id, isPointLive(charge.status)]);

  const register = async () => {
    if (registering.current) return;
    registering.current = true;
    setBusy(true);
    setError(null);
    try {
      onDone(await apiFetch<SaleDetail>(`/point/charges/${charge.id}/complete`, { method: 'POST', body: JSON.stringify(tokens) }));
    } catch (err: any) {
      setError(err?.message || 'No se pudo registrar la venta.');
      setBusy(false);
    } finally {
      registering.current = false;
    }
  };

  useEffect(() => {
    if (charge.status === 'processed') void register();
    else if (isPointFailed(charge.status)) onDone(null, `${pointFailureText(charge.status, charge.statusDetail)} La venta no se registró.`);
    else if (charge.status === 'refunded') onDone(null, 'Ese cobro se devolvió desde Mercado Pago. La venta no se registró.');
  }, [charge.status]);

  const act = async (path: string, body?: object) => {
    setBusy(true);
    setError(null);
    try {
      setCharge(await apiFetch<PointCharge>(`/point/charges/${charge.id}/${path}`, { method: 'POST', body: body ? JSON.stringify(body) : undefined }));
      if (path === 'cancel') setCancelling(true);
    } catch (err: any) {
      setError(err?.message || 'No se pudo hacer.');
    } finally {
      setBusy(false);
    }
  };

  const paid = charge.status === 'processed';
  const check = charge.status === 'action_required';
  const text = paid
    ? 'Registrando la venta...'
    : check
      ? 'Mercado Pago no pudo confirmar el resultado. Mirá la pantalla del posnet: ¿se aprobó el pago?'
      : cancelling
        ? 'Cancelando el cobro. Si el posnet sigue mostrando el importe, cancelalo ahí.'
        : charge.status === 'sending'
          ? 'Mandando el importe. Si tarda, mirá si apareció en el posnet.'
          : 'El importe ya está en el posnet. El cliente puede pagar con tarjeta o QR.';

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4 no-print">
      <div role="dialog" aria-modal="true" aria-labelledby="point-title" className="w-full max-w-md space-y-4 rounded-xl bg-white p-6 text-center shadow-2xl">
        <div className={`mx-auto flex h-14 w-14 items-center justify-center rounded-full ${paid ? 'bg-emerald-100 text-emerald-700' : check ? 'bg-amber-100 text-amber-700' : 'bg-orange-100 text-orange-700'}`}>
          {paid ? <CheckCircle2 className="h-7 w-7" /> : check ? <AlertTriangle className="h-7 w-7" /> : <Smartphone className="h-7 w-7 animate-pulse" />}
        </div>
        <div className="space-y-1">
          <h3 id="point-title" className="text-lg font-semibold text-slate-900">{paid ? 'Pago aprobado' : check ? 'Revisá el posnet' : 'Cobrando en el posnet'}</h3>
          <p className="text-3xl font-bold tabular text-slate-900">{formatARS(charge.amountCents)}</p>
          {paid && charge.methodLabel && <p className="text-sm text-slate-700">{charge.methodLabel}</p>}
        </div>
        <p role="status" className="text-sm text-slate-700">{paid && error ? 'El cliente ya pagó. No vuelvas a cobrarle.' : text}</p>
        {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}

        {check ? (
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => act('resolve', { approved: false })} className={`${secondary} flex-1`}>
              No se cobró
            </button>
            <button type="button" disabled={busy} onClick={() => act('resolve', { approved: true })} className={`${primary} flex-1`}>
              Se aprobó
            </button>
          </div>
        ) : paid ? (
          error && (
            <div className="flex gap-2">
              <button type="button" onClick={() => onDone(null, 'El pago está aprobado, pero falta registrar la venta. Quedó arriba, en "Cobros del posnet".')} className={`${secondary} flex-1`}>
                Dejarlo pendiente
              </button>
              <button type="button" disabled={busy} onClick={register} className={`${primary} flex-1`}>
                Reintentar
              </button>
            </div>
          )
        ) : (
          <button type="button" disabled={busy || cancelling} onClick={() => act('cancel')} className={`${secondary} w-full`}>
            {(busy || cancelling) && <Loader2 className="h-4 w-4 animate-spin" />}
            Cancelar el cobro
          </button>
        )}
      </div>
    </div>
  );
};

/** Cobros que quedaron a medias (se cerró la página, se cortó internet): se registran o se devuelven. */
export const PointOpenCharges: React.FC<{
  refresh: number;
  hiddenId: number | null;
  /** Hay un cobro en marcha en esta pantalla. */
  paused: boolean;
  onOpen: (charge: PointCharge) => void;
}> = ({ refresh, hiddenId, paused, onOpen }) => {
  const [items, setItems] = useState<PointCharge[]>([]);
  const [confirm, setConfirm] = useState<PointCharge | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    apiFetch<{ items: PointCharge[] }>('/point/charges/open')
      .then((r) => setItems(r.items))
      .catch(() => {});
  useEffect(() => {
    if (paused) return;
    void load();
    const t = window.setInterval(load, 30000);
    return () => window.clearInterval(t);
  }, [refresh, paused]);

  const refund = async () => {
    if (!confirm) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/point/charges/${confirm.id}/refund`, { method: 'POST' });
      setConfirm(null);
      await load();
    } catch (err: any) {
      setError(err?.message || 'Mercado Pago no devolvió la plata.');
    } finally {
      setBusy(false);
    }
  };

  const visible = paused ? [] : items.filter((c) => c.id !== hiddenId);
  if (visible.length === 0) return null;
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 no-print">
      <p className="flex items-center gap-2 text-sm font-semibold text-amber-950">
        <Smartphone className="h-4 w-4" />
        Cobros del posnet sin venta registrada
      </p>
      <ul className="mt-2 space-y-2">
        {visible.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-slate-900">
                {formatARS(c.amountCents)} · {c.status === 'processed' ? 'el cliente ya pagó' : 'todavía en el posnet'}
              </p>
              <p className="truncate text-slate-600">
                {formatDateTime(c.createdAt)}, {c.userName}: {c.summary}
              </p>
            </div>
            {c.status === 'processed' && (
              <button type="button" onClick={() => setConfirm(c)} className={secondary}>
                Devolver la plata
              </button>
            )}
            <button type="button" onClick={() => onOpen(c)} className={primary}>
              {c.status === 'processed' ? 'Registrar la venta' : 'Ver el cobro'}
            </button>
          </li>
        ))}
      </ul>
      {confirm && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4">
          <div role="alertdialog" aria-modal="true" aria-label="Devolver la plata" className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-900">Devolver {formatARS(confirm.amountCents)}</h3>
            <p className="text-sm text-slate-700">La plata vuelve al mismo medio con el que pagó{confirm.methodLabel ? ` (${confirm.methodLabel})` : ''} y la venta no se registra. No se puede deshacer.</p>
            {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" autoFocus onClick={() => setConfirm(null)} className={secondary}>
                Cancelar
              </button>
              <button type="button" disabled={busy} onClick={refund} className={`${btn} bg-rose-600 text-white hover:bg-rose-700`}>
                {busy ? 'Devolviendo...' : 'Devolver'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/** Lo anulado o devuelto de una venta que todavía no volvió al cliente por Mercado Pago. */
export async function pointOwedCents(sale: { id: number; refundedCents: number }): Promise<number> {
  if (sale.id <= 0 || sale.refundedCents <= 0) return 0;
  try {
    const { charge } = await apiFetch<{ charge: PointCharge | null }>(`/point/sales/${sale.id}`);
    return charge ? Math.max(0, Math.min(sale.refundedCents, charge.amountCents) - charge.refundedCents) : 0;
  } catch {
    return 0;
  }
}

/** En el ticket: botón para devolver la plata que falta. */
export const PointSaleRefund: React.FC<{ sale: { id: number; refundedCents: number } }> = ({ sale }) => {
  const [owed, setOwed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    void pointOwedCents(sale).then(setOwed);
  }, [sale.id, sale.refundedCents]);

  const refund = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await apiFetch(`/point/sales/${sale.id}/refund`, { method: 'POST' });
      setMessage({ ok: true, text: `Se devolvieron ${formatARS(owed)} por Mercado Pago.` });
      setOwed(0);
    } catch (err: any) {
      setMessage({ ok: false, text: `${err?.message || 'Mercado Pago no contestó.'} También podés devolverla desde el posnet con la misma tarjeta.` });
    } finally {
      setBusy(false);
    }
  };

  if (owed <= 0 && !message) return null;
  return (
    <div className="mt-3 space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm no-print">
      {owed > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-amber-950">Falta devolverle {formatARS(owed)} al cliente.</p>
          <button type="button" disabled={busy} onClick={refund} className={primary}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Devolver por Mercado Pago
          </button>
        </div>
      )}
      {message && <p role="status" className={message.ok ? 'text-emerald-800' : 'text-rose-700'}>{message.text}</p>}
    </div>
  );
};
