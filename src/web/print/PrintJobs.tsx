import React, { useSyncExternalStore } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import {
  PRINTER_LABELS,
  dismissPrintJob,
  getPrintJobs,
  printJobInBrowser,
  reprintJob,
  retryPrintJob,
  subscribePrintJobs,
} from './printService';

/** Avisos de lo que se está imprimiendo con el programa de la PC. Van por encima de cualquier ventana abierta. */
export const PrintJobs: React.FC = () => {
  const jobs = useSyncExternalStore(subscribePrintJobs, getPrintJobs);
  if (jobs.length === 0) return null;
  const main = 'rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-800 cursor-pointer active:scale-96';
  const second = 'rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer active:scale-96';
  return (
    <div className="no-print fixed bottom-4 left-4 z-[90] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
      {jobs.map((j) => {
        const problem = j.state === 'failed' || j.state === 'doubt';
        return (
          <div
            key={j.id}
            role={problem ? 'alert' : 'status'}
            className={`rounded-xl border bg-white p-3.5 shadow-lg ${problem ? 'border-amber-300' : 'border-slate-200'}`}
          >
            <div className="flex items-start gap-2.5">
              {j.state === 'printing' && <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-orange-600" />}
              {j.state === 'done' && <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />}
              {problem && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />}
              <div className="min-w-0 flex-1 text-sm">
                <p className="font-semibold text-slate-900">
                  {j.state === 'printing' && `Imprimiendo en ${PRINTER_LABELS[j.kind]}…`}
                  {j.state === 'done' && `Enviado a ${PRINTER_LABELS[j.kind]}`}
                  {j.state === 'failed' && 'No se imprimió'}
                  {j.state === 'doubt' && 'No sabemos si se imprimió'}
                </p>
                <p className="truncate text-slate-600">{j.title}</p>
                {j.message && <p className="mt-1 text-slate-700">{j.message}</p>}
              </div>
              {j.state !== 'printing' && (
                <button
                  type="button"
                  onClick={() => dismissPrintJob(j.id)}
                  aria-label="Cerrar aviso"
                  className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            {problem && (
              <div className="mt-3 flex flex-wrap gap-2">
                {j.state === 'failed' ? (
                  <button type="button" onClick={() => retryPrintJob(j.id)} className={main}>
                    Reintentar
                  </button>
                ) : (
                  <button type="button" onClick={() => reprintJob(j.id)} className={main}>
                    No salió, imprimir de nuevo
                  </button>
                )}
                <button type="button" onClick={() => printJobInBrowser(j.id)} className={second}>
                  Imprimir con Chrome
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
