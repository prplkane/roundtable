import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { safeProgress, progressText, providerHistoryText, deadlineExplanation, researchTimeoutHint } from '../src/progress.js';
import { makeAdapter } from '../src/adapters/common.js';
import { createDebate } from '../src/engine.js';
import { runProcess, liveChildren } from '../src/adapters/spawn.js';

test('saved timings distinguish an overdue record, a measured board gap and an ordinary research timeout', () => {
  const historic = { elapsedMs: 12_366_714, timeoutMs: 480_000, outcome: 'timeout' };
  assert.match(deadlineExplanation('wall-clock', historic), /3 h 18 min after the 8 min call limit.*cannot distinguish/);
  assert.equal(deadlineExplanation('human', historic), '');
  assert.equal(deadlineExplanation('policy', historic), '');
  assert.equal(deadlineExplanation('timeout', { ...historic, elapsedMs: 480_004 }), '');
  assert.deepEqual(safeProgress({ boardGapMs: 'private text' }), {});
  const research = { elapsedMs: 180_003, timeoutMs: 180_000, searches: 6, completedSearches: 6, stage: 'awaiting-answer', outcome: 'timeout' };
  assert.match(researchTimeoutHint(research), /searches finished/);
  assert.match(researchTimeoutHint({ elapsedMs: 180003, timeoutMs: 179999, idleMs: 124232, stage: 'searching', outcome: 'timeout' }), /last reported activity.*2 min 4 s before the timeout/);
  assert.match(researchTimeoutHint({ ...research, boardGapMs: 120_000 }), /clock checks/);
  assert.doesNotMatch(researchTimeoutHint({ ...research, boardGapMs: 120_000 }), /lower research effort/);
});

test('a deadline signal stops just its own CLI and releases the registered child', async () => {
  const abort = new AbortController();
  const tag = 'synthetic-deadline';
  const result = runProcess({ file: process.execPath, prefix: [] }, ['-e', 'setTimeout(() => {}, 30000)'], { tag, signal: abort.signal });
  assert.equal(liveChildren(tag).length, 1);
  abort.abort(Object.assign(new Error('synthetic'), { code: 'TIMEOUT' }));
  await assert.rejects(result, e => e.code === 'TIMEOUT' && e.progress.outcome === 'timeout');
  assert.equal(liveChildren(tag).length, 0);
});

test('transport diagnostics admit only bounded numbers and fixed stages, never provider content', () => {
  const raw = { elapsedMs: 300000, timeoutMs: 300000, firstOutputMs: 2000, idleMs: 290000,
    stdoutBytes: 400, stderrBytes: 0, eventCount: 3, stage: 'reasoning', outcome: 'timeout', reconnects: 2,
    prompt: 'PRIVATE-MARKER', reasoning: 'PRIVATE-MARKER', sessionId: 'PRIVATE-MARKER', tool: 'PRIVATE-MARKER' };
  const safe = safeProgress(raw);
  assert.doesNotMatch(JSON.stringify(safe), /PRIVATE-MARKER|prompt|sessionId|tool/);
  assert.match(progressText(safe), /First output after 2 s.*last 290 s.*reasoning.*reconnected 2 times/);
  assert.match(progressText({ elapsedMs: 100, reconnects: 1 }), /reconnected 1 time and started the answer again/);
  assert.deepEqual(safeProgress({ elapsedMs: -1, eventCount: Infinity, exitCode: '0', stage: 'PRIVATE-MARKER', outcome: 'PRIVATE-MARKER', reconnects: 101 }), {});
  assert.match(progressText({ elapsedMs: 100, stdoutBytes: 0, stderrBytes: 0 }), /No provider output arrived/);
});

test('provider history counts completed attempts once and ignores arbitrary provider strings', () => {
  const attempt = providerHistory => ({ type: 'attempt', progress: { providerHistory } });
  assert.deepEqual(safeProgress({ providerHistory: 'private text' }), {});
  assert.equal(providerHistoryText([attempt('private text')]), '');
  const rows = [attempt('ephemeral'), attempt('archived'), attempt('removed'), attempt('provider-managed'), attempt('unconfirmed'), { ...attempt('removed'), type: 'reply' }];
  assert.equal(providerHistoryText(rows), 'Internal provider chats · 1 never saved to chat history · 1 archived · 1 removed from active history · 1 managed by the provider · 1 with cleanup unconfirmed');
});

