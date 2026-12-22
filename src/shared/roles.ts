/**
 * Roles del local y qué módulos ve cada uno. Las claves de módulo son las del menú (Layout) y de ModuleGuard.
 */
export type RolePreset = 'venta' | 'caja' | 'encargado' | 'administrativo' | 'dueno';

export interface RolePresetDef {
  label: string;
  description: string;
  role: 'admin' | 'seller';
  jobRole: 'supervisor_general' | 'administrativo' | 'supervisor_ventas' | 'encargado_salon' | 'vendedor';
  maxDiscountPct: number;
  /** null = todos los módulos */
  modules: string[] | null;
}

export const MODULE_LABELS: Record<string, string> = {
  dashboard: 'Inicio',
  pos: 'Punto de venta',
  'current-accounts': 'Clientes y cuentas corrientes',
  quotes: 'Presupuestos',
  finance: 'Cash Flow, Payway y Padrón',
  crm: 'Rentabilidad y Métricas',
  products: 'Productos',
  replenishment: 'Pedidos a Proveedores',
  catalogs: 'Catálogos Técnicos',
  inventory: 'Inventario y facturas de compra',
  alerts: 'Alertas de stock',
  movements: 'Movimientos de stock',
  settings: 'Configuración y usuarios',
};

export const ROLE_PRESETS: Record<RolePreset, RolePresetDef> = {
  venta: {
    label: 'Venta',
    description: 'Atiende el mostrador: busca repuestos, arma presupuestos y vende.',
    role: 'seller',
    jobRole: 'vendedor',
    maxDiscountPct: 10,
    modules: ['dashboard', 'pos', 'quotes', 'current-accounts', 'catalogs', 'products'],
  },
  caja: {
    label: 'Caja',
    description: 'Cobra, factura, recibe pagos de cuenta corriente y cierra la caja.',
    role: 'seller',
    jobRole: 'vendedor',
    maxDiscountPct: 10,
    modules: ['dashboard', 'pos', 'current-accounts', 'quotes'],
  },
  encargado: {
    label: 'Encargado',
    description: 'Controla stock, alertas y pedidos a proveedores, aprueba los cierres de caja y vende.',
    role: 'seller',
    jobRole: 'encargado_salon',
    maxDiscountPct: 15,
    modules: ['dashboard', 'pos', 'quotes', 'current-accounts', 'catalogs', 'products', 'inventory', 'movements', 'alerts', 'replenishment'],
  },
  administrativo: {
    label: 'Administrativo',
    description: 'Facturas de compra, cuentas corrientes, cash flow, proveedores y métricas.',
    role: 'seller',
    jobRole: 'administrativo',
    maxDiscountPct: 10,
    modules: ['dashboard', 'current-accounts', 'finance', 'quotes', 'replenishment', 'products', 'inventory', 'movements', 'alerts', 'crm', 'catalogs'],
  },
  dueno: {
    label: 'Dueño',
    description: 'Acceso total: configuración, usuarios, costos y márgenes.',
    role: 'admin',
    jobRole: 'supervisor_general',
    maxDiscountPct: 100,
    modules: null,
  },
};

/** El OK del arqueo lo da el dueño (administrador) o el encargado. */
export function canApproveCash(user: { role: string; rolePreset?: string | null } | null | undefined): boolean {
  return !!user && (user.role === 'admin' || user.rolePreset === 'encargado');
}

/** Igual que en el servidor: administrador, o un rol con alguno de esos módulos habilitado. */
export function canUseModule(
  user: { role: string; allowedModules?: string[] | null } | null | undefined,
  ...mods: string[]
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const allowed = user.allowedModules;
  return Array.isArray(allowed) && allowed.length > 0 && mods.some((m) => allowed.includes(m));
}
