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
}

export interface SessionUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  maxDiscountPct?: number;
  allowedModules?: string[] | null;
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
}
