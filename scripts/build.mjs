// Bundles the server (Node) and the UI (browser) with esbuild. Usage: node scripts/build.mjs [--watch]
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const version = process.env.AGENTIDE_VERSION || JSON.parse(readFileSync('package.json', 'utf8')).version;
mkdirSync('dist/ui', { recursive: true });
cpSync('src/ui/index.html', 'dist/ui/index.html');
cpSync('installer/agentide.ico', 'dist/ui/favicon.ico');

// The commit this build came from: AgentIDE.cmd rebuilds when it differs from HEAD, and open windows reload when it changes.
let buildId;
try {
  buildId = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {
  buildId = `nogit-${Date.now()}`;
}

const server = {
  entryPoints: ['src/server/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'dist/server.js',
  packages: 'external',
  sourcemap: true,
  define: { __APP_VERSION__: JSON.stringify(version) },
  logLevel: 'info',
};

const ui = {
  entryPoints: { app: 'src/ui/main.tsx' },
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  outdir: 'dist/ui',
  jsx: 'automatic',
  minify: !watch,
  sourcemap: true,
  define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  logLevel: 'info',
};

if (watch) {
  const a = await esbuild.context(server);
  const b = await esbuild.context(ui);
  await Promise.all([a.watch(), b.watch()]);
  console.log('watching…');
} else {
  await Promise.all([esbuild.build(server), esbuild.build(ui)]);
  writeFileSync('dist/BUILD_ID', buildId + '\n');
}
