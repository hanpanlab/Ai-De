// Mock-only test of ApiDriver against fake local OpenAI-compatible and Anthropic servers.
// It checks the tool loop wiring, not any real provider. Usage: npx tsx scripts/mock-api-test.ts
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ApiDriver } from '../src/core/api-driver';
import { runTool } from '../src/core/api-tools';
import { decodeCp949, encodeText } from '../src/core/textfile';
import { toldError, type AgentProfile, type DriverEvents } from '../src/core/types';

const dir = path.join(os.tmpdir(), 'ai-de-mock-api');
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'hello.txt'), 'hello from file\n');
const outFile = path.join(dir, 'out.txt');
if (existsSync(outFile)) writeFileSync(outFile, '');
for (const f of ['did.txt', 'cut.txt', 'started.txt', 'late.txt', 'old.cs']) rmSync(path.join(dir, f), { force: true });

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

/** One whole message, as the stream the API sends it in. */
function sse(res: http.ServerResponse, msg: any): void {
  res.setHeader('Content-Type', 'text/event-stream');
  const ev = (type: string, data: any) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const { content, stop_reason, usage, ...rest } = msg;
  ev('message_start', { message: { ...rest, content: [], stop_reason: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } });
  content.forEach((b: any, index: number) => {
    const tool = b.type === 'tool_use';
    ev('content_block_start', { index, content_block: tool ? { ...b, input: {} } : { ...b, text: '' } });
    ev('content_block_delta', { index, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } : { type: 'text_delta', text: b.text } });
    ev('content_block_stop', { index });
  });
  ev('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  ev('message_stop', {});
  res.end();
}

const seen: { openai: any[]; anthropic: { headers: http.IncomingHttpHeaders; body: any }[] } = { openai: [], anthropic: [] };

