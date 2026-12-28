import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  X,
  ChevronLeft,
  ChevronRight,
  ShoppingCart,
  FileText,
  Users,
  BookOpen,
  Layers,
  Truck,
  Landmark,
  Bell,
  Settings,
  WifiOff,
  Lock,
  UserCheck,
  GraduationCap,
  Link2,
  KeyRound,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { ROLE_PRESETS, type RolePreset } from '../../shared/roles';

interface Slide {
  module: string | null; // null = para todos
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
}

const SLIDES: Slide[] = [
  { module: 'pos', icon: ShoppingCart, title: 'Vender', body: 'Buscá el repuesto por código, descripción o medida, o escanealo con el lector. Se agrega al carrito con su precio y stock. En Caja 2 y Caja 3, "Enviar a Caja 1" manda el pedido para que lo cobren allá.' },
  { module: 'pos', icon: UserCheck, title: 'Primero, el cliente ante ARCA', body: 'Antes de cobrar elegí si el cliente es Consumidor Final, Responsable Inscripto, Monotributo o Exento. Eso define si sale Factura A o B. Si es Responsable Inscripto, cargá el CUIT.' },
  { module: 'pos', icon: Link2, title: 'Artículos relacionados', body: 'Al agregar un repuesto, el sistema te sugiere lo que suele ir junto (por ejemplo, correa de distribución y kit, o pistón y aros) para que no se te pase ofrecerlo.' },
  { module: 'pos', icon: WifiOff, title: 'Si se corta internet', body: 'Seguís vendiendo: la venta se guarda en la PC y se sube sola cuando vuelve la conexión. Lo único que no se puede es vender en cuenta corriente.' },
  { module: 'pos', icon: Lock, title: 'Cierre de caja', body: 'Al terminar el turno entrá a Caja del Día, cargá el fondo inicial, los retiros y el efectivo contado, y tocá Cerrar caja. El sistema calcula la diferencia. El cierre queda pendiente hasta que el dueño o el encargado le dan el OK.' },
  { module: 'quotes', icon: FileText, title: 'Presupuestos', body: 'Armá la cotización con los repuestos y el vehículo. Si cargás el mail del cliente, se le envía solo desde el mail del negocio al guardar. Si el cliente paga antes de que llegue el repuesto, tocá "Lo dejó pagado"; cuando retira, "Entregar". Si se lo lleva sin pagar, tocá "A cuenta corriente": se suma a lo que debe.' },
  { module: 'pos', icon: KeyRound, title: 'Cambiar un precio', body: 'Si un precio está mal, tocá el lápiz al lado. Te pide un código que saca el encargado, el administrativo o el dueño desde Códigos. El mismo código sirve para corregir cuentas corrientes y registrar devoluciones.' },
  { module: 'current-accounts', icon: Users, title: 'Clientes y cuentas corrientes', body: 'Ficha de cada cliente con su saldo, retiros a cuenta, recibos y señas de repuestos encargados. En los tres puntos de cada movimiento podés modificarlo, anularlo o registrar una devolución.' },
  { module: 'catalogs', icon: BookOpen, title: 'Catálogos técnicos', body: 'Buscá equivalencias y medidas en los catálogos de las marcas aunque el repuesto no esté cargado en el stock.' },
  { module: 'inventory', icon: Layers, title: 'Inventario y facturas de compra', body: 'Subí la factura del proveedor en PDF o foto: la IA lee los renglones, vos revisás y confirmás, y el stock y los costos se actualizan. Fijate que el vencimiento sea el de pago y no el del CAE.' },
  { module: 'replenishment', icon: Truck, title: 'Pedidos a proveedores', body: 'Lista de faltantes y de lo vendido, comparador de proveedores con flete y demora, y actualización de precios con IA.' },
  { module: 'finance', icon: Landmark, title: 'Caja y finanzas', body: 'Calendario de vencimientos de las facturas de compra: marcás las pagadas y el cash flow se actualiza solo. En Proveedores ves la cuenta de cada uno: sus facturas y lo que falta pagarle. También la conciliación de los cobros con tarjeta.' },
  { module: 'alerts', icon: Bell, title: 'Faltantes', body: 'Artículos por debajo del mínimo para reponer a tiempo.' },
  { module: 'settings', icon: Settings, title: 'Configuración', body: 'Usuarios por rol (venta, caja, encargado, administrativo, dueño), conexión del mail del negocio y datos de facturación.' },
];

