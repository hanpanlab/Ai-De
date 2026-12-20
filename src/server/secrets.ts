// API keys encrypted with Windows DPAPI (CurrentUser scope) through powershell.exe. Values never go on a command line.
import { spawn } from 'node:child_process';
import { programPath } from '../core/proc';
import { readJsonFile, writeFileAtomic } from './files';

const PS_PROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); $b=[Convert]::FromBase64String($in); " +
  '$e=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($e))';
const PS_UNPROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); $b=[Convert]::FromBase64String($in); " +
  '$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($d))';

function ps(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString('ascii')));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`DPAPI 실패: ${err.trim().slice(0, 300)}`))));
    // PowerShell that ends early (it failed to start the script) breaks the pipe: its exit code is the error, not this.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export class SecretStore {
  private cache = new Map<string, string>();
  /** `onBroken` hears where an unreadable file was moved, so the next save can't wipe the other keys in it. */
  constructor(
    private file: string,
    private onBroken?: (moved: string) => void,
  ) {}

  private load(): Record<string, string> {
    const r = readJsonFile<Record<string, string>>(this.file, (v) => !!v && typeof v === 'object' && !Array.isArray(v));
    if (r.moved) this.onBroken?.(r.moved);
    return r.value ?? {};
  }

  names(): string[] {
    return Object.keys(this.load());
  }

  async set(name: string, value: string): Promise<void> {
    const all = this.load();
    if (!value) {
      delete all[name];
      this.cache.delete(name);
    } else {
      all[name] = await ps(PS_PROTECT, Buffer.from(value, 'utf8').toString('base64'));
      this.cache.set(name, value);
    }
    writeFileAtomic(this.file, JSON.stringify(all, null, 2));
  }

  async get(name: string): Promise<string | undefined> {
    if (this.cache.has(name)) return this.cache.get(name);
    const blob = this.load()[name];
    if (!blob) return undefined;
    const b64 = await ps(PS_UNPROTECT, blob);
    const value = Buffer.from(b64, 'base64').toString('utf8');
    this.cache.set(name, value);
    return value;
  }
}
