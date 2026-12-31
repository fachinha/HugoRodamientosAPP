import { TICKET_PAGE_AUTO, ticketPageSize } from '../../shared/ticket-page';

const PX_PER_MM = 96 / 25.4;

/** Carga el documento en un iframe que no se ve y espera a que estén las imágenes (logo, QR). */
async function loadHidden(html: string): Promise<{ frame: HTMLIFrameElement; doc: Document } | null> {
  const frame = document.createElement('iframe');
  frame.style.position = 'fixed';
  frame.style.right = '0';
  frame.style.bottom = '0';
  frame.style.width = '0';
  frame.style.height = '0';
  frame.style.border = '0';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  if (!doc) {
    frame.remove();
    return null;
  }
  doc.open();
  doc.write(html);
  doc.close();
  await Promise.all(
    Array.from(doc.images).map((i) => (i.complete ? null : new Promise((r) => (i.onload = i.onerror = () => r(null))))),
  );
  await new Promise((r) => setTimeout(r, 50));
  return { frame, doc };
}

/**
 * Le pone al ticket el largo justo de su contenido. Chrome no entiende "80mm auto": lo ignora y usa el papel
 * de la impresora, que en una ticketera puede ser el rollo entero.
 */
export async function fitTicketHtml(html: string): Promise<string> {
  if (!html.includes(TICKET_PAGE_AUTO)) return html;
  const loaded = await loadHidden(html);
  if (!loaded) return html;
  const heightMm = loaded.doc.body.getBoundingClientRect().height / PX_PER_MM;
  loaded.frame.remove();
  return html.replace(TICKET_PAGE_AUTO, ticketPageSize(heightMm));
}

/**
 * Imprime un documento HTML en un iframe oculto. Con Chrome en modo --kiosk-printing sale directo
 * a la impresora predeterminada de Windows, sin diálogo.
 */
export async function printHtml(html: string): Promise<void> {
  const loaded = await loadHidden(await fitTicketHtml(html));
  if (!loaded) return;
  loaded.frame.contentWindow?.focus();
  loaded.frame.contentWindow?.print();
  setTimeout(() => loaded.frame.remove(), 2000);
}
