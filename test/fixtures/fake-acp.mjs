// Local ACP peer. No vendor, network, credentials or project access.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
if (process.argv[2] === 'list') {
  console.log(JSON.stringify([
    { name: 'work', provider: 'codex', defaults: { model: 'fake-default', privateField: 'omit' }, env: { PRIVATE: 'fixture' }, args: ['private'] },
    { name: 'claude', provider: 'claude' }, { name: 'agy', provider: 'antigravity' },
    { name: 'broken', error: 'fixture' },
  ]));
  process.exit(0);
}
const scenario = process.env.ACP_FIXTURE_MODE || 'review';
if (process.argv[2] === 'status') {
  if (scenario === 'old-status') process.exit(2);
  const name = process.argv[3];
  const auth = scenario === 'rejected-choice' ? (name === 'claude' ? 'login-required' : 'credentials-present') : scenario;
  console.log(JSON.stringify({ name, auth, ...(name === 'agy' ? { provider: 'antigravity', source: 'antigravity-models' } : {}), privateField: 'never expose' }));
  process.exit(auth === 'login-required' ? 1 : 0);
}
const mode = scenario === 'mixed-history' ? (process.argv[3] === 'agy' ? 'close-only' : 'claude-history') : scenario;
const log = (event) => { if (process.env.ACP_FIXTURE_LOG) appendFileSync(process.env.ACP_FIXTURE_LOG, JSON.stringify({ pid: process.pid, ...event }) + '\n'); };
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const sid = `fixture-${process.pid}`;
const option = { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'fake-default', options: [{ value: 'fake-default', name: 'Default' }, { value: 'fake-choice', name: 'Choice' }] };
const level = { id: 'thought_level', category: 'thought_level', name: 'Reasoning', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'max', name: 'Max' }] };
let configOptions = mode === 'no-levels' ? [option] : [option, level]; // no-levels: an agent with no reasoning setting
if (mode === 'config-id') configOptions = [
  { ...level, category: undefined, id: 'effort', options: [] },
  { ...level, configId: 'depth', id: undefined },
];
if (process.argv[2] === 'models') {
  const chosen = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : option.currentValue;
  log({ inspect: chosen });
  if (mode === 'beta2') { console.error('INVALID_ARGUMENT: Unknown command. Run agentlink --help.'); process.exit(1); }
  if (mode === 'rejected-choice' && process.argv.includes('--model')) { console.error('OPTIONS_REJECTED: private fixture detail'); process.exit(1); }
  const defaults = mode === 'stale-default' ? { model: 'removed' } : mode === 'saved-default' ? { model: 'fake-choice', effort: 'deep' } : {};
  const choices = (o) => o.options.map(({ value: id, name }) => ({ id, name }));
  console.log(JSON.stringify({ name: process.argv[3], defaults,
    model: { current: chosen, choices: choices(option) },
    effort: chosen === 'fake-choice' ? { current: 'deep', choices: [{ id: 'deep', name: 'Think deeply' }] } : { current: level.currentValue, choices: choices(level) } }));
  process.exit(0);
}
const historyKey = 'agentlink.dev/session-history';
const archive = ['codex-history', 'refuse-history', 'slow-history', 'late-new', 'permission', 'auth', 'late-tool', 'wait'];
const strategy = archive.includes(mode) ? 'archive-on-close' : ['claude-history', 'missing-history-ack', 'refuse-new', 'wrong-version'].includes(mode) ? 'ephemeral' : mode === 'close-only' ? 'provider-managed' : null;
let pending, negotiated, history;
log({ start: true, account: process.argv[3], cwd: process.cwd(), script: process.argv[1] });
const reader = createInterface({ input: process.stdin });
if (mode === 'stubborn') setInterval(() => {}, 1000);
reader.on('close', () => {
  if (mode === 'stubborn') return;
  const exit = () => { log({ exit: true }); process.exit(0); };
  if (mode === 'slow-exit') setTimeout(exit, 2500); else exit(); // slow-exit: cleanup that outlasts a short reaper
});
reader.on('line', (line) => {
  const message = JSON.parse(line);
  log({ rpc: message });
  const answer = (result) => send({ id: message.id, result });
  const update = (data) => send({ method: 'session/update', params: { sessionId: mode === 'wrong-session' ? 'other-session' : sid, update: data } });
  if (message.method === 'initialize') {
    if (mode === 'malformed') return process.stdout.write('not json\n');
    if (mode === 'large') return process.stdout.write('x'.repeat(9 * 1024 * 1024));
    if (mode === 'crash') return process.exit(2);
    const version = mode === 'version' ? 2 : message.params.protocolVersion;
    negotiated = strategy && message.params.clientCapabilities?._meta?.[historyKey]?.version === 1;
    const sessionCapabilities = strategy || mode === 'legacy-history' ? { delete: {}, close: {}, title: {} } : {};
    const name = mode === 'claude-history' ? '@agentclientprotocol/claude-agent-acp'
      : ['codex-history', 'refuse-history'].includes(mode) ? '@agentclientprotocol/codex-acp' : 'offline-roundtable-fixture';
    return answer({ protocolVersion: version,
      [version === 2 ? 'capabilities' : 'agentCapabilities']: { sessionCapabilities, ...(negotiated ? { _meta: { [historyKey]: { version: mode === 'wrong-version' ? 2 : 1, strategy } } } : {}) },
      [version === 2 ? 'info' : 'agentInfo']: { name, version: '1' }, authMethods: [] });
  }
  if (message.method === 'session/new') {
    if (mode === 'refuse-new') return send({ id: message.id, error: { code: -32602, message: 'Private detail', data: { code: 'SESSION_HISTORY_UNSUPPORTED' } } });
    history = negotiated && message.params._meta?.[historyKey]?.mode && mode !== 'missing-history-ack' ? strategy : null;
    const created = { sessionId: sid, configOptions, ...(history ? { _meta: { [historyKey]: { status: history } } } : {}) };
    if (mode === 'auth') return send({ id: message.id, error: { code: -32000, message: 'Login needed' } });
    if (mode === 'late-new') return setTimeout(() => answer(created), 400);
    if (mode === 'early-wrong-session') {
      const frames = [{ jsonrpc: '2.0', id: message.id, result: { sessionId: sid, configOptions } },
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'another-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wrong session' } } } }];
      return process.stdout.write(frames.map(JSON.stringify).join('\n') + '\n');
    }
    return answer(created);
  }
  if (mode === 'model-dependent' && message.method === 'session/set_config_option' && message.params.value === 'fake-choice') {
    configOptions = [{ ...option, currentValue: 'fake-choice' }, { ...level, currentValue: 'deep', options: [{ value: 'deep', name: 'Deep' }] }];
    return answer({ configOptions });
  }
  if (message.method === 'session/set_config_option') {
    if (mode === 'rejected-choice') return send({ id: message.id, error: { code: -32603, message: 'private fixture detail' } });
    if (mode !== 'unconfirmed') configOptions = configOptions.map((o) => (o.configId ?? o.id) === message.params.configId ? { ...o, currentValue: message.params.value } : o);
    return answer({ configOptions });
  }
  if (['session/delete', 'session/close', 'session/set_title'].includes(message.method)) {
    if (message.params.sessionId !== sid) throw new Error('Wrong session ID');
    if (mode === 'slow-history') return;
    if (mode === 'refuse-history') return send({ id: message.id, error: { code: -32603, message: 'Synthetic metadata failure' } });
    if (mode === 'late-tool') update({ sessionUpdate: 'tool_call', toolCallId: 'late', kind: 'edit' });
    return answer(history ? { _meta: { [historyKey]: { status: history === 'archive-on-close' ? 'archived' : history } } } : {});
  }
  if (message.method === 'session/cancel') {
    if (pending != null) send({ id: pending, result: { stopReason: 'cancelled' } });
    return;
  }
  if (message.method !== 'session/prompt') return;
  pending = message.id;
  if (mode === 'partial-wait') {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial answer' } });
    return;
  }
  if (mode === 'wait') return;
  if (mode === 'permission') return send({ id: 'tool-request', method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'edit', title: 'Edit', kind: 'edit' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
  if (mode === 'filesystem') return send({ id: 'file-request', method: 'fs/read_text_file', params: { sessionId: sid, path: 'never-read' } });
  if (mode === 'tool') return update({ sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit', kind: 'edit', status: 'pending' });
  const prompt = message.params.prompt.map((b) => b.text || '').join('');
  const stance = process.env.ACP_FIXTURE_STANCE || 'opt-1';
  const text = /^You are the chairman/m.test(prompt)
    ? 'RECOMMENDATION: opt-1\nChoose the reversible trial.\nDISSENT: The cost lens preferred waiting.\nKILL_CRITERIA:\n- Stop if the trial exceeds the agreed cost.\nOPEN_QUESTIONS:\n- OPTIONAL: Which metric should be monitored?'
    : `STANCE: ${stance}\nAGREE_WITH: []\nDISAGREE:\n- The rollout cost is uncertain\nNEW:\n- A reversible trial can provide evidence\nASSUMPTIONS:\n- The trial can be reversed`;
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(0, 20) } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(20) } });
  update({ sessionUpdate: 'usage_update', used: 999999, size: 1000000, cost: { amount: 0.01, currency: 'USD' } });
  const usage = mode === 'no-usage' ? {} : { usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cachedReadTokens: 20 } };
  answer({ stopReason: mode === 'truncated' ? 'max_tokens' : 'end_turn', ...usage });
  if (mode === 'tail') process.stdout.write('{"unfinished":');
});