const server = http.createServer(async (req, res) => {
  const body = await readBody(req);
  res.setHeader('Content-Type', 'application/json');
  if (body.model === 'refuse') {
    res.statusCode = 400;
    return void res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: '받지 않아요' } }));
  }
  if (/^sum-/.test(body.model)) {
    const claude = req.url?.startsWith('/v1/messages');
    const long = JSON.stringify(body.messages).includes('파인애플 하나');
    if (body.model === 'sum-long') {
      res.statusCode = 400;
      const message = long ? 'prompt is too long: 210000 tokens > 200000 maximum' : '받지 않아요';
      return void res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }));
    }
    const cut = body.model === 'sum-cut';
    if (claude) return sse(res, { id: 'm', type: 'message', role: 'assistant', model: body.model, content: cut ? [{ type: 'text', text: '요약: 사용자는' }] : [], stop_reason: cut ? 'max_tokens' : 'refusal', usage: { input_tokens: 1, output_tokens: 1 } });
    return void res.end(JSON.stringify({ choices: [{ finish_reason: cut ? 'length' : 'content_filter', message: { role: 'assistant', content: cut ? '요약: 사용자는' : '' } }] }));
  }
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
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `도구 결과: ${String(last.content).slice(0, 80)}` } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    }
    return;
  }
  if (req.url?.startsWith('/v1/messages')) {
    seen.anthropic.push({ headers: req.headers, body });
    const last = body.messages[body.messages.length - 1];
    const isToolResult = Array.isArray(last.content) && last.content[0]?.type === 'tool_result';
    const base = { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
    if (!isToolResult) {
      sse(res, { ...base, stop_reason: 'tool_use', content: [{ type: 'text', text: '파일을 볼게.' }, { type: 'tool_use', id: 'toolu_1', name: 'list_files', input: { path: '.' } }] });
    } else {
      sse(res, { ...base, stop_reason: 'end_turn', content: [{ type: 'text', text: `목록 받음: ${String(last.content[0].content).split('\n').length}줄` }] });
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
  const was = seen.anthropic.length;
  for (const [model, effort] of [['claude-opus-4-6', 'xhigh'], ['claude-haiku-4-5', 'high'], ['claude-opus-5-5', undefined]] as const) await d.setModel(model, effort), await d.prompt('목록 보여 줘', events([]));
  const efforts = [...new Set(seen.anthropic.slice(was).map((x) => `${x.body.model}:${x.body.output_config?.effort}`))].join();
  check('anthropic: 모델에 없는 강도는 보내지 않음', efforts === 'claude-opus-4-6:high,claude-haiku-4-5:undefined,claude-opus-5-5:undefined', efforts);
  const second = seen.anthropic[1]?.body;
  check('anthropic: 두 번째 요청에 assistant 블록 원본 + tool_result', second?.messages?.[1]?.content?.[1]?.type === 'tool_use' && second?.messages?.[2]?.content?.[0]?.type === 'tool_result');
}

// 4a. Its summary takes the place of the conversation; one that fails leaves everything as it was.
for (const apiFormat of ['openai', 'anthropic'] as const) {
  const p: AgentProfile = { id: 'x', name: 'X', color: '#000', enabled: true, driver: 'api', apiFormat, baseUrl: `http://127.0.0.1:${port}${apiFormat === 'openai' ? '/v1' : ''}`, model: 'mock-model', apiKeyRef: 'x' };
  const d = new ApiDriver(p, dir, getSecret, noop);
  await d.setRole('leader');
  const empty = d.canCompact();
  // The room asks when the usage comes, in the middle of the answer: the button is there or not by what it hears then.
  const during: boolean[] = [];
  await d.prompt('파인애플 하나', { ...events([]), onUsage: () => during.push(d.canCompact()) });
  await d.prompt('파인애플 둘', events([]));
  const last = (): any[] => (apiFormat === 'openai' ? seen.openai.at(-1).messages.filter((m: any) => m.role !== 'system') : seen.anthropic.at(-1)!.body.messages);
  d.profile = { ...p, model: 'refuse' };
  const why = await d.compact().then(() => '', (e) => String(e?.message ?? e));
  d.profile = p;
  const kept = (d as any).history().length;
  // Cut off, refused, or too long and then failing: not a summary, and the conversation is whole.
  const bad: string[] = [];
  const whole = JSON.stringify((d as any).history());
  for (const model of ['sum-cut', 'sum-refused', 'sum-long']) {
    d.profile = { ...p, model };
    bad.push(await d.compact(() => bad.push('forgot')).then((x) => `ok ${x}`, (e) => String(e?.message ?? e)));
    if (JSON.stringify((d as any).history()) !== whole) bad.push(`${model}: 대화가 바뀜`);
  }
  d.profile = p;
  check(`${apiFormat}: 잘리거나 거절된 요약으로는 바꾸지 않음`, bad.length === 3 && bad[0].includes('잘렸어요') && bad[1].includes('거절') && !bad.some((x) => /^ok|forgot|바뀜/.test(x)), bad.join(' | '));
  const run = d.compact();
  const twice = await d.compact().then(() => '', (e) => String(e?.message ?? e));
  const ok = await run;
  await d.prompt('그다음', events([]));
  const text = JSON.stringify(last());
  check(`${apiFormat}: 줄이면 앞의 대화 대신 요약만 보냄`, !empty && ok && !text.includes('파인애플') && text.includes('네가 요약한 것') && last()[1].role === 'assistant' && JSON.stringify(last()[2]).includes('그다음'), text.slice(0, 200));
  check(`${apiFormat}: 줄이지 못하면 대화가 그대로 남음`, !!why && kept === 8, `${why} ${kept}`);
  check(`${apiFormat}: 답하는 중에 사용량을 알릴 때도 줄일 수 있다고 함`, during.length > 0 && during.every(Boolean), `${during}`);
  check(`${apiFormat}: 줄이는 동안 또 줄이지 않음`, /지금은 줄일 수 없어요/.test(twice), twice);
}

// 4b. The conversation so far is kept at Anthropic's own address only: elsewhere the field may be refused. (Nothing leaves
// this computer: a request to that address goes to the fake server.)
{
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = ((url: any, init: any) => {
    const u = String(url?.url ?? url);
    asked.push(new URL(u).host);
    return real(u.replace('https://api.anthropic.com', `http://127.0.0.1:${port}`), init);
  }) as typeof fetch;
  try {
    const body = async (baseUrl: string | undefined, model: string) => {
      const from = seen.anthropic.length;
      const d = new ApiDriver({ id: 'c', name: 'C', color: '#000', enabled: true, driver: 'api', apiFormat: 'anthropic', baseUrl, model, apiKeyRef: 'anthropic' }, dir, getSecret, noop);
      await d.setRole('leader');
      await d.prompt('목록 보여 줘', events([]));
      return seen.anthropic.slice(from).map((x) => x.body);
    };
    const own = [...(await body(undefined, 'claude-opus-5-6')), ...(await body('https://api.anthropic.com', 'claude-sonnet-5-6'))];
    const other = await body(`http://127.0.0.1:${port}`, 'claude-opus-5-6');
    check('anthropic: 자기 주소면 앞의 대화를 캐시함', own.length === 4 && own.every((b) => b.cache_control?.type === 'ephemeral') && asked.slice(0, 4).every((h) => h === 'api.anthropic.com'), `${own.map((b) => JSON.stringify(b.cache_control))} ${asked}`);
    check('anthropic: 다른 주소에는 캐시 필드를 안 보냄', other.length === 2 && other.every((b) => !('cache_control' in b)));
    check('anthropic: Opus 5.6과 Sonnet 5.6도 fallback을 씀', [...own, ...other].every((b) => b.fallbacks === 'default'));
  } finally {
    globalThis.fetch = real;
  }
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

// 6. What a turn that ended badly leaves behind doesn't spoil the next ones.
{
  type Reply = { status?: number; json?: any; msg?: any };
  let answer: (body: any, n: number) => Reply | Promise<Reply> = () => ({});
  let bodies: any[] = [];
  const fake = http.createServer(async (req, res) => {
    const body = await readBody(req);
    bodies.push(body);
    const r = await answer(body, bodies.length);
    if (r.msg) return sse(res, { id: 'm', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, ...r.msg });
    res.statusCode = r.status ?? 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(r.json));
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  const agent = async (format: 'openai' | 'anthropic', more: Partial<AgentProfile> = {}) => {
    const url = format === 'openai' ? `${at}/v1` : at;
    const p = { id: 'x', name: 'X', color: '#000', enabled: true, driver: 'api', apiFormat: format, baseUrl: url, model: format === 'openai' ? 'local' : 'claude-opus-5-5', apiKeyRef: 'x', ...more } as AgentProfile;
    const d = new ApiDriver(p, dir, getSecret, noop);
    await d.setRole('leader');
    bodies = [];
    return d;
  };
  const say = (d: ApiDriver, text: string, extra?: any, log: string[] = []) => d.prompt(text, events(log), extra).then((r) => r.stopReason, (e) => `실패 ${e.message}`);
  const ok = (content: string) => ({ json: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] } });
  const picture = { images: [{ mime: 'image/png', data: 'AAAA' }] };
  const roles = () => bodies.at(-1).messages.map((m: any) => m.role).join(',');

  answer = (b) => (JSON.stringify(b.messages).includes('image_url') ? { status: 400, json: { error: 'no pictures' } } : ok('안녕'));
  let d = await agent('openai', { sendImages: true } as any);
  const first = await say(d, '이 그림 봐 줘', picture);
  const next = await say(d, '글만 보낼게');
  const kept = JSON.stringify(bodies.at(-1).messages);
  check('openai: 거절된 그림이 다음 메시지를 막지 않음', first.startsWith('실패') && next === 'stop' && kept.includes('이 그림 봐 줘') && !kept.includes('image_url'), `${first} → ${next}`);
  check('openai: 실패한 턴 뒤에도 순서가 맞음', roles() === 'system,user,assistant,user', roles());

  let takes = true;
  answer = (b) => (!takes && JSON.stringify(b.messages).includes('image_url') ? { status: 400, json: { error: 'no pictures' } } : ok('봤어'));
  d = await agent('openai', { sendImages: true } as any);
  await say(d, '그림이야', picture);
  takes = false;
  check('openai: 예전 그림을 못 받는 모델이면 빼고 다시 보냄', (await say(d, '계속')) === 'stop' && bodies.length === 3, `요청 ${bodies.length}번`);

  let n = 0;
  answer = () => (n++ ? { status: 500, json: { error: 'down' } } : { json: { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'w', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'did.txt', content: '1' }) } }] } }] } });
  d = await agent('openai');
  await say(d, '파일 하나 써 줘');
  answer = () => ok('이어서 할게');
  await say(d, '계속해');
  const after = bodies.at(-1).messages;
  check('openai: 도구를 쓴 뒤 실패하면 한 일을 기억함', /did\.txt/.test(JSON.stringify(after.slice(1, -1))) && after.at(-2).role === 'assistant', roles());

  // Its own errors stay in the conversation: a key in them must not.
  const echo = await getSecret();
  answer = () => ({ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: `bad request with key ${echo}` } } });
  const told = [await say(await agent('openai'), '키가 나와?'), await say(await agent('anthropic'), '키가 나와?')];
  check('오류에 API 키가 그대로 나오지 않음', !!echo && told.every((x) => x.includes('bad request with key (API 키)')), told.join(' | '));

  // The window tells in a line what a refusal means; what the API said is folded behind it.
  const why = async (format: 'openai' | 'anthropic', status: number, message: string) => {
    answer = () => ({ status, json: { type: 'error', error: { type: 'x', message } } });
    return (await agent(format)).prompt('?', events([])).then(() => ({ text: '', detail: '' }), toldError);
  };
  const lines = [await why('openai', 404, 'no such model'), await why('openai', 402, 'pay'), await why('anthropic', 404, 'no such model'), await why('openai', 400, 'prompt is too long')];
  check(
    '오류는 한 줄로 말하고 API가 한 말은 따로 둠',
    lines[0].text === 'API에 이런 모델이나 주소가 없대요. AI 설정을 확인해 주세요 (404)' && !!lines[0].detail?.includes('no such model') && lines[1].text === 'API에 남은 금액이 없어요 (402)' && lines[2].text.endsWith('확인해 주세요 (404)') && lines[3].text === '이 모델이 받기에는 글이 너무 길어요 (400)' && lines.every((x) => !/[{}]/.test(x.text)),
    JSON.stringify(lines),
  );

  const broke = [await why('openai', 429, 'insufficient_quota'), await why('anthropic', 400, 'Your credit balance is too low')];
  const gone = await (await agent('openai', { baseUrl: 'http://127.0.0.1:9/v1' })).prompt('?', events([])).then(() => ({ text: '' }), toldError);
  const gone2 = await (await agent('anthropic', { baseUrl: 'http://127.0.0.1:9' })).prompt('?', events([])).then(() => ({ text: '' }), toldError);
  check('남은 금액이 없거나 연결이 안 되면 그렇게 말함', broke.every((x) => x.text.includes('API에 남은 금액이 없어요')) && [gone, gone2].every((x) => /연결하지 못했어요/.test(x.text)), JSON.stringify([broke, gone, gone2]));

  answer = () => ({ json: { choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '여기까지' } }] } });
  let log: string[] = [];
  d = await agent('openai');
  check('openai: 한도에 닿아 잘린 답을 알림', (await say(d, '길게 써 줘', undefined, log)) === 'max_tokens' && log.join('').includes('잘렸어요'), log.join(' | '));

  answer = async (b) => (b.messages.at(-1).content === '멈출 질문' ? new Promise<Reply>((r) => setTimeout(() => r(ok('늦은 답')), 1500)) : ok('응'));
  d = await agent('openai');
  const stopped = say(d, '멈출 질문');
  setTimeout(() => void d.cancel(), 300);
  const how = await stopped;
  await say(d, '다시');
  check('openai: 멈춘 질문 뒤에 답이 채워짐', how === 'cancelled' && roles() === 'system,user,assistant,user', `${how} ${roles()}`);

  // Cut off in the middle of a tool call: the call is not run, and the next message still has its result.
  const cut = { type: 'tool_use', id: 'toolu_c', name: 'write_file', input: { path: 'cut.txt', content: '반쪽' } };
  answer = (b) => {
    const m = b.messages;
    const open = m.some((x: any, i: number) => x.role === 'assistant' && Array.isArray(x.content) && x.content.some((c: any) => c.type === 'tool_use') && !(Array.isArray(m[i + 1]?.content) && m[i + 1].content[0]?.type === 'tool_result'));
    if (open) return { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'tool_use without tool_result' } } };
    return m.length === 1 ? { msg: { stop_reason: 'max_tokens', content: [cut] } } : { msg: { stop_reason: 'end_turn', content: [{ type: 'text', text: '응' }] } };
  };
  d = await agent('anthropic');
  const cutHow = await say(d, '파일 써 줘');
  const cutNext = await say(d, '계속해');
  check('anthropic: 도구 호출 중에 잘려도 다음 메시지가 감', cutHow === 'max_tokens' && cutNext === 'end_turn' && !existsSync(path.join(dir, 'cut.txt')), `${cutHow} → ${cutNext}`);

  answer = (b) => (b.messages.length === 1 ? { msg: { stop_reason: 'refusal', content: [] } } : b.messages.some((m: any) => !m.content.length) ? { status: 400, json: { error: { message: 'empty content' } } } : { msg: { stop_reason: 'end_turn', content: [{ type: 'text', text: '응' }] } });
  d = await agent('anthropic');
  const no = await say(d, '거절될 말');
  check('anthropic: 빈 거절 뒤에도 다음 메시지가 감', no === 'refusal' && (await say(d, '다른 말')) === 'end_turn', no);

  // A command still running when the leader becomes an advisor is ended; the turn goes on.
  answer = (b) => (b.messages.at(-1).role === 'user' ? { json: { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'r', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'Set-Content started.txt 1; Start-Sleep 20; Set-Content late.txt 1' }) } }] } }] } } : ok(String(b.messages.at(-1).content)));
  d = await agent('openai');
  log = [];
  const t0 = Date.now();
  const turn = say(d, '명령 돌려 줘', undefined, log);
  while (!existsSync(path.join(dir, 'started.txt')) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 50));
  await d.setRole('advisor');
  const end = await turn;
  check('의견만으로 바꾸면 돌던 명령이 멈추고 턴은 이어짐', end === 'stop' && Date.now() - t0 < 18000 && log.join('').includes('의견만으로 바뀌어서') && !existsSync(path.join(dir, 'late.txt')), log.join(' | ').slice(0, 200));
  fake.closeAllConnections();
  fake.close();
}

