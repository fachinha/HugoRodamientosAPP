import React, { useState, useRef, useEffect } from 'react';
import {
  UploadCloud,
  FileText,
  Image as ImageIcon,
  Camera,
  X,
  AlertCircle,
  Sparkles,
  Loader2,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import type { InvoiceParsedHeader, InvoiceMatchedItem } from '../../shared/schemas';
import type { InvoiceDuplicate } from '../../shared/supplierDues';

interface InvoiceUploaderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onParsed: (result: {
    invoice: InvoiceParsedHeader;
    items: InvoiceMatchedItem[];
    duplicate?: InvoiceDuplicate | null;
  }) => void;
}

const VALID_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png'];
const VALID_MIMES = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];

function isSupportedInvoiceFile(file: File): boolean {
  const lowerName = (file.name || '').toLowerCase();
  const lowerType = (file.type || '').toLowerCase();
  return (
    VALID_MIMES.includes(lowerType) ||
    VALID_EXTENSIONS.some((ext) => lowerName.endsWith(ext))
  );
}

function isImageInvoiceFile(file: File): boolean {
  const lowerName = (file.name || '').toLowerCase();
  const lowerType = (file.type || '').toLowerCase();
  return (
    lowerType.startsWith('image/') ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png')
  );
}

/**
 * Si la foto sacada con cámara supera ~3.2 MB (el límite base64 por imagen de Claude es 5 MB),
 * la redimensiona a máx. 2200px manteniendo nitidez total para lectura OCR de códigos y precios.
 */
async function optimizeInvoiceImageIfNeeded(file: File): Promise<File> {
  if (!isImageInvoiceFile(file) || file.size <= 3.2 * 1024 * 1024) {
    return file;
  }

  return new Promise<File>((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const maxDim = 2200;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const ratio = Math.min(maxDim / width, maxDim / height);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(file);
        return;
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve(file);
            return;
          }
          const cleanBase = file.name.replace(/\.[^.]+$/, '') || 'factura';
          resolve(new File([blob], `${cleanBase}.jpg`, { type: 'image/jpeg' }));
        },
        'image/jpeg',
        0.88,
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });
}

