#!/usr/bin/env python3
"""
Compara los artículos de GestionFE10 (exportación a Excel/CSV desde Artículos > Listados)
contra los productos del sistema nuevo (Configuración > Exportar productos .csv).

Uso:
  python scripts/compare_gestionfe_products.py <export_gestionfe.xls|xlsx|csv> <productos_sistema.csv> [carpeta_salida]

Genera en la carpeta de salida:
  reporte_comparacion.md   resumen (totales, VKMA, faltantes, diferencias)
  faltan_en_sistema.csv    artículos de GestionFE que no están en el sistema (listo para revisar/importar)
  diferencias.csv          mismos códigos con precio, stock o descripción distintos
  sobran_en_sistema.csv    códigos propios (numéricos) que están en el sistema pero no en GestionFE
"""
import csv, os, re, sys, unicodedata

def fold(s):
    s = unicodedata.normalize('NFD', str(s or '')).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'\s+', ' ', s).strip()

def compact(s):
    return re.sub(r'[^a-z0-9]', '', fold(s))

def num(v):
    if v is None or v == '':
        return None
    if isinstance(v, (int, float)):
        return float(v)
    t = str(v).strip().replace('$', '').replace(' ', '')
    if ',' in t:
        t = t.replace('.', '').replace(',', '.')
    try:
        return float(t)
    except ValueError:
        return None

def code_key(v):
    """Código de GestionFE: '1,003' / 1003.0 / '01003' -> '1003'."""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    t = re.sub(r'[\s,.]', '', str(v or ''))
    return t.lstrip('0') or t