// A command is asked for with what the model says it is for.
{
  const asks: any[] = [];
  const ctx = { cwd: dir, canWrite: true, ask: async (...a: any[]) => (asks.push(a), false) };
  await runTool('run_command', { command: 'npm test', description: '시험을\n돌려요' }, ctx);
  await runTool('run_command', { command: 'npm test', description: 3 }, ctx);
  check('명령을 물을 때 모델이 적은 설명도 전함', JSON.stringify(asks.map((a) => [a[0], a[2], a[3] ?? null])) === JSON.stringify([['execute', 'npm test', '시험을 돌려요'], ['execute', 'npm test', null]]), JSON.stringify(asks));
}

// 7. A CP949 file stays CP949, and what can't be kept is refused.
{
  const file = path.join(dir, 'old.cs');
  const was = '// 한글 주석, 똠방각하\r\nint a = 1;\r\n';
  const cp = encodeText(was, 'cp949')!;
  // 똠 (8C 63) is one of the letters Node's own decoder does not know.
  check('cp949 표가 확장 글자까지 맞음', cp?.toString('hex').includes('8c63') && decodeCp949(cp) === was, cp?.toString('hex'));
  writeFileSync(file, cp);
  const ctx = { cwd: dir, canWrite: true, ask: async () => true };
  const text = () => decodeCp949(readFileSync(file));
  const read = await runTool('read_file', { path: 'old.cs' }, ctx);
  const edit = await runTool('edit_file', { path: 'old.cs', old_text: 'int a = 1;', new_text: 'int a = 2; // 바꿈' }, ctx);
  check('cp949 파일을 읽고 고쳐도 한글이 그대로', read.output.includes('한글 주석') && edit.ok && text() === was.replace('int a = 1;', 'int a = 2; // 바꿈'), edit.output);
  const found = await runTool('search_text', { pattern: '똠방' }, ctx);
  check('cp949 파일 안에서도 찾음', found.output.includes('old.cs'), found.output);
  const before = readFileSync(file);
  const emoji = await runTool('edit_file', { path: 'old.cs', old_text: 'int a', new_text: 'int 😀' }, ctx);
  check('cp949에 없는 글자는 쓰지 않음', !emoji.ok && /CP949/.test(emoji.output) && readFileSync(file).equals(before), emoji.output);
  const whole = await runTool('write_file', { path: 'old.cs', content: '새 내용\n' }, ctx);
  check('cp949 파일을 통째로 써도 cp949', whole.ok && text() === '새 내용\n');
  // PowerShell 5.1 reads a script with Korean in it as UTF-8 only by its mark.
  writeFileSync(path.join(dir, 'mark.ps1'), '\ufeff"가"\r\n');
  const marked = await runTool('write_file', { path: 'mark.ps1', content: '"나"\n' }, ctx);
  const mark = readFileSync(path.join(dir, 'mark.ps1'), 'utf8');
  await runTool('write_file', { path: 'mark.ps1', content: '\ufeff"다"\n' }, ctx);
  check('UTF-8 표시(BOM)가 있던 파일은 통째로 써도 그대로 있음', marked.ok && mark === '\ufeff"나"\n' && readFileSync(path.join(dir, 'mark.ps1'), 'utf8') === '\ufeff"다"\n', JSON.stringify(mark));
  writeFileSync(file, Buffer.from([0xff, 0xfe, 0x61, 0, 0x62, 0]));
  const utf16 = await runTool('edit_file', { path: 'old.cs', old_text: 'a', new_text: 'b' }, ctx);
  check('다른 인코딩은 고치지 않고 알림', !utf16.ok && readFileSync(file).length === 6, utf16.output);
  const over = await runTool('write_file', { path: 'old.cs', content: 'ab' }, ctx);
  check('다른 인코딩은 통째로 쓰지도 않음', !over.ok && readFileSync(file).length === 6 && /UTF-16/.test(over.output), over.output);
}

