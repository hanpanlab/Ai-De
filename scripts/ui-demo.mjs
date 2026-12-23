// The app's real screens on made-up sessions, without a server or an AI: to look at the UI in a browser.
// Usage: node scripts/ui-demo.mjs [folder]   (default out/ui-demo; open its index.html over http or as a file)
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const out = process.argv[2] ?? 'out/ui-demo';
mkdirSync(out, { recursive: true });
cpSync('src/ui/assets', path.join(out, 'assets'), { recursive: true });
const fake = path.resolve('scripts/ui-demo/api.ts');
await esbuild.build({
  entryPoints: { app: 'scripts/ui-demo/main.tsx' },
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  outdir: out,
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'info',
  plugins: [{ name: 'no-server', setup: (b) => void b.onResolve({ filter: /^\.\/api$/ }, (a) => (a.importer.includes(`${path.sep}src${path.sep}ui${path.sep}`) ? { path: fake } : undefined)) }],
});
// The pictures lie next to the page, wherever that is.
const js = path.join(out, 'app.js');
writeFileSync(js, readFileSync(js, 'utf8').replaceAll('/assets/', 'assets/'));
writeFileSync(
  path.join(out, 'index.html'),
  `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Ai-De 세션 지도</title>
    <meta name="claude:search" content="Ai-De 새 화면 미리보기: 세션을 육각형 방으로 보여 주는 지도와 대화. 예시 데이터로 움직여요." />
    <link rel="stylesheet" href="app.css" />
  </head>
  <body>
    <div id="root"></div>
    <script src="app.js"></script>
  </body>
</html>
`,
);
