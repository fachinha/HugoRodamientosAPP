import { describe, expect, it } from 'vitest';
import { customerFacingSellerName } from '../src/shared/quotes';

describe('Nombre del vendedor en el presupuesto', () => {
  it('no muestra los nombres de las cuentas compartidas', () => {
    for (const n of ['Dueño', 'dueno', 'Caja', 'Venta', 'Encargado', 'Administrativo', 'Administrador', '']) {
      expect(customerFacingSellerName(n), n).toBeNull();
    }
    expect(customerFacingSellerName('Pablo (Ventas Empresas)')).toBe('Pablo (Ventas Empresas)');
  });
});
