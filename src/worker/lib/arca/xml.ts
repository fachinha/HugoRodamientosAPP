/** Utilidades XML mínimas para SOAP de ARCA (workerd no tiene DOMParser). */

export function xmlEscape(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#xD;/gi, '\r')
    .replace(/&#xA;/gi, '\n')
    .replace(/&amp;/g, '&');
}

function tagRegex(tag: string, flags = ''): RegExp {
  // Acepta prefijos de namespace opcionales (<ns:Tag> o <Tag>) y atributos.
  return new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, flags);
}

/** Contenido del primer elemento con ese nombre (sin namespace), o null. */
export function xmlTag(xml: string, tag: string): string | null {
  const m = tagRegex(tag).exec(xml);
  return m ? m[1].trim() : null;
}

/** Contenido de todos los elementos con ese nombre. */
export function xmlTags(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = tagRegex(tag, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(m[1].trim());
  return out;
}

/** Lista de {code, msg} para estructuras <Err>/<Obs>/<Evt> de WSFEv1. */
export function xmlCodeMessages(xml: string, tag: 'Err' | 'Obs' | 'Evt'): { code: string; msg: string }[] {
  return xmlTags(xml, tag).map((block) => ({
    code: xmlTag(block, 'Code') ?? '',
    msg: xmlUnescape(xmlTag(block, 'Msg') ?? ''),
  }));
}

export function soapFault(xml: string): string | null {
  const fault = xmlTag(xml, 'Fault');
  if (!fault) return null;
  return xmlUnescape(xmlTag(fault, 'faultstring') ?? fault);
}
