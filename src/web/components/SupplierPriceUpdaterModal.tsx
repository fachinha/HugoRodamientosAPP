import React, { useState, useEffect } from 'react';
import {
  X,
  Sparkles,
  Upload,
  ExternalLink,
  Copy,
  Check,
  RefreshCw,
  Loader2,
  Building2,
  KeyRound,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { rowsFromPriceFile, parseRowsInChunks, downloadPortalList, searchPortalCodes, SEARCH_COLUMNS } from '../lib/priceListFile';
import { formatARS } from '../../shared/money';
import { parseDiscountChain, effectiveDiscountPct, type SupplierDetail } from '../../shared/replenishment';
import type { ParsedSupplierPricePreviewItem } from '../../worker/services/supplier-prices.service';

interface SupplierPriceUpdaterModalProps {
  isOpen: boolean;
  onClose: () => void;
  suppliers: SupplierDetail[];
  initialSupplierId?: number | null;
  onPricesUpdated: () => void;
}

export const SupplierPriceUpdaterModal: React.FC<SupplierPriceUpdaterModalProps> = ({
  isOpen,
  onClose,
  suppliers,
  initialSupplierId,
  onPricesUpdated,
}) => {
  const [selectedSupplierId, setSelectedSupplierId] = useState<number>(
    initialSupplierId || suppliers[0]?.id || 1,
  );
  const [portalInfo, setPortalInfo] = useState<{
    portalUrl: string | null;
    portalUser: string | null;
    portalPass: string | null;
    hasCredentials: boolean;
    lastPriceSyncAt: string | null;
  } | null>(null);
  const [loadingPortal, setLoadingPortal] = useState(false);
  const [portalSyncMsg, setPortalSyncMsg] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'user' | 'pass' | null>(null);

  // Bonificación sobre la lista: arranca con la que tiene guardada el proveedor; acepta cascada "40+10".
  const [discountText, setDiscountText] = useState<string>('');
  const discountValid = parseDiscountChain(discountText) !== null;
  /** Solo si se cambia a mano se manda un descuento fijo; si no, el servidor usa el de la ficha por marca y pago. */
  const [discountEdited, setDiscountEdited] = useState(false);
  const supplierDiscountPct = discountEdited ? effectiveDiscountPct(discountText) : undefined;
  const [targetMarginPct, setTargetMarginPct] = useState<number>(48);
  useEffect(() => {
    if (!isOpen) return;
    apiFetch<{ pricingMarginPct?: number }>('/settings')
      .then((s) => setTargetMarginPct(s.pricingMarginPct ?? 48))
      .catch(() => undefined);
  }, [isOpen]);
  const [updateCounterPrices, setUpdateCounterPrices] = useState<boolean>(true);
  const [pastedText, setPastedText] = useState<string>('');
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);

  const [parsing, setParsing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [connector, setConnector] = useState<{ supported: boolean; mode: 'file' | 'search' | null; label: string | null; ready: boolean; needsLogin: boolean } | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const [previewResult, setPreviewResult] = useState<{
    aiEngineUsed: string;
    totalExtracted: number;
    matchedCount: number;
    unmatchedCount: number;
    items: ParsedSupplierPricePreviewItem[];
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const defaultSup =
      initialSupplierId ||
      suppliers.find((s) => s.hasPortalCredentials)?.id ||
      suppliers[0]?.id ||
      1;
    setSelectedSupplierId(defaultSup);
    setPreviewResult(null);
    setErrorMsg(null);
    setSuccessMsg(null);
    setPortalSyncMsg(null);
    setSelectedFileName(null);
    setPastedText('');
  }, [isOpen, initialSupplierId, suppliers]);

  // Al elegir proveedor, la bonificación arranca con la que tiene guardada en su ficha.
  useEffect(() => {
    if (!isOpen) return;
    const sup = suppliers.find((x) => x.id === selectedSupplierId);
    setDiscountText(sup?.discountChain ?? '');
    setDiscountEdited(false);
  }, [isOpen, selectedSupplierId, suppliers]);

  useEffect(() => {
    if (!isOpen || !selectedSupplierId) return;
    setLoadingPortal(true);
    setPortalSyncMsg(null);
    apiFetch<any>(`/suppliers/${selectedSupplierId}/portal-info`)
      .then((res) => setPortalInfo(res))
      .catch(() => setPortalInfo(null))
      .finally(() => setLoadingPortal(false));
    setConnector(null);
    apiFetch<any>(`/suppliers/${selectedSupplierId}/portal-connector`)
      .then((res) => setConnector(res))
      .catch(() => setConnector(null));
  }, [isOpen, selectedSupplierId]);

  if (!isOpen) return null;

  const selectedSupplier = suppliers.find((s) => s.id === selectedSupplierId) || null;

  const handleCopyCredential = async (field: 'user' | 'pass', value: string | null) => {
    if (!value) return;
    await navigator.clipboard.writeText(value).catch(() => {});
    setCopiedField(field);
    window.setTimeout(() => setCopiedField(null), 2000);
  };

  const handleTestPortalConnection = async () => {
    setLoadingPortal(true);
    setPortalSyncMsg(null);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ message: string; portalUrl: string | null }>(
        `/suppliers/${selectedSupplierId}/portal-sync`,
        { method: 'POST' },
      );
      setPortalSyncMsg(res.message);
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al verificar el portal del proveedor.');
    } finally {
      setLoadingPortal(false);
    }
  };

  /** Analiza una lista completa (Excel, CSV o ZIP) mandándola por partes. */
  const analyzeListFile = async (buf: ArrayBuffer, fileName: string) => {
    const rows = await rowsFromPriceFile(buf, fileName);
    if (!rows || rows.length === 0) throw new Error('La lista no contiene renglones legibles.');
    setProgress(`Analizando ${rows.length.toLocaleString('es-AR')} renglones...`);
    const res = await parseRowsInChunks(selectedSupplierId, rows, { supplierDiscountPct, targetMarginPct }, (done, total) =>
      setProgress(`Analizando ${done.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} renglones...`),
    );
    setPreviewResult(res);
  };

  /** Botón "Traer lista del portal": el servidor inicia sesión con la cuenta de Hugo y baja la lista. */
  const handleFetchFromPortal = async () => {
    if (!discountValid) {
      setErrorMsg('Revisá la bonificación: tiene que ser un número o una cascada como 40+10.');
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setPreviewResult(null);
    setParsing(true);
    setProgress(`Entrando al portal de ${connector?.label || 'el proveedor'} y bajando la lista...`);
    try {
      if (connector?.mode === 'search') {
        // Sin lista descargable: se buscan en el portal los artículos del local de este proveedor.
        const found = await searchPortalCodes(selectedSupplierId, (done, total, ok) =>
          setProgress(`Buscando en ${connector.label}: ${done} de ${total} artículos (${ok} encontrados)...`),
        );
        if (found.rows.length === 0) throw new Error(`No se encontró ninguno de los ${found.total} artículos en el portal de ${connector.label}.`);
        setSelectedFileName(`${connector.label}: ${found.rows.length} de ${found.total} artículos encontrados`);
        setProgress('Comparando con los precios del sistema...');
        setPreviewResult(
          await parseRowsInChunks(selectedSupplierId, found.rows, { supplierDiscountPct, targetMarginPct }, undefined, SEARCH_COLUMNS),
        );
      } else {
        const { buf, fileName } = await downloadPortalList(selectedSupplierId);
        setSelectedFileName(fileName);
        await analyzeListFile(buf, fileName);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'No se pudo traer la lista del portal.');
    } finally {
      setParsing(false);
      setProgress(null);
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!discountValid) {
      setErrorMsg('Revisá la bonificación: tiene que ser un número o una cascada como 40+10.');
      return;
    }
    const file = e.target.files?.[0];
    if (!file) return;

    setSelectedFileName(file.name);
    setErrorMsg(null);
    setSuccessMsg(null);
    setPreviewResult(null);
    setParsing(true);

    try {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.pdf') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png')) {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const b64 = btoa(binary);
        const isPdf = lower.endsWith('.pdf');
        const imgMime = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
        const res = await apiFetch<any>(`/suppliers/${selectedSupplierId}/ai-price-parse`, {
          method: 'POST',
          body: JSON.stringify({
            pdfBase64: isPdf ? b64 : undefined,
            imageBase64: !isPdf ? b64 : undefined,
            imageMediaType: !isPdf ? imgMime : undefined,
            supplierDiscountPct,
            targetMarginPct,
          }),
        });
        setPreviewResult(res);
      } else {
        // Excel, CSV o ZIP: se lee entero (antes se cortaba en 3.000 renglones) y se analiza por partes
        await analyzeListFile(await file.arrayBuffer(), file.name);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'No se pudo leer la lista de precios.');
    } finally {
      setParsing(false);
      setProgress(null);
      e.target.value = '';
    }
  };

  const handleParsePastedText = async () => {
    if (!discountValid) {
      setErrorMsg('Revisá la bonificación: tiene que ser un número o una cascada como 40+10.');
      return;
    }
    if (!pastedText.trim()) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setPreviewResult(null);
    setParsing(true);
    try {
      const res = await apiFetch<any>(`/suppliers/${selectedSupplierId}/ai-price-parse`, {
        method: 'POST',
        body: JSON.stringify({
          rawText: pastedText,
          supplierDiscountPct,
          targetMarginPct,
        }),
      });
      setPreviewResult(res);
    } catch (err: any) {
      setErrorMsg(err.message || 'No se pudo analizar el texto con Claude IA.');
    } finally {
      setParsing(false);
    }
  };

  const handleApplyMatchedUpdates = async () => {
    if (!previewResult) return;
    const matchedItems = previewResult.items
      .filter((it) => it.matchedProductId && it.newCostCents > 0)
      .map((it) => ({
        productId: it.matchedProductId as number,
        supplierCode: it.supplierCode,
        brand: it.brand,
        newCostCents: it.newCostCents,
        newSalePriceCents: it.suggestedPriceCents,
      }));

    if (matchedItems.length === 0) {
      setErrorMsg('No hay artículos coincidentes en el catálogo para actualizar.');
      return;
    }

    setApplying(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{
        updatedOptionsCount: number;
        updatedProductsCount: number;
      }>(`/suppliers/${selectedSupplierId}/ai-price-apply`, {
        method: 'POST',
        body: JSON.stringify({
          updateCounterPrices,
          items: matchedItems,
        }),
      });
      setSuccessMsg(
        `Precios actualizados correctamente en ${selectedSupplier?.name}: ${res.updatedOptionsCount} costos de proveedor puestos al día.`,
      );
      setPreviewResult(null);
      onPricesUpdated();
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al aplicar la actualización de precios.');
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-4xl w-full max-h-[94vh] flex flex-col overflow-hidden">
        {/* Encabezado */}
        <div className="p-5 bg-slate-900 text-white flex items-start justify-between gap-4 border-b border-slate-800">
          <div>
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-orange-400 shrink-0" />
              <span>Actualizador de Precios de Proveedores con IA (Claude)</span>
            </h3>
            <p className="text-xs text-slate-300 mt-1">
              Conectá con los portales de tus proveedores o subí su lista Excel, CSV, PDF o correo para poner al día costos y precios automáticamente.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-5 text-xs">
          {/* 1. Selector de proveedor y acceso rápido a su portal */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 p-4 bg-slate-50 border border-slate-200 rounded-xl">
            <div className="md:col-span-6 space-y-2">
              <label className="block font-bold text-slate-800 flex items-center gap-1.5">
                <Building2 className="h-4 w-4 text-orange-600" />
                <span>Proveedor a actualizar</span>
              </label>
              <select
                value={selectedSupplierId}
                onChange={(e) => {
                  setSelectedSupplierId(Number(e.target.value));
                  setPreviewResult(null);
                  setSuccessMsg(null);
                  setErrorMsg(null);
                }}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-bold text-slate-900"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.legacyCode ? `[${s.legacyCode}] ` : ''}
                    {s.name} ({s.city})
                    {s.hasPortalCredentials ? ' · Portal conectado' : ''}
                  </option>
                ))}
              </select>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                    Bonificación s/lista (%)
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={discountText}
                    placeholder="Ej: 40 o 40+10"
                    onChange={(e) => {
                      setDiscountText(e.target.value);
                      setDiscountEdited(true);
                    }}
                    className={`w-full px-2.5 py-1.5 bg-white border rounded-lg font-mono font-bold ${discountValid ? 'border-slate-300' : 'border-rose-400'}`}
                  />
                  <p className={`mt-0.5 text-[10px] ${discountValid ? 'text-slate-500' : 'text-rose-600'}`}>
                    {!discountValid
                      ? 'Escribí un número o una cascada como 40+10.'
                      : discountEdited
                        ? `Total: ${(supplierDiscountPct ?? 0).toLocaleString('es-AR')} % para toda la lista`
                        : `Según la ficha del proveedor${selectedSupplier?.brandDiscounts ? ' (por marca' : ''}${selectedSupplier?.paymentDiscountChain ? `${selectedSupplier?.brandDiscounts ? ' y' : ' (más'} pago ${selectedSupplier.paymentDiscountChain} %` : ''}${selectedSupplier?.brandDiscounts || selectedSupplier?.paymentDiscountChain ? ')' : ''}`}
                  </p>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                    Rentabilidad sugerida (%)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={300}
                    step={1}
                    value={targetMarginPct}
                    onChange={(e) => setTargetMarginPct(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono font-bold"
                  />
                </div>
              </div>
            </div>

            {/* Tarjeta de credenciales de portal configuradas */}
            <div className="md:col-span-6 bg-white border border-slate-200 rounded-xl p-3.5 flex flex-col justify-between space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-slate-800 flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-orange-600" />
                  <span>Cuenta del Portal del Proveedor</span>
                </span>
                {portalInfo?.lastPriceSyncAt && (
                  <span className="text-[10px] text-emerald-700 font-semibold">
                    Últ. act.: {new Date(portalInfo.lastPriceSyncAt).toLocaleDateString('es-AR')}
                  </span>
                )}
              </div>

              {loadingPortal ? (
                <div className="py-3 text-slate-400 flex items-center gap-2">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Consultando cuenta configurada...</span>
                </div>
              ) : portalInfo?.hasCredentials ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 bg-slate-50 px-2.5 py-1.5 rounded border border-slate-200">
                    <span className="text-[11px] text-slate-600 truncate">
                      Usuario: <strong className="font-mono text-slate-900">{portalInfo.portalUser}</strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyCredential('user', portalInfo.portalUser)}
                      className="text-[10px] font-bold text-orange-600 hover:text-orange-700 inline-flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      {copiedField === 'user' ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedField === 'user' ? 'Copiado' : 'Copiar usuario'}</span>
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-2 bg-slate-50 px-2.5 py-1.5 rounded border border-slate-200">
                    <span className="text-[11px] text-slate-600">
                      Clave guardada: <strong className="font-mono text-slate-900">••••••••</strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyCredential('pass', portalInfo.portalPass)}
                      className="text-[10px] font-bold text-orange-600 hover:text-orange-700 inline-flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      {copiedField === 'pass' ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedField === 'pass' ? 'Clave copiada' : 'Copiar clave'}</span>
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleTestPortalConnection}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg font-bold text-[11px] cursor-pointer active:scale-96 transition-all"
                    >
                      <RefreshCw className="h-3.5 w-3.5 text-orange-400" />
                      <span>Verificar Portal / Sincronizar</span>
                    </button>
                    {portalInfo.portalUrl && (
                      <a
                        href={portalInfo.portalUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-orange-50 hover:bg-orange-100 text-orange-800 border border-orange-200 rounded-lg font-bold text-[11px] active:scale-96 transition-all"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>Abrir Web de Precios</span>
                      </a>
                    )}
                  </div>
                </div>
              ) : (
                <p className="text-[11px] text-slate-500">
                  Este proveedor se actualiza por archivo Excel, CSV, PDF o texto de lista recibido por correo. Podés configurar usuario/clave en Editar Proveedor.
                </p>
              )}
            </div>
          </div>

          {portalSyncMsg && (
            <div className="p-3 bg-sky-50 border border-sky-200 text-sky-900 rounded-xl text-xs leading-relaxed">
              {portalSyncMsg}
            </div>
          )}

          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl text-xs font-semibold flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          {/* Conexión automática al portal del proveedor */}
          {connector?.supported && (
            <div className="border border-emerald-200 bg-emerald-50/60 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-bold text-slate-900 text-sm">Traer la lista desde el portal de {connector.label}</p>
                <p className="text-[11px] text-slate-600">
                  {connector.ready
                    ? connector.mode === 'search'
                      ? 'El sistema entra con la cuenta del local, busca uno por uno los artículos que le comprás y te muestra los cambios para confirmar. Puede tardar unos minutos.'
                      : 'El sistema entra con la cuenta del local, baja la lista completa y te muestra los cambios para confirmar.'
                    : 'Falta cargar el usuario y la clave del portal en este proveedor (Pedidos a Proveedores → editar).'}
                </p>
              </div>
              <button
                type="button"
                disabled={parsing || !connector.ready}
                onClick={handleFetchFromPortal}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white rounded-lg font-bold text-xs cursor-pointer active:scale-96 transition-all"
              >
                {parsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                <span>Traer lista del portal</span>
              </button>
            </div>
          )}
          {progress && <p className="text-xs font-semibold text-slate-700">{progress}</p>}

          {/* 2. Subida de Lista Excel / CSV / PDF o Pegado Rápido para Lectura con IA */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <label className="border-2 border-dashed border-orange-300 hover:border-orange-500 bg-orange-50/40 hover:bg-orange-50/70 rounded-xl p-5 flex flex-col items-center justify-center text-center cursor-pointer transition-all space-y-2">
              <FileSpreadsheet className="h-8 w-8 text-orange-600" />
              <div>
                <p className="font-bold text-slate-900 text-sm">
                  Subir Lista de Precios (.xlsx, .xls, .csv o .pdf)
                </p>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Claude IA detecta automáticamente las columnas de código, código original y precios del proveedor.
                </p>
                {selectedFileName && (
                  <p className="text-[11px] font-mono font-bold text-orange-700 mt-1">
                    Archivo: {selectedFileName}
                  </p>
                )}
              </div>
              <span className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-orange-600 text-white rounded-lg font-bold text-xs shadow-xs">
                {parsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                <span>{parsing ? 'Leyendo lista con Claude IA...' : 'Seleccionar Archivo'}</span>
              </span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv,.zip,.txt,.pdf,.jpg,.jpeg,.png"
                onChange={handleFileSelected}
                disabled={parsing}
                className="hidden"
              />
            </label>

            <div className="border border-slate-200 rounded-xl p-4 space-y-2 flex flex-col justify-between bg-white">
              <div>
                <p className="font-bold text-slate-900">
                  O pegá renglones copiados del portal web / mail del proveedor
                </p>
                <textarea
                  rows={4}
                  value={pastedText}
                  onChange={(e) => setPastedText(e.target.value)}
                  placeholder="Pegá acá filas copiadas del portal o correo (ej: VKBA 7535 SKF $ 92.400)..."
                  className="w-full mt-1.5 px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
                />
              </div>
              <button
                type="button"
                disabled={parsing || !pastedText.trim()}
                onClick={handleParsePastedText}
                className="self-end inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white rounded-lg font-bold text-xs cursor-pointer active:scale-96 transition-all"
              >
                {parsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 text-orange-400" />}
                <span>Leer Precios con IA</span>
              </button>
            </div>
          </div>

          {/* 3. Vista previa de precios leídos y botón de confirmación */}
          {previewResult && (
            <div className="border border-slate-200 rounded-xl overflow-hidden space-y-0">
              <div className="p-3.5 bg-slate-900 text-white flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-bold text-xs">
                    {previewResult.aiEngineUsed} · {previewResult.totalExtracted} renglones leídos
                  </p>
                  <p className="text-[11px] text-slate-300">
                    Coincidentes en catálogo: <strong className="text-emerald-400">{previewResult.matchedCount}</strong> · Nuevos / sin match: {previewResult.unmatchedCount}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={updateCounterPrices}
                      onChange={(e) => setUpdateCounterPrices(e.target.checked)}
                      className="rounded text-orange-500"
                    />
                    <span>Actualizar también precio de venta sugerido (+{targetMarginPct}% e IVA)</span>
                  </label>

                  <button
                    type="button"
                    disabled={applying || previewResult.matchedCount === 0}
                    onClick={handleApplyMatchedUpdates}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white rounded-lg font-bold text-xs cursor-pointer active:scale-96 transition-all"
                  >
                    {applying ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                    <span>Aplicar {previewResult.matchedCount} Actualizaciones</span>
                  </button>
                </div>
              </div>

              <div className="max-h-64 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-100 text-slate-600 uppercase text-[10px] font-bold sticky top-0">
                    <tr>
                      <th className="px-3 py-2">Cód. Prov / Orig</th>
                      <th className="px-3 py-2">Artículo Vinculado</th>
                      <th className="px-3 py-2 text-right">Costo Anterior</th>
                      <th className="px-3 py-2 text-right">Nuevo Costo</th>
                      <th className="px-3 py-2 text-right">Variación</th>
                      <th className="px-3 py-2 text-right">Venta Sugerida</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {previewResult.items.slice(0, 150).map((it) => (
                      <tr key={it.rowKey} className={it.matchedProductId ? 'bg-white' : 'bg-slate-50/70 text-slate-400'}>
                        <td className="px-3 py-2 font-mono font-bold">
                          {it.supplierCode}
                          {it.originalCode && it.originalCode !== it.supplierCode && (
                            <span className="block text-[10px] text-indigo-700">Orig: {it.originalCode}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 max-w-xs truncate">
                          {it.matchedProductId ? (
                            <span className="font-semibold text-slate-900">
                              [{it.matchedSku}] {it.matchedName}
                            </span>
                          ) : (
                            <span>Sin vincular: {it.description}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-slate-500">
                          {it.currentCostCents ? formatARS(it.currentCostCents) : '—'}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-bold text-slate-900">
                          {formatARS(it.newCostCents)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-bold">
                          {it.costDiffPct !== null ? (
                            <span className={it.costDiffPct > 0 ? 'text-amber-700' : 'text-emerald-700'}>
                              {it.costDiffPct > 0 ? `+${it.costDiffPct}%` : `${it.costDiffPct}%`}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-semibold text-orange-700">
                          {it.suggestedPriceCents ? formatARS(it.suggestedPriceCents) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
