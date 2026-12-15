import React, { useState } from 'react';
import { Check, Loader2, Upload } from 'lucide-react';
import { apiFetch } from '../api/client';
import { readTableFromFile } from '../lib/readTable';
import { formatARS } from '../../shared/money';
import { tableToCostSheetRows, COST_SHEET_FIELD_LABELS, type CostSheetImportRow, type CostSheetImportField } from '../../shared/costSheetImport';

const CHUNK = 1000;

interface Summary {
  rows: number;
  found: number;
  notFound: number;
  notFoundSample: string[];
  withListCost: number;
  costChanged: number;
  costSample: { sku: string; name: string; beforeCents: number | null; afterCents: number }[];
  costBeforeTotalCents: number;
  costAfterTotalCents: number;
  freightChanged: number;
  vatChanged: number;
  vatZero: { sku: string; name: string }[];
  withMargin: number;
}

const empty = (): Summary => ({
  rows: 0, found: 0, notFound: 0, notFoundSample: [], withListCost: 0, costChanged: 0, costSample: [],
  costBeforeTotalCents: 0, costAfterTotalCents: 0, freightChanged: 0, vatChanged: 0, vatZero: [], withMargin: 0,
});

function merge(a: Summary, b: Summary): Summary {
  return {
    rows: a.rows + b.rows,
    found: a.found + b.found,
    notFound: a.notFound + b.notFound,
    notFoundSample: [...a.notFoundSample, ...b.notFoundSample].slice(0, 20),
    withListCost: a.withListCost + b.withListCost,
    costChanged: a.costChanged + b.costChanged,
    costSample: [...a.costSample, ...b.costSample].slice(0, 12),
    costBeforeTotalCents: a.costBeforeTotalCents + b.costBeforeTotalCents,
    costAfterTotalCents: a.costAfterTotalCents + b.costAfterTotalCents,
    freightChanged: a.freightChanged + b.freightChanged,
    vatChanged: a.vatChanged + b.vatChanged,
    vatZero: [...a.vatZero, ...b.vatZero].slice(0, 50),
    withMargin: a.withMargin + b.withMargin,
  };
}

