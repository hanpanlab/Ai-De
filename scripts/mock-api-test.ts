// Mock-only test of ApiDriver against fake local OpenAI-compatible and Anthropic servers.
// It checks the tool loop wiring, not any real provider. Usage: npx tsx scripts/mock-api-test.ts
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ApiDriver } from '../src/core/api-driver';
import type { AgentProfile, DriverEvents } from '../src/core/types';

const dir = path.join(os.tmpdir(), 'ai-de-mock-api');
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'hello.txt'), 'hello from file\n');
const outFile = path.join(dir, 'out.txt');
if (existsSync(outFile)) writeFileSync(outFile, '');

let failures = 0;
const check = (name: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures++;
};

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => (s += d));
    req.on('end', () => resolve(s ? JSON.parse(s) : {}));
  });
}

const seen: { openai: any[]; anthropic: { headers: http.IncomingHttpHeaders; body: any }[] } = { openai: [], anthropic: [] };

const server = http.createServer(async (req, res) => {
  const body = await readBody(req);
  res.setHeader('Content-Type', 'application/json');
  if (req.url?.startsWith('/v1/chat/completions')) {
    seen.openai.push(body);
    const last = body.messages[body.messages.length - 1];
    const wantsWrite = JSON.stringify(body.messages).includes('WRITE_TEST');
    if (last.role === 'user') {
      const call = wantsWrite
        ? { id: 'call_w', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.txt', content: 'written' }) } }
        : { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'hello.txt' }) } };
      // As DeepSeek does while it thinks: this comes with the tool call and must go back with it.
      const thinking = JSON.stringify(body.messages).includes('THINK_TEST') ? { reasoning_content: '생각한 내용' } : {};
      res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, ...thinking, tool_calls: [call] } }] }));
    } else {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `도구 결과: ${String(last.content).slice(0, 80)}` } }] }));
    }
    return;
  }
  if (req.url?.startsWith('/v1/messages')) {
    seen.anthropic.push({ headers: req.headers, body });
    const last = body.messages[body.messages.length - 1];
    const isToolResult = Array.isArray(last.content) && last.content[0]?.type === 'tool_result';
    const base = { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
    if (!isToolResult) {
      res.end(JSON.stringify({ ...base, stop_reason: 'tool_use', content: [{ type: 'text', text: '파일을 볼게.' }, { type: 'tool_use', id: 'toolu_1', name: 'list_files', input: { path: '.' } }] }));
    } else {
      res.end(JSON.stringify({ ...base, stop_reason: 'end_turn', content: [{ type: 'text', text: `목록 받음: ${String(last.content[0].content).split('\n').length}줄` }] }));
    }
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as AddressInfo).port;

function events(log: string[], allow = true): DriverEvents {
  return {
    onText: (t) => log.push('T:' + t),
    onTool: (t) => log.push(`U:${t.title}:${t.status}`),
    onPermission: async (ask) => {
      log.push('P:' + ask.title);
      return allow ? 'allow' : 'deny';
    },
  };
}

const getSecret = async () => 'test-key';
const noop = () => undefined;

// 1. OpenAI-compatible read loop (leader).
{
  const p: AgentProfile = { id: 'gpt', name: 'GPT', color: '#000', enabled: true, driver: 'api', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock-model', apiKeyRef: 'openai' };
  const d = new ApiDriver(p, dir, getSecret, noop);
  await d.setRole('leader');
  const log: string[] = [];
  await d.prompt('hello.txt 읽어 줘', events(log));
  check('openai: read_file 도구 호출 후 최종 답', log.some((l) => l.includes('hello from file')), log.join(' | '));
  check('openai: 도구 6개 전달', Array.isArray(seen.openai[0]?.tools) && seen.openai[0].tools.length === 6);
}

// 2. OpenAI-compatible write as advisor must be refused without asking.
{
  const p: AgentProfile = { id: 'gpt', name: 'GPT', color: '#000', enabled: true, driver: 'api', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock-model' };
  const d = new ApiDriver(p, dir, getSecret, noop);
  await d.setRole('advisor');
  const log: string[] = [];
  await d.prompt('WRITE_TEST', events(log));
  check('openai: 자문 역할 쓰기 거부', !existsSync(outFile) || readFileSync(outFile, 'utf8') === '', log.join(' | '));
  check('openai: 자문 역할은 권한을 묻지도 않음', !log.some((l) => l.startsWith('P:')));
}

// 3. Same write as leader with permission → file written.
{
  const p: AgentProfile = { id: 'gpt', name: 'GPT', color: '#000', enabled: true, driver: 'api', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock-model' };
  const d = new ApiDriver(p, dir, getSecret, noop);
  await d.setRole('leader');
  const log: string[] = [];
  await d.prompt('WRITE_TEST', events(log, true));
  check('openai: 리더 권한 요청 후 쓰기', log.some((l) => l.startsWith('P:')) && readFileSync(outFile, 'utf8') === 'written', log.join(' | '));
}

// 3-1. A model's thinking goes back with its tool call (DeepSeek answers 400 without it); none is made up.
{
  const p: AgentProfile = { id: 'deepseek', name: 'DeepSeek', color: '#000', enabled: true, driver: 'api', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock-model' };
  const d = new ApiDriver(p, dir, getSecret, noop);
  await d.setRole('leader');
  await d.prompt('THINK_TEST', events([]));
  const back = seen.openai.at(-1).messages.find((m: any) => m.tool_calls);
  check('openai: 생각한 내용을 도구 호출과 함께 돌려보냄', back?.reasoning_content === '생각한 내용', JSON.stringify(back));
  check('openai: 없던 생각은 보내지 않음', !seen.openai.slice(0, -2).some((b) => b.messages.some((m: any) => 'reasoning_content' in m)));
}

// 4. Anthropic SDK loop.
{
  const p: AgentProfile = { id: 'claude-api', name: 'Claude API', color: '#000', enabled: true, driver: 'api', apiFormat: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, model: 'claude-opus-5-5', apiKeyRef: 'anthropic', effort: 'high' };
  const d = new ApiDriver(p, dir, getSecret, noop);
  await d.setRole('leader');
  const log: string[] = [];
  const r = await d.prompt('목록 보여 줘', events(log));
  check('anthropic: tool_use → tool_result → end_turn', r.stopReason === 'end_turn' && log.some((l) => l.includes('목록 받음')), log.join(' | '));
  const first = seen.anthropic[0];
  // SDK 1.x sends the key as a bearer token.
  check('anthropic: API 키 헤더', first?.headers['authorization'] === 'Bearer test-key' || first?.headers['x-api-key'] === 'test-key');
  check('anthropic: fallback 베타 헤더', String(first?.headers['anthropic-beta'] ?? '').includes('server-side-fallback-2026-07-01'));
  check('anthropic: fallbacks=default, effort=high', first?.body.fallbacks === 'default' && first?.body.output_config?.effort === 'high');
  const second = seen.anthropic[1]?.body;
  check('anthropic: 두 번째 요청에 assistant 블록 원본 + tool_result', second?.messages?.[1]?.content?.[1]?.type === 'tool_use' && second?.messages?.[2]?.content?.[0]?.type === 'tool_result');
}

// 5. Anthropic: a key changed in settings is used from the next turn, without restarting the agent.
{
  const p: AgentProfile = { id: 'claude-api', name: 'Claude API', color: '#000', enabled: true, driver: 'api', apiFormat: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, model: 'claude-opus-5-5', apiKeyRef: 'anthropic' };
  let key = 'old-key';
  const d = new ApiDriver(p, dir, async () => key, noop);
  await d.setRole('leader');
  const sent = (i: number) => String(seen.anthropic[i]?.headers['authorization'] ?? seen.anthropic[i]?.headers['x-api-key'] ?? '');
  const from = seen.anthropic.length;
  await d.prompt('목록 보여 줘', events([]));
  const mid = seen.anthropic.length;
  key = 'new-key';
  await d.prompt('목록 보여 줘', events([]));
  check('anthropic: 바뀐 키를 다음 턴부터 씀', sent(from).includes('old-key') && sent(mid).includes('new-key'), `${sent(from)} → ${sent(mid)}`);
}

server.close();
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과 (가짜 서버 기준)');
process.exit(failures ? 1 : 0);
