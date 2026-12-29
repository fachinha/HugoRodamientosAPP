import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Check, Loader2, Pencil, Plus, Trash2, Undo2, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { centsToInput, formatARS, parseMoneyToCents } from '../../shared/money';
import { arTodayIso } from '../../shared/time';
import { formatYmd } from '../../shared/accountAging';
import {
  addDaysYmd,
  CASH_BOX,
  PAY_METHODS,
  PAY_METHOD_LABELS,
  paymentLabel,
  usdToPesosCents,
  type PayMethod,
  type SupplierDue,
  type SupplierDuesMonth,
} from '../../shared/supplierDues';

const WEEKDAYS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const formatPesos = (cents: number) => `$ ${Math.round(cents / 100).toLocaleString('es-AR')}`;
const monthLabel = (month: string) => {
  const s = new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-15T12:00:00Z`));
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const shiftMonth = (month: string, n: number) => addDaysYmd(`${month}-15`, n * 30).slice(0, 7);
/** Día en que cuenta: el del pago si ya se pagó, si no el del vencimiento. */
const dayOf = (d: SupplierDue) => d.paidOn ?? d.dueDate;
const centsOf = (d: SupplierDue) => (d.paidOn ? (d.paidCents ?? d.amountCents) : d.amountCents);
const sumCents = (list: SupplierDue[]) => list.reduce((acc, d) => acc + centsOf(d), 0);

/** Semanas de lunes a domingo que cubren el mes. */
function monthWeeks(month: string): string[][] {
  const first = `${month}-01`;
  const lead = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7;
  const weeks: string[][] = [];
  for (let start = addDaysYmd(first, -lead); start.slice(0, 7) <= month; start = addDaysYmd(start, 7)) {
    weeks.push(Array.from({ length: 7 }, (_, i) => addDaysYmd(start, i)));
  }
  return weeks;
}

export type DueDialogState = { kind: 'pay' | 'edit' | 'remove' | 'undo'; due: SupplierDue } | { kind: 'create' };

export const SupplierDuesPanel: React.FC<{ onChanged?: () => void }> = ({ onChanged }) => {
  const [month, setMonth] = useState(arTodayIso().slice(0, 7));
  const [data, setData] = useState<SupplierDuesMonth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DueDialogState | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setData(await apiFetch<SupplierDuesMonth>(`/finance/dues?month=${month}`));
    } catch (err: any) {
      setError(err?.message || 'No se pudieron cargar los vencimientos.');
    }
  }, [month]);

  useEffect(() => {
    load();
  }, [load]);

  const changeMonth = (m: string) => {
    setDay(null);
    setMonth(m);
  };
  const done = () => {
    setDialog(null);
    load();
    onChanged?.();
  };

  if (error) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 flex items-center justify-between gap-4">
        <span>{error}</span>
        <button type="button" onClick={load} className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 active:scale-96 cursor-pointer">
          Reintentar
        </button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex h-40 items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
        Buscando vencimientos...
      </div>
    );
  }

  const current = data.month === month;
  const byDay = new Map<string, SupplierDue[]>();
  for (const d of current ? data.items : []) byDay.set(dayOf(d), [...(byDay.get(dayOf(d)) ?? []), d]);
  // Lo vencido va en su propia lista: acá no se repite, salvo que se toque ese día.
  const list = current ? data.items.filter((d) => (day ? dayOf(d) === day : dayOf(d).startsWith(month) && (d.paidOn || d.dueDate >= data.today))) : [];
  const listPending = list.filter((d) => !d.paidOn);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => changeMonth(shiftMonth(month, -1))} aria-label="Mes anterior" className="rounded-lg p-2 text-slate-600 hover:bg-slate-200 active:scale-96 transition cursor-pointer">
            <ChevronLeft className="h-5 w-5" />
          </button>
          <h2 className="min-w-44 text-center text-lg font-semibold text-slate-900">{monthLabel(month)}</h2>
          <button type="button" onClick={() => changeMonth(shiftMonth(month, 1))} aria-label="Mes siguiente" className="rounded-lg p-2 text-slate-600 hover:bg-slate-200 active:scale-96 transition cursor-pointer">
            <ChevronRight className="h-5 w-5" />
          </button>
          {month !== data.today.slice(0, 7) && (
            <button type="button" onClick={() => changeMonth(data.today.slice(0, 7))} className="rounded-lg px-3 py-1.5 text-sm font-semibold text-orange-600 hover:bg-orange-50 active:scale-96 transition cursor-pointer">
              Hoy
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <p className="text-sm text-slate-600">
            Falta pagar en total <strong className="text-slate-900 tabular">{formatARS(data.pendingTotalCents)}</strong>
          </p>
          <button
            type="button"
            onClick={() => setDialog({ kind: 'create' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 active:scale-96 transition cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            Cargar a mano
          </button>
        </div>
      </div>

      {data.overdue.length > 0 && (
        <section className="rounded-xl border border-rose-200 bg-white">
          <h3 className="flex flex-wrap items-baseline justify-between gap-2 px-5 pt-4 pb-3 text-base font-semibold text-rose-800">
            <span>Vencidos ({data.overdue.length})</span>
            <span className="tabular">{formatARS(sumCents(data.overdue))}</span>
          </h3>
          <DueList dues={data.overdue} today={data.today} onAction={setDialog} />
        </section>
      )}

      <section className="hidden overflow-hidden rounded-xl border border-slate-200 bg-white md:block" aria-label={`Calendario de ${monthLabel(month)}`}>
        <div className="grid grid-cols-[repeat(7,minmax(0,1fr))_8rem] border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
          {WEEKDAYS.map((w) => (
            <div key={w} className="px-2 py-2">{w}</div>
          ))}
          <div className="px-3 py-2 text-right">A pagar</div>
        </div>
        {monthWeeks(month).map((week) => {
          const pending = week.flatMap((d) => (byDay.get(d) ?? []).filter((x) => !x.paidOn));
          return (
            <div key={week[0]} className="grid grid-cols-[repeat(7,minmax(0,1fr))_8rem] border-b border-slate-100 last:border-b-0">
              {week.map((d) => {
                const dues = byDay.get(d) ?? [];
                const inMonth = d.slice(0, 7) === month;
                return (
                  <button
                    key={d}
                    type="button"
                    disabled={dues.length === 0}
                    aria-pressed={day === d}
                    onClick={() => setDay(day === d ? null : d)}
                    className={`flex min-h-24 flex-col items-stretch gap-1 border-r border-slate-100 p-1.5 text-left align-top transition-colors ${
                      day === d ? 'bg-orange-50 ring-2 ring-inset ring-orange-500' : dues.length > 0 ? 'cursor-pointer hover:bg-slate-50' : ''
                    }`}
                  >
                    <span
                      className={`flex h-6 w-6 items-center justify-center rounded-full text-xs tabular ${
                        d === data.today ? 'bg-orange-600 font-semibold text-white' : inMonth ? 'text-slate-700' : 'text-slate-400'
                      }`}
                    >
                      {Number(d.slice(8))}
                    </span>
                    {dues.slice(0, 3).map((x) => (
                      <span
                        key={x.id}
                        className={`block rounded px-1.5 py-0.5 text-[11px] leading-tight ${
                          x.paidOn ? 'bg-emerald-50 text-emerald-800' : x.dueDate < data.today ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-900'
                        }`}
                      >
                        <span className="block truncate">{x.supplierName}</span>
                        <span className="block font-semibold tabular">{formatPesos(centsOf(x))}</span>
                      </span>
                    ))}
                    {dues.length > 3 && <span className="px-1.5 text-[11px] font-semibold text-slate-600">y {dues.length - 3} más</span>}
                  </button>
                );
              })}
              <div className="flex items-center justify-end px-3 text-sm font-semibold text-slate-900 tabular">
                {pending.length > 0 ? formatPesos(sumCents(pending)) : <span className="font-normal text-slate-400">—</span>}
              </div>
            </div>
          );
        })}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 pt-4 pb-3">
          <h3 className="text-base font-semibold text-slate-900">{day ? `Pagos del ${formatYmd(day)}` : `Pagos de ${monthLabel(month).toLowerCase()}`}</h3>
          <div className="flex items-center gap-3 text-sm">
            {listPending.length > 0 && <span className="text-slate-600">A pagar <strong className="text-slate-900 tabular">{formatARS(sumCents(listPending))}</strong></span>}
            {day && (
              <button type="button" onClick={() => setDay(null)} className="font-semibold text-orange-600 hover:underline cursor-pointer">Ver todo el mes</button>
            )}
          </div>
        </div>
        {!current ? (
          <p className="px-5 pb-5 text-sm text-slate-500">Buscando...</p>
        ) : list.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-slate-500">
            {data.overdue.length > 0 ? 'No hay otros pagos este mes.' : 'No hay pagos este mes. Al cargar una factura de compra, su vencimiento aparece acá.'}
          </p>
        ) : (
          <DueList dues={list} today={data.today} onAction={setDialog} />
        )}
      </section>

      {dialog && <DueDialog dialog={dialog} accounts={data.accounts} onClose={() => setDialog(null)} onDone={done} />}
    </div>
  );
};

const DueList: React.FC<{ dues: SupplierDue[]; today: string; onAction: (d: DueDialogState) => void }> = ({ dues, today, onAction }) => (
  <ul className="divide-y divide-slate-100 border-t border-slate-100">
    {dues.map((d) => (
      <li key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
        <div className="min-w-0 flex-1 basis-52">
          <p className="truncate text-sm font-medium text-slate-900">{d.supplierName}</p>
          <p className="text-xs text-slate-500">
            {d.invoiceNumber ? <span className="font-mono">{d.invoiceNumber}</span> : 'Sin número'}
            {d.installments > 1 ? ` · cuota ${d.installment} de ${d.installments}` : ''}
            {d.splitOf !== null && d.paidOn ? ' · pago parcial' : ''}
          </p>
        </div>
        <p className={`text-sm ${d.paidOn ? 'text-emerald-800' : d.dueDate < today ? 'font-semibold text-rose-700' : 'text-slate-700'}`}>
          {d.paidOn ? `Pagado el ${formatYmd(d.paidOn)} · ${paymentLabel(d)}` : `${d.dueDate < today ? 'Venció' : 'Vence'} el ${formatYmd(d.dueDate)}`}
          {d.paidByName && <span className="block text-xs text-slate-500">Registró: {d.paidByName}</span>}
        </p>
        <p className="ml-auto text-right text-sm font-semibold text-slate-900 tabular">{formatARS(centsOf(d))}</p>
        <div className="flex items-center gap-1">
          {d.paidOn ? (
            <IconButton label="Deshacer el pago" icon={Undo2} onClick={() => onAction({ kind: 'undo', due: d })} />
          ) : (
            <>
              <button
                type="button"
                onClick={() => onAction({ kind: 'pay', due: d })}
                className="inline-flex items-center gap-1.5 rounded-lg bg-orange-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-700 active:scale-96 transition cursor-pointer"
              >
                <Check className="h-3.5 w-3.5" />
                Pagar
              </button>
              <IconButton label="Cambiar fecha o importe" icon={Pencil} onClick={() => onAction({ kind: 'edit', due: d })} />
              <IconButton label="Quitar" icon={Trash2} onClick={() => onAction({ kind: 'remove', due: d })} />
            </>
          )}
        </div>
      </li>
    ))}
  </ul>
);

const IconButton: React.FC<{ label: string; icon: React.FC<{ className?: string }>; onClick: () => void }> = ({ label, icon: Icon, onClick }) => (
  <button type="button" title={label} aria-label={label} onClick={onClick} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 active:scale-96 transition cursor-pointer">
    <Icon className="h-4 w-4" />
  </button>
);

const TITLES = { pay: 'Registrar pago', edit: 'Cambiar vencimiento', remove: 'Quitar vencimiento', undo: 'Deshacer el pago', create: 'Cargar vencimiento' } as const;
const INPUT = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-orange-500 focus:outline-none';

export const DueDialog: React.FC<{ dialog: DueDialogState; accounts: string[]; onClose: () => void; onDone: () => void }> = ({ dialog, accounts, onClose, onDone }) => {
  const due = dialog.kind === 'create' ? null : dialog.due;
  const [date, setDate] = useState(dialog.kind === 'edit' ? dialog.due.dueDate : arTodayIso());
  const [amount, setAmount] = useState(due ? centsToInput(due.amountCents) : '');
  const [account, setAccount] = useState('');
  const [method, setMethod] = useState<PayMethod>('transfer');
  const [partial, setPartial] = useState(false);
  const [checkNumber, setCheckNumber] = useState('');
  const [checkDate, setCheckDate] = useState('');
  const [usd, setUsd] = useState('');
  const [rate, setRate] = useState('');
  const [supplier, setSupplier] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [suppliers, setSuppliers] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (dialog.kind !== 'create') return;
    apiFetch<any>('/suppliers')
      .then((res) => setSuppliers((Array.isArray(res) ? res : res?.items || res?.suppliers || []).map((s: { name: string }) => s.name)))
      .catch(() => undefined); // solo son sugerencias
  }, [dialog.kind]);

  // La cotización del día se propone; se puede cambiar por la que se acordó.
  useEffect(() => {
    if (dialog.kind !== 'pay' || method !== 'usd' || rate) return;
    apiFetch<{ rate?: number }>('/settings/exchange-rate')
      .then((res) => res?.rate && setRate((prev) => prev || centsToInput(Math.round(res.rate! * 100))))
      .catch(() => undefined);
  }, [dialog.kind, method]);

  const usdCents = parseMoneyToCents(usd);
  const rateCents = parseMoneyToCents(rate);
  const paysUsd = dialog.kind === 'pay' && method === 'usd';
  const payCents = paysUsd ? (usdCents && rateCents ? usdToPesosCents(usdCents, rateCents) : null) : parseMoneyToCents(amount);
  const leftCents = dialog.kind === 'pay' && payCents ? dialog.due.amountCents - payCents : 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cents = payCents;
    const needsAmount = dialog.kind !== 'remove' && dialog.kind !== 'undo';
    if (needsAmount && !cents) return setError(paysUsd ? 'Ingresá los dólares y la cotización.' : 'Ingresá un importe válido.');
    if (dialog.kind === 'pay' && partial && leftCents <= 0) return setError(`El pago parcial tiene que ser menor a ${formatARS(dialog.due.amountCents)}.`);
    setSaving(true);
    setError(null);
    const send = (path: string, method: string, body?: unknown) =>
      apiFetch(`/finance/dues${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    try {
      if (dialog.kind === 'create') await send('', 'POST', { supplierName: supplier.trim(), invoiceNumber: invoiceNumber.trim() || null, dueDate: date, amountCents: cents });
      else if (dialog.kind === 'pay') await send(`/${dialog.due.id}/pay`, 'POST', {
          paidOn: date,
          method,
          partial,
          ...(method === 'usd' ? { usdCents, usdRateCents: rateCents } : { paidCents: cents }),
          ...(method === 'transfer' || method === 'echeq' ? { paidFrom: account } : {}),
          ...(method === 'echeq' ? { checkNumber: checkNumber.trim() || null, checkDate: checkDate || null } : {}),
        });
      else if (dialog.kind === 'edit') await send(`/${dialog.due.id}`, 'PATCH', { dueDate: date, amountCents: cents });
      else if (dialog.kind === 'undo') await send(`/${dialog.due.id}/undo-pay`, 'POST');
      else await send(`/${dialog.due.id}`, 'DELETE');
      onDone();
    } catch (err: any) {
      setError(err?.message || 'No se pudo guardar.');
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4">
      <form onSubmit={submit} role="dialog" aria-modal="true" aria-label={TITLES[dialog.kind]} className="max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <h3 className="text-base font-semibold text-slate-900">{TITLES[dialog.kind]}</h3>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="text-slate-500 hover:text-slate-900 active:scale-96 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        {due && (
          <p className="text-sm text-slate-700">
            {due.supplierName}
            {due.invoiceNumber ? ` · ${due.invoiceNumber}` : ''}
            {due.installments > 1 ? ` · cuota ${due.installment} de ${due.installments}` : ''}, {formatARS(centsOf(due))}
          </p>
        )}
        {dialog.kind === 'remove' && <p className="text-sm text-slate-700">Se quita del calendario y del cash. La factura y el stock no cambian.</p>}
        {dialog.kind === 'undo' && <p className="text-sm text-slate-700">{dialog.due.splitOf !== null ? 'Ese importe vuelve a sumarse a lo que falta pagar' : 'Vuelve a quedar pendiente'}, con vencimiento el {formatYmd(dialog.due.dueDate)}.</p>}

        {dialog.kind === 'create' && (
          <>
            <label className="block text-sm font-medium text-slate-700">
              Proveedor
              <input autoFocus required list="due-suppliers" value={supplier} onChange={(e) => setSupplier(e.target.value)} className={`mt-1 ${INPUT}`} />
              <datalist id="due-suppliers">
                {suppliers.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </label>
            <label className="block text-sm font-medium text-slate-700">
              Número de factura
              <input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="0001-00000001" className={`mt-1 font-mono ${INPUT}`} />
            </label>
          </>
        )}
        {(dialog.kind === 'create' || dialog.kind === 'edit') && (
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm font-medium text-slate-700">
              Vence el
              <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} className={`mt-1 ${INPUT}`} />
            </label>
            <label className="block text-sm font-medium text-slate-700">
              Importe
              <input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={`mt-1 text-right font-mono ${INPUT}`} />
            </label>
          </div>
        )}
        {dialog.kind === 'pay' && (
          <>
            <Choice
              label="Importe"
              options={[
                { value: 'total', label: 'Total' },
                { value: 'partial', label: 'Parcial' },
              ]}
              value={partial ? 'partial' : 'total'}
              onChange={(v) => {
                setPartial(v === 'partial');
                setAmount(v === 'partial' ? '' : centsToInput(dialog.due.amountCents));
              }}
            />
            <Choice label="Cómo se pagó" options={PAY_METHODS.map((m) => ({ value: m, label: PAY_METHOD_LABELS[m] }))} value={method} onChange={setMethod} />
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-sm font-medium text-slate-700">
                Fecha del pago
                <input type="date" required value={date} max={arTodayIso()} onChange={(e) => setDate(e.target.value)} className={`mt-1 ${INPUT}`} />
              </label>
              {method === 'usd' ? (
                <>
                  <label className="block text-sm font-medium text-slate-700">
                    Dólares
                    <input required inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} placeholder="US$" className={`mt-1 text-right font-mono ${INPUT}`} />
                  </label>
                  <label className="block text-sm font-medium text-slate-700">
                    Cotización
                    <input required inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} className={`mt-1 text-right font-mono ${INPUT}`} />
                  </label>
                  <p className="self-end pb-2 text-right text-sm text-slate-700">
                    Son <strong className="text-slate-900 tabular">{formatARS(payCents ?? 0)}</strong>
                  </p>
                </>
              ) : (
                <label className="block text-sm font-medium text-slate-700">
                  Importe pagado
                  <input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={`mt-1 text-right font-mono ${INPUT}`} />
                </label>
              )}
            </div>
            {(method === 'transfer' || method === 'echeq') && (
              <label className="block text-sm font-medium text-slate-700">
                Banco
                <select required value={account} onChange={(e) => setAccount(e.target.value)} className={`mt-1 bg-white ${INPUT}`}>
                  <option value="" disabled>Elegí de qué banco salió</option>
                  {accounts.filter((a) => a !== CASH_BOX).map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </label>
            )}
            {method === 'echeq' && (
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-sm font-medium text-slate-700">
                  Número de eCheq
                  <input value={checkNumber} onChange={(e) => setCheckNumber(e.target.value)} maxLength={40} className={`mt-1 font-mono ${INPUT}`} />
                </label>
                <label className="block text-sm font-medium text-slate-700">
                  Se cobra el
                  <input type="date" required value={checkDate} min={date} onChange={(e) => setCheckDate(e.target.value)} className={`mt-1 ${INPUT}`} />
                </label>
              </div>
            )}
            {payCents !== null && payCents > 0 && leftCents !== 0 && (
              <p className={`text-sm ${partial && leftCents > 0 ? 'text-slate-700' : 'font-medium text-amber-800'}`}>
                {partial
                  ? leftCents > 0
                    ? `Quedan pendientes ${formatARS(leftCents)}, con vencimiento el ${formatYmd(dialog.due.dueDate)}.`
                    : `Es más de lo que falta (${formatARS(dialog.due.amountCents)}).`
                  : leftCents > 0
                    ? `Son ${formatARS(leftCents)} menos que la deuda y queda pagada igual. Si después van a pagar el resto, elegí "Parcial".`
                    : `Son ${formatARS(-leftCents)} más que la deuda.`}
              </p>
            )}
          </>
        )}

        {error && <p className="text-sm font-medium text-rose-700">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 active:scale-96 transition cursor-pointer">
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving}
            className={`rounded-lg px-4 py-2 text-sm font-semibold text-white active:scale-96 transition disabled:opacity-60 cursor-pointer ${
              dialog.kind === 'remove' ? 'bg-rose-600 hover:bg-rose-700' : 'bg-orange-600 hover:bg-orange-700'
            }`}
          >
            {saving ? 'Guardando...' : dialog.kind === 'remove' ? 'Quitar' : dialog.kind === 'undo' ? 'Deshacer pago' : 'Guardar'}
          </button>
        </div>
      </form>
    </div>
  );
};

function Choice<T extends string>({ label, options, value, onChange }: { label: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div>
      <p className="text-sm font-medium text-slate-700">{label}</p>
      <div role="group" aria-label={label} className="mt-1 flex overflow-hidden rounded-lg border border-slate-300 bg-white">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={value === o.value}
            onClick={() => onChange(o.value)}
            className={`flex-1 px-2 py-2 text-sm font-semibold transition active:scale-96 cursor-pointer ${value === o.value ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-50'}`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
