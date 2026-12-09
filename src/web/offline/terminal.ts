/** Identificador de esta PC de cobro ("Caja 1", "Caja 2"...), guardado en el navegador. */
const KEY = 'rh_terminal_id';

export function getTerminalId(): string {
  try {
    let id = localStorage.getItem(KEY);
    if (!id) {
      id = `PC-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      localStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    return 'PC-SIN-NOMBRE';
  }
}

export function setTerminalId(name: string): string {
  const clean = name.trim().slice(0, 40) || getTerminalId();
  try {
    localStorage.setItem(KEY, clean);
  } catch {
    /* sin almacenamiento: queda el valor en memoria del llamador */
  }
  return clean;
}

/** Guarda/lee pequeños valores de configuración para usar sin conexión. */
export function cacheJson<T>(key: string, value?: T): T | null {
  try {
    if (value !== undefined) {
      localStorage.setItem(`rh_cache_${key}`, JSON.stringify(value));
      return value;
    }
    const raw = localStorage.getItem(`rh_cache_${key}`);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
