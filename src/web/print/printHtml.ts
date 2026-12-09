/**
 * Imprime un documento HTML en un iframe oculto. Con Chrome en modo --kiosk-printing sale directo
 * a la impresora predeterminada de Windows, sin diálogo.
 */
export function printHtml(html: string): void {
  const frame = document.createElement('iframe');
  frame.style.position = 'fixed';
  frame.style.right = '0';
  frame.style.bottom = '0';
  frame.style.width = '0';
  frame.style.height = '0';
  frame.style.border = '0';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  if (!doc) return;
  doc.open();
  doc.write(html);
  doc.close();
  const go = () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 2000);
  };
  // Esperar a que carguen las imágenes (QR) antes de imprimir.
  const imgs = Array.from(doc.images);
  if (imgs.length === 0) setTimeout(go, 50);
  else Promise.all(imgs.map((i) => (i.complete ? Promise.resolve() : new Promise((r) => (i.onload = i.onerror = () => r(null)))))).then(go);
}