// 8. What was changed since the model read a file is not written over.
{
  const file = path.join(dir, 'late.txt');
  writeFileSync(file, '처음\n');
  let meanwhile: (() => void) | undefined;
  const ctx = { cwd: dir, canWrite: true, seen: new Map<string, string>(), ask: async () => (meanwhile?.(), true) };
  const write = (content: string) => runTool('write_file', { path: 'late.txt', content }, ctx);
  const is = (text: string) => readFileSync(file, 'utf8') === text;
  await runTool('read_file', { path: 'late.txt' }, ctx);
  check('읽은 그대로면 씀', (await write('둘째\n')).ok && is('둘째\n'));
  check('자기가 쓴 것 위에는 또 씀', (await write('셋째\n')).ok && is('셋째\n'));
  writeFileSync(file, '사용자가 고침\n');
  const no = await write('넷째\n');
  check('읽은 뒤에 바뀐 파일은 덮지 않고 알림', !no.ok && is('사용자가 고침\n') && no.output.includes('다시 읽고'), no.output);
  await runTool('edit_file', { path: 'late.txt', old_text: '고침', new_text: '바꿈' }, ctx);
  check('안 본 수정이 든 파일은 조금 고친 뒤에도 덮지 않음', !(await write('넷째\n')).ok && is('사용자가 바꿈\n'));
  await runTool('read_file', { path: 'late.txt' }, ctx);
  meanwhile = () => writeFileSync(file, '묻는 사이에 고침\n');
  check('묻는 사이에 바뀐 파일도 덮지 않음', !(await write('다섯째\n')).ok && is('묻는 사이에 고침\n'));
  ctx.seen.clear();
  meanwhile = () => writeFileSync(file, '또 고침\n');
  check('읽은 적 없는 파일도 묻는 사이에 바뀌면 덮지 않음', !(await write('여섯째\n')).ok && is('또 고침\n'));
  meanwhile = undefined;
  check('읽은 적 없는 파일은 그대로 씀', (await write('일곱째\n')).ok && is('일곱째\n'));
  rmSync(file);
  check('그사이 지워진 파일은 다시 만듦', (await write('여덟째\n')).ok && is('여덟째\n'));
  await runTool('read_file', { path: 'late.txt' }, ctx);
  writeFileSync(file, '다르게 적은 이름\n');
  check('이름을 다르게 적어도 같은 파일로 앎', !(await runTool('write_file', { path: './LATE.txt', content: 'x' }, ctx)).ok && is('다르게 적은 이름\n'));
  // One very long line is read in pieces.
  writeFileSync(file, `첫 줄\n${'가'.repeat(150_000)}끝\n셋째 줄`);
  const one = await runTool('read_file', { path: 'late.txt' }, ctx);
  const go = /offset (\d+), column (\d+)/.exec(one.output);
  const two = await runTool('read_file', { path: 'late.txt', offset: Number(go?.[1]), column: Number(go?.[2]) }, ctx);
  check('아주 긴 한 줄도 나눠서 끝까지 읽음', !!go && !one.output.includes('끝') && two.output.includes('가끝\n3\t셋째 줄') && (one.output + two.output).split('가').length - 1 === 150_000, one.output.slice(-90));
}

server.close();
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과 (가짜 서버 기준)');
process.exit(failures ? 1 : 0);
