import {
  LayoutDashboard,
  ShoppingCart,
  Package,
  Layers,
  AlertTriangle,
  History,
  Settings,
  FileText,
  TrendingUp,
  BookOpen,
  Users,
  Truck,
  Landmark,
  KeyRound,
  type LucideIcon,
} from 'lucide-react';
import { canAuthorize } from '../../shared/authCodes';

export interface NavItem {
  /** Clave del módulo (coincide con los módulos de cada rol en shared/roles.ts). */
  key: string;
  to: string;
  label: string;
  icon: LucideIcon;
  /** Palabras extra para encontrarlo desde la búsqueda rápida (Ctrl+K). */
  keywords?: string;
  /** Solo para quien da códigos (encargado, administrativo, dueño y administradores), sin importar sus módulos. */
  authorizersOnly?: boolean;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

/**
 * Menú agrupado por tarea del local: lo que se usa todo el día arriba, la administración abajo.
 * Nombres cortos y de mostrador; el detalle de cada módulo va adentro de la pantalla.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Mostrador',
    items: [
      { key: 'dashboard', to: '/', label: 'Inicio', icon: LayoutDashboard, keywords: 'panel resumen hoy' },
      { key: 'pos', to: '/pos', label: 'Vender', icon: ShoppingCart, keywords: 'punto de venta caja cobrar ticket factura' },
      { key: 'quotes', to: '/quotes', label: 'Presupuestos', icon: FileText, keywords: 'cotizacion presupuestar' },
      { key: 'current-accounts', to: '/current-accounts', label: 'Clientes', icon: Users, keywords: 'cuenta corriente recibo seña deuda ficha' },
    ],
  },
  {
    label: 'Stock',
    items: [
      { key: 'products', to: '/products', label: 'Productos', icon: Package, keywords: 'articulos catalogo precios codigos' },
      { key: 'inventory', to: '/inventory', label: 'Inventario', icon: Layers, keywords: 'factura de compra entrada ajuste conteo' },
      { key: 'alerts', to: '/alerts', label: 'Faltantes', icon: AlertTriangle, keywords: 'alertas stock bajo agotados reponer' },
      { key: 'movements', to: '/movements', label: 'Movimientos', icon: History, keywords: 'historial stock' },
    ],
  },
  {
    label: 'Compras',
    items: [
      { key: 'replenishment', to: '/replenishment', label: 'Pedidos a proveedores', icon: Truck, keywords: 'reposicion comprar proveedor llegada' },
      { key: 'catalogs', to: '/catalogs', label: 'Catálogos técnicos', icon: BookOpen, keywords: 'equivalencias medidas skf' },
    ],
  },
  {
    label: 'Administración',
    items: [
      { key: 'finance', to: '/finance', label: 'Caja y finanzas', icon: Landmark, keywords: 'cash flow payway padron cobros' },
      { key: 'crm', to: '/crm', label: 'Métricas', icon: TrendingUp, keywords: 'rentabilidad ventas ranking reportes' },
      { key: 'codes', to: '/codes', label: 'Códigos', icon: KeyRound, keywords: 'autorizar permiso precio clave', authorizersOnly: true },
      { key: 'settings', to: '/settings', label: 'Configuración', icon: Settings, keywords: 'usuarios importar ajustes gmail arca' },
    ],
  },
];

/** Grupos visibles para el usuario (admin ve todo; los roles, sus módulos). */
export function visibleNavGroups(user: { role: string; rolePreset?: string | null; allowedModules?: string[] | null } | null): NavGroup[] {
  const allowed = user?.role !== 'admin' && user?.allowedModules && user.allowedModules.length > 0 ? new Set(user.allowedModules) : null;
  const visible = (i: NavItem) => (i.authorizersOnly ? canAuthorize(user) : !allowed || allowed.has(i.key));
  return NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter(visible) })).filter((g) => g.items.length > 0);
}

/** Título de la pantalla actual para la barra superior. */
export function currentNavItem(pathname: string): NavItem | null {
  const all = NAV_GROUPS.flatMap((g) => g.items);
  if (pathname === '/') return all[0];
  return all.find((i) => i.to !== '/' && (pathname === i.to || pathname.startsWith(`${i.to}/`))) ?? (pathname.startsWith('/clientes') ? all.find((i) => i.key === 'current-accounts')! : null);
}
