import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { FileText, Loader2, RotateCcw, AlertTriangle, CheckCircle2, Undo2, Printer, Receipt } from 'lucide-react';
import { renderFiscalDocumentHtml, saleConditionFor, type FiscalIssuer } from '../../shared/fiscal-print';
import { printDocument } from '../print/printService';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS } from '../../shared/money';
import {
  ARCA_CONDICIONES_IVA,
  ARCA_DOC_LABELS,
  arcaDateToIso,
  formatCuit,
  invoiceLetterForCondition,
  type ArcaInvoiceRecord,
} from '../../shared/arca';
import type { SaleDetail } from '../../worker/services/sales.service';

interface ArcaConfigInfo {
  environment: 'homologacion' | 'produccion';
  configured: boolean;
  cuit: string | null;
  ptoVta: number | null;
  issuer: FiscalIssuer | null;
}

interface Props {
  sale: SaleDetail;
  isAdmin: boolean;
  /** Avisa al ticket si la venta tiene factura electrónica autorizada. */
  onAuthorizedChange?: (invoice: ArcaInvoiceRecord | null) => void;
  /** Datos fiscales elegidos al empezar la venta en el POS. */
  prefill?: { condicionIvaReceptorId: number; docTipo: number; docNro: string; receptorNombre: string } | null;
  /** Error del intento automático de facturar al cobrar (abre el formulario para corregir). */
  initialError?: string | null;
}

const inputCls =
  'w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white focus:outline-none focus:border-orange-500';

function QrImage({ url }: { url: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    QRCode.toDataURL(url, { margin: 1, width: 132, errorCorrectionLevel: 'M' })
      .then(setSrc)
      .catch(() => setSrc(null));
  }, [url]);
  if (!src) return null;
  return <img src={src} alt="Código QR de ARCA" className="h-24 w-24 shrink-0" />;
}

async function printFiscal(inv: ArcaInvoiceRecord, sale: SaleDetail, issuer: FiscalIssuer, format: 'a4' | 'ticket80') {
  const qrDataUrl = inv.qrUrl ? await QRCode.toDataURL(inv.qrUrl, { margin: 1, width: 240, errorCorrectionLevel: 'M' }) : null;
  printDocument({
    kind: format === 'a4' ? 'a4' : 'ticket',
    title: `${inv.cbteTipoLabel} ${inv.numberFormatted ?? ''}`.trim(),
    html: renderFiscalDocumentHtml({
      format,
      issuer,
      invoice: inv,
      // La nota de crédito se imprime por su importe total, sin detalle de artículos.
      lines:
        inv.kind === 'credit_note'
          ? [{ code: '-', description: `Anulación/devolución de ${sale.saleNumber}`, quantity: 1, unitPriceCents: inv.impTotalCents }]
          : sale.items.map((it) => ({ code: it.sku, description: it.name, quantity: it.quantity, unitPriceCents: it.unitPriceCents })),
      saleCondition: saleConditionFor(sale.paymentMethodName),
      qrDataUrl,
      issuedAt: inv.updatedAt,
    }),
  });
}

function PrintButtons({ inv, sale, issuer }: { inv: ArcaInvoiceRecord; sale: SaleDetail; issuer: FiscalIssuer | null }) {
  if (!issuer) return null;
  const btn =
    'px-2.5 py-1.5 border border-slate-300 rounded-lg text-[11px] font-semibold text-slate-700 flex items-center gap-1 cursor-pointer active:scale-96 bg-white hover:bg-slate-50';
  return (
    <div className="flex gap-1.5 no-print">
      <button type="button" className={btn} onClick={() => printFiscal(inv, sale, issuer, 'ticket80')}>
        <Receipt className="h-3.5 w-3.5" />
        <span>Ticket 80 mm</span>
      </button>
      <button type="button" className={btn} onClick={() => printFiscal(inv, sale, issuer, 'a4')}>
        <Printer className="h-3.5 w-3.5" />
        <span>Factura A4</span>
      </button>
    </div>
  );
}

