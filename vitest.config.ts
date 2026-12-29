import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: './wrangler.jsonc',
        },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            SETUP_TOKEN: 'cambiar-por-un-valor-aleatorio-largo',
            // Los tests nunca llaman a servicios reales aunque .dev.vars tenga claves:
            // la IA respondería lento (o cobraría) y Turso sería la base de producción.
            GEMINI_API_KEY: '',
            ANTHROPIC_API_KEY: '',
            OPENAI_API_KEY: '',
            TURSO_DATABASE_URL: '',
            TURSO_AUTH_TOKEN: '',
            ARCA_CERT: '',
            ARCA_PRIVATE_KEY: '',
            MP_ACCESS_TOKEN: '',
            GMAIL_CLIENT_ID: '',
            GMAIL_CLIENT_SECRET: '',
          },
        },
      }),
    ],
    resolve: {
      alias: {
        '@shared': path.resolve(import.meta.dirname, './src/shared'),
        '@worker': path.resolve(import.meta.dirname, './src/worker'),
        '@web': path.resolve(import.meta.dirname, './src/web'),
      },
    },
    test: {
      globals: true,
      setupFiles: ['./tests/setup.ts'],
    },
  };
});
