// Builds the Windows installer: out/release/AgentIDE-Setup-<version>.exe
//   node scripts/release.mjs                 build only
//   node scripts/release.mjs --publish       build, then create a GitHub release v<version> with the exe
//   node scripts/release.mjs --version 0.1.9 build with another version number (for testing updates)
//   node scripts/release.mjs --notes "..."   release notes (default: the commits since the last tag)
// The installer holds a production copy of the app, the Node runtime that runs this script, AgentIDE.exe and the app
// window (window/, built with the WebView2 SDK files in vendor/webview2) and the terminal tab's pseudo console host
// (app/bin/AgentIDE.Pty.exe, from installer/Pty.cs). It needs only what ships with Windows
// (csc.exe of .NET Framework 4.x, tar.exe) plus npm and gh.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const publish = args.includes('--publish');
const root = process.cwd();
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const version = opt('--version') ?? pkg.version;
const tag = `v${version}`;
const outDir = path.join(root, 'out', 'release');
const stage = path.join(outDir, 'stage');
const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const tar = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'tar.exe');
/** vendor/webview2 (see its README): the SDK files the app window is built with, pinned. */
const WEBVIEW2 = {
  'Microsoft.Web.WebView2.Core.dll': 'e0d7ce1a7cd11f5ba3ca15986eef8fee405b40b72aa69d0fa98030baa910b9e7',
  'Microsoft.Web.WebView2.WinForms.dll': '8427511721a4cb7ada8d0e4466a46ef34106a20f9dfdf51f3ff0b12d969ec494',
  'WebView2Loader.dll': 'aab9cedc175f7c4173a864e4d8b5708ccde7a2bd5fd07ea7365e85944e6aaff3',
  'LICENSE.txt': '0af8f1b807512aae39c2ac1aa4d0cae65cabecb6fd554b8439a5162a0d6eca55',
  'NOTICE.txt': '106423785c5b7eba0a8e61d1837f2132e9c828e20ad530f565d981c1df60dd90',
};