interface TutorialCtx {
  open: () => void;
}
const Ctx = createContext<TutorialCtx>({ open: () => undefined });
export const useTutorial = () => useContext(Ctx);

function canSee(module: string | null, allowed: string[] | null | undefined, isAdmin: boolean): boolean {
  if (module === null || isAdmin) return true;
  if (!allowed || allowed.length === 0) return true;
  return allowed.includes(module);
}

/** Tutorial de primer ingreso (omitible) y reapertura desde el botón "Ver tutorial". */
export const TutorialProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, refreshAuth } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (user && !user.mustChangePassword && !user.tutorialCompleted) {
      setStep(0);
      setIsOpen(true);
    }
  }, [user?.id, user?.mustChangePassword, user?.tutorialCompleted]);

  const slides = useMemo(() => {
    if (!user) return [];
    const isAdmin = user.role === 'admin';
    const preset = user.rolePreset ? ROLE_PRESETS[user.rolePreset as RolePreset] : null;
    const intro: Slide = {
      module: null,
      icon: GraduationCap,
      title: `Hola, ${user.displayName}`,
      body: preset
        ? `Te mostramos lo principal para tu puesto: ${preset.label}. ${preset.description}`
        : 'Te mostramos lo principal del sistema de Hugo Repuestos.',
    };
    const outro: Slide = {
      module: null,
      icon: GraduationCap,
      title: 'Listo',
      body: 'Podés volver a ver este tutorial cuando quieras con el botón "Ver tutorial", arriba a la derecha.',
    };
    return [intro, ...SLIDES.filter((s) => canSee(s.module, user.allowedModules, isAdmin)), outro];
  }, [user]);

  const finish = useCallback(async () => {
    setIsOpen(false);
    if (user && !user.tutorialCompleted) {
      await apiFetch('/auth/tutorial-completed', { method: 'POST' }).catch(() => undefined);
      refreshAuth();
    }
  }, [user, refreshAuth]);

  const open = useCallback(() => {
    setStep(0);
    setIsOpen(true);
  }, []);

  const slide = slides[step];
  const last = step === slides.length - 1;

  return (
    <Ctx.Provider value={{ open }}>
      {children}
      {isOpen && slide && (
        <div className="fixed inset-0 z-[60] bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4 no-print">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">
            <div className="flex justify-end p-2">
              <button type="button" onClick={finish} title="Omitir" className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer active:scale-96">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="px-7 pb-2 text-center space-y-3">
              <div className="mx-auto h-14 w-14 rounded-2xl bg-orange-50 text-orange-600 flex items-center justify-center">
                <slide.icon className="h-7 w-7" />
              </div>
              <h3 className="text-lg font-bold text-slate-900">{slide.title}</h3>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[84px]">{slide.body}</p>
            </div>
            <div className="flex justify-center gap-1.5 py-3">
              {slides.map((_, i) => (
                <span key={i} className={`h-1.5 rounded-full transition-all ${i === step ? 'w-5 bg-orange-600' : 'w-1.5 bg-slate-300'}`} />
              ))}
            </div>
            <div className="flex items-center justify-between px-5 py-4 border-t border-slate-100">
              <button type="button" onClick={finish} className="text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer">
                Omitir tutorial
              </button>
              <div className="flex gap-2">
                {step > 0 && (
                  <button
                    type="button"
                    onClick={() => setStep((s) => s - 1)}
                    className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold text-slate-700 flex items-center gap-1 cursor-pointer active:scale-96"
                  >
                    <ChevronLeft className="h-4 w-4" />
                    <span>Anterior</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => (last ? finish() : setStep((s) => s + 1))}
                  className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer active:scale-96"
                >
                  <span>{last ? 'Terminar' : 'Siguiente'}</span>
                  {!last && <ChevronRight className="h-4 w-4" />}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
};
