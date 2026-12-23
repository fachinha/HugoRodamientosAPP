import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Printer } from 'lucide-react';
import { getTerminalId } from '../offline/terminal';
import {
  checkPrintService,
  isPrintServiceOn,
  printTest,
  setPrintServiceOn,
  type PrintKind,
  type PrintServiceHealth,
} from '../print/printService';

const testHtml = (kind: PrintKind, pc: string) => {
  const ticket = kind === 'ticket';
  const safePc = pc.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Prueba</title><style>
@page { size: ${ticket ? '80mm auto' : 'A4'}; margin: ${ticket ? '2mm' : '15mm'}; }
body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; font-size: ${ticket ? '13px' : '16px'}; ${ticket ? 'width: 76mm; text-align: center;' : ''} }
h1 { font-size: ${ticket ? '18px' : '28px'}; margin: 0 0 8px; }
</style></head><body><h1>HUGO REPUESTOS</h1><p>Prueba de ${ticket ? 'la ticketera' : 'la impresora grande'}</p><p>${safePc} · ${new Date().toLocaleString('es-AR')}</p><p>Si se lee bien, quedó lista.</p></body></html>`;
};

const DOCUMENTS: { kind: PrintKind; label: string; items: string }[] = [
  { kind: 'ticket', label: 'Ticketera', items: 'Ventas, facturas en ticket, recibos, retiros a cuenta y señas.' },
  { kind: 'a4', label: 'Impresora grande', items: 'Presupuestos, pedidos a proveedores y Factura A4 (solo si tocan ese botón).' },
];

/** Impresión directa de esta PC: cada documento va siempre a la misma impresora, sin elegir. */
export const PrintersCard: React.FC = () => {
  const pc = getTerminalId();
  const [on, setOn] = useState(isPrintServiceOn);
  const [checking, setChecking] = useState(false);
  const [health, setHealth] = useState<PrintServiceHealth | null | undefined>(undefined);

  const check = async () => {
    setChecking(true);
    const h = await checkPrintService();
    setHealth(h);
    setChecking(false);
    return h;
  };

  const toggle = async (next: boolean) => {
    if (!next) {
      setPrintServiceOn(false);
      setOn(false);
      return;
    }
    // Solo se activa si el programa contesta: si no, la caja quedaría sin poder imprimir.
    if (await check()) {
      setPrintServiceOn(true);
      setOn(true);
    }
  };

  const btn =
    'inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer active:scale-96';

  return (
    <div className="max-w-2xl rounded-xl border border-slate-200 bg-white p-6 shadow-xs space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Impresión directa en {pc}</h2>
          <p className="mt-1 text-sm text-slate-600">
            Cada documento sale siempre por su impresora, sin elegir. Se guarda solo en esta PC y necesita el programa Hugo Impresion abierto.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Impresión directa"
          disabled={checking}
          onClick={() => toggle(!on)}
          className={`relative h-7 w-12 shrink-0 rounded-full transition-colors cursor-pointer active:scale-96 disabled:opacity-50 ${on ? 'bg-emerald-600' : 'bg-slate-300'}`}
        >
          <span className={`absolute left-1 top-1 h-5 w-5 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : ''}`} />
        </button>
      </div>

      <dl className="divide-y divide-slate-100 rounded-lg border border-slate-200">
        {DOCUMENTS.map((d) => (
          <div key={d.kind} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <dt className="text-sm font-semibold text-slate-900">{d.label}</dt>
              <dd className="text-sm text-slate-600">{d.items}</dd>
              {health && !health.printers[d.kind] && <dd className="text-sm font-medium text-rose-700">Windows no la encuentra.</dd>}
            </div>
            <button
              type="button"
              className={btn}
              onClick={() => printTest({ kind: d.kind, title: `Prueba de ${d.label.toLowerCase()}`, html: testHtml(d.kind, pc) })}
            >
              <Printer className="h-4 w-4" />
              Imprimir prueba
            </button>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={btn} disabled={checking} onClick={check}>
          {checking && <Loader2 className="h-4 w-4 animate-spin" />}
          {checking ? 'Buscando el programa…' : 'Ver si el programa responde'}
        </button>
        {!checking && health === null && (
          <p role="alert" className="flex flex-1 items-start gap-2 text-sm text-rose-700">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            No responde. Fijate que Hugo Impresion esté abierto en esta PC y, si Chrome pide permiso para la red local, tocá Permitir.
          </p>
        )}
        {!checking && health && (
          <p role="status" className="flex items-center gap-2 text-sm text-emerald-700">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {health.dryRun ? 'Responde, pero está en modo prueba: no sale papel.' : 'Responde y está listo.'}
          </p>
        )}
      </div>
    </div>
  );
};
