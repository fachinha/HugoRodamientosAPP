import React, { useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { useAuth } from '../context/AuthContext';

/** Primer ingreso con contraseña inicial: hay que elegir una propia antes de usar el sistema. */
export const ForcePasswordChange: React.FC = () => {
  const { user, refreshAuth, logout } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (next !== repeat) {
      setError('Las contraseñas nuevas no coinciden.');
      return;
    }
    setBusy(true);
    try {
      await apiFetch('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: current, newPassword: next }) });
      await refreshAuth();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'No se pudo cambiar la contraseña.');
    } finally {
      setBusy(false);
    }
  };

  const input = 'w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:border-orange-500';
  return (
    <div className="min-h-screen bg-slate-900 flex items-center justify-center p-4">
      <form onSubmit={submit} className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        <div className="text-center space-y-2">
          <div className="mx-auto h-12 w-12 rounded-xl bg-orange-50 text-orange-600 flex items-center justify-center">
            <KeyRound className="h-6 w-6" />
          </div>
          <h1 className="text-lg font-bold text-slate-900">Elegí tu contraseña</h1>
          <p className="text-xs text-slate-500">
            {user?.displayName}, es tu primer ingreso. Cambiá la contraseña inicial por una propia de al menos 6 caracteres.
          </p>
        </div>
        <input type="password" autoComplete="current-password" placeholder="Contraseña actual" value={current} onChange={(e) => setCurrent(e.target.value)} className={input} />
        <input type="password" autoComplete="new-password" placeholder="Contraseña nueva" value={next} onChange={(e) => setNext(e.target.value)} className={input} />
        <input type="password" autoComplete="new-password" placeholder="Repetí la contraseña nueva" value={repeat} onChange={(e) => setRepeat(e.target.value)} className={input} />
        {error && <p className="text-xs text-rose-700">{error}</p>}
        <button type="submit" disabled={busy || !current || !next} className="w-full py-2.5 bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded-lg text-sm font-bold flex items-center justify-center gap-2 cursor-pointer active:scale-96">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          <span>Guardar y entrar</span>
        </button>
        <button type="button" onClick={() => logout()} className="w-full text-xs text-slate-500 hover:text-slate-800 cursor-pointer">
          Salir
        </button>
      </form>
    </div>
  );
};
