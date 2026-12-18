// A tiny fake ACP agent for driver tests: newline-delimited JSON-RPC over stdio, no AI. Behaviour is argv[2]:
//   ok        answers each prompt after 300 ms, stops early on session/cancel
//   slowstart like ok, but initialize takes 1.5 s (a cold start)
//   hang      never answers a prompt and ignores session/cancel
//   nomode    has no "plan" mode
//   modefail  session/set_mode always fails
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'ok';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const update = (text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let pending = null;
let timer = null;
let prompts = 0;

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === 'initialize') {
    const reply = () => send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '0' }, agentCapabilities: {} } });
    return void setTimeout(reply, mode === 'slowstart' ? 1500 : 10);
  }
  if (m.method === 'session/new') {
    const modes = mode === 'nomode' ? [{ id: 'auto' }, { id: 'manual' }] : [{ id: 'auto' }, { id: 'plan' }, { id: 'default' }];
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1', modes: { currentModeId: 'auto', availableModes: modes } } });
  }
  if (m.method === 'session/set_mode') {
    if (mode === 'modefail') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'mode switch failed' } });
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/prompt') {
    prompts++;
    pending = m.id;
    update(`prompt ${prompts} received`);
    if (mode === 'hang') return;
    timer = setTimeout(() => {
      update(' done');
      send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'end_turn' } });
      pending = null;
    }, 300);
    return;
  }
  if (m.method === 'session/cancel' && mode !== 'hang' && pending !== null) {
    clearTimeout(timer);
    send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'cancelled' } });
    pending = null;
  }
});
