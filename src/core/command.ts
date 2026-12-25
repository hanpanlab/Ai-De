// Reads a shell command the way someone who is asked to allow it would: what it does in a few words, and what about it
// deserves a look. The app's own reading, next to what the agent says about its command. It goes by the words in the
// text, scripts written into it included, so it errs on the side of asking: a word that only looks like a deletion asks
// once more. No list of words is whole, so a program the app doesn't know (steps.ts) is told of too. It can't see into
// files the command runs, nor through a command that hides its words on purpose.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { oneLiner, programsIn, type Program, type Unknown } from './steps';
import { MAX_INPUT } from './tooldetail';
import type { PermissionFact } from './types';

export interface CommandReading {
  /** What it does, for an agent that doesn't say. */
  summary: string;
  /** A card's first line, after the agent's name: "파일을 지우려고 해요". */
  wants: string;
  /** What else there is to know about it: not again what the first line says. */
  facts: PermissionFact[];
  /** Asked every time, also while the agent may run commands without asking. The first one names the card. */
  careful: Careful[];
  /** What it runs that the app doesn't know: asked once, then not again until the answer ends. */
  unknown: string[];
}
export type Careful = 'wider' | 'delete' | 'data' | 'discard' | 'send' | 'install' | 'network' | 'system' | 'secret' | 'outside' | 'hidden';

const WANTS: Record<Careful, string> = {
  wider: '평소보다 넓은 권한으로 명령을 실행하려고 해요',
  delete: '파일을 지우려고 해요',
  data: '저장된 데이터를 지우려고 해요',
  discard: 'git에서 되돌리기 어려운 일을 하려고 해요',
  send: '밖으로 내보내려고 해요',
  install: '프로그램이나 패키지를 설치하거나 지우려고 해요',
  network: '인터넷에 연결하려고 해요',
  system: 'PC 설정이나 켜져 있는 프로그램을 바꾸려고 해요',
  secret: '비밀번호나 키가 있을 수 있는 곳을 보려고 해요',
  outside: '작업 폴더 밖에 접근하려고 해요',
  hidden: '앱이 다 읽지 못하는 명령을 실행하려고 해요',
};

/** A command's name at a place where one can stand, or in quotes in a script (spawn("rm"), execSync('npm i')). */
const cmd = (names: string) => new RegExp(String.raw`(?:^|[\s;&|({\x60"'=@/\\])(?:${names})(?:\.exe|\.cmd)?(?=$|[\s;&|)}"'\x60,])`, 'im');

/**
 * A git command, told by its name and by what comes after it up to the command's end. Each command is read once: looking
 * for that end again from every word took seconds with a long text, and the whole app stood still meanwhile.
 */
function git(name: string, how: { test(text: string): boolean }): { test(text: string): boolean } {
  const at = new RegExp(String.raw`\s${name}\b`, 'i');
  return {
    test(text) {
      for (const [one] of text.matchAll(/\bgit\b[^\n;&|]*/gi)) {
        const from = one.search(at);
        if (from >= 0 && how.test(one.slice(from))) return true;
      }
      return false;
    },
  };
}

/** `git config` that only shows what is set. */
const READS_CONFIG = /^\s+config(\s+(--(global|system|local|worktree|show-origin|show-scope|name-only|null|includes|bool|int|path|type=\S+)|-z))*\s+(--get(-all|-regexp|-urlmatch)?|--list|-l|get|list)(\s|$)/i;
/** `git config` that sets something this is about. */
const setsConfig = (how: RegExp) => git('config', { test: (t) => how.test(t) && !READS_CONFIG.test(t) });