function run(file, argv, opts = {}) {
  const r = spawnSync(file, argv, { stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`${path.basename(file)} ${argv.slice(0, 3).join(' ')} … failed (${r.status ?? r.error?.message})`);
}

function git(...a) {
  return execFileSync('git', a, { encoding: 'utf8' }).trim();
}

/** Env for gh: the user's fine-grained GITHUB_TOKEN can't write releases to this repo; the gh keyring login can. */
function ghEnv() {
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return env;
}

function repoSlug() {
  const url = git('remote', 'get-url', 'origin');
  const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
  if (!m) throw new Error(`origin이 GitHub 저장소가 아니야: ${url}`);
  return m[1];
}

if (!existsSync(csc)) throw new Error(`csc.exe가 없어: ${csc}`);
if (publish && git('status', '--porcelain', '--untracked-files=no')) throw new Error('커밋하지 않은 수정이 있어서 배포를 멈췄어. 먼저 커밋해 줘.');
const repo = repoSlug();
const sha = git('rev-parse', 'HEAD');
console.log(`AgentIDE ${version} (${sha.slice(0, 7)}) → ${repo}`);

// 1. Build the app.
run(process.execPath, ['scripts/build.mjs'], { env: { ...process.env, AGENTIDE_VERSION: version } });

// 2. Stage a production copy: app/ (dist + production node_modules), runtime/node.exe, window/, AgentIDE.exe.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(path.join(stage, 'app'), { recursive: true });
mkdirSync(path.join(stage, 'runtime'), { recursive: true });
cpSync('dist', path.join(stage, 'app', 'dist'), { recursive: true, filter: (s) => !s.endsWith('.map') });
cpSync('package.json', path.join(stage, 'app', 'package.json'));
cpSync('package-lock.json', path.join(stage, 'app', 'package-lock.json'));
cpSync('LICENSE', path.join(stage, 'app', 'LICENSE'));
writeFileSync(path.join(stage, 'app', 'RELEASE.json'), JSON.stringify({ version, tag, sha, repo, builtAt: new Date().toISOString() }, null, 2));
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
if (existsSync(npmCli)) run(process.execPath, [npmCli, 'ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: path.join(stage, 'app') });
else run('cmd.exe', ['/d', '/s', '/c', 'npm ci --omit=dev --no-audit --no-fund'], { cwd: path.join(stage, 'app') });
cpSync(process.execPath, path.join(stage, 'runtime', 'node.exe'));

const common = ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+', '/win32manifest:installer\\app.manifest', '/win32icon:installer\\agentide.ico', '/r:System.Windows.Forms.dll'];
// The terminal tab's pseudo console host goes in app\bin, which every update replaces.
mkdirSync(path.join(stage, 'app', 'bin'), { recursive: true });
run(csc, ['/nologo', '/codepage:65001', '/target:exe', '/optimize+', `/out:${path.join(stage, 'app', 'bin', 'AgentIDE.Pty.exe')}`, 'installer\\Pty.cs']);
run(csc, [...common, '/r:System.Drawing.dll', `/out:${path.join(stage, 'AgentIDE.exe')}`, 'installer\\Launcher.cs', 'installer\\Common.cs', 'installer\\Ui.cs']);
const stub = path.join(outDir, 'setup-stub.exe');
run(csc, [...common, '/r:System.Drawing.dll', '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', `/out:${stub}`, 'installer\\Setup.cs', 'installer\\Common.cs', 'installer\\Ui.cs']);

// window/: the app's own WebView2 window. BUILD is a hash of everything it is made from: csc output differs byte for
// byte between builds, and the installer swaps window/ (closing open windows) only when BUILD changed.
const winDir = path.join(stage, 'window');
mkdirSync(winDir, { recursive: true });
for (const [file, want] of Object.entries(WEBVIEW2)) {
  const got = createHash('sha256').update(readFileSync(path.join('vendor', 'webview2', file))).digest('hex');
  if (got !== want) throw new Error(`vendor/webview2/${file}의 해시가 달라: ${got}`);
}
const winArgs = [...common, '/platform:x64', '/r:System.Drawing.dll', '/r:vendor\\webview2\\Microsoft.Web.WebView2.Core.dll', '/r:vendor\\webview2\\Microsoft.Web.WebView2.WinForms.dll'];
const winSources = ['installer\\Window.cs', 'installer\\Common.cs', 'installer\\Ui.cs'];
run(csc, [...winArgs, `/out:${path.join(winDir, 'AgentIDE.Window.exe')}`, ...winSources]);
for (const file of ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll']) cpSync(path.join('vendor', 'webview2', file), path.join(winDir, file));
cpSync(path.join('vendor', 'webview2', 'LICENSE.txt'), path.join(winDir, 'WebView2-LICENSE.txt'));
cpSync(path.join('vendor', 'webview2', 'NOTICE.txt'), path.join(winDir, 'WebView2-NOTICE.txt'));
const winBuild = createHash('sha256').update(JSON.stringify(winArgs));
for (const f of [...winSources, 'installer\\app.manifest', 'installer\\agentide.ico', ...Object.keys(WEBVIEW2).map((x) => path.join('vendor', 'webview2', x))]) winBuild.update(f).update(readFileSync(f));
writeFileSync(path.join(winDir, 'BUILD'), `${winBuild.digest('hex')}\n`);

// 3. Zip the stage and append it to the stub: [stub][zip][version: 32 bytes][zip length: int64 LE][magic].
const zip = path.join(outDir, 'payload.zip');
console.log('압축하는 중…');
run(tar, ['-a', '-c', '-f', zip, '-C', stage, 'app', 'runtime', 'window', 'AgentIDE.exe']);
const exe = path.join(outDir, `AgentIDE-Setup-${version}.exe`);
cpSync(stub, exe);
const zipLen = statSync(zip).size;
const out = openSync(exe, 'a');
const inp = openSync(zip, 'r');
const buf = Buffer.alloc(1 << 22);
for (let pos = 0; pos < zipLen; ) {
  const n = readSync(inp, buf, 0, buf.length, pos);
  writeSync(out, buf, 0, n);
  pos += n;
}
closeSync(inp);
const trailer = Buffer.alloc(48);
trailer.write(version.slice(0, 32), 0, 'utf8');
trailer.writeBigInt64LE(BigInt(zipLen), 32);
trailer.write('AGIDEPK1', 40, 'ascii');
writeSync(out, trailer);
closeSync(out);

rmSync(stage, { recursive: true, force: true });
rmSync(zip, { force: true });
rmSync(stub, { force: true });
const hash = createHash('sha256').update(readFileSync(exe)).digest('hex');
writeFileSync(path.join(outDir, 'SHA256.txt'), `${hash}  ${path.basename(exe)}\n`);
console.log(`\n${exe}\n${(statSync(exe).size / 1048576).toFixed(1)} MB, sha256 ${hash}`);

// 4. Publish.
if (publish) {
  let notes = opt('--notes');
  if (!notes) {
    let range = 'HEAD';
    try {
      range = `${git('describe', '--tags', '--abbrev=0')}..HEAD`;
    } catch {
      /* first release */
    }
    notes = git('log', '--format=- %s', range) || '- 첫 배포';
  }
  const notesFile = path.join(outDir, 'notes.md');
  writeFileSync(notesFile, `${notes}\n\nSHA256: \`${hash}\`\n`);
  run('gh', ['release', 'create', tag, exe, '--repo', repo, '--target', sha, '--title', `Agent 아이-데 ${version}`, '--notes-file', notesFile], { env: ghEnv() });
  console.log(`배포했어: https://github.com/${repo}/releases/tag/${tag}`);
}
