import type { Role } from '../shared/schemas';

/** Bindings del Worker (D1, variables y secretos). */
export interface Bindings {
  DB: D1Database;
  ASSETS?: Fetcher;
  APP_ENV: string;
  SESSION_TTL_HOURS: string;
  /** Secreto opcional para crear el primer administrador. */
  SETUP_TOKEN?: string;
  /** API Key de Google Gemini para procesamiento de facturas con IA. */
  GEMINI_API_KEY?: string;
  /** Modelo de Gemini a utilizar (por defecto gemini-2.5-flash-lite). */
  GEMINI_MODEL?: string;
  /** API Key de OpenAI (GPT-4o-mini / GPT-4o) para IA en toda la aplicación. */
  OPENAI_API_KEY?: string;
  /** Modelo de OpenAI por defecto (gpt-4o-mini). */
  OPENAI_MODEL?: string;
  /** API Key de Anthropic (Claude) prioritaria para Copiloto de IA y Lector de Facturas PDF. */
  ANTHROPIC_API_KEY?: string;
  /** Modelo principal de Claude para facturas (por defecto claude-sonnet-5-5). */
  ANTHROPIC_MODEL?: string;
  /** URL de base de datos Turso (libsql://... o https://...). Si está definida junto con TURSO_AUTH_TOKEN, reemplaza a D1. */
  TURSO_DATABASE_URL?: string;
  /** Token de autenticación Read & Write de Turso. */
  TURSO_AUTH_TOKEN?: string;
  /** Facturación electrónica ARCA: 'homologacion' (pruebas, por defecto) o 'produccion'. */
  ARCA_ENV?: string;
  /** CUIT del emisor (Hugo), 11 dígitos. */
  ARCA_CUIT?: string;
  /** Punto de venta habilitado para Web Services (RECE). */
  ARCA_PTO_VTA?: string;
  /** Certificado X.509 (.crt) en PEM emitido por ARCA para el alias del sistema. Secreto. */
  ARCA_CERT?: string;
  /** Clave privada RSA (.key) en PEM con la que se generó el CSR. Secreto. */
  ARCA_PRIVATE_KEY?: string;
  /** Gmail API (envío de presupuestos desde la cuenta del negocio). Secretos. */
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  /** Remitente (por defecto rodamientoshugo@gmail.com) y nombre visible. */
  GMAIL_SENDER?: string;
  GMAIL_SENDER_NAME?: string;
  /** Clave AES de 32 bytes en base64 para cifrar contraseñas de portales de proveedores. Secreto. */
  PORTAL_CREDENTIALS_KEY?: string;
  /** Mercado Pago Point: Access Token de producción de la cuenta de Hugo y clave secreta de los avisos. Secretos. */
  MP_ACCESS_TOKEN?: string;
  MP_WEBHOOK_SECRET?: string;
  /** Solo local: posnet simulado. En producción se ignora. */
  MP_API_BASE?: string;
}

export interface SessionUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  maxDiscountPct?: number;
  allowedModules?: string[] | null;
  /** Debe cambiar la contraseña antes de usar el sistema (usuarios creados con contraseña inicial). */
  mustChangePassword?: boolean;
  /** Ya vio u omitió el tutorial de primer ingreso. */
  tutorialCompleted?: boolean;
  rolePreset?: string | null;
}

export interface AppEnv {
  Bindings: Bindings;
  Variables: {
    db: D1Database;
    user: SessionUser;
    sessionId: string;
  };
}

/** Contexto mínimo que necesitan los servicios (desacoplado de Hono). */
export interface ServiceContext {
  db: D1Database;
  user: SessionUser;
  ip: string | null;
  geminiApiKey?: string;
  geminiModel?: string;
  openaiApiKey?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
  /** Clave para cifrar/descifrar contraseñas de portales (PORTAL_CREDENTIALS_KEY). */
  portalCredentialsKey?: string;
}
