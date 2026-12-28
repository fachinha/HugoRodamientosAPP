/** Códigos de autorización: los da el encargado, el administrativo, el dueño o un administrador (ver shared/authCodes.ts). */
import type { ServiceContext } from '../env';
import { AppError, Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { randomToken, sha256Hex } from '../lib/crypto';
import { arDayRangeUtc, arTodayIso } from '../../shared/time';
import {
  canAuthorize,
  SINGLE_CODE_MINUTES,
  type AuthCodeItem,
  type AuthCodeMode,
  type AuthGrant,
  type AuthorizedChange,
  type AuthorizedChangeKind,
} from '../../shared/authCodes';

/** Quién autoriza una operación. Sin código cuando la hace alguien que puede darlos. */
export interface Authorization {
  approverId: number;
  approverName: string;
  codeId: number | null;
  /** Permiso de una sola vez: se gasta con la operación. */
  singleGrantId: number | null;
}

export interface ChangeRecord {
  kind: AuthorizedChangeKind;
  summary: string;
  productId?: number | null;
  listPriceCents?: number | null;
  newPriceCents?: number | null;
  refType: 'sale' | 'quote' | 'register_order' | 'account_movement';
  refId: number;
}

const MAX_FAILED = 5;
const FAILED_WINDOW_MIN = 15;

export class AuthCodesService {
  constructor(private ctx: ServiceContext) {}

  private assertCanAuthorize() {
    if (!canAuthorize(this.ctx.user)) throw Errors.forbidden('Los códigos los dan el encargado, el administrativo, el dueño o un administrador.');
  }

  async create(mode: AuthCodeMode): Promise<AuthCodeItem> {
    this.assertCanAuthorize();
    const now = nowIso();
    const expiresAt =
      mode === 'day' ? arDayRangeUtc(arTodayIso()).endIso : new Date(Date.now() + SINGLE_CODE_MINUTES * 60 * 1000).toISOString();
    let code = '';
    for (let i = 0; i < 10 && !code; i++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
      const candidate = String(n).padStart(6, '0');
      const taken = await this.ctx.db
        .prepare('SELECT 1 AS x FROM auth_codes WHERE code = ? AND expires_at > ? AND revoked_at IS NULL')
        .bind(candidate, now)
        .first();
      if (!taken) code = candidate;
    }
    if (!code) throw Errors.internal('No se pudo generar el código. Probá de nuevo.');
    const res = await this.ctx.db
      .prepare('INSERT INTO auth_codes (code, mode, created_by_user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(code, mode, this.ctx.user.id, now, expiresAt)
      .run();
    const id = Number(res.meta.last_row_id);
    // El código no va a la auditoría: ahí lo podría leer otra persona mientras sirve.
    await auditStmt(this.ctx, 'auth_code.create', 'auth_codes', id, { mode, expiresAt }).run();
    return { id, code, mode, createdAt: now, expiresAt, usedBy: [] };
  }

  /** Códigos propios que todavía sirven. */
  async active(): Promise<AuthCodeItem[]> {
    this.assertCanAuthorize();
    const rows = await this.ctx.db
      .prepare(
        `SELECT c.*, (SELECT group_concat(DISTINCT u.display_name) FROM auth_code_grants g JOIN users u ON u.id = g.user_id WHERE g.code_id = c.id) AS used_by
           FROM auth_codes c
          WHERE c.created_by_user_id = ? AND c.expires_at > ? AND c.revoked_at IS NULL AND (c.mode = 'day' OR c.used_at IS NULL)
          ORDER BY c.id DESC`,
      )
      .bind(this.ctx.user.id, nowIso())
      .all<any>();
    return (rows.results ?? []).map((r) => ({
      id: r.id,
      code: r.code,
      mode: r.mode,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      usedBy: r.used_by ? String(r.used_by).split(',') : [],
    }));
  }

  /** Deja de servir en el momento, también para quien ya lo había cargado. */
  async revoke(id: number) {
    this.assertCanAuthorize();
    const res = await this.ctx.db
      .prepare('UPDATE auth_codes SET revoked_at = ? WHERE id = ? AND created_by_user_id = ? AND revoked_at IS NULL')
      .bind(nowIso(), id, this.ctx.user.id)
      .run();
    if (!res.meta.changes) throw Errors.notFound('El código');
    await auditStmt(this.ctx, 'auth_code.revoke', 'auth_codes', id, null).run();
    return { ok: true };
  }

  /** El vendedor carga el código y recibe un permiso atado a su usuario. */
  async redeem(code: string): Promise<AuthGrant> {
    const now = nowIso();
    const since = new Date(Date.now() - FAILED_WINDOW_MIN * 60 * 1000).toISOString();
    const failed = await this.ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE created_at >= ? AND user_id = ? AND action = 'auth_code.failed'`)
      .bind(since, this.ctx.user.id)
      .first<{ n: number }>();
    if ((failed?.n ?? 0) >= MAX_FAILED) {
      throw new AppError(429, 'AUTH_CODE_LOCKED', `Demasiados códigos equivocados. Probá de nuevo en ${FAILED_WINDOW_MIN} minutos.`);
    }
    const row = await this.ctx.db
      .prepare(
        `SELECT c.id, c.mode, c.expires_at, u.id AS approver_id, u.display_name, u.active FROM auth_codes c
           JOIN users u ON u.id = c.created_by_user_id
          WHERE c.code = ? AND c.expires_at > ? AND c.revoked_at IS NULL AND (c.mode = 'day' OR c.used_at IS NULL)
          ORDER BY c.id DESC LIMIT 1`,
      )
      .bind(code, now)
      .first<any>();
    if (!row || row.active !== 1) {
      await auditStmt(this.ctx, 'auth_code.failed', 'auth_codes', null, null).run();
      throw Errors.badRequest('Ese código no existe, ya se usó o venció. Pedí uno nuevo.', 'AUTH_CODE_INVALID');
    }
    if (row.mode === 'single') {
      // El UPDATE decide quién se lo queda si dos personas lo cargan a la vez.
      const taken = await this.ctx.db.prepare('UPDATE auth_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(now, row.id).run();
      if (!taken.meta.changes) throw Errors.badRequest('Ese código ya se usó. Pedí uno nuevo.', 'AUTH_CODE_INVALID');
    }
    const token = randomToken(24);
    // Ya cargado, el de una vez da tiempo de terminar la venta o el presupuesto con calma.
    const expiresAt = row.mode === 'day' ? row.expires_at : new Date(Date.now() + 4 * 3600 * 1000).toISOString();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare('INSERT INTO auth_code_grants (token_hash, code_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(await sha256Hex(token), row.id, this.ctx.user.id, now, expiresAt),
      auditStmt(this.ctx, 'auth_code.redeem', 'auth_codes', row.id, { mode: row.mode, approver: row.display_name }),
    ]);
    return { token, mode: row.mode, approverName: row.display_name, expiresAt };
  }

  /** Devuelve quién autoriza o corta la operación pidiendo un código. */
  async authorize(token: string | null | undefined, what: string): Promise<Authorization> {
    const user = this.ctx.user;
    if (canAuthorize(user)) return { approverId: user.id, approverName: user.displayName, codeId: null, singleGrantId: null };
    if (token) {
      const row = await this.ctx.db
        .prepare(
          `SELECT g.id, c.id AS code_id, c.mode, u.id AS approver_id, u.display_name FROM auth_code_grants g
             JOIN auth_codes c ON c.id = g.code_id JOIN users u ON u.id = c.created_by_user_id
            WHERE g.token_hash = ? AND g.user_id = ? AND g.expires_at > ? AND g.used_at IS NULL AND c.revoked_at IS NULL AND u.active = 1`,
        )
        .bind(await sha256Hex(token), user.id, nowIso())
        .first<any>();
      if (row) {
        return {
          approverId: row.approver_id,
          approverName: row.display_name,
          codeId: row.code_id,
          singleGrantId: row.mode === 'single' ? row.id : null,
        };
      }
    }
    throw new AppError(403, 'AUTH_CODE_REQUIRED', `Para ${what} hace falta un código del encargado o del dueño.`);
  }

  /** Asientos que dejan registrado el cambio y gastan el permiso de una vez. Van en el batch de la operación. */
  recordStmts(auth: Authorization, changes: ChangeRecord[]): D1PreparedStatement[] {
    const now = nowIso();
    const stmts = changes.map((ch) =>
      this.ctx.db
        .prepare(
          `INSERT INTO authorized_changes (kind, user_id, approver_user_id, code_id, summary, product_id, list_price_cents, new_price_cents, ref_type, ref_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ch.kind,
          this.ctx.user.id,
          auth.approverId,
          auth.codeId,
          ch.summary.slice(0, 500),
          ch.productId ?? null,
          ch.listPriceCents ?? null,
          ch.newPriceCents ?? null,
          ch.refType,
          ch.refId,
          now,
        ),
    );
    if (auth.singleGrantId) {
      stmts.push(this.ctx.db.prepare('UPDATE auth_code_grants SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(now, auth.singleGrantId));
    }
    return stmts;
  }

  async history(limit = 100): Promise<AuthorizedChange[]> {
    this.assertCanAuthorize();
    const rows = await this.ctx.db
      .prepare(
        `SELECT h.*, u.display_name AS user_name, a.display_name AS approver_name, p.sku, p.price_cents AS current_price
           FROM authorized_changes h JOIN users u ON u.id = h.user_id JOIN users a ON a.id = h.approver_user_id
           LEFT JOIN products p ON p.id = h.product_id
          ORDER BY h.id DESC LIMIT ?`,
      )
      .bind(limit)
      .all<any>();
    return (rows.results ?? []).map((r) => ({
      id: r.id,
      kind: r.kind,
      userName: r.user_name,
      approverName: r.approver_name,
      withCode: r.code_id !== null,
      summary: r.summary,
      productSku: r.sku ?? null,
      listPriceCents: r.list_price_cents ?? null,
      newPriceCents: r.new_price_cents ?? null,
      currentPriceCents: r.current_price ?? null,
      createdAt: r.created_at,
    }));
  }
}
