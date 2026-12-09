/**
 * Familias de productos: qué repuestos van juntos en un mismo trabajo (como en los portales de los
 * distribuidores: al ver un pistón aparecen los aros, juntas y metales).
 * Se reconoce el tipo de repuesto por su descripción y se sugieren los otros de la familia
 * para el mismo vehículo.
 */
import { foldAccentsLower } from './smartSearch';

export interface PartType {
  family: string;
  key: string;
  label: string;
  /** Reconoce el tipo en la descripción (ya en minúsculas y sin tildes). */
  match: RegExp;
  /** Términos para buscarlo en el índice FTS (todos deben estar). */
  fts: string[];
}

export const FAMILY_LABELS: Record<string, string> = {
  distribucion: 'Distribución',
  motor: 'Motor (pistones y ajuste)',
  embrague: 'Embrague',
  frenos: 'Frenos',
  rueda: 'Rodamiento y maza de rueda',
  suspension: 'Suspensión',
  accesorios: 'Correa de accesorios',
  transmision: 'Homocinéticas y palier',
};

// El orden importa: los más específicos primero.
export const PART_TYPES: PartType[] = [
  { family: 'distribucion', key: 'kit_distribucion', label: 'Kit de distribución', match: /kit.{0,20}distrib|\bvkma ?\d|\bktb\w*\d/, fts: ['kit', 'distrib'] },
  { family: 'distribucion', key: 'correa_distribucion', label: 'Correa de distribución', match: /correa.{0,25}distrib|distrib.{0,25}correa|correa dentada/, fts: ['correa', 'distrib'] },
  { family: 'distribucion', key: 'tensor_distribucion', label: 'Tensor / rodillo de distribución', match: /(tensor|rodillo).{0,25}distrib|\bvkm ?[1-3]\d{4}/, fts: ['tensor', 'distrib'] },
  { family: 'distribucion', key: 'bomba_agua', label: 'Bomba de agua', match: /bomba.{0,6}agua|\bvkpc ?\d/, fts: ['bomba', 'agua'] },

  { family: 'motor', key: 'piston', label: 'Pistón', match: /\bpiston/, fts: ['piston'] },
  { family: 'motor', key: 'aros', label: 'Aros', match: /\baros\b/, fts: ['aros'] },
  { family: 'motor', key: 'juntas_motor', label: 'Juego de juntas', match: /junta.{0,15}(motor|tapa|cilindro|completo)|juego de juntas|empaquetadura/, fts: ['junta'] },
  { family: 'motor', key: 'metales', label: 'Metales / cojinetes', match: /\bmetal(es)?\b.{0,15}(bancada|biela)|cojinete/, fts: ['metal'] },
  { family: 'motor', key: 'camisa', label: 'Camisa', match: /\bcamisa/, fts: ['camisa'] },

  { family: 'embrague', key: 'crapodina', label: 'Crapodina / rulemán de empuje', match: /crapodina|(ruleman|rodamiento|collar).{0,15}empuje|\bvkc ?\d/, fts: ['crapodina'] },
  { family: 'embrague', key: 'cilindro_embrague', label: 'Cilindro / bomba de embrague', match: /(cilindro|bomba|bombin).{0,15}embrag/, fts: ['cilindro', 'embrague'] },
  { family: 'embrague', key: 'volante', label: 'Volante (bimasa)', match: /\bvolante\b/, fts: ['volante'] },
  { family: 'embrague', key: 'kit_embrague', label: 'Kit de embrague', match: /(kit|juego).{0,20}embrag|\bembrague\b/, fts: ['embrague'] },

  { family: 'frenos', key: 'pastillas', label: 'Pastillas de freno', match: /pastilla/, fts: ['pastilla'] },
  { family: 'frenos', key: 'discos_freno', label: 'Discos de freno', match: /disco.{0,10}freno|\bdisco (del|tras)|\bdiscos\b/, fts: ['disco', 'freno'] },
  { family: 'frenos', key: 'campanas', label: 'Campanas', match: /campana/, fts: ['campana'] },
  { family: 'frenos', key: 'cintas', label: 'Cintas / zapatas', match: /\bcinta(s)? de freno|zapata/, fts: ['cinta'] },

  { family: 'rueda', key: 'rodamiento_rueda', label: 'Rodamiento / kit de rueda', match: /(rodamiento|ruleman|kit|maza).{0,25}rueda|\bvkba ?\d|\bmaza\b/, fts: ['rueda'] },
  { family: 'rueda', key: 'reten_rueda', label: 'Retén de rueda', match: /reten.{0,15}rueda/, fts: ['reten', 'rueda'] },

  { family: 'transmision', key: 'fuelle_homocinetica', label: 'Fuelle de homocinética', match: /fuelle.{0,20}homocin|guardapolvo.{0,20}homocin/, fts: ['fuelle', 'homocin'] },
  { family: 'transmision', key: 'homocinetica', label: 'Homocinética', match: /homocin/, fts: ['homocin'] },
  { family: 'transmision', key: 'palier', label: 'Palier / semieje', match: /\bpalier|semieje/, fts: ['palier'] },

  { family: 'suspension', key: 'amortiguador', label: 'Amortiguador', match: /amortig/, fts: ['amortig'] },
  { family: 'suspension', key: 'kit_amortiguador', label: 'Fuelle / tope / cazoleta', match: /(fuelle|tope|protector|kit).{0,20}amortig|cazoleta|soporte.{0,10}amortig/, fts: ['cazoleta'] },
  { family: 'suspension', key: 'bieleta', label: 'Bieleta', match: /bieleta/, fts: ['bieleta'] },
  { family: 'suspension', key: 'rotula', label: 'Rótula', match: /\brotula/, fts: ['rotula'] },
  { family: 'suspension', key: 'parrilla', label: 'Parrilla / brazo', match: /parrilla|\bbrazo\b/, fts: ['parrilla'] },
  { family: 'suspension', key: 'buje', label: 'Buje', match: /\bbuje/, fts: ['buje'] },

  { family: 'accesorios', key: 'correa_poly_v', label: 'Correa poly-V', match: /poly ?v|\b\d{1,2} ?pk ?\d{3,4}\b|correa.{0,10}(alternador|accesorio|multicanal|canales)/, fts: ['correa', 'pk'] },
  { family: 'accesorios', key: 'tensor_accesorios', label: 'Tensor de accesorios', match: /tensor.{0,25}(alternador|accesorio|poly|multicanal|auxiliar)|\bapv ?\d/, fts: ['tensor'] },
];