/** `git checkout a.txt`, `git checkout HEAD~1 src`: files put back over the changes in them, where one name alone is a branch. */
function checksOutFiles(text: string, cwd: string): boolean {
  for (const [, rest] of text.matchAll(/\bgit(?:\.exe)?["']?\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?){0,20}checkout\b([^\n;&|]*)/gi)) {
    if (/\s(-b|-B|--orphan|--detach|-d)\b/.test(rest)) continue;
    const names = rest.split(/\s+/).map((x) => x.replace(/[)"'`]/g, '')).filter((x) => x && !/^-|[<>]/.test(x));
    if (names.length > 1 || (names[0] && (/\.[a-z]\w{0,4}$/i.test(names[0]) || existsSync(path.join(cwd, names[0]))))) return true;
  }
  return false;
}

/** Programs whose work is to put something on the internet, or on other computers. */
const DEPLOYS = new Set(
  'vercel netlify wrangler firebase flyctl fly heroku surge gh-pages railway ngrok localtunnel lt cloudflared aws gcloud gsutil az azcopy kubectl helm terraform tofu pulumi cdk sam serverless sls sst eas fastlane clasp rclone s3cmd ansible ansible-playbook twine vsce ovsx np semantic-release release-it'.split(' '),
);
/** A script or target that says so by its name; "build:release" is only a build. */
const DEPLOY_NAME = /^(?!build|compile)(.*[:._/-])?(deploy|release|publish|ship)([:._-].*)?$/i;

/**
 * Whether a program throws away what others keep in it: databases, volumes, whole machines. None of that is in the
 * project's files, so going back to a checkpoint doesn't bring it back.
 */
function wipes(name: string, args: string[]): boolean {
  const said = args.filter((a) => !a.startsWith('-')).join(' ').toLowerCase();
  const has = (...options: string[]) => args.some((a) => options.includes(a));
  if (/^(docker|podman|docker-compose|podman-compose)$/.test(name))
    return /(^|\s)(volume|container|system|network|pod)s?\s+(rm|remove|prune)\b|(^|\s)rm(\s|$)/.test(said) || (/(^|\s)down(\s|$)/.test(said) && args.some((a) => /^(-[a-z]*v[a-z]*|--volumes(=(?!false$|0$|f$).*)?)$/i.test(a)));
  if (name === 'prisma') return /\bmigrate reset\b/.test(said) || has('--force-reset', '--accept-data-loss');
  if (name === 'dropdb' || name === 'dropuser') return true;
  if (name === 'pg_restore') return has('-c', '--clean');
  if (name === 'knex') return /\bmigrate:rollback\b/.test(said) && has('--all');
  if (name === 'mysqladmin' || name === 'mariadb-admin') return /(^|\s)drop(\s|$)/.test(said);
  if (name === 'wsl') return has('--unregister');
  if (/^(vagrant|minikube|kind|k3d|multipass)$/.test(name)) return /(^|\s)(destroy|delete)(\s|$)/.test(said);
  if (/^(supabase|dotnet|dotnet-ef|drizzle-kit|flyway|liquibase|alembic|neonctl|turso)$/.test(name)) return /\b(db reset|database drop|db destroy)\b|(^|\s)(drop|clean|dropall|downgrade)(\s|$)/.test(name === 'dotnet' ? said.replace(/\bclean\b/g, '') : said);
  return /^(python3?|py)$/.test(name) && /\bmanage\.py (flush|reset_db|sqlflush|migrate \w+ zero)\b/.test(said);
}

/** What about a program, by its name and what it is given, deserves a look. */
function careOf({ name, args }: Program): Careful | undefined {
  const plain = args.filter((a) => !a.startsWith('-'));
  if (wipes(name, args)) return 'data';
  if (DEPLOYS.has(name)) return args.length === 1 && /^(--?version|--?help|-[vh])$/i.test(args[0]) ? undefined : 'send';
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) return plain.slice(0, 4).some((a) => DEPLOY_NAME.test(a)) ? 'send' : undefined;
  if (name === 'make') return plain.some((a) => DEPLOY_NAME.test(a)) ? 'send' : plain.some((a) => /^(un)?install$/.test(a)) ? 'install' : undefined;
  // Whatever else these do changes what is installed.
  if (/^(pip3?|conda|winget|choco|scoop|gem|composer|brew|apt|apt-get)$/.test(name))
    return !plain.length || /^(list|show|freeze|check|search|info|outdated|view|config|help|env|cache|debug|index|validate|depends|export|source|status|bucket|leaves|deps)$/.test(plain[0]) ? undefined : 'install';
  if (name === 'truncate') return 'delete';
  if (name === 'kill-port' || name === 'fkill' || (name === 'spps' && !args.some((a) => a.startsWith('$')))) return 'system';
  // All of the environment, where keys are often kept.
  if (name === 'printenv' || ((name === 'env' || name === 'set') && !args.length) || (/^(export|declare)$/.test(name) && /^-[px]+$/.test(args.join()))) return 'secret';
  if (/^(get-childitem|gci|dir|ls|get-item|gi)$/.test(name) && args.some((a) => /^env:[\\/]?\*?$/i.test(a))) return 'secret';
  if (args.some((a) => (/(^|[\\/])[\w-]{2,}\.(key|keystore|jks|ppk)$/i.test(a) && !/^(event|item|this|props|entry|obj|object|data|node)\.key$/.test(a)))) return 'secret';
  return undefined;
}

const RULES: { is: Careful; text: string; on: { test(text: string): boolean }[] }[] = [
  {
    is: 'delete',
    text: '파일을 지워요',
    on: [
      cmd(String.raw`rm|rmdir|del|erase|rd|ri|unlink|shred|rimraf|remove-item|clear-content|clear-recyclebin|sdelete`),
      /\bfind\b[^\n|;]{0,400}\s-delete\b/i,
      /\brobocopy\b[^\n]{0,400}\s\/(mir|purge|mov)/i,
      /\brsync\b[^\n]{0,400}--delete/i,
      /\b(rmtree|rmSync|rmdirSync|unlinkSync|removedirs)\b|\bos\.(remove|unlink|rmdir)\b|\bfs(\.promises)?\.(rm|rmdir|unlink)\b|\.unlink\(|\b(File|Directory)\]?::Delete\b|\.Delete\(/,
      // cmd takes its options without a space; `: > file` empties one.
      /(^|[\s;&|("'])(del|erase|rd|rmdir)\/[a-z](?=[\/\s]|$)/im,
      /(^|[;&|(\n])[^\S\n]*:[^\S\n]*>[^&]|(^\s*|;[^\S\n]*|&&[^\S\n]*)>(?![>&=(])[^\S\n]*[\w."'$~\/\\]/,
    ],
  },
  {
    is: 'data',
    text: '저장된 데이터를 지워요. 되돌리기로 못 살려요',
    on: [
      // What a database is told, in the command or in what goes into it.
      {
        test: (t) =>
          cmd('psql|mysql|mariadb|sqlite3|sqlcmd|mongo(?:sh)?|redis-cli|valkey-cli|cqlsh|duckdb|clickhouse-client|clickhouse').test(t) &&
          /\b(drop|truncate)\s+(table|database|schema|index|view|collection|user|role|if|\w)|\bdelete\s+from\b|\bflush(all|db)\b|\b(dropDatabase|deleteMany|remove|drop)\(/i.test(t),
      },
      // Tasks of the frameworks, whatever starts them.
      /(^|[\s"'])(db:(drop|reset|purge|wipe|truncate_all|migrate:reset|seed:replant|(schema|structure):load)|migrate:(fresh|reset|refresh)|schema:drop|ecto\.(drop|reset))(?=$|[\s:;&|)"'])/im,
    ],
  },
  {
    is: 'discard',
    text: 'git에서 수정한 내용을 버리거나 기록을 바꿔요',
    on: [
      /\bgit\b[^\n;&|]{0,400}\s(clean|restore|rebase|filter-branch|filter-repo|update-ref|gc|prune)\b/i,
      /\bgit\b[^\n;&|]{0,400}\sreset\b/i,
      git('checkout', /\s--(\s|$)|\s\.(\s|$)|\s-f\b|--force/i),
      git('checkout', /\s-B\b|--(ours|theirs)\b/),
      git('switch', /--discard-changes|--force|\s-[fC]\b/),
      git('branch', /\s(-[DdMC]|--delete|-f|--force)\b/),
      git('tag', /\s(-[df]|--delete|--force)\b/),
      // What was changed goes out of the files; `pop` brings it back.
      /\bgit\s+(-\S+\s+([^-\s]\S*\s+)?){0,20}stash\b(?!\s+(list|show|pop|apply)\b)/i,
      git('commit', /--amend/),
      git('read-tree', /--reset\b|\s-u\b/),
      git('checkout-index', /\s-\w*f|--force\b/),
      /\bgit\b[^\n;&|]{0,400}\s(stash\s+(drop|clear)|worktree\s+remove|reflog\s+(expire|delete)|submodule\s+deinit)/,
    ],
  },
  {
    is: 'send',
    text: '인터넷이나 다른 컴퓨터로 내보내요',
    on: [
      /\bgit\b[^\n;&|]{0,400}\s(push|send-email)\b/i,
      /\bgh\b\s+(pr|issue|release|repo|gist|api|workflow|secret|run|auth|variable|label)\b(?!\s+(view|list|status|diff|checks|watch)\b)/i,
      /\bgh\s+(-\S+\s+([^-\s]\S*\s+)?){1,5}(pr|issue|release|repo|gist|api|workflow|secret|run|auth|variable|label)\b(?!\s+(view|list|status|diff|checks|watch)\b)/i,
      /\b(npm|pnpm|yarn|bun)\s+(-\S+\s+([^-\s]\S*\s+)?){1,10}(publish|login|deploy)\b/i,
      /\b(npm|pnpm|yarn|bun|cargo|twine|poetry|dotnet\s+nuget|docker|podman|gem|vsce)\s+(publish|push|upload|login|deploy)\b/i,
      /\b(vercel|netlify|wrangler|firebase|flyctl|heroku|aws|gcloud|az|kubectl|terraform)\s+[a-z]/i,
      cmd(String.raw`scp|sftp|ssh|ftp|rsync|nc|ncat|telnet`),
      /\b(send-mailmessage)\b/i,
    ],
  },
  {
    is: 'install',
    text: '프로그램이나 패키지를 설치하거나 지워요',
    on: [
      /\b(npm|pnpm|yarn|bun)(\.cmd)?\s+(-\S+\s+){0,200}(i|install|add|ci|link|update|upgrade|up|dlx|create|init)\b/i,
      /(^|[\n;&|][^\S\n]*)(yarn|pnpm)\s*($|[\n;&|])/i,
      /\b(npx|bunx|uvx|pipx)(\.cmd)?\s+(-y|--yes|run|install|\S+@)/i,
      /\b(pip|pip3|uv|conda|mamba|poetry|gem|cargo|go|composer|brew|apt|apt-get|dnf|yum|winget|choco|scoop|msiexec|dotnet\s+(tool|add|workload))\b(\s+-\S+){0,200}\s+(pip\s+)?(install|add|get|sync|update|upgrade|require|package|\/i)\b/i,
      /\bplaywright\s+install\b|\buv\s+run\b[^\n;&|]{0,200}\s--with\b|\baudit\s+fix\b|--install-extension\b|\bsetup\.py\s+(install|develop)\b/i,
      /\b(install-module|install-package|install-script|add-appxpackage|msiexec|start-bitstransfer)\b/i,
    ],
  },
  {
    is: 'system',
    text: 'PC의 설정이나 켜져 있는 프로그램을 바꿔요',
    on: [
      cmd(String.raw`regedit|setx|schtasks|netsh|icacls|takeown|attrib|bcdedit|diskpart|cipher|wmic|shutdown|logoff|taskkill|pkill|killall|sudo|runas|chown|crontab|systemctl|mklink`),
      // What the command started itself ($!, $PID, %1, $p.Id) is its own to stop.
      /(^|[\s;&|({\x60"'])kill\s+(?!(-\S+\s+)*["']?[$%][\w!{])|\bstop-process\b(?!\s+(-id\s+)?\$)/im,
      /\|\s*(kill|spps)\b|\$_\.kill\(|\bget-process\b[^\n]{0,200}\.kill\(/i,
      /\breg(\.exe)?\s+(add|delete|import|copy|restore|load|unload)\b|\bnet(\.exe)?\s+(user|localgroup|start|stop|share|use|accounts)\b|\bsc(\.exe)?\s+(create|delete|config|start|stop|failure)\b|\bformat(\.com)?\s+[a-z]:/i,
      /\b(stop-service|start-service|set-service|new-service|restart-computer|stop-computer|set-executionpolicy|register-scheduledtask|new-itemproperty|set-itemproperty|remove-itemproperty|set-acl|set-mppreference)\b|(?<![-\w])(enable|disable)-[a-z]\w+/i,
      /-verb\s+["']?runas/i,
      /\bHK(LM|CU|CR|U|EY_\w+)[:\\]/i,
      /\[(system\.)?environment\]::setenvironmentvariable/i,
      setsConfig(/\s--(global|system)\b/i),
      // Settings by which git runs something else from then on.
      setsConfig(/\s(alias|filter|include\w*)\.\S|\score\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy)\b|\scredential\./i),
      /\bnpm\s+config\s+(set|delete)\b/i,
    ],
  },
  {
    is: 'secret',
    text: '비밀번호나 키가 있을 수 있는 곳을 봐요',
    on: [/(^|[\s"'\x60=/\\:])\.env(\.(?!example|sample|template)[\w.-]+)?(?=$|[\s"'\x60;|&)<>])/im, /[\\/]\.(ssh|aws|azure|gnupg|kube|docker|codex|claude|gemini|config[\\/]gh)\b/i, /\bid_(rsa|ed25519|ecdsa)\b|\.(pem|pfx|p12|kdbx)\b/i, /\b(credentials?|secrets?)\.(json|ya?ml|toml|txt|ini)\b|\.git-credentials|\.npmrc|\.netrc/i, /\b(cmdkey|get-credential|vaultcmd|gh\s+auth\s+token)\b/i, /\bprocess\.env\s*[),;]|\bos\.environ\b\s*([),;]|$)|::getenvironmentvariables\b/im],
  },
  {
    is: 'hidden',
    text: '무엇을 실행하는지 앱이 다 읽지 못해요',
    on: [
      /\b(powershell|pwsh)\b[^\n]{0,400}\s-(e|ec|enc|encodedcommand)\s/i,
      /\b(invoke-expression|iex)\b/i,
      /(^|[\s;&|(])eval\s/m,
      /\bfrombase64string\b|\bbase64\s+(-d|-D|--decode)\b|\bb64decode\b|\batob\(/i,
      /\|\s*(sudo\s+)?(ba|z|da)?sh\b(?!\s+-c)|\|\s*(powershell|pwsh|cmd|python3?|node)\b\s*(-\s*)?($|[\n;&|])/i,
      /\bdownloadstring\b|\[scriptblock\]::create\b|(^|[\s;&|(])(source|\.)\s+<\(/i,
    ],
  },
];

/** Programs worth naming on a card. */
const PROGRAMS: [RegExp, string][] = [
  [/\bmsedge\b/i, 'Edge 브라우저'],
  [/\bchrome(\.exe)?["'\s]|[\\/]chrome\b/i, 'Chrome 브라우저'],
  [/\bfirefox\b/i, 'Firefox 브라우저'],
  [/\bplaywright\b/i, 'Playwright'],
  [cmd('node'), 'Node'],
  [cmd('python3?|py'), 'Python'],
  [cmd('docker|podman'), 'Docker'],
];

const NET = /\b(start|start-process|saps|explorer|msedge|chrome|firefox)(\.exe)?\b[^\n;&|]{0,200}\shttps?:|\bgh\s+(--?(R|repo|hostname)\b|[a-z])|\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|httpie|aria2c)(\.exe)?\b|\bnet\.(webclient|sockets|http)\b|\b(fetch|get|request|urlopen)\(\s*["'`]https?:|\bgit\b[^\n;&|]{0,400}\s(clone|fetch|pull|ls-remote|submodule\s+update)\b/i;
/** Code written into the command itself: there an address may be anywhere, not only in the call. */
const INLINE = /\b(node|python3?|py|deno|bun|ruby|perl|php|tsx)\b[^\n]{0,200}\s(-[a-z]*[ecpr]|--eval|--print|-|<<\S*)(\s|$)/im;
const NET_CODE = /\bfetch\(\s*(?!\s|["'`]\/(?!\/))|\b(axios|urlopen|got|undici|superagent)\(|\baxios\.|\brequests\.\w+\(|\bhttps?["']?\)?\.(request|get)\(|\burllib\b|\bhttpx\.|\bhttp\.client\b|\bsocket\.(socket|create_connection)|\b(net|tls)\.(connect|createConnection)\(|\bnew\s+WebSocket\(|\bsmtplib\b|\bNet::HTTP\b/;
const LOCAL_CODE = /\bhost(name)?["']?\s*:\s*["'`](localhost|127\.0\.0\.1)["'`]/;
const URLS = /\bhttps?:\/\/([^\s"'`)<>/]+)/gi;
const LOCAL_HOST = /^(localhost|127(\.\d+){3}|\[::1\]|0\.0\.0\.0)(:|$)/i;

/** Only this computer: every address in it is local, and there is one. */
function onlyLocal(text: string): boolean {
  const hosts = [...text.matchAll(URLS)].map((m) => m[1]);
  return hosts.length > 0 && hosts.every((h) => LOCAL_HOST.test(h.replace(/^[^@]*@/, '')));
}

/** `C:/x`, `/c/x` (Git Bash) and the like as one Windows path; undefined for what isn't one. */
function absolute(p: string): string | undefined {
  const bash = /^\/(?:mnt\/|cygdrive\/)?([a-zA-Z])(\/.*)?$/.exec(p);
  const s = bash ? `${bash[1]}:${bash[2] ?? '/'}` : p;
  return /^[a-zA-Z]:[\\/]/.test(s) ? path.win32.normalize(s.replace(/\//g, '\\')) : undefined;
}

const inside = (dir: string, file: string): boolean => {
  const r = path.win32.relative(dir.toLowerCase(), file.toLowerCase());
  return !r || (r !== '..' && !r.startsWith('..\\') && !path.win32.isAbsolute(r));
};

/** Where programs live: naming one there is how it is started. Writing there needs an administrator. */
const PROGRAM_DIRS = /^[a-z]:\\(program files( \(x86\))?|windows|progra~\d)(\\|$)/i;
const TEMP_WORDS = /\bmktemp\b|(^|[\s"'=(])\/tmp\b|\$\{?(env:)?(TEMP|TMP|TMPDIR)\b|%(TEMP|TMP)%|\bGetTempPath\b|\bos\.tmpdir\b|\btempfile\./i;
const HOME_WORDS = /(^|[\s"'=(:<>{,])~(?=[\\/]|\s*($|[;&|\n]))|\$\{?(env:)?(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|OneDrive|ProgramData|PUBLIC)\b|%(HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|OneDrive|ProgramData|PUBLIC)%|\bhomedir\(|\bexpanduser\b|\bPath\.home\(|::getfolderpath\(|\b(process\.env\.|environ\W{1,3}|getenv\W{1,3})(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|OneDrive)\b/im;

/** A full path, also as Git Bash writes it (/c/Users; one letter and three more, or a script's /d/g would be one) and in a file: address. */
const FULL = String.raw`(?:file:\/{2,3})?((?:[a-zA-Z]:[\\/]|\/(?:mnt\/|cygdrive\/)?[c-zC-Z]\/(?=[\p{L}\p{N}_.]{3}))`;
const QUOTED_PATH = new RegExp(String.raw`(["'])${FULL}[^"'\n]*)\1`, 'gu');
const PLAIN_PATH = new RegExp(String.raw`(?:^|[\s=(,:"'<>{])${FULL}[^\s"'\x60;|&<>)]*)`, 'gmu');

/** What a command reaches outside its folder: the temporary folder, which is nobody's work, or anything else. */
function reaches(text: string, cwd: string, temp: string[], programs: Program[]): { temp: boolean; other?: string } {
  let inTemp = TEMP_WORDS.test(text);
  let other: string | undefined;
  // $env:LOCALAPPDATA\Temp is the temporary folder too.
  const bare = text.replace(/(\$\{?(env:)?LOCALAPPDATA\}?|%LOCALAPPDATA%)[\\/]+Temp\b/gi, () => ((inTemp = true), ' '));
  const at = HOME_WORDS.exec(bare);
  if (at) other = /^[^\s"'`;|&<>)]*/.exec(bare.slice(at.index).replace(/^[\s"'=(:<>{,]/, ''))![0];
  // In quotes a path may have spaces in it; without them it ends at the first one.
  const quoted = [...bare.matchAll(QUOTED_PATH)].map((m) => m[2]);
  const plain = [...bare.replace(QUOTED_PATH, ' ').matchAll(PLAIN_PATH)].map((m) => m[1]);
  for (const p of [...quoted, ...plain].map((x) => x.replace(/\\\\/g, '\\'))) {
    const file = absolute(p);
    if (!file || inside(cwd, file) || PROGRAM_DIRS.test(file)) continue;
    if (temp.some((t) => inside(t, file))) inTemp = true;
    else other ??= p;
  }
  const share = /(?:^|[\s"'=(<>])(\\\\[\w.-]+\\[\w$][^\s"'`;|&<>)]*)/.exec(bare);
  if (share) other ??= share[1];
  // "../x" from the folder it starts in; one more level up inside it is not told apart.
  // The imports of a script written here say nothing about where the command goes.
  const steps = bare.replace(/\b(from|import|require)\b\s*\(?\s*(["'])\.[^"'\n]*\2/g, ' ');
  const up = /(?:^|[\s"'=(])(\.\.(?:[\\/][^\s"'`;|&<>)]*)?)(?=$|[\s"'`;|&<>)])|[<>{,](\.\.[\\/][^\s"'`;|&<>)]*)/m.exec(steps);
  if (up) other ??= up[1] ?? up[2];
  // "src/../../x" goes out as well, "src/../x" doesn't.
  for (const [, p] of steps.matchAll(/(?:^|[\s"'=(<>{,])((?:[\w.@-]+[\\/])+\.\.(?:[\\/][^\s"'`;|&<>)]*)?)/gm))
    if (path.posix.normalize(p.replace(/\\/g, '/')).startsWith('..')) other ??= p;
  const unix = /(?:^|[\s"'=(<>{,])(\/(?:etc|root|proc)\/[^\s"'`;|&<>)]*)/m.exec(steps);
  if (unix) other ??= unix[1];
  // `cd` alone goes home, `cd -` to wherever it was before.
  let moved = false;
  for (const { name, args } of programs) {
    if (/^(ls|dir|cd|find|du|tree|rg|grep)$/.test(name) && args.includes('/')) other ??= '/';
    if (/^(cd|chdir|sl|pushd|set-location)$/.test(name)) {
      if (name === 'cd' && !args.length) other ??= '~';
      else if (args[0] === '-' && !moved) other ??= `${name} -`;
      moved = true;
    }
  }
  return { temp: inTemp, other };
}

/** The shell around a command (`powershell.exe -Command "…"`, `bash -lc '…'`), which says nothing about what it does. */
export function withoutShell(command: string): string {
  const m = /^\s*(?:"(?:[^"]*[\\/])?|(?:[^\s"]*[\\/])?)(?:powershell|pwsh|bash|sh|zsh|cmd)(?:\.exe)?"?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|l|i)\s+)*(?:-Command|-c|-lc|\/d\s+\/s\s+\/c|\/c)\s+([\s\S]+)$/i.exec(command);
  if (!m) return command.trim();
  const inner = m[1].trim();
  const q = inner[0];
  return (q === '"' || q === "'") && inner.length > 1 && inner.endsWith(q) ? inner.slice(1, -1).trim() : inner;
}

// git's options before its command, each with a value or none. A value never starts with a dash: were a word able to be either,
// every option in a row would double the ways to read them, and forty would stop the app for good.
const DOES: [RegExp, string][] = [
  [/^(rm|rmdir|del|erase|rd|ri|remove-item)\b/i, '파일을 지워요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*push\b/i, '커밋을 원격 저장소에 올려요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*(clone|pull|fetch)\b/i, '원격 저장소에서 받아 와요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(i|install|add|ci)\b|^(python3?\s+-m\s+)?(pip3?|uv)\s+(pip\s+)?(install|add|sync)\b|^(winget|choco|scoop)\s+install\b/i, '패키지나 프로그램을 설치해요'],
  [/^(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i, '웹 주소에 요청을 보내요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?test\b|^(npx\s+)?(vitest|jest|mocha|playwright\s+test)\b|^(python3?\s+-m\s+)?pytest\b|^(dotnet|cargo|go|mvn|gradle)\s+test\b/i, '시험을 돌려요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?build\b|^(npx\s+)?(tsc|vite\s+build|webpack|esbuild)\b|^(dotnet|cargo|go)\s+build\b|^make\b|^msbuild\b/i, '빌드하거나 코드를 검사해요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?(dev|start|serve|preview)\b|^(npx\s+)?(vite|next\s+dev|http-server|serve)\b|^python3?\s+-m\s+http\.server\b/i, '개발 서버를 켜요'],
  [/^(npx\s+)?(eslint|prettier|biome|ruff|black)\b|^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?(lint|format)\b/i, '코드 모양을 검사해요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*(status|diff|log|show|blame|branch|rev-parse|remote|describe)\b/i, 'git 기록과 바뀐 내용을 봐요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*ls-files\b|^(ls|dir|tree|find|fd|get-childitem|gci|pwd|get-location|test-path)\b/i, '파일 목록을 봐요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*commit\b/i, '바뀐 내용을 git에 커밋해요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*(add|stage)\b/i, '커밋할 파일을 골라요'],
  [/^git\s+init\b/i, 'git 저장소를 만들어요'],
  [/^(cat|type|head|tail|less|more|bat|get-content|gc|sed\s+-n)\b(?![^\n|;&]*[^2&]>)/i, '파일을 읽어요'],
  [/^(rg|grep|egrep|findstr|select-string|sls)\b/i, '파일에서 글자를 찾아요'],
  [/^(mkdir|md|new-item)\b/i, '폴더나 파일을 만들어요'],
  [/^(cp|copy|copy-item|xcopy|robocopy)\b/i, '파일을 복사해요'],
  [/^(mv|move|ren|rename|move-item|rename-item)\b/i, '파일을 옮기거나 이름을 바꿔요'],
  [/^(which|where|get-command|command\s+-v)\b|^\S+\s+(--version|-v|-V)\s*$/i, '깔려 있는 프로그램을 확인해요'],
  [/^(node|python3?|py|deno|ruby|php)\b/i, '스크립트를 실행해요'],
  [/^(cat|tee|out-file|set-content|echo|printf)\b/i, '파일을 만들거나 글자를 출력해요'],
];

/** What the command does, by its first steps that do something: `cd x && …` and settings on the way don't. */
function summaryOf(command: string): string {
  const steps = withoutShell(command.slice(0, 8000))
    // The text of a file written here is not a step.
    .replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, '$3')
    .replace(/@(["'])\n[\s\S]*?\n\1@/g, '')
    .split(/\n|&&|\|\||;/)
    .map((s) => s.trim().replace(/^\(+/, ''))
    .filter((s) => s && !/^(cd|pushd|popd|set-location|sl|export|set|source|\.|#|\/\/|echo\s+["'-]*=)\b/i.test(s) && !/^#/.test(s) && !/^(\$?\w+(:\w+)?\s*=)/.test(s));
  const does = [...new Set(steps.slice(0, 30).map((s) => DOES.find(([on]) => on.test(s))?.[1]).filter((x) => x !== undefined))];
  if (does.length) return does.slice(0, 3).join(' → ') + (does.length > 3 ? ' …' : '');
  const name = /^["']?(?:[^"'\s]*[\\/])?([\w.-]+?)(?:\.exe|\.cmd|\.ps1|\.sh|\.bat)?["']?(?=\s|$)/i.exec(steps[0] ?? '')?.[1];
  return name && name.length <= 40 ? `${name} 명령을 실행해요` : '명령을 실행해요';
}

// Not less and bat: both start other programs and write files in more ways than are worth telling apart.
const READERS = new Set(
  `cat type head tail more ls dir tree find fd pwd cd chdir sl rg grep egrep fgrep findstr wc sort uniq cut tr nl echo printf true false test which where
  whereis stat du df basename dirname realpath readlink cygpath diff cmp comm paste join column tac rev seq fold strings od hexdump md5sum sha1sum
  sha256sum cksum jq uname whoami sleep xargs awk gawk date hostname file
  get-content gc get-childitem gci get-location set-location get-item gi get-itemproperty gp get-filehash get-member gm get-date get-unique get-command gcm
  test-path resolve-path split-path join-path compare-object select-string sls select-object select where-object measure-object measure sort-object
  group-object group foreach-object foreach convertfrom-json convertto-json convertfrom-csv convertto-csv import-csv format-table ft format-list fl
  format-wide fw out-string out-host oh out-null write-output write-host start-sleep`.split(/\s+/),
);
const GIT_READS = /^(status|diff|log|show|blame|annotate|ls-files|ls-tree|rev-parse|rev-list|describe|grep|cat-file|merge-base|shortlog|name-rev|for-each-ref|show-ref|count-objects|check-ignore|check-attr|diff-tree|diff-index|diff-files|range-diff|cherry|whatchanged|version)$/;
/** Settings for one command that only change how it prints; others may name a program. */
const GIT_SETS = /^(core\.quotepath|color\.[\w.]+)=|^core\.pager=(cat)?$/i;
/** Readers that some option, or a word too many, makes write a file or start a program. */
const CHOOSY = /^(git|sed|sort|uniq|tree|find|fd|rg|awk|gawk|date|hostname|file|foreach-object|foreach)$/;
/** What a value is asked for in PowerShell and .NET without changing anything. Any other method (WriteAllText, MoveTo) may. */
const ASKS = new Set(
  `tostring split trim trimstart trimend substring startswith endswith contains containskey tolower toupper tolowerinvariant toupperinvariant indexof
  lastindexof padleft padright replace match matches ismatch format join round floor ceiling max min equals gettype toarray tochararray escape unescape
  readalltext readalllines readlines readallbytes exists getfiles getdirectories enumeratefiles enumeratedirectories getfilename
  getfilenamewithoutextension getextension getdirectoryname getfullpath getrelativepath combine getstring getbytes isnullorempty isnullorwhitespace
  touniversaltime tolocaltime toshortdatestring adddays addhours addminutes getenumerator getvalue where`.split(/\s+/),
);
/** `| % FullName` tells a property of each; `| % Delete` would call one. */
const TELLS = /^(full)?name$|^(basename|extension|length|line|linenumber|path|filename|matches|value|count|directory|directoryname|lastwritetime|trim|tostring)$/i;
const LONG = ['output', 'compress-program', 'hostname-bin', 'pager', 'ext-diff', 'textconv', 'open-files-in-pager', 'pre', 'exec', 'exec-batch'];

/** Whether an option is one of LONG, or short for one: GNU's programs and git take `--outp` for `--output`. */
function longAct(arg: string): boolean {
  const name = /^--([\w-]+)/.exec(arg)?.[1].toLowerCase();
  return !!name && name !== 'text' && LONG.some((x) => x.startsWith(name));
}

/** Whether a sed script only picks lines and prints them, `s` without its `w` and `e` included. What is not known is no. */
function sedPrints(script: string): boolean {
  const word = /\s+|[;,!{}$]|\d+|[+~]\d+|\/(?:\\.|[^/\\\n])*\/I?|s([^\w\s\\])(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gpi\d]*|[pqQld=]/iy;
  while (word.lastIndex < script.length) if (!word.test(script)) return false;
  return true;
}

/** Whether an awk script only prints what it picks: no file, no other program. What is not known is no. */
function awkPrints(script: string): boolean {
  // A slash behind a value divides.
  const rest = script.replace(/"(?:\\.|[^"\\])*"|(?<![\w)\]"]\s{0,3})\/(?:\\.|[^/\\\n])+\//g, '""').replace(/\|\|/g, ' ');
  if (/[|@]|\b(system|getline|close|fflush)\b/.test(rest)) return false;
  // Behind `print` a ">" names a file, elsewhere it compares.
  return rest.split(/[;}\n]/).every((x) => {
    const at = x.search(/\bprintf?\b/);
    return at < 0 || !x.includes('>', at);
  });
}

/** The commands of git that tell something or change it, by what comes after their name. */
function gitTells(name: string, args: string[]): boolean {
  // The word behind one of these is its value, whatever it looks like.
  if (name === 'branch' || name === 'tag') args = args.filter((a, i) => !/^--(sort|format)$/.test(a) && !/^--(sort|format)$/.test(args[i - 1] ?? ''));
  const plain = args.filter((a) => !a.startsWith('-'));
  const only = (known: RegExp) => args.every((a) => !a.startsWith('-') || known.test(a));
  // A name alone makes a branch or a tag; with one of these it is what is looked for.
  const picks = args.some((a) => /^--(list|contains|no-contains|merged|no-merged|points-at)\b/.test(a) || a === '-l' || (name === 'tag' && /^-n\d*$/.test(a)));
  switch (name) {
    case 'branch':
      return only(/^(-[arvl]+|--(all|remotes|verbose|list|show-current|(no-)?contains|(no-)?merged|points-at|sort|format|no-color|column|ignore-case)(=.*)?)$/) && (picks || !plain.length);
    case 'tag':
      return only(/^(-l|-n\d*|--(list|(no-)?contains|(no-)?merged|points-at|sort|format|column|ignore-case)(=.*)?)$/) && (picks || !plain.length);
    case 'remote':
      return only(/^(-v|-n|--verbose|--all|--push)$/) && (!plain.length || /^(get-url|show)$/.test(plain[0]));
    case 'stash':
      return /^(list|show)$/.test(args[0] ?? '');
    case 'worktree':
      return args[0] === 'list';
    case 'reflog':
      return !/^(expire|delete|drop|write)$/.test(plain[0] ?? '');
    case 'symbolic-ref':
      return only(/^(-q|--quiet|--short|--no-recurse)$/) && plain.length === 1;
    case 'config': {
      const set = args.filter((a, i) => !/^(--(local|global|system|worktree|show-origin|show-scope|null|name-only|includes|file|type)(=.*)?|-[zf])$/.test(a) && !/^(-f|--file|--type)$/.test(args[i - 1] ?? ''));
      // `git config user.name` tells it, one word more sets it.
      if (set.length === 1 && /^[\w-]+\..+/.test(set[0])) return true;
      return /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(set[0] ?? '') && !args.some((a) => /^(-e|--(edit|add|unset|unset-all|replace-all|rename-section|remove-section))$/.test(a));
    }
  }
  return false;
}

/** Whether a reader does no more than read, going by its words. `fed`: words it isn't told here are put behind them (xargs, find). */
function justReads({ name, args, own }: Program, command: string, fed: boolean): boolean {
  if (own || (fed && /^(uniq|date|hostname|find|xargs|foreach|foreach-object)$/.test(name))) return false;
  if (args.length === 1 && (args[0] === '--version' || (/^-v$/i.test(args[0]) && /^(node|npm|pnpm|yarn|bun|tsc|python3?|ruby|cargo|rustc)$/.test(name)))) return true;
  if (/^(npm|pnpm|yarn)$/.test(name)) return /^((ls|list|view|info|outdated|root|prefix|why|explain)( |$)|(pkg|config) (get|list)\b)/.test(args.join(' '));
  if (!CHOOSY.test(name)) return READERS.has(name);
  // What a variable holds may be an option. In single quotes, and at the end of a pattern ("end$"), it is none.
  const held = args.filter((a) => /\$[^\s)|/]/.test(a));
  if (held.length > 40 || held.some((a) => command.replaceAll(`'${a}'`, '').includes(a))) return false;
  if (args.some(longAct)) return false;
  const end = args.indexOf('--');
  const options = args.slice(0, end < 0 ? undefined : end).filter((a) => /^-./.test(a));
  switch (name) {
    case 'git': {
      let i = 0;
      for (; i < args.length && args[i].startsWith('-'); i++) {
        if (args[i] === '-C') i++;
        else if (args[i] === '-c') {
          if (!GIT_SETS.test(args[++i] ?? '')) return false;
        } else if (!/^--(no-pager|no-optional-locks|literal-pathspecs|git-dir=.*|work-tree=.*)$/.test(args[i])) return false;
      }
      // `git grep -O` opens what it finds with a program.
      if (!fed && gitTells(args[i] ?? '', args.slice(i + 1))) return true;
      return GIT_READS.test(args[i] ?? '') && !(args[i] === 'grep' && options.some((a) => /^-[^-]*O/.test(a)));
    }
    case 'sed': {
      const scripts: string[] = [];
      let given = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (/^-[nErsuz]*e?$/.test(a) && a !== '-') {
          if (a.endsWith('e')) scripts.push(args[++i] ?? 'e');
        } else if (/^--(quiet|silent|regexp-extended)$/.test(a)) continue;
        else if (a.startsWith('-') && a !== '-') return false;
        else if (!scripts.length && !given) scripts.push(a);
        else given = true;
      }
      return scripts.length > 0 && scripts.every(sedPrints);
    }
    case 'sort':
      return !options.some((a) => /^-[^-]*o/.test(a)) && !args.some((a) => /^\/o/i.test(a));
    case 'uniq':
      // Its second file is the one it writes.
      return args.filter((a, i) => (end >= 0 && i > end) || a === '-' || !a.startsWith('-')).length < 2;
    case 'tree':
      return !options.some((a) => /^-[^-]*[oR]/.test(a));
    case 'fd':
      return !options.some((a) => /^-[^-]*x/i.test(a));
    case 'find':
      return !args.some((a) => /^-(ok|delete|fprint|fls)/i.test(a)) && args.filter((a) => /^-exec/i.test(a)).length < 2;
    case 'awk':
    case 'gawk': {
      let i = 0;
      while (/^-[Fv]/.test(args[i] ?? '')) i += args[i].length > 2 ? 1 : 2;
      return i < args.length && !args[i].startsWith('-') && awkPrints(args[i]);
    }
    case 'date':
      // A date to set, or a way to print one.
      return args.every((a, i) => /^\+|^-(u|R|I\w*)$|^--(utc|iso-8601(=\w+)?|rfc-\S+|date=.*)$/.test(a) || /^(-d|-r|--date|\/t)$/i.test(a) || /^(-d|-r|--date)$/.test(args[i - 1] ?? ''));
    case 'hostname':
      return !args.length;
    case 'file':
      return !options.some((a) => /^-[^-]*C|^--comp/.test(a));
    case 'foreach-object':
    case 'foreach':
      return !args.some((a, i) => /^-a/i.test(a) || (/^-m/i.test(a) && !TELLS.test(args[i + 1] ?? ''))) && (!/^[a-z]/i.test(args[0] ?? '') || TELLS.test(args[0]));
  }
  return true;
}

/** The methods a script calls, and whether it sets something of a value (`$_.IsReadOnly = $false`): by its words outside quotes. */
function methodsIn(command: string): { names: string[]; sets: boolean } {
  const text = command.replace(QUOTED, "''");
  const names = [...text.matchAll(/(?:\.|::)\s*([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1].toLowerCase());
  // `% Name` calls it when it is a method.
  for (const [, said] of text.matchAll(/\|\s*(?:%|foreach(?:-object)?)\s+([^|;{}\n]*)/gi)) {
    const w = said.trim().split(/\s+/);
    let i = 0;
    while (/^-[a-z]/i.test(w[i] ?? '')) i += /^-(ea|errora\w*)$/i.test(w[i]) ? 2 : 1;
    if (w[i] && /^[a-z']/i.test(w[i]) && !TELLS.test(w[i])) names.push(`% ${w[i]}`);
  }
  // The text's own Replace gives a new text; a file's (a class's, not the one of [regex]) puts one in the other's place.
  return { names, sets: /(?:\$\w+(?:\.\w+)*|[)\]])\.\w+\s*[-+*/]?=(?!=)/.test(text) || /(?<!\bregex\])::\s*replace\s*\(/i.test(text) };
}

/** A text in quotes that a shell takes as it stands. */
const QUOTED = /"(?:[^"$`]|\$(?![\w({]))*"|'[^']*'/g;
const SEARCHES = /(?:^|[\\/])(?:rg|e?grep|fgrep|findstr|select-string|sls)(?:\.exe)?$/i;

/**
 * The command without what a search looks for (`rg 'rm -rf|git push' src`): those words do nothing. One whose quotes are
 * not plain to read stays as it is.
 */
function withoutPatterns(command: string): string {
  if (/[`\\]["']|<<|@["']/.test(command)) return command;
  let out = '';
  let program: string | undefined;
  let search = false;
  for (const [t] of command.matchAll(/"[^"]*"|'[^']*'|[\n;|&(){}]|[^\S\n]+|[^\s"';|&(){}]+|["']/g)) {
    if (/^[\n;|&(){}]$/.test(t)) (program = undefined), (search = false);
    else if (/\S/.test(t)) {
      if (search && t.length > 1 && t.replace(QUOTED, '') === '') {
        out += "''";
        continue;
      }
      if (program === undefined) search = SEARCHES.test((program = t));
      else if (program === 'git' && t === 'grep') search = true;
    }
    out += t;
  }
  return out;
}

/** A project's tests as its own command runs them; not where it is told to write what it finds (snapshots, reports). */
const runsTests = ({ name, args }: Program): boolean => {
  const words = args.join(' ');
  if (/(^| )(-u|-o|--(update|output|report|junit|snapshot-update|test-update)\S*)( |$)/i.test(words)) return false;
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) return /^(run )?test(:[\w-]+)*( |$)/.test(words);
  if (name === 'node') return /^--test( |$)/.test(words);
  if (/^python3?$/.test(name)) return /^-m (pytest|unittest)( |$)/.test(words);
  return /^(cargo|go|dotnet)$/.test(name) ? /^test( |$)/.test(words) : /^(pytest|vitest|jest|mocha)$/.test(name);
};

/**
 * Whether all a command does is look: every program in it only reads, and nothing is written to a file. Not sure is no.
 * `tests`: running the project's tests is looking too.
 */
export function onlyReads(whole: string, cwd: string, has?: (name: string) => boolean, tests = false): boolean {
  if (whole.length > MAX_READ) return false;
  // A shell further in is not a reader: what it is told to do is in quotes, which are left out below.
  const command = withoutShell(whole);
  // cmd reads quotes, "#" and "$null" its own way.
  const cmd = /\bcmd(\.exe)?"?\s+\//i.test(whole);
  if (cmd && /#|\$null/i.test(command)) return false;
  const text = cmd ? whole : withoutPatterns(command);
  const { careful, unknown } = readCommand(text, cwd, [], '', has);
  if (careful.length || unknown.length || /-ok\b|-delete|-fprint|-fls|--output|--pre\b|\btee\b/i.test(text)) return false;
  if (/>/.test(command.replace(/\d?>\s*(&\d|\/dev\/null|\$null|nul\b)/gi, '').replace(QUOTED, ''))) return false;
  const { names, sets } = methodsIn(command);
  if (sets || !names.every((n) => ASKS.has(n))) return false;
  const { programs } = programsIn(oneLiner(command), cwd, has);
  // Programs that are given more words by another one. That one has to be known, so that its words can be read.
  const feeds = programs.map(({ name, args }) => name === 'xargs' || (name === 'find' && args.some((a) => /^-exec/i.test(a))));
  if (feeds.some((f, i) => f && !programs[i].args.some((a) => a.toLowerCase() === programs[i + 1]?.name) && !/^-?$/.test(programs[i].args.join('')))) return false;
  // A value alone: `$PSVersionTable.PSVersion`.
  if (!programs.length && !names.length) return /^\$[\w:]+(\.\w+)*$/.test(command);
  return programs.every((p, i) => justReads(p, command, !!feeds[i - 1]) || (tests && !p.own && runsTests(p)));
}

/** Longer than anyone reads, or this can in a moment. */
const MAX_READ = 50_000;

/** `beside`: what the agent tells next to its command, such as the folder it runs in and an address it wants to reach. */
const COMMAND_FIELDS = ['command', 'cmd', 'CommandLine', 'commandLine'];
const ABOUT_FIELDS = ['description', 'explanation', 'justification'];

/** The command in a tool's input, what the agent says it is for, and the other fields. */
export function commandIn(input: any): { command: string; about?: string; rest: Record<string, unknown> } | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const key = COMMAND_FIELDS.find((k) => (typeof input[k] === 'string' && input[k].trim()) || (Array.isArray(input[k]) && input[k].length && input[k].every((x: unknown) => typeof x === 'string')));
  if (!key) return undefined;
  const command = typeof input[key] === 'string' ? input[key] : input[key].join(' ');
  const said = ABOUT_FIELDS.find((k) => typeof input[k] === 'string' && input[k].trim());
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== key && k !== said));
  return { command, about: said && oneLine(input[said]), rest };
}

/** An agent's own words on one line of a card: no line breaks, no characters that turn the text around or hide it. */
export const oneLine = (s: string, max = 200): string => {
  const t = s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

/** Said on a card of what the app doesn't know. */
const UNKNOWN: Record<Unknown['kind'], string> = {
  program: '앱이 모르는 프로그램이에요',
  script: '앱이 모르는 스크립트예요',
  package: '프로젝트에 없는 패키지를 받아서 실행해요',
};

/** `has`: whether the project has a package's program itself (its folder is looked at when that isn't given). */
export function readCommand(whole: string, cwd: string, temp: string[] = [], beside = '', has?: (name: string) => boolean): CommandReading {
  if (whole.length + beside.length > MAX_READ) return { summary: '아주 긴 명령을 실행해요', wants: WANTS.hidden, facts: [], careful: ['hidden'], unknown: [] };
  const command = oneLiner(whole);
  const runs = programsIn(command, cwd, has);
  const care = new Set(runs.programs.map(careOf));
  if (checksOutFiles(command, cwd)) care.add('discard');
  // More than the command itself: what its sandbox keeps from others.
  const careful: Careful[] = /\badditional_?permissions\b|\bdangerouslyDisableSandbox: true|\bsandbox_?permissions\b/i.test(beside) ? ['wider'] : [];
  // What it tells beside a command is cut when it is long.
  if (beside.length >= MAX_INPUT || !runs.whole) careful.push('hidden');
  const facts: PermissionFact[] = [];
  for (const r of RULES)
    if (!careful.includes(r.is) && (care.has(r.is) || r.on.some((x) => x.test(command)))) {
      if (careful.length) facts.push({ level: 'careful', text: r.text });
      careful.push(r.is);
    }
  const net = NET.test(command) || (INLINE.test(command) && NET_CODE.test(command) && !LOCAL_CODE.test(command));
  if ((net && !onlyLocal(command)) || (/https?:\/\//i.test(beside) && !onlyLocal(beside))) {
    if (careful.length) facts.push({ level: 'careful', text: '인터넷에 연결해요' });
    careful.push('network');
  }
  // Said on the card's first line, what is wiped still needs a word on whether it can come back.
  if (careful[0] === 'data') facts.unshift({ level: 'careful', text: '지운 데이터는 되돌리기로 못 살려요' });
  const far = reaches(`${command}\n${beside}`, cwd, temp, runs.programs);
  const out = far.other !== undefined;
  if (careful.includes('delete') && (out || far.temp)) facts.unshift({ level: 'careful', text: '작업 폴더 밖에서 지운 건 되돌리기로 못 살려요' });
  if (out) {
    careful.push('outside');
    facts.push({ level: 'careful', text: `작업 폴더 밖에 접근해요: ${far.other!.length > 60 ? `${far.other!.slice(0, 60)}…` : far.other}` });
  } else if (far.temp) facts.push({ level: 'note', text: '임시 폴더를 써요' });
  // Long names are often alike at the start: both ends are shown.
  const shown = (name: string) => (name.length > 60 ? `${name.slice(0, 28)}…${name.slice(-31)}` : name);
  for (const u of runs.unknown.slice(0, 3)) facts.push({ level: 'note', text: `${UNKNOWN[u.kind]}: ${shown(u.name)}` });
  if (runs.unknown.length > 3) facts.push({ level: 'note', text: `앱이 모르는 것이 ${runs.unknown.length - 3}개 더 있어요` });
  const programs = PROGRAMS.filter(([on]) => on.test(command)).map(([, name]) => name);
  if (programs.length) facts.push({ level: 'note', text: `프로그램 실행: ${programs.slice(0, 3).join(', ')}` });
  return { summary: summaryOf(command), wants: careful.length ? WANTS[careful[0]] : '명령을 실행하려고 해요', facts, careful, unknown: runs.unknown.map((u) => `${u.kind} ${u.name}`) };
}
