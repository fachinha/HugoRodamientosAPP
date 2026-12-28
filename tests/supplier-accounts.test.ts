import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker/index';
import { SupplierAccountsService } from '../src/worker/services/supplier-accounts.service';
import { SupplierDuesService } from '../src/worker/services/supplier-dues.service';
import { supplierResolver } from '../src/shared/supplierAccounts';
import { addDaysYmd } from '../src/shared/supplierDues';
import { arTodayIso } from '../src/shared/time';

const db = (env as any).DB as D1Database;
const today = arTodayIso();
let ctx: any;

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('acc_t', 'Ana', 'x', 'admin')`).run();
  const u = await db.prepare(`SELECT id FROM users WHERE username = 'acc_t'`).first<{ id: number }>();
  ctx = { db, ip: null, user: { id: u!.id, username: 'acc_t', displayName: 'Ana', role: 'admin', allowedModules: null } };
});

describe('Cuentas por proveedor', () => {
  it('junta al mismo proveedor escrito de distintas formas, sin mezclar empresas', () => {
    const resolve = supplierResolver([
      { id: 1, name: 'Alfa Rodamientos', cuit: '30-71509602-8' },
      { id: 12, name: 'AUTONAUTICA SUR', cuit: '30-51757313-9' },
      { id: 15, name: 'ILLINOIS Juntas', cuit: '30-52138298-4' },
      { id: 18, name: 'ICEPAR', cuit: '33-51966896-9' },
      { id: 19, name: 'TOP AUTO', cuit: '30-71564998-1' },
      { id: 30, name: 'MAGNUM (Papierttei)', cuit: '30-70869119-0' },
      { id: 43, name: 'MDP Turbos', cuit: '20-36772358-1' },
      { id: 52, name: 'NIETO CRISTIAN', cuit: '20-36772358-1' },
    ]);
    const key = (name: string, cuit: string | null = null) => resolve(name, cuit).key;
    expect([key('AlfaRodamientos', '30-71509602-8'), key('AlfaRodamientos'), key('ALFA RODAMIENTOS')]).toEqual(['s1', 's1', 's1']);
    expect([key('Auto Náutica Sur SRL'), key('Icepar S.A.C.I.F.I.'), key('ICEPAR S A C I F I')]).toEqual(['s12', 's18', 's18']);
    expect(key('Juntas Illinois S.A.', '30-52138058-4')).toBe('s15'); // CUIT mal cargado, mismo nombre
    expect(key('ACCESORIOS TOP AUTO S.A.', '30-71564998-1')).toBe('s19');
    expect(key('PAPIERTTEI')).toBe('s30');
    expect(key('Nieto Cristian', '20367723581')).toBe('s52'); // dos fichas con el mismo CUIT
    expect(key('Top', '30-99999999-9')).toBe('c30999999999'); // otra empresa con nombre parecido
    expect([key('Nueva SRL', '30-11111111-1'), key('NUEVA S.R.L.')]).toEqual(['c30111111111', 'c30111111111']);
  });

  it('suma lo que falta pagar, separa lo vencido y avisa lo que no tiene fecha', async () => {
    const invoice = async (name: string, cuit: string | null, number: string, date: string, total: number) =>
      Number(
        (
          await db
            .prepare(`INSERT INTO supplier_invoices (supplier_name, supplier_cuit, invoice_number, invoice_date, total_cents, items_count, user_id, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
            .bind(name, cuit, number, date, total, ctx.user.id, `${today}T12:00:00.000Z`)
            .run()
        ).meta.last_row_id,
      );
    const a = await invoice('Cuenta Prueba SRL', '30-22222222-2', '0001-00000001', addDaysYmd(today, -40), 100000);
    const b = await invoice('CUENTAPRUEBA', null, '0001-00000002', addDaysYmd(today, -10), 200000);
    await invoice('Cuenta Prueba S.R.L.', null, '0001-00000003', addDaysYmd(today, -5), 300000);
    await invoice('Cuenta Prueba', null, '0001-00000004', addDaysYmd(today, -400), 999);
    const dues = new SupplierDuesService(ctx);
    await dues.addToInvoice(a, [{ dueDate: addDaysYmd(today, -10), amountCents: 100000 }]);
    const [first] = await dues.addToInvoice(b, [{ dueDate: addDaysYmd(today, -1), amountCents: 80000 }, { dueDate: addDaysYmd(today, 20), amountCents: 120000 }]);
    await dues.pay(first.id, { paidOn: today, paidCents: 80000, paidFrom: 'Banco' });
    await dues.create({ supplierName: 'cuenta prueba', dueDate: addDaysYmd(today, 5), amountCents: 5000 });

    const svc = new SupplierAccountsService(ctx);
    const account = (await svc.list()).find((s) => s.key === 'c30222222222');
    expect(account).toMatchObject({
      name: 'Cuenta Prueba SRL', invoiceCount: 4, pendingCents: 225000, overdueCents: 100000, withoutDueCount: 1,
      nextDueDate: addDaysYmd(today, -10), lastInvoiceDate: addDaysYmd(today, -5),
    });
    const detail = await svc.get('c30222222222');
    expect(detail.invoices).toHaveLength(5);
    expect(detail.invoices.find((i) => i.invoiceId === b)!.dues.map((d) => d.paidOn)).toEqual([today, null]);
    expect(detail.accounts).toContain('Caja Efectivo');
    await expect(svc.get('nada')).rejects.toMatchObject({ status: 404 });
  });

  it('sin sesión la API no muestra nada', async () => {
    const res = await (worker as any).fetch(new Request('http://localhost/api/finance/supplier-accounts'), env);
    expect(res.status).toBe(401);
  });
});