/** Importa de GestionFE la ficha de costos de cada artículo y deja el costo neto calculado. */
export const CostSheetImportCard: React.FC = () => {
  const [rows, setRows] = useState<CostSheetImportRow[]>([]);
  const [columns, setColumns] = useState<Partial<Record<CostSheetImportField, string>>>({});
  const [applyFreight, setApplyFreight] = useState(true);
  const [applyVat, setApplyVat] = useState(true);
  const [preview, setPreview] = useState<Summary | null>(null);
  const [result, setResult] = useState<Summary | null>(null);
  const [progress, setProgress] = useState<{ phase: string; done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (path: 'preview' | 'commit', list: CostSheetImportRow[], phase: string) => {
    let acc = empty();
    for (let i = 0; i < list.length; i += CHUNK) {
      setProgress({ phase, done: i, total: list.length });
      const res = await apiFetch<Summary>(`/imports/cost-sheet/${path}`, {
        method: 'POST',
        body: JSON.stringify({ rows: list.slice(i, i + CHUNK), applyFreight, applyVat }),
      });
      acc = merge(acc, res);
    }
    return acc;
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPreview(null);
    setResult(null);
    setError(null);
    try {
      const parsed = tableToCostSheetRows(await readTableFromFile(file));
      if (!parsed.rows.length) throw new Error('El archivo no tiene artículos debajo de los encabezados.');
      setRows(parsed.rows);
      setColumns(parsed.columns);
      setPreview(await run('preview', parsed.rows, 'Revisando'));
    } catch (err: any) {
      setError(err?.message || 'No se pudo leer el archivo.');
      setRows([]);
    } finally {
      setProgress(null);
    }
  };

  const handleCommit = async () => {
    setError(null);
    try {
      setResult(await run('commit', rows, 'Aplicando'));
      setPreview(null);
      setRows([]);
    } catch (err: any) {
      setError(`Se cortó la importación: ${err.message}. Podés volver a cargar el mismo archivo: aplicarlo dos veces deja lo mismo.`);
    } finally {
      setProgress(null);
    }
  };

  const recheck = async (nextFreight: boolean, nextVat: boolean) => {
    if (!rows.length) return;
    // Se vuelve a revisar con las opciones nuevas (los totales de flete e IVA cambian).
    setProgress({ phase: 'Revisando', done: 0, total: rows.length });
    try {
      let acc = empty();
      for (let i = 0; i < rows.length; i += CHUNK) {
        const res = await apiFetch<Summary>('/imports/cost-sheet/preview', {
          method: 'POST',
          body: JSON.stringify({ rows: rows.slice(i, i + CHUNK), applyFreight: nextFreight, applyVat: nextVat }),
        });
        acc = merge(acc, res);
      }
      setPreview(acc);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setProgress(null);
    }
  };

  const s = result ?? preview;
  const pctDown =
    s && s.costBeforeTotalCents > 0 ? Math.round((1 - s.costAfterTotalCents / s.costBeforeTotalCents) * 1000) / 10 : null;

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-6 space-y-4">
      <div>
        <h3 className="text-sm font-bold text-slate-900">Ficha de costos desde GestionFE</h3>
        <p className="text-xs text-slate-500">
          Carga en cada artículo el costo de lista, las bonificaciones de artículo, factura y pago, el recargo, el flete, el IVA y el margen,
          y recalcula el costo neto. No cambia precios de venta: los desactualizados se ven en Productos.
        </p>
      </div>

      <div className="flex flex-wrap gap-4 text-xs text-slate-700">
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={applyFreight}
            onChange={(e) => {
              setApplyFreight(e.target.checked);
              void recheck(e.target.checked, applyVat);
            }}
            className="rounded text-orange-600"
          />
          Reemplazar el flete por el de GestionFE
        </label>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={applyVat}
            onChange={(e) => {
              setApplyVat(e.target.checked);
              void recheck(applyFreight, e.target.checked);
            }}
            className="rounded text-orange-600"
          />
          Tomar el IVA de GestionFE (el 0 % no se aplica, se lista para revisar)
        </label>
      </div>

      <div className="border-2 border-dashed border-slate-300 rounded-xl p-6 text-center hover:bg-slate-50/50 transition-colors">
        <Upload className="h-7 w-7 text-slate-400 mx-auto mb-2" />
        <label className="cursor-pointer text-xs font-semibold text-orange-600 hover:underline block">
          <span>Elegir artículos con costos (.csv o .xlsx)</span>
          <input type="file" accept=".csv, .xlsx" onChange={handleFile} className="hidden" />
        </label>
      </div>

      {progress && (
        <div className="flex items-center gap-2 p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700">
          <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
          <span>
            {progress.phase} {progress.done.toLocaleString('es-AR')} de {progress.total.toLocaleString('es-AR')} artículos…
          </span>
        </div>
      )}

      {error && <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs">{error}</div>}

      {preview && Object.keys(columns).length > 0 && (
        <p className="text-[11px] text-slate-500">
          Columnas:{' '}
          {Object.entries(columns)
            .map(([f, h]) => `${COST_SHEET_FIELD_LABELS[f as CostSheetImportField]} = "${h}"`)
            .join(' · ')}
        </p>
      )}

      {s && (
        <div className={`p-3 rounded-xl border text-xs space-y-2 ${result ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-slate-50 border-slate-200 text-slate-700'}`}>
          {result && (
            <p className="flex items-center gap-1.5 font-bold">
              <Check className="h-4 w-4" /> Ficha de costos importada.
            </p>
          )}
          <ul className="space-y-0.5">
            <li>
              {s.found.toLocaleString('es-AR')} artículos encontrados de {s.rows.toLocaleString('es-AR')}
              {s.notFound > 0 && ` · ${s.notFound.toLocaleString('es-AR')} sin coincidencia (${s.notFoundSample.slice(0, 8).join(', ')}${s.notFound > 8 ? '…' : ''})`}
            </li>
            <li>
              {s.withListCost.toLocaleString('es-AR')} con costo de lista · {s.costChanged.toLocaleString('es-AR')} {result ? 'cambiaron' : 'cambian'} de costo
              {pctDown !== null && ` (en total, el costo ${pctDown >= 0 ? 'baja' : 'sube'} ${Math.abs(pctDown).toLocaleString('es-AR')} %)`}
            </li>
            <li>
              Flete distinto: {s.freightChanged.toLocaleString('es-AR')} · IVA distinto: {s.vatChanged.toLocaleString('es-AR')} · Con margen propio:{' '}
              {s.withMargin.toLocaleString('es-AR')}
            </li>
          </ul>
          {s.costSample.length > 0 && (
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-500">
                  <th className="text-left font-semibold">Artículo</th>
                  <th className="text-right font-semibold">Costo guardado</th>
                  <th className="text-right font-semibold">Costo neto</th>
                </tr>
              </thead>
              <tbody>
                {s.costSample.map((c) => (
                  <tr key={c.sku}>
                    <td className="pr-2 truncate max-w-[260px]">
                      <span className="font-mono font-semibold">{c.sku}</span> {c.name}
                    </td>
                    <td className="text-right font-mono">{c.beforeCents === null ? '-' : formatARS(c.beforeCents)}</td>
                    <td className="text-right font-mono font-bold">{formatARS(c.afterCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {s.vatZero.length > 0 && (
            <p className="text-amber-800">
              Con IVA 0 % en GestionFE (no se aplicó, revisalos): {s.vatZero.map((v) => v.sku).join(', ')}
            </p>
          )}
        </div>
      )}

      {preview && !result && (
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              setPreview(null);
              setRows([]);
            }}
            className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold cursor-pointer active:scale-96"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={handleCommit}
            disabled={!!progress || preview.found === 0}
            className="px-4 py-2 bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded-lg text-xs font-bold cursor-pointer active:scale-96"
          >
            Aplicar a {preview.found.toLocaleString('es-AR')} artículos
          </button>
        </div>
      )}
    </div>
  );
};
