/**
 * Conectores a los portales de proveedores: inician sesión con la cuenta de Hugo (credenciales cifradas en
 * `suppliers.portal_pass`) y bajan la lista de precios completa. El archivo se devuelve tal cual al navegador,
 * que lo lee con el mismo flujo de "subir lista" (vista previa y confirmación de cambios).
 * Relevamiento de cada portal: docs/conectores-proveedores.md.
 */

export type PortalFileFormat = 'xlsx' | 'xls' | 'csv' | 'zip';

export interface PortalFile {
  fileName: string;
  format: PortalFileFormat;
  contentType: string;
  bytes: ArrayBuffer;
}

export interface PortalCredentials {
  portalUrl: string | null;
  user: string | null;
  pass: string | null;
}

export interface PortalConnector {
  id: string;
  label: string;
  /** Si necesita usuario y clave cargados en el proveedor. */
  needsLogin: boolean;
  matches: (host: string, supplierName: string) => boolean;
  download: (creds: PortalCredentials, http: PortalHttp) => Promise<PortalFile>;
}

export class PortalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PortalError';
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** Cliente HTTP con cookies (sesión del portal) y redirecciones seguidas a mano para no perder cookies. */
export class PortalHttp {
  private cookies = new Map<string, string>();
  constructor(private fetchImpl: typeof fetch = fetch) {}

  cookie(name: string): string | null {
    return this.cookies.get(name) ?? null;
  }

  private store(res: Response) {
    const list: string[] =
      typeof (res.headers as any).getSetCookie === 'function'
        ? (res.headers as any).getSetCookie()
        : (res.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_\-]+=)/).filter(Boolean);
    for (const c of list) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(c) || value === '' || value === 'deleted') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(url: string, init: RequestInit = {}, maxRedirects = 6): Promise<Response> {
    let current = url;
    let method = (init.method || 'GET').toUpperCase();
    let body = init.body;
    for (let i = 0; i <= maxRedirects; i++) {
      const headers = new Headers(init.headers);
      if (!headers.has('User-Agent')) headers.set('User-Agent', UA);
      if (this.cookies.size > 0) headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      const res = await this.fetchImpl(current, {
        ...init,
        method,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        headers,
        redirect: 'manual',
        signal: init.signal ?? AbortSignal.timeout(25000),
      });
      this.store(res);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current).toString();
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
      return res;
    }
    throw new PortalError('El portal redirigió demasiadas veces.');
  }

  async text(url: string, init: RequestInit = {}): Promise<{ res: Response; text: string }> {
    const res = await this.request(url, init);
    return { res, text: await res.text() };
  }
}

function requireCreds(c: PortalCredentials, portal: string): { user: string; pass: string } {
  if (!c.user || !c.pass) {
    throw new PortalError(`Cargá el usuario y la clave de ${portal} en el proveedor (Pedidos a Proveedores → editar).`);
  }
  return { user: c.user, pass: c.pass };
}

function htmlInputValue(html: string, name: string): string | null {
  const re = new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, 'i');
  const tag = html.match(re)?.[0];
  if (!tag) return null;
  return tag.match(/value=["']([^"']*)["']/i)?.[1] ?? null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

async function asFile(res: Response, fileName: string, format: PortalFileFormat, portal: string): Promise<PortalFile> {
  if (!res.ok) throw new PortalError(`${portal} respondió ${res.status} al bajar la lista.`);
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  if (contentType.includes('text/html')) {
    throw new PortalError(`${portal} devolvió una página en lugar del archivo: probablemente la sesión no se inició. Revisá usuario y clave.`);
  }
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength < 200) throw new PortalError(`${portal} devolvió un archivo vacío.`);
  return { fileName, format, contentType, bytes };
}

// ---------------------------------------------------------------------------
// Alfa Rodamientos (PrestaShop): login por formulario y descarga del Excel completo.
const alfa: PortalConnector = {
  id: 'alfa',
  label: 'Alfa Rodamientos',
  needsLogin: true,
  matches: (host, name) => host.includes('alfarodamientos') || /\balfa\b/i.test(name),
  async download(creds, http) {
    const { user, pass } = requireCreds(creds, 'Alfa');
    const base = 'https://alfarodamientos.com.ar';
    await http.request(`${base}/iniciar-sesion?back=my-account`);
    const form = new URLSearchParams({ back: 'my-account', email: user, password: pass, submitLogin: '1' });
    const { text } = await http.text(`${base}/iniciar-sesion?back=my-account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${base}/iniciar-sesion?back=my-account` },
      body: form.toString(),
    });
    if (/name=["']password["']/i.test(text) && /submitLogin/i.test(text) && !/logout|cerrar sesi/i.test(text)) {
      throw new PortalError('Alfa no aceptó el usuario o la clave.');
    }
    const res = await http.request(`${base}/modules/alfalistaprecios/descarga.php`);
    return asFile(res, 'alfa-lista-precios.xlsx', 'xlsx', 'Alfa');
  },
};

