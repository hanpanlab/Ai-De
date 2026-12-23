// Ai-De's own MCP server, run by each ACP agent over stdio. It lets the agent whose turn it is ask another agent in
// the room a question mid-turn (ask_agent), see who is there (list_agents), and split a goal among them (plan_tasks).
// Calls go to the Ai-De server over HTTP on 127.0.0.1 with a per-run token; the server does the work.
import http from 'node:http';
import { createInterface } from 'node:readline';

const URL_BASE = process.env.AI_DE_BRIDGE_URL ?? '';
const TOKEN = process.env.AI_DE_BRIDGE_TOKEN ?? '';
const AGENT = process.env.AI_DE_AGENT ?? '';
const SESSION = process.env.AI_DE_SESSION ?? '';

const TOOLS = [
  {
    name: 'ask_agent',
    description:
      'Ask another AI agent in this Ai-De room a question and wait for its answer (it can take a few minutes). ' +
      'The other agent sees the recent room messages, can read the project files, and answers read-only. ' +
      'Use it for a quick second opinion or a fact the other agent knows, then continue your own turn with the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Id of the agent to ask, e.g. "gemini". list_agents shows the ids.' },
        question: { type: 'string', description: 'The question, with the context the other agent needs.' },
      },
      required: ['agent', 'question'],
    },
  },
  {
    name: 'list_agents',
    description: 'List the AI agents in this Ai-De room, with their ids and roles.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plan_tasks',
    description:
      'Split a goal among the AI agents of this Ai-De room. Only for the leader, and only when the room works in the leader mode. ' +
      'Use it when the goal has two or more parts that change different files and can each be finished on their own; do small or single-file work yourself instead. ' +
      'Each agent works in its own copy of the project and sees only what you write here, not the conversation. ' +
      'Ai-De runs the parts side by side, has another agent review each one, and calls you at the end to put them together. ' +
      'After calling it, tell the user in one or two sentences how you split the work and end your turn without editing files.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the whole goal, in the user\'s language.' },
        tasks: {
          type: 'array',
          description: 'The parts, at most 6. No two parts may change the same file or folder.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'What this part gives the user, in a few plain words of the user\'s language, e.g. "마감일 넣기".' },
              agent: { type: 'string', description: 'Id of the agent that does it, e.g. "gemini"; it may be you. list_agents shows the ids.' },
              work: { type: 'string', description: 'What to do, complete enough for an agent that has not seen the conversation: what exists, what to change, names and formats the other parts rely on, what to leave alone.' },
              done: { type: 'string', description: 'When it is finished: one sentence that somebody else can check, in the user\'s language.' },
              files: { type: 'array', items: { type: 'string' }, description: 'Files or folders it changes or creates, as paths from the project folder.' },
            },
            required: ['title', 'agent', 'work', 'done', 'files'],
          },
        },
        finish: { type: 'string', description: 'What you will do yourself once the parts are together, e.g. connecting them in a file they all need: one plain sentence, in the user\'s language, since the user reads it on the card after "when all is done, the leader will": say only what, not when or who. Leave it out when there is nothing.' },
      },
      required: ['title', 'tasks'],
    },
  },
];

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

/** Calls under way, by JSON-RPC id: a cancel from the agent closes the request, which stops the asked agent. */
const inflight = new Map<string, http.ClientRequest>();
/** Cancelled calls get no reply (MCP: a cancelled request is not answered). */
const cancelled = new Set<string>();

function post(tool: string, args: unknown, id: unknown): Promise<{ ok: boolean; text?: string; error?: string }> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ agent: AGENT, session: SESSION, args });
    const req = http.request(
      `${URL_BASE}/bridge/${tool}`,
      { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-ai-de-bridge': TOKEN } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve({ ok: false, error: `Ai-De 서버 응답을 읽지 못했어 (HTTP ${res.statusCode})` });
          }
        });
        res.on('error', (e) => resolve({ ok: false, error: e.message }));
      },
    );
    const key = JSON.stringify(id ?? null);
    inflight.set(key, req);
    const done = () => {
      if (inflight.get(key) === req) inflight.delete(key);
    };
    req.on('close', done);
    req.on('error', (e) => resolve({ ok: false, error: `Ai-De 서버에 연결하지 못했어: ${e.message}` }));
    req.end(body);
  });
}

async function handle(m: any): Promise<void> {
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ai-de', version: '1.0.0' },
      });
    case 'ping':
      return reply({});
    case 'notifications/cancelled': {
      const key = JSON.stringify(m.params?.requestId ?? null);
      const req = inflight.get(key);
      if (!req) return;
      inflight.delete(key);
      cancelled.add(key);
      req.destroy();
      return;
    }
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      if (!TOOLS.some((t) => t.name === name)) return reply({ content: [{ type: 'text', text: `없는 도구야: ${name}` }], isError: true });
      const r = await post(name, m.params?.arguments ?? {}, m.id);
      if (cancelled.delete(JSON.stringify(m.id ?? null))) return;
      return reply(r.ok ? { content: [{ type: 'text', text: r.text ?? '' }] } : { content: [{ type: 'text', text: r.error ?? '실패했어' }], isError: true });
    }
    default:
      if (m.id !== undefined && m.id !== null) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m: any;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m && typeof m.method === 'string') void handle(m);
});
process.stdin.on('end', () => process.exit(0));
