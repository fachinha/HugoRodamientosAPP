import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, CalendarPlus, Check, ChevronRight, Eye, Loader2, Pencil, Undo2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatYmd } from '../../shared/accountAging';
import { arTodayIso } from '../../shared/time';
import { dueLabel, duesProgress, paymentLabel, type SupplierDue } from '../../shared/supplierDues';
import { supplierWords, WITHOUT_DUE_DAYS, type SupplierAccountDetail, type SupplierAccountInvoice, type SupplierAccountSummary } from '../../shared/supplierAccounts';
import { SearchField } from './SearchField';
import { DueDialog, type DueDialogState } from './SupplierDuesPanel';
import { InvoiceDuesModal } from './InvoiceDues';
import { InvoiceEditModal } from './InvoiceEditModal';
import { useAuth } from '../context/AuthContext';
import { canUseModule } from '../../shared/roles';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const isPending = (i: SupplierAccountInvoice) => i.dues.some((d) => !d.paidOn);
const isPaid = (i: SupplierAccountInvoice) => i.dues.length > 0 && !isPending(i);

const ErrorBox: React.FC<{ text: string; onRetry: () => void }> = ({ text, onRetry }) => (
  <div className="flex items-center justify-between gap-4 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
    <span>{text}</span>
    <button type="button" onClick={onRetry} className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 active:scale-96 cursor-pointer">
      Reintentar
    </button>
  </div>
);

const Loading: React.FC<{ text: string }> = ({ text }) => (
  <div className="flex h-40 items-center justify-center gap-2 text-sm text-slate-500">
    <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
    {text}
  </div>
);