function InvoiceBlock({ inv, env }: { inv: ArcaInvoiceRecord; env: string }) {
  return (
    <div className="flex gap-3 items-start">
      {inv.qrUrl && <QrImage url={inv.qrUrl} />}
      <div className="text-xs space-y-0.5 min-w-0">
        <p className="font-bold text-slate-900">
          {inv.cbteTipoLabel} N° {inv.numberFormatted}
        </p>
        <p className="text-slate-600">
          {ARCA_DOC_LABELS[inv.docTipo]}
          {inv.docTipo !== 99 ? `: ${inv.docTipo === 80 ? formatCuit(inv.docNro) : inv.docNro}` : ''}
        </p>
        {inv.receptorNombre && <p className="text-slate-600 truncate">{inv.receptorNombre}</p>}
        <p className="text-slate-600">
          Neto {formatARS(inv.impNetoCents)} · IVA 21% {formatARS(inv.impIvaCents)}
        </p>
        <p className="font-mono text-slate-900">CAE {inv.cae}</p>
        <p className="font-mono text-slate-600">Vto. CAE {inv.caeVto ? arcaDateToIso(inv.caeVto) : '-'}</p>
        {env === 'homologacion' && (
          <p className="text-[11px] font-semibold text-amber-700">Entorno de pruebas de ARCA: sin validez fiscal.</p>
        )}
      </div>
    </div>
  );
}