export const InvoiceUploaderModal: React.FC<InvoiceUploaderModalProps> = ({
  isOpen,
  onClose,
  onParsed,
}) => {
  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!selectedFile || !isImageInvoiceFile(selectedFile)) {
      setPreviewUrl(null);
      return;
    }
    const objUrl = URL.createObjectURL(selectedFile);
    setPreviewUrl(objUrl);
    return () => URL.revokeObjectURL(objUrl);
  }, [selectedFile]);

  useEffect(() => {
    if (!isOpen) {
      setSelectedFile(null);
      setErrorMsg(null);
      setLoading(false);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dragenter' || e.type === 'dragover') {
      setDragActive(true);
    } else if (e.type === 'dragleave') {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileSelected(e.dataTransfer.files[0]);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    if (loading) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const pastedFile = items[i].getAsFile();
        if (pastedFile) {
          const ext = items[i].type.includes('png') ? 'png' : 'jpg';
          const named = new File([pastedFile], `factura-pegada.${ext}`, { type: items[i].type });
          handleFileSelected(named);
          break;
        }
      }
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      handleFileSelected(e.target.files[0]);
    }
    e.target.value = '';
  };

  const handleFileSelected = (file: File) => {
    setErrorMsg(null);
    if (!isSupportedInvoiceFile(file)) {
      setErrorMsg('Seleccioná una factura en formato PDF, JPG, JPEG o PNG.');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setErrorMsg('El archivo supera el tamaño máximo permitido de 20 MB.');
      return;
    }
    setSelectedFile(file);
  };

  const handleUploadAndParse = async () => {
    if (!selectedFile) return;

    setLoading(true);
    setErrorMsg(null);

    try {
      const preparedFile = await optimizeInvoiceImageIfNeeded(selectedFile);
      const formData = new FormData();
      formData.append('file', preparedFile);

      const res = await apiFetch<any>('/invoices/parse', {
        method: 'POST',
        body: formData,
      });

      onParsed(res);
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al procesar la factura con IA.');
    } finally {
      setLoading(false);
    }
  };

  const isImg = selectedFile ? isImageInvoiceFile(selectedFile) : false;

  return (
    <div
      onPaste={handlePaste}
      className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-lg w-full p-6 space-y-5">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <div className="p-2 bg-orange-100 text-orange-600 rounded-lg">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900">Ingreso Inteligente de Factura</h3>
              <p className="text-xs text-slate-500">
                Escaneo automático con IA para archivos PDF, JPG, JPEG y PNG
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Zona de Drop */}
        <div
          onDragEnter={handleDrag}
          onDragOver={handleDrag}
          onDragLeave={handleDrag}
          onDrop={handleDrop}
          onClick={() => !loading && fileInputRef.current?.click()}
          className={`border-2 border-dashed rounded-xl p-6 text-center cursor-pointer transition-all ${
            dragActive
              ? 'border-orange-500 bg-orange-50/50'
              : 'border-slate-300 hover:border-orange-400 bg-slate-50/60'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
            onChange={handleFileChange}
            className="hidden"
            disabled={loading}
          />
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/jpeg,image/png"
            capture="environment"
            onChange={handleFileChange}
            className="hidden"
            disabled={loading}
          />

          <div className="flex flex-col items-center justify-center space-y-2.5">
            <div className="p-3 bg-white shadow-xs rounded-full border border-slate-200 text-slate-500">
              <UploadCloud className="h-6 w-6 text-orange-600" />
            </div>
            <p className="text-xs font-semibold text-slate-800">
              Arrastrá acá el PDF o foto (JPG / JPEG / PNG), pegala con Ctrl+V o{' '}
              <span className="text-orange-600 underline">buscala en tu equipo</span>
            </p>
            <p className="text-[11px] text-slate-500">
              Lee facturas digitales, escaneadas o fotos de celular de Alfa, Magnum, ICEPAR, Arcore, Bramco, Cedisa, etc.
            </p>

            <button
              type="button"
              disabled={loading}
              onClick={(e) => {
                e.stopPropagation();
                cameraInputRef.current?.click();
              }}
              className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-orange-50 text-slate-700 hover:text-orange-700 border border-slate-300 rounded-lg text-[11px] font-bold shadow-2xs cursor-pointer active:scale-96 transition-all"
            >
              <Camera className="h-3.5 w-3.5 text-orange-600" />
              <span>Tomar foto con cámara</span>
            </button>
          </div>
        </div>

        {/* Archivo seleccionado + Vista previa */}
        {selectedFile && (
          <div className="p-3 bg-white border border-slate-200 rounded-xl shadow-xs space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 overflow-hidden">
                {isImg ? (
                  <ImageIcon className="h-5 w-5 text-orange-600 shrink-0" />
                ) : (
                  <FileText className="h-5 w-5 text-orange-600 shrink-0" />
                )}
                <div className="truncate">
                  <p className="text-xs font-bold text-slate-900 truncate">{selectedFile.name}</p>
                  <p className="text-[10px] text-slate-500 font-mono">
                    {(selectedFile.size / 1024).toFixed(1)} KB ·{' '}
                    {isImg ? 'Imagen de Factura (JPG / PNG)' : 'Documento PDF'}
                  </p>
                </div>
              </div>
              {!loading && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedFile(null);
                  }}
                  className="text-slate-400 hover:text-rose-600 p-1 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {previewUrl && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-1.5 max-h-44 overflow-hidden flex items-center justify-center">
                <img
                  src={previewUrl}
                  alt="Vista previa de factura"
                  className="max-h-40 w-auto object-contain rounded"
                />
              </div>
            )}
          </div>
        )}

        {/* Botones */}
        <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="px-4 py-2 border border-slate-300 hover:bg-slate-50 rounded-xl text-xs font-medium text-slate-700 cursor-pointer active:scale-96 transition-all"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={!selectedFile || loading}
            onClick={handleUploadAndParse}
            className="px-5 py-2 bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-xs transition-all cursor-pointer active:scale-96"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Analizando comprobante con IA...</span>
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4" />
                <span>Procesar Factura</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