/** Sugerencias cruzadas entre familias (ej. al cambiar la distribución suele cambiarse la bomba). */
const STOP = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'para', 'con', 'sin', 'y', 'o', 'en', 'kit', 'juego', 'jgo', 'completo', 'completa',
  'delantero', 'delantera', 'trasero', 'trasera', 'izq', 'der', 'izquierdo', 'derecho', 'mm', 'motor', 'std', 'original',
  'nuevo', 'repuesto', 'rueda', 'freno', 'frenos', 'correa', 'distribucion', 'tensor', 'rodillo', 'bomba', 'agua', 'aros',
  'piston', 'pistones', 'junta', 'juntas', 'embrague', 'amortiguador', 'pastilla', 'pastillas', 'disco', 'discos', 'campana',
  'homocinetica', 'rodamiento', 'ruleman', 'kits', 'medidas', 'aplicacion', 'unidad', 'par', 'ext', 'int', 'ancho', 'alto',
  'skf', 'ina', 'fag', 'luk', 'sachs', 'gates', 'dayco', 'contitech', 'bosch', 'nakata', 'trw', 'cofap', 'corteco', 'dbh',
  'ntn', 'koyo', 'nsk', 'timken', 'valeo', 'lucas', 'taranto', 'sabo', 'mahle', 'dolz', 'vmg', 'mkw', 'dexco', 'monroe',
  'fras', 'frasle', 'raybestos', 'ferodo', 'jurid', 'fremax', 'hipper', 'corven', 'spicer', 'gsp', 'snr', 'litens', 'optibelt',
]);

export function normalizeText(s: string): string {
  return foldAccentsLower(s || '');
}

export function detectPartType(text: string): PartType | null {
  const t = normalizeText(text);
  return PART_TYPES.find((p) => p.match.test(t)) ?? null;
}

/**
 * Palabras que identifican el vehículo/motor en la descripción ("gol", "trend", "206", "1.6", "k4m"):
 * se descartan tipos de repuesto, marcas de repuestos, códigos largos y palabras genéricas.
 */
export function vehicleTokens(text: string): string[] {
  const t = normalizeText(text).replace(/[()\[\],;:/]+/g, ' ');
  const out: string[] = [];
  for (const raw of t.split(/\s+/)) {
    const w = raw.replace(/^[-.]+|[-.]+$/g, '');
    if (!w || STOP.has(w)) continue;
    const isModelNumber = /^\d{3}$/.test(w); // 206, 307, 504
    const isDisplacement = /^\d\.\d$/.test(w); // 1.6
    const isEngine = /^[a-z]\d[a-z]\d?$|^[a-z]{1,2}\d{1,2}[a-z]?$/.test(w) && w.length <= 4; // k4m, ew10, ap
    const isWord = /^[a-z]{3,}$/.test(w);
    if (isModelNumber || isDisplacement || isEngine || isWord) out.push(w);
  }
  return [...new Set(out)].slice(0, 6);
}

export function siblingsOf(part: PartType): PartType[] {
  return PART_TYPES.filter((p) => p.family === part.family && p.key !== part.key);
}