test('CLI timeouts distinguish no output and reasoning stalls; complete Codex replies survive a stuck exit', async () => {
  const cases = [
    { prelude: '', stage: 'waiting', known: false },
    { prelude: JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'PRIVATE-MARKER' } }) + '\n', stage: 'reasoning', known: false },
    { prelude: [
      { type: 'item.completed', item: { type: 'agent_message', text: 'PRIVATE-MARKER' } },
      { type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 5 } },
    ].map(JSON.stringify).join('\n') + '\n', stage: 'completed', known: true },
  ];
  try {
    for (const c of cases) {
      process.env.FAKE_SHAPE = 'codex'; process.env.FAKE_SLEEP = '10000'; process.env.FAKE_PRELUDE = c.prelude;
      const run = makeAdapter('codex', { bin: { file: process.execPath, prefix: [path.resolve('test/fixtures/fake-cli.mjs')] } });
      if (c.known) {
        const result = await run('synthetic question', null, { timeoutMs: 1500 });
        assert.equal(result.text, 'PRIVATE-MARKER');
        assert.equal(result.usage.input, 20);
        assert.equal(result.progress.stage, 'completed');
        assert.equal(result.progress.outcome, 'completed');
        assert.equal(result.progress.exitCode, undefined, 'reaped after completion, not a fabricated successful exit');
        continue;
      }
      await assert.rejects(run('synthetic question', null, { timeoutMs: 1500 }), (e) => {
        assert.equal(e.kind, 'timeout');
        assert.equal(e.progress.stage, c.stage);
        assert.equal(e.progress.outcome, 'timeout');
        assert.ok(e.progress.elapsedMs >= 1400);
        assert.equal(!!e.usage, c.known);
        assert.doesNotMatch(JSON.stringify(e.progress) + e.message, /PRIVATE-MARKER/);
        if (c.known) assert.equal(e.usage.input, 20);
        else assert.equal(e.usage, null);
        return true;
      });
    }
  } finally { for (const k of ['FAKE_SHAPE', 'FAKE_SLEEP', 'FAKE_PRELUDE']) delete process.env[k]; }
});

test('Codex completion grace still rejects partial answers, malformed tails and prohibited tools', async () => {
  const answer = { type: 'item.completed', item: { type: 'agent_message', text: 'synthetic answer' } };
  const completed = { type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 5 } };
  const cases = [
    { events: [answer], tail: '', code: 'TIMEOUT' },
    { events: [completed], tail: '', code: 'TIMEOUT' },
    { events: [answer, { type: 'turn.completed' }], tail: '', code: 'TIMEOUT' },
    { events: [answer, completed], tail: '{"type":', code: 'PROVIDER_PROTOCOL' },
    { events: [answer, completed, { type: 'item.started', item: { type: 'command_execution' } }], tail: '', code: 'TOOL_POLICY' },
  ];
  try {
    process.env.FAKE_SHAPE = 'codex'; process.env.FAKE_SLEEP = '10000';
    for (const c of cases) {
      process.env.FAKE_PRELUDE = c.events.map(JSON.stringify).join('\n') + '\n' + c.tail;
      const run = makeAdapter('codex', { completionGraceMs: 100, bin: { file: process.execPath, prefix: [path.resolve('test/fixtures/fake-cli.mjs')] } });
      await assert.rejects(run('q', null, { timeoutMs: 700 }), (e) => e.code === c.code && !e.text);
    }
  } finally { for (const k of ['FAKE_SHAPE', 'FAKE_SLEEP', 'FAKE_PRELUDE']) delete process.env[k]; }
});

test('search and reconnect timeouts retain a useful stage without copying provider text', async () => {
  const cases = [
    { event: { type: 'error', message: 'Reconnecting... 1/5 PRIVATE-MARKER' }, stage: 'reconnecting' },
    { event: { type: 'item.started', item: { id: 'search-1', type: 'web_search', query: 'PRIVATE-MARKER' } }, stage: 'searching', research: { vendor: 'codex', query: 'public question', maxSearches: 1, timeoutMs: 30000 } },
  ];
  try {
    process.env.FAKE_SHAPE = 'codex'; process.env.FAKE_SLEEP = '10000';
    for (const c of cases) {
      process.env.FAKE_PRELUDE = JSON.stringify(c.event) + '\n';
      const run = makeAdapter('codex', { bin: { file: process.execPath, prefix: [path.resolve('test/fixtures/fake-cli.mjs')] } });
      await assert.rejects(run('q', null, { timeoutMs: 700, research: c.research }), (e) => {
        assert.equal(e.kind, 'timeout'); assert.equal(e.progress.stage, c.stage);
        assert.doesNotMatch(JSON.stringify(e.progress) + e.message, /PRIVATE-MARKER/);
        return true;
      });
    }
  } finally { for (const k of ['FAKE_SHAPE', 'FAKE_SLEEP', 'FAKE_PRELUDE']) delete process.env[k]; }
});

