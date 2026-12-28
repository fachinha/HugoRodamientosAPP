import React, { useCallback, useRef, useState } from 'react';
import { KeyRound, Loader2, X } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { canAuthorize, type AuthGrant } from '../../shared/authCodes';

const KEY = 'rh_auth_grant';
type StoredGrant = AuthGrant & { userId: number };

function readGrant(userId: number | undefined): StoredGrant | null {
  try {
    const g = JSON.parse(sessionStorage.getItem(KEY) || 'null') as StoredGrant | null;
    if (!g || g.userId !== userId || g.expiresAt <= new Date().toISOString()) return null;
    return g;
  } catch {
    return null;
  }
}

/**
 * Permiso con código del encargado, el administrativo, el dueño o un administrador.
 * `ensure` lo pide antes de abrir algo; `run` hace la operación y, si el servidor pide un código, lo pide y reintenta.
 */
export function useAuthCode() {
  const { user } = useAuth();
  const self = canAuthorize(user);
  const [asking, setAsking] = useState<string | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const finish = (ok: boolean) => {
    setAsking(null);
    resolver.current?.(ok);
    resolver.current = null;
  };

  const ask = useCallback((what: string) => {
    resolver.current?.(false);
    setAsking(what);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const ensure = async (what: string): Promise<boolean> => self || !!readGrant(user?.id) || ask(what);

  const run = async <T,>(what: string, fn: (token: string | null) => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await fn(readGrant(user?.id)?.token ?? null);
      } catch (err) {
        if (!(err instanceof ApiClientError) || err.code !== 'AUTH_CODE_REQUIRED') throw err;
        sessionStorage.removeItem(KEY);
        if (!(await ask(what))) throw err;
      }
    }
  };

  /** El de una vez ya se gastó: la próxima se vuelve a pedir. */
  const spend = () => {
    if (readGrant(user?.id)?.mode === 'single') sessionStorage.removeItem(KEY);
  };

  const dialog = asking ? (
    <AuthCodeDialog
      what={asking}
      onCancel={() => finish(false)}
      onGranted={(g) => {
        sessionStorage.setItem(KEY, JSON.stringify({ ...g, userId: user?.id }));
        finish(true);
      }}
    />
  ) : null;

  return { self, ensure, run, spend, dialog };
}

const AuthCodeDialog: React.FC<{ what: string; onCancel: () => void; onGranted: (g: AuthGrant) => void }> = ({ what, onCancel, onGranted }) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (code.length !== 6) return setError('El código tiene 6 números.');
    setBusy(true);
    setError(null);
    try {
      onGranted(await apiFetch<AuthGrant>('/auth-codes/redeem', { method: 'POST', body: JSON.stringify({ code }) }));
    } catch (err: any) {
      setError(err?.message || 'No se pudo comprobar el código.');
      setCode('');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 flex items-center justify-center p-4 z-[80] no-print" role="dialog" aria-modal="true" aria-labelledby="auth-code-title">
      <form onSubmit={submit} className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-sm w-full p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 id="auth-code-title" className="text-base font-semibold text-slate-900 flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-orange-600" />
            Código de autorización
          </h3>
          <button type="button" onClick={onCancel} aria-label="Cerrar" className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-sm text-slate-600">Para {what}, pedile un código al encargado, al administrativo o a Hugo. Lo sacan de la pantalla Códigos.</p>
        <input
          autoFocus
          inputMode="numeric"
          autoComplete="off"
          aria-label="Código de 6 números"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          onKeyDown={(e) => e.key === 'Escape' && onCancel()}
          placeholder="000000"
          className="w-full rounded-lg border border-slate-300 px-3 py-3 text-center font-mono text-2xl font-bold tracking-[0.4em] text-slate-900 placeholder:text-slate-300 focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-200"
        />
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-lg bg-orange-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-50 cursor-pointer active:scale-96 transition inline-flex items-center justify-center gap-2"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          Autorizar
        </button>
      </form>
    </div>
  );
};