def read_table(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == '.csv':
        with open(path, encoding='utf-8-sig', errors='replace') as f:
            sample = f.read(4096); f.seek(0)
            dialect = csv.Sniffer().sniff(sample, delimiters=',;\t')
            return [row for row in csv.reader(f, dialect)]
    if ext == '.xlsx':
        import openpyxl
        ws = openpyxl.load_workbook(path, read_only=True, data_only=True).active
        return [list(r) for r in ws.iter_rows(values_only=True)]
    try:
        import xlrd
        sh = xlrd.open_workbook(path).sheet_by_index(0)
        return [sh.row_values(i) for i in range(sh.nrows)]
    except Exception:
        # .xls viejo (BIFF2) de GestionFE: usar el lector del script de migración
        here = os.path.dirname(os.path.abspath(__file__))
        src = open(os.path.join(here, 'migrate_gestionfe10.py'), encoding='utf-8').read()
        start = src.index('def parse_biff_xls'); end = src.index('\ndef ', start + 10)
        ns = {}
        exec('import struct, os\n' + src[start:end], ns)
        return ns['parse_biff_xls'](path)

COLS = {
    'code': ['codigo', 'cod', 'sku', 'articulo nro', 'nro'],
    'desc': ['descripcion', 'nombre', 'articulo', 'detalle'],
    'price': ['precio venta', 'precio_venta', 'precio final', 'precio', 'lista 1', 'lista'],
    'stock': ['stock actual', 'stock_actual', 'stock', 'existencia', 'cantidad'],
    'cost': ['costo'],
    'supplier': ['proveedor'],
    'brand': ['marca'],
}

def find_header(rows):
    for i, r in enumerate(rows[:40]):
        cells = [fold(c) for c in r]
        if any(c.startswith(('codigo', 'cod', 'sku')) for c in cells) and any(('descrip' in c or c == 'nombre') for c in cells):
            return i
    raise SystemExit('No encontré una fila de encabezados con "Código" y "Descripción".')

def map_cols(header):
    h = [fold(c) for c in header]
    out = {}
    def usable(key, i, c):
        return i not in out.values() and not (key == 'code' and 'barra' in c)
    for key, names in COLS.items():
        # Primero coincidencia exacta con cualquier nombre; después "empieza con".
        idx = next((i for n in names for i, c in enumerate(h) if c == n and usable(key, i, c)), None)
        if idx is None:
            idx = next((i for n in names for i, c in enumerate(h) if c.startswith(n) and usable(key, i, c)), None)
        if idx is not None:
            out[key] = idx
    return out

def load(path):
    rows = read_table(path)
    hi = find_header(rows)
    cols = map_cols(rows[hi])
    items = {}
    for r in rows[hi + 1:]:
        get = lambda k: r[cols[k]] if k in cols and cols[k] < len(r) else None
        code = code_key(get('code'))
        desc = str(get('desc') or '').strip()
        if not code or not desc:
            continue
        items[code] = {
            'code': code, 'desc': desc, 'price': num(get('price')), 'stock': num(get('stock')),
            'cost': num(get('cost')), 'supplier': str(get('supplier') or '').strip(), 'brand': str(get('brand') or '').strip(),
        }
    return items, {k: rows[hi][v] for k, v in cols.items()}

def write_csv(path, rows, fields):
    with open(path, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=fields, extrasaction='ignore')
        w.writeheader(); w.writerows(rows)

def main():
    if len(sys.argv) < 3:
        print(__doc__); sys.exit(1)
    gfe, gfe_cols = load(sys.argv[1])
    sysp, sys_cols = load(sys.argv[2])
    out = sys.argv[3] if len(sys.argv) > 3 else 'comparacion_productos'
    os.makedirs(out, exist_ok=True)

    missing = [g for c, g in gfe.items() if c not in sysp]
    own_codes = {c for c in sysp if c.isdigit()}
    extra = [sysp[c] for c in own_codes if c not in gfe]
    diffs = []
    for c, g in gfe.items():
        s = sysp.get(c)
        if not s:
            continue
        reasons = []
        if g['price'] is not None and s['price'] is not None and abs(g['price'] - s['price']) > 0.5:
            reasons.append(f"precio {g['price']:.2f} vs {s['price']:.2f}")
        if g['stock'] is not None and s['stock'] is not None and g['stock'] != s['stock']:
            reasons.append(f"stock {g['stock']:g} vs {s['stock']:g}")
        if compact(g['desc'])[:20] != compact(s['desc'])[:20]:
            reasons.append('descripción distinta')
        if reasons:
            diffs.append({'code': c, 'desc_gestionfe': g['desc'], 'desc_sistema': s['desc'], 'diferencias': '; '.join(reasons),
                          'precio_gestionfe': g['price'], 'precio_sistema': s['price'], 'stock_gestionfe': g['stock'], 'stock_sistema': s['stock']})

    def count(items, pat):
        return sum(1 for i in items if re.search(pat, i['desc'], re.I))
    families = ['VKMA', 'VKMC', 'VKBA', 'VKM ', 'VKPC', 'DBH', 'SKF', 'NTN', 'FAG', 'GATES', 'CORTECO']

    write_csv(f'{out}/faltan_en_sistema.csv', missing, ['code', 'desc', 'price', 'cost', 'stock', 'brand', 'supplier'])
    write_csv(f'{out}/diferencias.csv', diffs, ['code', 'desc_gestionfe', 'desc_sistema', 'diferencias', 'precio_gestionfe', 'precio_sistema', 'stock_gestionfe', 'stock_sistema'])
    write_csv(f'{out}/sobran_en_sistema.csv', extra, ['code', 'desc', 'price', 'stock'])

    g_stock = sum(1 for g in gfe.values() if (g['stock'] or 0) > 0)
    s_stock = sum(1 for c in own_codes if (sysp[c]['stock'] or 0) > 0)
    lines = [
        '# Comparación GestionFE10 vs sistema nuevo', '',
        f'- Columnas detectadas en GestionFE: {gfe_cols}',
        f'- Columnas detectadas en el sistema: {sys_cols}', '',
        '| | GestionFE | Sistema (códigos propios) |', '|---|---|---|',
        f'| Artículos | {len(gfe)} | {len(own_codes)} |',
        f'| Con stock > 0 | {g_stock} | {s_stock} |',
    ]
    for fam in families:
        lines.append(f"| {fam.strip()} | {count(gfe.values(), re.escape(fam))} | {count([sysp[c] for c in own_codes], re.escape(fam))} |")
    lines += ['', f'- **Faltan en el sistema:** {len(missing)} (ver faltan_en_sistema.csv)',
              f'- **Con diferencias:** {len(diffs)} (ver diferencias.csv)',
              f'- **Están en el sistema y no en GestionFE:** {len(extra)} (ver sobran_en_sistema.csv)']
    open(f'{out}/reporte_comparacion.md', 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
    print('\n'.join(lines))

if __name__ == '__main__':
    main()