/** Cuenta de cada proveedor: la lista con lo que se le debe y, al tocar uno, sus facturas. */
export const SupplierAccountsPanel: React.FC<{ onChanged?: () => void }> = ({ onChanged }) => {
  const [suppliers, setSuppliers] = useState<SupplierAccountSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [onlyOwed, setOnlyOwed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setSuppliers((await apiFetch<{ suppliers: SupplierAccountSummary[] }>('/supplier-accounts')).suppliers);
    } catch (err: any) {
      setError(err?.message || 'No se pudieron cargar los proveedores.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (selected) {
    return (
      <SupplierAccount
        accountKey={selected}
        onBack={() => setSelected(null)}
        onChanged={() => {
          load();
          onChanged?.();
        }}
      />
    );
  }
  if (error) return <ErrorBox text={error} onRetry={load} />;
  if (!suppliers) return <Loading text="Buscando proveedores..." />;

  const today = arTodayIso();
  const needle = supplierWords(search).join('');
  const list = suppliers.filter(
    (s) =>
      (!onlyOwed || s.pendingCents > 0) &&
      (!search.trim() || supplierWords(s.name).join('').includes(needle || search.trim().toUpperCase()) || (s.cuit ?? '').includes(search.trim())),
  );
  const pending = suppliers.reduce((acc, s) => acc + s.pendingCents, 0);
  const overdue = suppliers.reduce((acc, s) => acc + s.overdueCents, 0);
  const withoutDue = suppliers.reduce((acc, s) => acc + s.withoutDueCount, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <SearchField value={search} onValueChange={setSearch} placeholder="Buscar proveedor o CUIT" aria-label="Buscar proveedor" containerClassName="flex-1 min-w-60" />
        <div role="group" aria-label="Qué proveedores ver" className="inline-flex overflow-hidden rounded-lg border border-slate-300 bg-white">
          {[false, true].map((v) => (
            <button
              key={String(v)}
              type="button"
              aria-pressed={onlyOwed === v}
              onClick={() => setOnlyOwed(v)}
              className={`px-3.5 py-2 text-sm font-semibold transition active:scale-96 cursor-pointer ${onlyOwed === v ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-50'}`}
            >
              {v ? 'Con deuda' : 'Todos'}
            </button>
          ))}
        </div>
      </div>

      <p className="text-sm text-slate-700">
        Falta pagar en total <strong className="text-slate-900 tabular">{formatARS(pending)}</strong>
        {overdue > 0 && <> · vencido <strong className="text-rose-700 tabular">{formatARS(overdue)}</strong></>}
        {withoutDue > 0 && (
          <span className="mt-1 block font-medium text-amber-800">
            {plural(withoutDue, 'factura', 'facturas')} de los últimos {WITHOUT_DUE_DAYS} días sin fecha de pago: no {withoutDue === 1 ? 'está sumada' : 'están sumadas'} en lo que falta pagar.
          </span>
        )}
      </p>

      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {list.length === 0 ? (
          <p className="p-5 text-sm text-slate-500">
            {suppliers.length === 0 ? 'Todavía no hay facturas de compra cargadas.' : onlyOwed && !search.trim() ? 'No hay deuda con fecha de pago cargada.' : 'No hay proveedores que coincidan.'}
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {list.map((s) => (
              <li key={s.key}>
                <button type="button" onClick={() => setSelected(s.key)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-left transition-colors hover:bg-slate-50 cursor-pointer">
                  <span className="min-w-0 flex-1 basis-56">
                    <span className="block truncate text-sm font-semibold text-slate-900">{s.name}</span>
                    <span className="block text-xs text-slate-500">
                      {plural(s.invoiceCount, 'factura', 'facturas')}
                      {s.lastInvoiceDate ? ` · última el ${formatYmd(s.lastInvoiceDate)}` : ''}
                      {s.withoutDueCount > 0 && <span className="font-semibold text-amber-800"> · {s.withoutDueCount} sin fecha de pago</span>}
                    </span>
                  </span>
                  {s.nextDueDate && (
                    <span className={`text-sm ${s.nextDueDate < today ? 'font-semibold text-rose-700' : 'text-slate-700'}`}>{dueLabel(s.nextDueDate, today)}</span>
                  )}
                  <span className="w-36 text-right">
                    <span className={`block text-sm tabular ${s.pendingCents > 0 ? 'font-semibold text-slate-900' : 'text-slate-500'}`}>
                      {s.pendingCents > 0 ? formatARS(s.pendingCents) : 'Sin deuda cargada'}
                    </span>
                    {s.overdueCents > 0 && <span className="block text-xs font-semibold text-rose-700 tabular">vencido {formatARS(s.overdueCents)}</span>}
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};

type Filter = 'pending' | 'no-due' | 'paid' | 'all';
const FILTERS: { value: Filter; label: string; match: (i: SupplierAccountInvoice) => boolean }[] = [
  { value: 'pending', label: 'Por pagar', match: isPending },
  { value: 'no-due', label: 'Sin fecha', match: (i) => i.dues.length === 0 },
  { value: 'paid', label: 'Pagadas', match: isPaid },
  { value: 'all', label: 'Todas', match: () => true },
];

const SupplierAccount: React.FC<{ accountKey: string; onBack: () => void; onChanged: () => void }> = ({ accountKey, onBack, onChanged }) => {
  const [data, setData] = useState<SupplierAccountDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter | null>(null);
  const [dialog, setDialog] = useState<DueDialogState | null>(null);
  const [addDueTo, setAddDueTo] = useState<SupplierAccountInvoice | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Los pagos entran en el cash: los registra quien tiene Caja y finanzas.
  const canPay = canUseModule(useAuth().user, 'finance');

  const load = useCallback(async () => {
    try {
      setError(null);
      setData(await apiFetch<SupplierAccountDetail>(`/supplier-accounts/${encodeURIComponent(accountKey)}`));
    } catch (err: any) {
      setError(err?.message || 'No se pudo cargar la cuenta del proveedor.');
    }
  }, [accountKey]);

  useEffect(() => {
    load();
  }, [load]);

  const saved = () => {
    setDialog(null);
    setAddDueTo(null);
    load();
    onChanged();
  };
  const back = (
    <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 text-sm font-semibold text-orange-700 hover:underline cursor-pointer">
      <ArrowLeft className="h-4 w-4" />
      Todos los proveedores
    </button>
  );
  if (error) return <div className="space-y-3">{back}<ErrorBox text={error} onRetry={load} /></div>;
  if (!data) return <div className="space-y-3">{back}<Loading text="Buscando facturas..." /></div>;

  const today = arTodayIso();
  // Al entrar, lo que hay que pagar; si no hay nada, todas.
  const active: Filter = filter ?? (data.invoices.some(isPending) ? 'pending' : 'all');
  const match = FILTERS.find((f) => f.value === active)!.match;
  const list = data.invoices.filter(match);
  if (active === 'pending') {
    const next = (i: SupplierAccountInvoice) => i.dues.find((d) => !d.paidOn)!.dueDate;
    list.sort((a, b) => next(a).localeCompare(next(b)));
  }

  return (
    <div className="space-y-4">
      {back}
      {notice && (
        <p role="status" className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900">{notice}</p>
      )}
      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">{data.name}</h2>
          {data.cuit && <p className="font-mono text-xs text-slate-500">CUIT {data.cuit}</p>}
        </div>
        <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          <div>
            <dt className="text-slate-600">Falta pagar</dt>
            <dd className="text-lg font-semibold text-slate-900 tabular">{formatARS(data.pendingCents)}</dd>
          </div>
          <div>
            <dt className="text-slate-600">Vencido</dt>
            <dd className={`text-lg font-semibold tabular ${data.overdueCents > 0 ? 'text-rose-700' : 'text-slate-900'}`}>{formatARS(data.overdueCents)}</dd>
          </div>
          {data.nextDueDate && (
            <div>
              <dt className="text-slate-600">{data.nextDueDate < today ? 'Vencimiento más viejo' : 'Próximo vencimiento'}</dt>
              <dd className="text-lg font-semibold text-slate-900 tabular">{formatYmd(data.nextDueDate)}</dd>
            </div>
          )}
        </dl>
      </div>

      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div role="group" aria-label="Qué facturas ver" className="flex flex-wrap gap-2 border-b border-slate-200 p-3">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              aria-pressed={active === f.value}
              onClick={() => setFilter(f.value)}
              className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition active:scale-96 cursor-pointer ${active === f.value ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
            >
              {f.label} ({data.invoices.filter(f.match).length})
            </button>
          ))}
        </div>
        {list.length === 0 ? (
          <p className="p-5 text-sm text-slate-500">No hay facturas en esta lista.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {list.map((i) => (
              <li key={i.invoiceId ?? `d${i.dues[0].id}`} className="px-5 py-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="font-mono text-sm font-semibold text-slate-900">{i.invoiceNumber ?? 'Sin número'}</p>
                    <p className="text-xs text-slate-500">{i.invoiceDate ? `Del ${formatYmd(i.invoiceDate)}` : 'Cargada a mano, sin factura en el sistema'}</p>
                  </div>
                  <p className="text-right text-sm font-semibold text-slate-900 tabular">
                    {formatARS(i.totalCents)}
                    {isPending(i) && duesProgress(i.dues).paidCents > 0 && (
                      <span className="block text-xs font-normal text-slate-600">falta {formatARS(duesProgress(i.dues).pendingCents)}</span>
                    )}
                  </p>
                  {i.dues.length === 0 && i.invoiceId !== null && (
                    <button
                      type="button"
                      onClick={() => setAddDueTo(i)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 active:scale-96 transition cursor-pointer"
                    >
                      <CalendarPlus className="h-3.5 w-3.5" />
                      Cargar vencimiento
                    </button>
                  )}
                  {i.invoiceId !== null && <SmallIcon label="Ver o modificar la factura" icon={Eye} onClick={() => setOpenId(i.invoiceId)} />}
                </div>
                {i.dues.length > 0 && (
                  <ul className="mt-1.5 space-y-1.5">
                    {i.dues.map((d) => (
                      <DueRow key={d.id} due={d} today={today} showAmount={i.dues.length > 1} onAction={canPay ? setDialog : undefined} />
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {dialog && <DueDialog dialog={dialog} accounts={data.accounts} onClose={() => setDialog(null)} onDone={saved} />}
      {addDueTo && (
        <InvoiceDuesModal
          invoice={{
            id: addDueTo.invoiceId!,
            supplier_name: addDueTo.supplierName,
            invoice_number: addDueTo.invoiceNumber ?? '',
            invoice_date: addDueTo.invoiceDate ?? today,
            total_cents: addDueTo.totalCents,
          }}
          onClose={() => setAddDueTo(null)}
          onSaved={saved}
        />
      )}
      {openId !== null && (
        <InvoiceEditModal
          invoiceId={openId}
          onClose={() => setOpenId(null)}
          onChanged={(text) => {
            setNotice(text);
            saved();
          }}
          onError={setNotice}
        />
      )}
    </div>
  );
};

const SmallIcon: React.FC<{ label: string; icon: React.FC<{ className?: string }>; onClick: () => void }> = ({ label, icon: Icon, onClick }) => (
  <button type="button" title={label} aria-label={label} onClick={onClick} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 active:scale-96 transition cursor-pointer">
    <Icon className="h-4 w-4" />
  </button>
);

const DueRow: React.FC<{ due: SupplierDue; today: string; showAmount: boolean; onAction?: (d: DueDialogState) => void }> = ({ due: d, today, showAmount, onAction }) => (
  <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-slate-50 px-3 py-1.5 text-sm">
    <span className={`min-w-0 flex-1 basis-52 ${d.paidOn ? 'text-emerald-800' : d.dueDate < today ? 'font-semibold text-rose-700' : 'text-slate-800'}`}>
      {d.paidOn ? `${d.splitOf !== null ? 'Pago parcial' : 'Pagada'} el ${formatYmd(d.paidOn)} · ${paymentLabel(d)}` : `${dueLabel(d.dueDate, today)} (${formatYmd(d.dueDate)})`}
      {d.installments > 1 && <span className="font-normal text-slate-600"> · cuota {d.installment} de {d.installments}</span>}
    </span>
    {(d.installments > 1 || d.paidOn || showAmount) && <span className="text-slate-900 tabular">{formatARS(d.paidOn ? (d.paidCents ?? d.amountCents) : d.amountCents)}</span>}
    {!onAction ? null : d.paidOn ? (
      <SmallIcon label="Deshacer el pago" icon={Undo2} onClick={() => onAction({ kind: 'undo', due: d })} />
    ) : (
      <span className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onAction({ kind: 'pay', due: d })}
          className="inline-flex items-center gap-1.5 rounded-lg bg-orange-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-700 active:scale-96 transition cursor-pointer"
        >
          <Check className="h-3.5 w-3.5" />
          Pagar
        </button>
        <SmallIcon label="Cambiar fecha o importe" icon={Pencil} onClick={() => onAction({ kind: 'edit', due: d })} />
      </span>
    )}
  </li>
);
