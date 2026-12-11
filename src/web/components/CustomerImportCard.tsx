import React, { useState } from 'react';
import { Check, Loader2, Upload } from 'lucide-react';
import { apiFetch } from '../api/client';
import { readTableFromFile } from '../lib/readTable';
import { tableToCustomerRows, type CustomerImportRow } from '../../shared/customerImport';
import { ARCA_CONDICIONES_IVA } from '../../shared/arca';

const CHUNK = 500;
const FIELD_LABELS: Record<string, string> = {
  name: 'Nombre / razón social',
  cuit: 'CUIT / DNI',
  iva: 'Condición IVA',
  phone: 'Teléfono',
  email: 'Mail',
  address: 'Dirección',
  city: 'Localidad',
  legacyCode: 'Código de cliente',
};

interface Preview {
  totalRows: number;
  validRowsCount: number;
  invalidRowsCount: number;
  existingCount: number;
  newCount: number;
  withDocCount: number;
  withIvaCount: number;
  issues: { rowNumber: number; message: string }[];
  previewSample: { rowNumber: number; name: string; doc: string | null; ivaConditionId: number | null; status: string }[];
}

/** Importa el listado de clientes de GestionFE: crea los nuevos y completa los datos que les faltan a los cargados. */
export const CustomerImportCard: React.FC = () => {
  const [rows, setRows] = useState<CustomerImportRow[]>([]);
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [duplicates, setDuplicates] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [progress, setProgress] = useState<{ phase: string; done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ created: number; updated: number; skipped: number; partial?: boolean } | null>(null);

  const reset = () => {
    setPreview(null);
    setRows([]);
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    reset();
    setResult(null);
    setError(null);
    try {
      const parsed = tableToCustomerRows(await readTableFromFile(file));
      if (!parsed.rows.length) throw new Error('El archivo no tiene clientes debajo de los encabezados.');
      setRows(parsed.rows);
      setColumns(parsed.columns);
      setDuplicates(parsed.duplicatesDropped);

      const merged: Preview = {
        totalRows: 0, validRowsCount: 0, invalidRowsCount: 0, existingCount: 0, newCount: 0,
        withDocCount: 0, withIvaCount: 0, issues: [], previewSample: [],
      };
      for (let i = 0; i < parsed.rows.length; i += CHUNK) {
        setProgress({ phase: 'Revisando', done: i, total: parsed.rows.length });
        const res = await apiFetch<Preview>('/imports/customers/preview', {
          method: 'POST',
          body: JSON.stringify({ rows: parsed.rows.slice(i, i + CHUNK), rowOffset: i }),
        });
        for (const k of ['totalRows', 'validRowsCount', 'invalidRowsCount', 'existingCount', 'newCount', 'withDocCount', 'withIvaCount'] as const) {
          merged[k] += res[k] || 0;
        }
        if (merged.issues.length < 100) merged.issues.push(...res.issues.slice(0, 100 - merged.issues.length));
        if (!merged.previewSample.length) merged.previewSample = res.previewSample;
      }
      setPreview(merged);
    } catch (err: any) {
      setError(err?.message || 'No se pudo leer el archivo.');
      reset();
    } finally {
      setProgress(null);
    }
  };

  const handleCommit = async () => {
    const total = { created: 0, updated: 0, skipped: 0 };
    let done = 0;
    setError(null);
    try {
      for (let i = 0; i < rows.length; i += CHUNK) {
        setProgress({ phase: 'Importando', done: i, total: rows.length });
        const res = await apiFetch<typeof total>('/imports/customers/commit', {
          method: 'POST',
          body: JSON.stringify({ rows: rows.slice(i, i + CHUNK), rowOffset: i }),
        });
        total.created += res.created;
        total.updated += res.updated;
        total.skipped += res.skipped;
        done = Math.min(rows.length, i + CHUNK);
      }
      setResult(total);
      reset();
    } catch (err: any) {
      setError(
        `Se cortó la importación después de ${done} clientes: ${err.message}. Podés volver a cargar el mismo archivo: los ya importados se reconocen y no se duplican.`,
      );
      if (done > 0) setResult({ ...total, partial: true });
    } finally {
      setProgress(null);
    }
  };

  const ivaLabel = (id: number | null) => (id ? ARCA_CONDICIONES_IVA.find((c) => c.id === id)?.label ?? '' : '');

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-6 space-y-4">
      <div>
        <h3 className="text-sm font-bold text-slate-900">Importación de clientes (CSV o Excel)</h3>
        <p className="text-xs text-slate-500">
          Acepta el listado de clientes de GestionFE: razón social, CUIT o DNI, condición frente al IVA, teléfono, mail y dirección.
          Los que ya están se reconocen por CUIT (o por nombre si no tienen) y solo se completan los datos que les faltan.
        </p>
      </div>

      <div className="border-2 border-dashed border-slate-300 rounded-xl p-6 text-center hover:bg-slate-50/50 transition-colors">
        <Upload className="h-7 w-7 text-slate-400 mx-auto mb-2" />
        <label className="cursor-pointer text-xs font-semibold text-orange-600 hover:underline block">
          <span>Elegir listado de clientes (.csv o .xlsx)</span>
          <input type="file" accept=".csv, .xlsx" onChange={handleFile} className="hidden" />
        </label>
      </div>

      {progress && (
        <div className="flex items-center gap-2 p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700">
          <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
          <span>
            {progress.phase} {progress.done.toLocaleString('es-AR')} de {progress.total.toLocaleString('es-AR')} clientes…
          </span>
        </div>
      )}

      {error && <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800">{error}</div>}

      {preview && (
        <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-slate-900">
              Vista previa (todavía no se guardó nada): {preview.totalRows.toLocaleString('es-AR')} clientes
            </span>
            <span className="px-2 py-0.5 bg-sky-100 text-sky-800 text-[10px] font-bold rounded">{preview.newCount} nuevos</span>
            <span className="px-2 py-0.5 bg-amber-100 text-amber-800 text-[10px] font-bold rounded">
              {preview.existingCount} ya cargados (se completan)
            </span>
            <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 text-[10px] font-bold rounded">{preview.withDocCount} con CUIT/DNI</span>
            <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 text-[10px] font-bold rounded">{preview.withIvaCount} con condición IVA</span>
          </div>
          <p className="text-[11px] text-slate-600">
            Columnas detectadas:{' '}
            {Object.entries(columns)
              .map(([f, h]) => `${FIELD_LABELS[f] || f} ← "${h}"`)
              .join(' · ')}
          </p>
          {duplicates > 0 && <p className="text-[11px] text-amber-700">{duplicates} cliente(s) repetidos en el archivo: se tomó la primera aparición.</p>}

          <table className="w-full text-[11px] bg-white border border-slate-200 rounded">
            <tbody>
              {preview.previewSample.map((r) => (
                <tr key={r.rowNumber} className="border-b border-slate-100 last:border-0">
                  <td className="px-2 py-1 font-semibold text-slate-800">{r.name || '(sin nombre)'}</td>
                  <td className="px-2 py-1 font-mono text-slate-600">{r.doc || '-'}</td>
                  <td className="px-2 py-1 text-slate-600">{ivaLabel(r.ivaConditionId)}</td>
                  <td className="px-2 py-1 text-slate-500">{r.status === 'new' ? 'Nuevo' : r.status === 'existing' ? 'Ya cargado' : 'Con error'}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {preview.issues.length > 0 && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-900 space-y-1 max-h-32 overflow-y-auto">
              {preview.issues.map((iss, i) => (
                <p key={i}>
                  Fila {iss.rowNumber}: {iss.message}
                </p>
              ))}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={reset} className="px-3 py-1.5 border border-slate-300 rounded text-xs cursor-pointer active:scale-96">
              Descartar
            </button>
            <button
              type="button"
              onClick={handleCommit}
              disabled={!!progress || preview.validRowsCount === 0}
              className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded text-xs font-semibold flex items-center gap-1 cursor-pointer active:scale-96"
            >
              {progress ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              <span>Importar {preview.validRowsCount.toLocaleString('es-AR')} clientes</span>
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800">
          <p className="font-bold">{result.partial ? 'Importación incompleta (esto ya quedó guardado)' : 'Clientes importados'}</p>
          <p>
            {result.created} nuevos, {result.updated} completados, {result.skipped} omitidos por no tener nombre.
          </p>
        </div>
      )}
    </div>
  );
};
