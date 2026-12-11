import React, { useState } from 'react';
import { AlertTriangle, Check, Download, Loader2, Upload } from 'lucide-react';
import { apiFetch } from '../api/client';
import { readTableFromFile } from '../lib/readTable';
import { fetchAllProducts } from '../lib/productPages';
import { normalizeImportCode, tableToImportRows } from '../../shared/productImport';
import { planRecode, type RecodeFileRow, type RecodeMove, type RecodePlan, type RecodeSystemProduct } from '../../shared/productRecode';
import { arTodayIso } from '../../shared/time';

const CHUNK = 250;
/** "Reservar" mueve lo que el archivo no tiene: solo con el listado completo de GestionFE (~16.600 artículos). */
const MIN_ROWS_FOR_RESERVE = 5000;

const esc = (v: string | number | null) => {
  const s = v === null ? '' : String(v);
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * Corrige los códigos que en el sistema son otro artículo que en GestionFE, antes de importar precios y stock.
 * Todo se calcula en el navegador; al servidor solo van los cambios de código.
 */
export const ProductRecodeCard: React.FC = () => {
  const [fileName, setFileName] = useState<string | null>(null);
  const [plan, setPlan] = useState<RecodePlan | null>(null);
  const [data, setData] = useState<{ fileRows: RecodeFileRow[]; products: RecodeSystemProduct[] } | null>(null);
  // Plan aprobado: los códigos numéricos quedan para GestionFE; los de catálogo pasan a MARCA-código.
  const [reserveNumeric, setReserveNumeric] = useState(true);
  const [fileCount, setFileCount] = useState(0);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ changed: number; already: number; skipped: { id: number; reason: string }[] } | null>(null);

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPlan(null);
    setResult(null);
    setError(null);
    setFileName(file.name);
    try {
      setProgress('Leyendo el archivo de GestionFE...');
      const { rows } = tableToImportRows(await readTableFromFile(file));
      const fileRows = rows
        .map((r) => ({ code: normalizeImportCode(r.sku), name: String(r.nombre ?? '').trim() }))
        .filter((r): r is { code: string; name: string } => !!r.code && !!r.name);
      if (!fileRows.length) throw new Error('El archivo no tiene artículos con código y descripción.');
      setFileCount(fileRows.length);
      const products = await fetchAllProducts({
        numericOnly: true,
        onProgress: (n) => setProgress(`Bajando artículos del sistema: ${n.toLocaleString('es-AR')}...`),
      });
      setData({ fileRows, products });
      setPlan(planRecode(fileRows, products, { reserveNumericCodes: reserveNumeric && fileRows.length >= MIN_ROWS_FOR_RESERVE }));
    } catch (err: any) {
      setError(err?.message || 'No se pudo analizar el archivo.');
    } finally {
      setProgress(null);
    }
  };

  const downloadDetail = () => {
    if (!plan) return;
    const lines = [
      ['ID', 'Codigo', 'Articulo_en_sistema', 'Articulo_en_GestionFE', 'Proveedor_catalogo', 'Stock_sistema', 'Codigo_provisorio', 'Codigo_final'].join(','),
      ...plan.conflicts.map((c) =>
        [c.id, esc(c.sku), esc(c.name), esc(c.fileName), esc(c.supplierName), c.stock, esc(c.tempSku), esc(c.finalSku)].join(','),
      ),
    ];
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `codigos-que-chocan-${arTodayIso()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const sendMoves = async (moves: RecodeMove[], label: string, acc: { changed: number; already: number; skipped: { id: number; reason: string }[] }) => {
    for (let i = 0; i < moves.length; i += CHUNK) {
      setProgress(`${label}: ${Math.min(i + CHUNK, moves.length).toLocaleString('es-AR')} de ${moves.length.toLocaleString('es-AR')}`);
      const r = await apiFetch<{ changed: number; already: number; skipped: { id: number; reason: string }[] }>('/products/recode', {
        method: 'POST',
        body: JSON.stringify({ items: moves.slice(i, i + CHUNK) }),
      });
      acc.changed += r.changed;
      acc.already += r.already;
      acc.skipped.push(...r.skipped);
    }
  };

  const apply = async () => {
    if (!plan || plan.conflicts.length === 0) return;
    const ok = window.confirm(
      `Se cambia el código de ${plan.conflicts.length.toLocaleString('es-AR')} artículos (pasan a MARCA-código o ANT-código` +
        (plan.phase2.length ? `, y ${plan.phase2.length.toLocaleString('es-AR')} toman su código de GestionFE` : '') +
        '). No se borra nada: ventas, stock e historial siguen en el mismo artículo. ¿Seguimos?',
    );
    if (!ok) return;
    setError(null);
    const acc = { changed: 0, already: 0, skipped: [] as { id: number; reason: string }[] };
    try {
      await sendMoves(plan.phase1, 'Liberando códigos', acc);
      // Solo pasan a la fase 2 los que sí se movieron en la fase 1.
      const blocked = new Set(acc.skipped.map((s) => s.id));
      await sendMoves(plan.phase2.filter((m) => !blocked.has(m.id)), 'Asignando el código de GestionFE', acc);
      setResult(acc);
    } catch (err: any) {
      setResult(acc);
      setError(`${err?.message || 'Se cortó el envío.'} Lo que ya se cambió quedó guardado; volvé a analizar el archivo y aplicá de nuevo.`);
    } finally {
      setProgress(null);
    }
  };

  const toggleReserve = (v: boolean) => {
    setReserveNumeric(v);
    if (data) setPlan(planRecode(data.fileRows, data.products, { reserveNumericCodes: v && data.fileRows.length >= MIN_ROWS_FOR_RESERVE }));
  };

  const clashing = plan?.conflicts.filter((c) => c.fileName !== null).length ?? 0;
  const reservedOnly = (plan?.conflicts.length ?? 0) - clashing;
  const withStock = plan?.conflicts.filter((c) => c.stock > 0).length ?? 0;

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-6 space-y-4">
      <div>
        <h3 className="text-sm font-bold text-slate-900">Corregir códigos con GestionFE</h3>
        <p className="text-xs text-slate-500">
          Usalo antes de importar con "Actualizar existentes". Compara el listado de artículos de GestionFE con el sistema y libera
          los códigos que acá son otro artículo, para que la importación no pise precio y stock del artículo equivocado.
        </p>
      </div>

      <div className="border-2 border-dashed border-slate-300 rounded-xl p-6 text-center hover:bg-slate-50/50 transition-colors">
        <Upload className="h-7 w-7 text-slate-400 mx-auto mb-2" />
        <label className="cursor-pointer text-xs font-semibold text-orange-600 hover:underline block">
          <span>{fileName ? `Analizar otro archivo (actual: ${fileName})` : 'Elegir artículos de GestionFE (.csv o .xlsx)'}</span>
          <input type="file" accept=".csv, .xlsx" onChange={handleFile} disabled={!!progress} className="hidden" />
        </label>
      </div>

      {progress && (
        <div className="flex items-center gap-2 p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700">
          <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
          <span>{progress}</span>
        </div>
      )}

      {error && <p className="text-xs text-red-700 p-3 bg-red-50 border border-red-200 rounded-xl">{error}</p>}

      {plan && !progress && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <p className="text-slate-500">Artículos en GestionFE</p>
              <p className="text-lg font-bold text-slate-900">{fileCount.toLocaleString('es-AR')}</p>
            </div>
            <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200">
              <p className="text-emerald-800">Mismo código y artículo</p>
              <p className="text-lg font-bold text-emerald-900">{plan.sameArticle.toLocaleString('es-AR')}</p>
            </div>
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200">
              <p className="text-rose-800">Código con otro artículo</p>
              <p className="text-lg font-bold text-rose-900">{clashing.toLocaleString('es-AR')}</p>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <p className="text-slate-500">Faltan en el sistema</p>
              <p className="text-lg font-bold text-slate-900">{plan.missingInSystem.toLocaleString('es-AR')}</p>
            </div>
          </div>

          <label className={`flex items-center gap-2 text-xs ${fileCount >= MIN_ROWS_FOR_RESERVE ? 'text-slate-700' : 'text-slate-400'}`}>
            <input
              type="checkbox"
              checked={reserveNumeric && fileCount >= MIN_ROWS_FOR_RESERVE}
              disabled={fileCount < MIN_ROWS_FOR_RESERVE}
              onChange={(e) => toggleReserve(e.target.checked)}
            />
            Reservar los códigos numéricos para GestionFE: mover también los que GestionFE no usa (solo artículos sin stock)
            {fileCount < MIN_ROWS_FOR_RESERVE && ' — necesita el listado completo de GestionFE'}
          </label>

          {plan.conflicts.length > 0 && (
            <>
              <div className="text-xs text-slate-700 space-y-1">
                <p>
                  Se cambia el código de <strong>{plan.conflicts.length.toLocaleString('es-AR')}</strong> artículos
                  {reservedOnly > 0 && ` (${reservedOnly.toLocaleString('es-AR')} sin stock con un código que GestionFE no usa)`}. Pasan a{' '}
                  <strong>MARCA-código</strong> (ej. DBH-9269), o <strong>ANT-código</strong> si no tienen marca, y se siguen encontrando
                  por ese número.{' '}
                  {plan.phase2.length > 0 && (
                    <>
                      <strong>{plan.phase2.length.toLocaleString('es-AR')}</strong> tienen la misma descripción en GestionFE con otro código
                      y toman ese código.
                    </>
                  )}
                </p>
                {withStock > 0 && (
                  <p className="flex items-start gap-1.5 text-amber-800">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      {withStock.toLocaleString('es-AR')} de los que chocan tienen stock en el sistema: revisalos en el detalle antes de
                      aplicar.
                    </span>
                  </p>
                )}
              </div>

              <div className="max-h-64 overflow-y-auto border border-slate-200 rounded-lg">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 sticky top-0">
                    <tr className="text-left text-slate-600">
                      <th className="px-2 py-1.5">Código</th>
                      <th className="px-2 py-1.5">En el sistema</th>
                      <th className="px-2 py-1.5">En GestionFE</th>
                      <th className="px-2 py-1.5">Queda como</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.conflicts.slice(0, 200).map((c) => (
                      <tr key={c.id} className="border-t border-slate-100">
                        <td className="px-2 py-1 font-mono">{c.sku}</td>
                        <td className="px-2 py-1">{c.name}</td>
                        <td className="px-2 py-1">{c.fileName ?? <span className="text-slate-400">no choca</span>}</td>
                        <td className="px-2 py-1 font-mono">{c.finalSku ?? c.tempSku}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {plan.conflicts.length > 200 && <p className="text-[11px] text-slate-500">Se muestran 200; el detalle completo está en el CSV.</p>}

              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={downloadDetail}
                  className="inline-flex items-center gap-1.5 px-3 py-2 border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-lg cursor-pointer active:scale-96"
                >
                  <Download className="h-4 w-4" />
                  Descargar detalle
                </button>
                <button
                  type="button"
                  onClick={apply}
                  disabled={!!result}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white text-xs font-bold rounded-lg cursor-pointer active:scale-96"
                >
                  <Check className="h-4 w-4" />
                  Aplicar corrección
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {result && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
          <p>
            Cambios de código guardados: <strong>{result.changed.toLocaleString('es-AR')}</strong>
            {result.already > 0 && ` (${result.already.toLocaleString('es-AR')} ya estaban)`}.
            {result.skipped.length > 0 && ` Sin cambiar: ${result.skipped.length.toLocaleString('es-AR')}.`}
          </p>
          {result.skipped.slice(0, 10).map((s) => (
            <p key={s.id} className="text-amber-800">
              ID {s.id}: {s.reason}
            </p>
          ))}
          <p>Ahora sí: importá el mismo archivo abajo con "Actualizar existentes".</p>
        </div>
      )}
    </div>
  );
};
