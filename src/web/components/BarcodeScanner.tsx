import React, { useState, useRef, useEffect } from 'react';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { SearchField } from './SearchField';
import { normalizeCode } from '../../shared/barcode';

interface BarcodeScannerProps {
  onScan: (code: string) => Promise<boolean | void> | boolean | void;
  placeholder?: string;
  autoFocus?: boolean;
  className?: string;
  /** id del campo, para poder pasarle el foco desde otro buscador. */
  inputId?: string;
  /** Teclas extra (por ejemplo, flechas para pasar a otro buscador). */
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}

export const BarcodeScanner: React.FC<BarcodeScannerProps> = ({
  onScan,
  placeholder = 'Escanear código de barras o ingresar SKU...',
  autoFocus = true,
  className = '',
  inputId,
  onKeyDown,
}) => {
  const [inputVal, setInputVal] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastScanTimeRef = useRef<number>(0);
  const feedbackTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    if (autoFocus && inputRef.current) {
      inputRef.current.focus();
    }
  }, [autoFocus]);

  const showFeedback = (type: 'success' | 'error', message: string) => {
    if (feedbackTimeoutRef.current) clearTimeout(feedbackTimeoutRef.current);
    setFeedback({ type, message });
    feedbackTimeoutRef.current = window.setTimeout(() => {
      setFeedback(null);
    }, 3500);
  };

  const handleProcessCode = async (raw: string) => {
    const code = normalizeCode(raw);
    if (!code) return;

    // Prevención de doble disparo por lectores rápidos (debouncing de 350ms sobre el mismo código)
    const now = Date.now();
    if (now - lastScanTimeRef.current < 350) {
      return;
    }
    lastScanTimeRef.current = now;

    setIsProcessing(true);
    try {
      const res = await onScan(code);
      if (res === false) {
        showFeedback('error', `Código "${code}" no encontrado en el catálogo.`);
      } else {
        showFeedback('success', `Código "${code}" leído.`);
      }
      setInputVal('');
    } catch (err: any) {
      showFeedback('error', err?.message || 'Error al procesar el código.');
    } finally {
      setIsProcessing(false);
      // Mantener foco en el campo para lecturas consecutivas (se estaba usando este campo).
      if (inputRef.current) {
        const el = inputRef.current;
        setTimeout(() => el.focus(), 0);
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Los lectores físicos tipo teclado suelen enviar Enter al final del código
    if (e.key === 'Enter') {
      e.preventDefault();
      handleProcessCode(inputVal);
      return;
    }
    onKeyDown?.(e);
  };

  return (
    <div className={`relative ${className}`}>
      <SearchField
        ref={inputRef}
        id={inputId}
        scan
        value={inputVal}
        onValueChange={setInputVal}
        onKeyDown={handleKeyDown}
        loading={isProcessing}
        disabled={isProcessing}
        placeholder={placeholder}
      />

      {/* Indicador de estado / feedback de lectura */}
      {feedback && (
        <div
          className={`mt-1.5 flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md transition-all ${
            feedback.type === 'success'
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : 'bg-rose-50 text-rose-700 border border-rose-200'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate">{feedback.message}</span>
        </div>
      )}
    </div>
  );
};
