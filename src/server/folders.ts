// The in-app folder picker's view of the disk: a folder's subfolders the way Explorer shows them (no hidden or system
// folders), and the places to start from. It replaces the PowerShell folder dialog, which opened behind the app window
// (the hidden server can't bring a window forward) and could not take the app's colours.
import { spawn } from 'node:child_process';
import { promises as fsp, mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { programPath } from '../core/proc';

export interface Place {
  name: string;
  path: string;
  kind: 'home' | 'desktop' | 'documents' | 'downloads' | 'recent' | 'drive';
}

export interface FolderListing {
  dir: string;
  parent: string | null;
  folders: string[];
  places: Place[];
}

/** Looks the known folders up ahead of time (a PowerShell start, about a second), so the picker opens at once. */
export function warmFolders(): void {
  void knownFolders();
}

let known: Promise<{ desktop?: string; documents?: string; downloads?: string }> | undefined;

/** Desktop, Documents and Downloads where this user has them (OneDrive moves them, and the names are localized). */
function knownFolders(): Promise<{ desktop?: string; documents?: string; downloads?: string }> {
  known ??= new Promise((resolve) => {
    const script =
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
      "$d = (New-Object -ComObject Shell.Application).Namespace('shell:Downloads').Self.Path; " +
      "@{ desktop = [Environment]::GetFolderPath('Desktop'); documents = [Environment]::GetFolderPath('MyDocuments'); downloads = $d } | ConvertTo-Json -Compress";
    const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    const done = () => {
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        resolve({});
      }
    };
    child.on('close', done);
    child.on('error', () => resolve({}));
  });
  return known;
}

async function drives(): Promise<string[]> {
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('');
  // A disconnected network drive can take a while to answer: give each a moment, all at once.
  const found = await Promise.all(
    letters.map((l) =>
      Promise.race([
        fsp.stat(`${l}:\\`).then(
          (s) => s.isDirectory(),
          () => false,
        ),
        new Promise<boolean>((r) => setTimeout(() => r(false), 800)),
      ]),
    ),
  );
  return letters.filter((_, i) => found[i]).sort();
}

/** Subfolder names Explorer would show: cmd's dir skips hidden and system folders (the old "My Documents" links...). */
async function subfolders(dir: string): Promise<string[]> {
  // cmd would expand %NAME% even inside quotes: such a folder is listed without the hidden-folder filter.
  if (dir.includes('%')) {
    const all = await fsp.readdir(dir, { withFileTypes: true });
    return all.filter((e) => e.isDirectory() && !e.name.startsWith('$') && !e.name.startsWith('.')).map((e) => e.name);
  }
  return new Promise((resolve, reject) => {
    // /u: Unicode output, so Korean names come through whatever the console code page.
    const child = spawn(programPath('cmd.exe'), ['/d', '/u', '/c', `dir /a:d-h-s /b "${dir}"`], { windowsHide: true, windowsVerbatimArguments: true });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.on('error', reject);
    child.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf16le');
      resolve(
        text
          .split(/\r?\n/)
          .map((x) => x.trim())
          .filter((x) => x && !x.startsWith('$') && x !== 'System Volume Information'),
      );
    });
  });
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function listFolders(dir: string | undefined, recent: string[]): Promise<FolderListing> {
  const home = os.homedir();
  // With no folder asked for, start next to the last project, or at home if that folder is gone.
  const start = dir?.trim() ? dir.trim() : [recent[0] && path.dirname(recent[0]), home].find((d) => d && isDir(d)) || home;
  let raw = start.replace(/^"|"$/g, '');
  // "C:" alone means the drive's current folder to Windows: here it means the drive.
  if (/^[a-z]:$/i.test(raw)) raw += '\\';
  const abs = path.resolve(raw);
  let st;
  try {
    st = statSync(abs);
  } catch {
    throw new Error(`없는 폴더예요: ${abs}`);
  }
  if (!st.isDirectory()) throw new Error(`폴더가 아니에요: ${abs}`);
  try {
    await fsp.readdir(abs);
  } catch {
    throw new Error(`열 수 없는 폴더예요: ${abs}`);
  }
  const [folders, k, ds] = await Promise.all([subfolders(abs), knownFolders(), drives()]);
  folders.sort((a, b) => a.localeCompare(b, 'ko', { sensitivity: 'base', numeric: true }));
  const parent = path.dirname(abs);
  const places: Place[] = [{ name: '홈', path: home, kind: 'home' }];
  if (k.desktop) places.push({ name: '바탕 화면', path: k.desktop, kind: 'desktop' });
  if (k.documents) places.push({ name: '문서', path: k.documents, kind: 'documents' });
  if (k.downloads) places.push({ name: '다운로드', path: k.downloads, kind: 'downloads' });
  for (const r of recent.slice(0, 6)) places.push({ name: path.basename(r) || r, path: r, kind: 'recent' });
  for (const d of ds) places.push({ name: `${d}: 드라이브`, path: `${d}:\\`, kind: 'drive' });
  return { dir: abs, parent: parent === abs ? null : parent, folders, places };
}

/** Makes one new folder in the picker's current folder. */
export function makeFolder(parent: string, name: string): string {
  const n = name.trim();
  if (!n || n === '.' || n === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(n) || /[. ]$/.test(n)) throw new Error('폴더 이름에 쓸 수 없는 글자가 있어요 (\\ / : * ? " < > |, 끝의 점·공백)');
  const abs = path.join(path.resolve(parent), n);
  try {
    mkdirSync(abs);
  } catch (e: any) {
    if (e?.code === 'EEXIST') throw new Error(`이미 있는 이름이에요: ${n}`);
    throw new Error(`폴더를 만들지 못했어요: ${e?.message ?? e}`);
  }
  return abs;
}
