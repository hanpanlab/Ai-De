import type { AgentProfile } from './types';

/** The Agent Client Protocol's list of agents (agentclientprotocol.com). */
export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

export interface RegistryEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  website?: string;
  repository?: string;
  license?: string;
  /** How to run it from here, when the registry gives a package runner. */
  run?: { runner: 'npx' | 'uvx'; package: string; args: string[]; env: Record<string, string> };
  /** A Windows download, when that's the only way: shown, never fetched by the app. */
  download?: string;
  /** Why it can't be added from here, when it can't. */
  why?: string;
}

// Strict on purpose: npx and uvx run through cmd.exe on Windows, and these come from a list on the internet.
const NPM_PKG = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9._+-]+)?$/;
const PY_PKG = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?((==|@)[A-Za-z0-9._+-]+)?$/;
const ARG = /^[A-Za-z0-9@._:=+,/-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ENV_VALUE = /^[^\r\n\0%"^&|<>]{0,500}$/;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const link = (v: unknown) => (typeof v === 'string' && /^https:\/\/[^\s"<>]+$/.test(v) ? v : undefined);

function runner(kind: 'npx' | 'uvx', d: any): RegistryEntry['run'] | string {
  const pkg = text(d?.package, 200);
  if (!(kind === 'npx' ? NPM_PKG : PY_PKG).test(pkg)) return `패키지 이름을 받아들일 수 없어요: ${pkg || '(없음)'}`;
  const args = Array.isArray(d?.args) ? d.args.map((a: unknown) => String(a)) : [];
  if (args.length > 20 || args.some((a: string) => !ARG.test(a))) return `실행 인자를 받아들일 수 없어요: ${args.join(' ').slice(0, 200)}`;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(d?.env && typeof d.env === 'object' ? d.env : {})) {
    if (!ENV_KEY.test(k) || typeof v !== 'string' || !ENV_VALUE.test(v)) return `환경 변수를 받아들일 수 없어요: ${k}`;
    env[k] = v;
  }
  return { runner: kind, package: pkg, args, env };
}

/** The registry's agents, as far as this app can use them; nothing in it is trusted beyond the patterns above. */
export function parseRegistry(json: any): RegistryEntry[] {
  if (!json || typeof json !== 'object' || !Array.isArray(json.agents)) throw new Error('ACP 레지스트리 형식이 아니에요');
  const out: RegistryEntry[] = [];
  const seen = new Set<string>();
  for (const a of json.agents.slice(0, 500)) {
    const id = text(a?.id, 64);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const e: RegistryEntry = {
      id,
      name: text(a.name, 60) || id,
      version: text(a.version, 40),
      description: text(a.description, 300),
      website: link(a.website),
      repository: link(a.repository),
      license: text(a.license, 40) || undefined,
    };
    const d = a.distribution ?? {};
    const tried: string[] = [];
    for (const kind of ['npx', 'uvx'] as const) {
      if (!d[kind]) continue;
      const r = runner(kind, d[kind]);
      if (typeof r === 'string') tried.push(r);
      else {
        e.run = r;
        break;
      }
    }
    if (!e.run) {
      const bin = d.binary?.['windows-x86_64'] ?? d.binary?.['windows-aarch64'];
      e.download = link(bin?.archive);
      e.why =
        tried[0] ??
        (e.download
          ? 'Windows용 실행 파일로만 나와 있어요. 직접 받아서 압축을 푼 뒤, 「빈 CLI(ACP) 에이전트」에 그 실행 파일을 지정해 주세요.'
          : 'Windows에서 실행할 방법이 레지스트리에 없어요.');
    }
    out.push(e);
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

const COLORS = ['#c792ea', '#82aaff', '#f78c6c', '#89ddff', '#c3e88d', '#ffcb6b', '#ff5370', '#a3be8c'];
const RESERVED = new Set(['user', 'system', 'all']);

/** A new, turned-off profile for a registry agent; its call name doesn't clash with one in use. */
export function profileFromEntry(e: RegistryEntry, taken: Iterable<string>): AgentProfile {
  if (!e.run) throw new Error(e.why ?? '여기서 추가할 수 없는 에이전트예요');
  const used = new Set(taken);
  const stem = (e.id.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '') || 'agent').slice(0, 28);
  let id = stem;
  for (let n = 2; used.has(id) || RESERVED.has(id); n++) id = `${stem}-${n}`;
  const { runner, package: pkg, args, env } = e.run;
  let h = 0;
  for (const c of e.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return {
    id,
    name: e.name,
    color: COLORS[h % COLORS.length],
    enabled: false,
    driver: 'acp',
    command: runner,
    // -y: npx would otherwise ask before installing, and nobody can answer it.
    args: runner === 'npx' ? ['-y', pkg, ...args] : [pkg, ...args],
    env: Object.keys(env).length ? env : undefined,
    modes: {},
    note: `ACP 레지스트리에서 추가 (${e.id}${e.version ? ` ${e.version}` : ''}) · 미검증. 「연결 확인」으로 뜨는지 확인한 뒤 켜 주세요.`,
  };
}