// ---------------------------------------------------------------------------
// Icepar (Laravel + Inertia): login JSON con XSRF, buscar "Listado de articulos XLS" en descargables.
const icepar: PortalConnector = {
  id: 'icepar',
  label: 'Icepar',
  needsLogin: true,
  matches: (host, name) => host.includes('icepar') || /icepar/i.test(name),
  async download(creds, http) {
    const { user, pass } = requireCreds(creds, 'Icepar');
    const base = 'https://www.icepar.com.ar';
    const { text: loginHtml } = await http.text(`${base}/login`);
    const version = decodeEntities(loginHtml.match(/data-page=["']([^"']+)["']/)?.[1] || '').match(/"version":"([^"]*)"/)?.[1] || '';
    const xsrf = decodeURIComponent(http.cookie('XSRF-TOKEN') || '');
    const login = await http.request(`${base}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/html, application/xhtml+xml',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Inertia': 'true',
        ...(version ? { 'X-Inertia-Version': version } : {}),
        'X-XSRF-TOKEN': xsrf,
        Referer: `${base}/login`,
      },
      body: JSON.stringify({ email: user, password: pass, remember: false }),
    });
    const loginText = await login.text();
    if (login.status === 422 || /"errors":\{"email"/.test(loginText)) throw new PortalError('Icepar no aceptó el usuario o la clave.');

    const { text: page } = await http.text(`${base}/clientes/privado/descargables`);
    const decoded = decodeEntities(page);
    // Buscar el descargable cuyo título sea el listado de artículos en Excel.
    let id: string | null = null;
    const re = /"id":(\d+)[^{}]*?"(?:titulo|title|nombre|name)":"([^"]*)"/g;
    for (const m of decoded.matchAll(re)) {
      if (/listado de art[ií]culos/i.test(m[2]) && /xls/i.test(m[2])) {
        id = m[1];
        break;
      }
    }
    if (!id) {
      const near = decoded.match(/Listado de art[ií]culos XLS[\s\S]{0,600}?descargables\/(\d+)\/archivo/i) ||
        decoded.match(/descargables\/(\d+)\/archivo[\s\S]{0,600}?Listado de art[ií]culos XLS/i);
      id = near?.[1] ?? null;
    }
    if (!id) {
      if (/\/login/.test(page) && /password/i.test(page)) throw new PortalError('Icepar no inició la sesión: revisá usuario y clave.');
      throw new PortalError('No encontré el "Listado de articulos XLS" en Descargables de Icepar.');
    }
    const res = await http.request(`${base}/clientes/privado/descargables/${id}/archivo`);
    return asFile(res, 'icepar-listado-articulos.xls', 'xls', 'Icepar');
  },
};

// ---------------------------------------------------------------------------
// Papierttei / Magnum (Django): la lista completa en texto (DKTPRE.ZIP) está publicada en /media.
const papierttei: PortalConnector = {
  id: 'papierttei',
  label: 'Papierttei (Magnum)',
  needsLogin: false,
  matches: (host, name) => host.includes('papierttei') || /papierttei|magnum/i.test(name),
  async download(_creds, http) {
    const res = await http.request('https://magnum.papierttei.com/media/descargas/DKTPRE.ZIP');
    return asFile(res, 'papierttei-DKTPRE.zip', 'zip', 'Papierttei');
  },
};

// ---------------------------------------------------------------------------
// Arcore (React + API JSON en el puerto 37001): login, /api/info-arcore trae el enlace al listado completo.
const arcore: PortalConnector = {
  id: 'arcore',
  label: 'Arcore',
  needsLogin: true,
  matches: (host, name) => host.includes('arcore') || /arcore/i.test(name),
  async download(creds, http) {
    const { user, pass } = requireCreds(creds, 'Arcore');
    const base = 'https://clientes.arcore.com:37001';
    let login: Response;
    try {
      login = await http.request(`${base}/api/account/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: base, Referer: `${base}/auth/login` },
        body: JSON.stringify({ username: user, password: pass }),
      });
    } catch {
      throw new PortalError('No se pudo conectar con el portal de Arcore (puerto 37001). Bajá el listado a mano y subilo acá.');
    }
    const loginBody = await login.text();
    if (!login.ok) throw new PortalError(`Arcore no aceptó el usuario o la clave (${login.status}).`);
    let bearer: string | null = null;
    try {
      const j = JSON.parse(loginBody);
      bearer = j?.token || j?.accessToken || j?.access_token || j?.data?.token || null;
    } catch {
      /* sesión por cookie */
    }
    const info = await http.request(`${base}/api/info-arcore`, {
      headers: { Accept: 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    });
    const infoText = await info.text();
    if (!info.ok) throw new PortalError(`Arcore no devolvió la información de listas (${info.status}).`);
    const links = [...infoText.matchAll(/https?:\/\/[^"'\s]*listado_completo[^"'\s]*\.(csv|xls|xlsx|txt)/gi)].map((m) => m[0]);
    const url = links.find((l) => /\.csv$/i.test(l)) || links.find((l) => /\.xlsx?$/i.test(l));
    if (!url) throw new PortalError('Arcore no publicó el enlace al listado completo.');
    const res = await http.request(url);
    const format: PortalFileFormat = /\.csv$/i.test(url) ? 'csv' : /\.xlsx$/i.test(url) ? 'xlsx' : 'xls';
    return asFile(res, url.split('/').pop() || `arcore.${format}`, format, 'Arcore');
  },
};

export const PORTAL_CONNECTORS: PortalConnector[] = [alfa, icepar, papierttei, arcore];

export function findConnector(portalUrl: string | null, supplierName: string): PortalConnector | null {
  let host = '';
  try {
    host = portalUrl ? new URL(portalUrl.startsWith('http') ? portalUrl : `https://${portalUrl}`).host.toLowerCase() : '';
  } catch {
    host = (portalUrl || '').toLowerCase();
  }
  return PORTAL_CONNECTORS.find((c) => c.matches(host, supplierName || '')) ?? null;
}