export const ArcaInvoicePanel: React.FC<Props> = ({ sale, isAdmin, onAuthorizedChange, prefill, initialError }) => {
  const [config, setConfig] = useState<ArcaConfigInfo | null>(null);
  const [records, setRecords] = useState<ArcaInvoiceRecord[]>([]);
  const [formOpen, setFormOpen] = useState(Boolean(initialError));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const [condicion, setCondicion] = useState<number>(prefill?.condicionIvaReceptorId ?? sale.customerIvaConditionId ?? 5);
  const [docTipo, setDocTipo] = useState<number>(prefill?.docTipo ?? (sale.customerCuit ? 80 : 99));
  const [docNro, setDocNro] = useState<string>(prefill?.docNro ?? sale.customerCuit ?? '');
  const [nombre, setNombre] = useState<string>(prefill?.receptorNombre ?? sale.customerName ?? '');

  const letter = invoiceLetterForCondition(condicion);
  const env = config?.environment ?? 'homologacion';
  const invoice = records.find((r) => r.kind === 'invoice' && r.environment === env) ?? null;
  const creditNote = records.find((r) => r.kind === 'credit_note' && r.environment === env) ?? null;
  const authorized = invoice?.status === 'authorized' ? invoice : null;

  useEffect(() => {
    let alive = true;
    Promise.all([
      apiFetch<ArcaConfigInfo>('/arca/config'),
      apiFetch<{ items: ArcaInvoiceRecord[] }>(`/sales/${sale.id}/arca`),
    ])
      .then(([cfg, list]) => {
        if (!alive) return;
        setConfig(cfg);
        setRecords(list.items);
      })
      .catch(() => alive && setConfig(null));
    return () => {
      alive = false;
    };
  }, [sale.id]);

  useEffect(() => {
    onAuthorizedChange?.(authorized);
  }, [authorized?.id, authorized?.status]);

  useEffect(() => {
    if (letter === 'A') setDocTipo(80);
    if (condicion !== 5 && docTipo === 99) setDocTipo(80);
  }, [condicion]);

  const upsert = (rec: ArcaInvoiceRecord) =>
    setRecords((prev) => [...prev.filter((r) => !(r.kind === rec.kind && r.environment === rec.environment)), rec]);

  const reload = async () => {
    const list = await apiFetch<{ items: ArcaInvoiceRecord[] }>(`/sales/${sale.id}/arca`);
    setRecords(list.items);
  };

  const submitInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const rec = await apiFetch<ArcaInvoiceRecord>(`/sales/${sale.id}/arca/invoice`, {
        method: 'POST',
        body: JSON.stringify({
          condicionIvaReceptorId: condicion,
          docTipo,
          docNro: docTipo === 99 ? '0' : docNro,
          receptorNombre: nombre.trim() || null,
          saveToCustomer: true,
        }),
      });
      upsert(rec);
      setFormOpen(false);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.message : 'No se pudo facturar en ARCA.';
      const fieldMsg =
        err instanceof ApiClientError && Array.isArray(err.details)
          ? err.details.map((d: { message: string }) => d.message).join(' ')
          : '';
      setError(fieldMsg || msg);
      await reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const submitCreditNote = async () => {
    setBusy(true);
    setError(null);
    try {
      upsert(await apiFetch<ArcaInvoiceRecord>(`/sales/${sale.id}/arca/credit-note`, { method: 'POST' }));
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'No se pudo emitir la nota de crédito.');
      await reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  if (!config) return null;

  if (!config.configured) {
    return isAdmin ? (
      <p className="text-[11px] text-slate-400 no-print">
        Facturación electrónica ARCA sin configurar (faltan certificado, CUIT o punto de venta).
      </p>
    ) : null;
  }

  const saleReversed = sale.status !== 'completed';

  return (
    <div className="border border-slate-200 rounded-lg p-3 space-y-2.5">
      {authorized ? (
        <div className="space-y-2">
          <InvoiceBlock inv={authorized} env={env} />
          <PrintButtons inv={authorized} sale={sale} issuer={config.issuer} />
        </div>
      ) : (
        <>
          {invoice?.status === 'pending' && (
            <p className="flex items-start gap-1.5 text-[11px] text-amber-800 no-print">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>Quedó un intento sin respuesta de ARCA. Al reintentar se verifica si llegó a autorizarse.</span>
            </p>
          )}
          {invoice?.status === 'rejected' && invoice.errorMessage && !error && (
            <p className="flex items-start gap-1.5 text-[11px] text-rose-700 no-print">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>Último rechazo: {invoice.errorMessage}</span>
            </p>
          )}

          {!formOpen && sale.status !== 'voided' && (
            <button
              type="button"
              onClick={() => setFormOpen(true)}
              className="w-full py-2 bg-white hover:bg-orange-50 border border-orange-300 text-orange-700 text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 cursor-pointer active:scale-96 transition-all no-print"
            >
              {invoice?.status === 'pending' ? <RotateCcw className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
              <span>{invoice?.status === 'pending' ? 'Reintentar factura en ARCA' : 'Facturar en ARCA'}</span>
            </button>
          )}

          {formOpen && (
            <form onSubmit={submitInvoice} className="space-y-2 no-print">
              <label className="block space-y-0.5">
                <span className="text-[11px] font-semibold text-slate-500">Condición frente al IVA del cliente</span>
                <select value={condicion} onChange={(e) => setCondicion(Number(e.target.value))} className={inputCls}>
                  {ARCA_CONDICIONES_IVA.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-5 gap-2">
                <label className="col-span-2 block space-y-0.5">
                  <span className="text-[11px] font-semibold text-slate-500">Documento</span>
                  <select
                    value={docTipo}
                    onChange={(e) => setDocTipo(Number(e.target.value))}
                    disabled={letter === 'A'}
                    className={inputCls}
                  >
                    <option value={80}>CUIT</option>
                    {letter === 'B' && <option value={96}>DNI</option>}
                    {letter === 'B' && <option value={86}>CUIL</option>}
                    {letter === 'B' && condicion === 5 && <option value={99}>Sin identificar</option>}
                  </select>
                </label>
                <label className="col-span-3 block space-y-0.5">
                  <span className="text-[11px] font-semibold text-slate-500">Número</span>
                  <input
                    value={docTipo === 99 ? '' : docNro}
                    onChange={(e) => setDocNro(e.target.value)}
                    disabled={docTipo === 99}
                    inputMode="numeric"
                    placeholder={docTipo === 99 ? 'Consumidor Final' : docTipo === 96 ? '30123456' : '20-12345678-9'}
                    className={`${inputCls} font-mono`}
                  />
                </label>
              </div>
              {docTipo !== 99 && (
                <label className="block space-y-0.5">
                  <span className="text-[11px] font-semibold text-slate-500">Nombre o razón social</span>
                  <input value={nombre} onChange={(e) => setNombre(e.target.value)} className={inputCls} />
                </label>
              )}
              <p className="text-[11px] text-slate-600">
                Se emite <strong>Factura {letter}</strong> por {formatARS(sale.totalCents)} (IVA 21% incluido).
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setFormOpen(false);
                    setError(null);
                  }}
                  className="px-3 py-2 border border-slate-300 text-xs font-medium text-slate-700 rounded-lg cursor-pointer active:scale-96 transition-all"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="flex-1 py-2 bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 cursor-pointer active:scale-96 transition-all"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  <span>{busy ? 'Pidiendo CAE a ARCA...' : `Emitir Factura ${letter}`}</span>
                </button>
              </div>
            </form>
          )}
        </>
      )}

      {authorized && saleReversed && isAdmin && creditNote?.status !== 'authorized' && (
        <button
          type="button"
          disabled={busy}
          onClick={submitCreditNote}
          className="w-full py-2 bg-white hover:bg-rose-50 border border-rose-300 text-rose-700 text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 cursor-pointer active:scale-96 transition-all no-print"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
          <span>Emitir Nota de Crédito por la anulación/devolución</span>
        </button>
      )}
      {creditNote?.status === 'authorized' && (
        <div className="pt-2 border-t border-slate-100">
          <InvoiceBlock inv={creditNote} env={env} />
          <PrintButtons inv={creditNote} sale={sale} issuer={config.issuer} />
        </div>
      )}

      {error && (
        <p className="flex items-start gap-1.5 text-[11px] text-rose-700 no-print">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
};
