/** Arma un documento HTML autónomo (estilos e imágenes adentro) a partir de algo que ya está en pantalla. */

export async function imageToDataUrl(src: string): Promise<string | null> {
  try {
    const res = await fetch(src);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

function pageStyles(): string {
  return Array.from(document.styleSheets)
    .map((sheet) => {
      try {
        return Array.from(sheet.cssRules)
          .map((r) => r.cssText)
          .join('\n');
      } catch {
        return ''; // hoja de otro sitio (una extensión): no se puede leer ni hace falta
      }
    })
    .join('\n')
    .replace(/<\/style/gi, '<\\/style');
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export async function nodeToA4Html(node: HTMLElement, title: string): Promise<string> {
  const copy = node.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.no-print').forEach((n) => n.remove());
  await Promise.all(
    Array.from(copy.querySelectorAll('img')).map(async (img) => {
      const data = await imageToDataUrl(img.src);
      if (data) img.setAttribute('src', data);
      else img.remove();
    }),
  );
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
${pageStyles()}
</style>
<style>
@page { size: A4; margin: 10mm; }
html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; height: auto !important; overflow: visible !important; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.a4-doc { overflow: visible !important; max-height: none !important; max-width: none !important; width: 100% !important;
  border: 0 !important; box-shadow: none !important; border-radius: 0 !important; padding: 0 !important; }
tr { break-inside: avoid; }
</style></head><body><div class="a4-doc ${copy.className}">${copy.innerHTML}</div></body></html>`;
}

/**
 * Logo para la ticketera: todo lo pintado pasa a negro pleno. La térmica no tiene grises y el naranja
 * saldría como una trama de puntos.
 */
export async function ticketLogo(): Promise<string | null> {
  try {
    const img = new Image();
    img.src = '/hugo_logo_dark.png';
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = Math.round((img.naturalHeight / img.naturalWidth) * canvas.width);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = pixels.data;
    for (let i = 0; i < d.length; i += 4) {
      const painted = d[i + 3]! > 110 && d[i]! + d[i + 1]! + d[i + 2]! < 690;
      d[i] = d[i + 1] = d[i + 2] = painted ? 0 : 255;
      d[i + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}
