import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

/**
 * Self-contained serverless bundle for Vercel (api/serverless.cjs).
 *
 * Deploying prebuilt CJS removes the @vercel/node nft-tracing variable set:
 * the lambda is one file with zero external requires (node builtins stay
 * external), so cold starts cannot fail on missing/broken module graphs.
 * api/index.ts remains the maintained source; the daemon/local dev path is
 * unaffected.
 */
mkdirSync('api', { recursive: true });

await build({
  entryPoints: ['api/index.ts'],
  outfile: 'api/serverless.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  minify: true,
  sourcemap: false,
  keepNames: true,
  logLevel: 'info',
  // Keep Node builtins external (node:sqlite is required lazily on the
  // local-only SQLite path and must never break the serverless bundle).
  external: ['node:*'],
});