test('reconnects are counted into saved progress, the attempt, the reply and the agent state', async () => {
  const reconnect = JSON.stringify({ type: 'error', message: 'Reconnecting... 1/2 PRIVATE-MARKER' }) + '\n';
  try {
    process.env.FAKE_SHAPE = 'codex'; process.env.FAKE_PRELUDE = reconnect + reconnect;
    const run = makeAdapter('codex', { bin: { file: process.execPath, prefix: [path.resolve('test/fixtures/fake-cli.mjs')] } });
    // a recovered stall: the answer is complete and the count stays on it
    const result = await run('synthetic question', null, { timeoutMs: 5000 });
    assert.ok(result.text);
    assert.equal(result.progress.reconnects, 2);
    assert.equal(result.progress.stage, 'completed');
    assert.doesNotMatch(JSON.stringify(result.progress), /PRIVATE-MARKER/);
    assert.match(progressText(result.progress), /reconnected 2 times/);
    // the reconnects used up: the CLI's own idle error is a timeout before the call limit, with the count in its text
    process.env.FAKE_PRELUDE = reconnect + reconnect + JSON.stringify({ type: 'turn.failed', error: { message: 'stream idle timeout PRIVATE-MARKER' } }) + '\n';
    await assert.rejects(run('synthetic question', null, { timeoutMs: 5000 }), (e) => {
      assert.equal(e.kind, 'timeout'); assert.equal(e.progress.reconnects, 2); assert.equal(e.progress.stage, 'provider-error');
      assert.match(e.message, /stalled before completion.*reconnected 2 times/);
      assert.doesNotMatch(JSON.stringify(e.progress) + e.message, /PRIVATE-MARKER/);
      return true;
    });
  } finally { for (const k of ['FAKE_SHAPE', 'FAKE_PRELUDE']) delete process.env[k]; }

  // the engine keeps the count on the attempt row and the reply row, so the ledger and the board see it
  const rows = [];
  const text = 'STANCE: Trial\nAGREE_WITH: []\nDISAGREE:\n- nothing\nNEW:\n- none\nASSUMPTIONS:\n- it holds';
  await createDebate({ fieldNotes: { decision: 'Trial?', options: ['Trial', 'Wait'] }, seats: [{ vendor: 'codex', lens: 'risk' }, { vendor: 'claude', lens: 'cost' }],
    options: { critiqueRounds: 0 }, store: { append: (r) => rows.push(r) }, gate: async () => ({ action: 'continue' }),
    runner: async () => ({ text, usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, thinking: 0, cost: null, ms: 5000 },
      progress: { elapsedMs: 5000, stage: 'completed', outcome: 'completed', reconnects: 1, raw: 'PRIVATE-MARKER' } }),
  }).run();
  for (const type of ['attempt', 'reply']) {
    const saved = rows.filter((r) => r.type === type);
    assert.ok(saved.length >= 2, `${type} rows`);
    for (const r of saved) assert.equal(r.progress.reconnects, 1, `${type} keeps the count`);
  }
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-MARKER/);

  // the agent state names it on a complete reply, not only on a failed one
  const { reviewSnapshot } = await import('../src/snapshot.js');
  const reply = (progress) => ({ seat: { id: 's1', lens: 'risk', vendor: 'codex' }, round: 0, valid: true, stanceKey: 'trial',
    parsed: { agreeWith: [], disagree: [], new: [], assumptions: [] }, progress });
  const state = (progress) => ({ status: 'done', seats: [{ id: 's1' }], rounds: [[reply(progress)]], fieldNotes: { decision: 'Trial?', options: ['Trial', 'Wait'] } });
  const snap = (progress) => reviewSnapshot({ slug: 'synthetic', gen: 1, rebuilt: state(progress), events: [], finished: true }).replies[0];
  assert.equal(snap({ elapsedMs: 5000, stage: 'completed', reconnects: 1 }).reconnects, 1);
  assert.equal(snap({ elapsedMs: 5000, stage: 'completed' }).reconnects, undefined);
});

test('failed attempts and replies save sanitized transport details without a paid timeout retry', async () => {
  const rows = [], calls = [];
  await createDebate({ fieldNotes: { decision: 'Trial?', options: ['Trial', 'Wait'] }, seats: [{ vendor: 'codex', lens: 'risk' }, { vendor: 'claude', lens: 'cost' }],
    options: { critiqueRounds: 0 }, store: { append: (r) => rows.push(r) }, gate: async () => ({ action: 'continue' }),
    runner: async (vendor) => { calls.push(vendor); throw Object.assign(new Error('Timed out.'), { kind: 'timeout', code: vendor === 'codex' ? 'CLI_FAILURE' : 'TIMEOUT', progress: {
      elapsedMs: 300000, stage: 'reasoning', eventCount: 3, raw: 'PRIVATE-MARKER',
    } }); },
  }).run();
  assert.equal(calls.length, 2);
  assert.equal(rows.filter((r) => r.type === 'attempt').length, 2);
  for (const r of rows.filter((r) => ['attempt', 'reply'].includes(r.type))) {
    assert.deepEqual(r.progress, { elapsedMs: 300000, eventCount: 3, stage: 'reasoning' });
    if (r.type === 'attempt') assert.equal(r.usage, null);
    if (r.type === 'reply') { assert.equal(r.timedOut, true); assert.equal(r.state, 'timed-out'); }
  }
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-MARKER/);
});
