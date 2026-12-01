import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseSeats, normaliseChairman, moodLine, routeReviewProfiles, MOODS, COLOURS, profileChoicesFor, nextSeatLens, fillMissingSeatLenses, seatSetupIssue } from '../src/seats.js';
import { ADAPTERS } from '../src/adapters/config.js';

const V = ADAPTERS;

test('added and restored seats get distinct editable lenses without changing existing choices', () => {
  const original = [{ vendor: 'claude', lens: 'Evidence and assumptions', mood: 'builder' },
    { vendor: 'codex', lens: '  ', effort: 'low' }, { vendor: 'claude', lens: '' }];
  const filled = fillMissingSeatLenses(original);
  assert.deepEqual(filled[0], original[0]);
  assert.equal(filled[1].effort, 'low');
  assert.equal(original[1].lens, '  ', 'restoring a draft does not mutate its source');
  assert.equal(new Set(filled.map((s) => s.lens.toLowerCase())).size, 3);
  assert.equal(seatSetupIssue(filled), null);
  assert.ok(!filled.some((s) => s.lens === nextSeatLens(filled)));
  assert.ok(nextSeatLens(Array.from({ length: 12 }, (_, i) => ({ lens: `perspective ${i + 1}` }))));
});

test('seat validation identifies the blank or duplicate lens and custom mood without echoing input', () => {
  const seats = [{ vendor: 'claude', lens: 'PRIVATE-MARKER' }, { vendor: 'codex', lens: '' }];
  assert.deepEqual([seatSetupIssue(seats).seatIndex, seatSetupIssue(seats).field], [1, 'lens']);
  assert.throws(() => normaliseSeats(seats, { vendors: V }), (e) => e.status === 400 && e.seatIndex === 1 && e.code === 'SEAT_LENS_REQUIRED');
  seats[1].lens = ' private-marker ';
  assert.equal(seatSetupIssue(seats).code, 'SEAT_LENS_DUPLICATE');
  assert.doesNotMatch(seatSetupIssue(seats).message, /PRIVATE-MARKER|private-marker/);
  seats[1] = { vendor: 'codex', lens: 'cost', mood: 'custom', moodText: '' };
  assert.equal(seatSetupIssue(seats).field, 'moodText');
  assert.throws(() => normaliseSeats([seats[0], { ...seats[1], mood: { preset: 'custom', text: '' } }], { vendors: V }), (e) => e.code === 'SEAT_MOOD_REQUIRED');
  seats[1].moodText = 'Look for a reversible next step.';
  assert.equal(seatSetupIssue(seats), null);
});

test('profile choices keep provider identity, ambiguous accounts and missing setup distinct', () => {
  assert.deepEqual(profileChoicesFor([]).map((p) => [p.name, p.configured]), [['codex', false], ['claude', false], ['agy', false]]);
  const profiles = [{ name: 'codex', provider: 'claude' }, { name: 'a', provider: 'antigravity' }, { name: 'b', provider: 'antigravity' }];
  assert.deepEqual(profileChoicesFor(profiles), [{ name: 'codex', vendor: 'claude', configured: true }, { name: 'a', configured: true }, { name: 'b', configured: true }]);
});

test('two instances of one vendor get their own ids and numbered labels, and their vendor colour', () => {
  const seats = normaliseSeats([
    { vendor: 'codex', lens: 'risk' },
    { vendor: 'codex', lens: 'cost', mood: 'steelman', effort: 'high' },
    { vendor: 'claude', lens: 'customer' },
  ], { vendors: V });
  assert.deepEqual(seats.map((s) => s.id), ['seat-0', 'seat-1', 'seat-2']);
  assert.deepEqual(seats.map((s) => s.label), ['Codex 1', 'Codex 2', 'Claude']);
  // colour by vendor: both Codex seats are olive, Claude is rust
  assert.deepEqual(seats.map((s) => s.colour), ['olive', 'olive', 'rust']);
  assert.deepEqual(seats[0].mood, { preset: 'grill' }, 'grill is the default');
  assert.deepEqual(seats[1].mood, { preset: 'steelman' });
  assert.equal(seats[1].effort, 'high');
  assert.equal(seats[0].effort, undefined);
});

test('lenses must be unique and present; they are the only identity other seats see', () => {
  assert.throws(() => normaliseSeats([{ vendor: 'codex', lens: 'Risk' }, { vendor: 'claude', lens: 'risk' }], { vendors: V }), /share the lens/);
  assert.throws(() => normaliseSeats([{ vendor: 'codex', lens: '' }, { vendor: 'claude', lens: 'x' }], { vendors: V }), /needs a lens/);
  assert.throws(() => normaliseSeats([{ vendor: 'codex', lens: 'only one' }], { vendors: V }), /at least two/);
  assert.throws(() => normaliseSeats([{ vendor: 'nope', lens: 'a' }, { vendor: 'claude', lens: 'b' }], { vendors: V }), /at least two/);
});

test('effort is checked against the vendor list, which the catalogue may widen', () => {
  assert.throws(() => normaliseSeats([{ vendor: 'claude', lens: 'a', effort: 'max' }, { vendor: 'codex', lens: 'b' }], { vendors: V }), /does not accept effort "max"/);
  const seats = normaliseSeats([{ vendor: 'codex', lens: 'a', effort: 'max' }, { vendor: 'codex', lens: 'b' }],
    { vendors: V, efforts: { codex: ['low', 'medium', 'high', 'xhigh', 'ultra', 'max'] } });
  assert.equal(seats[0].effort, 'max');
});

test('a model that takes fewer levels than its vendor narrows the check: Luna stops at max', () => {
  const codex = (model, effort) => normaliseSeats([{ vendor: 'codex', lens: 'a', model, effort }, { vendor: 'codex', lens: 'b' }], { vendors: V });
  assert.throws(() => codex('gpt-6-luna', 'ultra'), /gpt-6-luna does not accept effort "ultra" \(allowed: low, medium, high, xhigh, max\)/);
  assert.equal(codex('gpt-6-luna', 'max')[0].effort, 'max');
  assert.equal(codex('gpt-6.1-sol', 'ultra')[0].effort, 'ultra', 'a model taking every level is unchanged');
  assert.equal(codex('my-typed-model', 'ultra')[0].effort, 'ultra', 'an id the table does not know keeps the vendor\'s levels');
  assert.throws(() => normaliseChairman({ vendor: 'codex', model: 'gpt-6-luna', effort: 'ultra' }, { vendors: V }), /Chairman: .*gpt-6-luna does not accept effort "ultra"/);
});

test('custom mood needs text; unknown presets fall back to grill; moodLine renders each', () => {
  assert.throws(() => normaliseSeats([{ vendor: 'codex', lens: 'a', mood: { preset: 'custom', text: ' ' } }, { vendor: 'codex', lens: 'b' }], { vendors: V }), /custom mood/);
  const [a, b] = normaliseSeats([{ vendor: 'codex', lens: 'a', mood: { preset: 'custom', text: 'Argue as a dentist would.' } }, { vendor: 'codex', lens: 'b', mood: 'bogus' }], { vendors: V });
  assert.equal(moodLine(a.mood), 'Argue as a dentist would.');
  assert.equal(moodLine(b.mood), MOODS.grill);
  assert.equal(moodLine(undefined), MOODS.grill);
  assert.equal(moodLine('contrarian'), MOODS.contrarian);
});

test('colours cycle past the palette and a given colour is kept', () => {
  const six = normaliseSeats(['a', 'b', 'c', 'd', 'e', 'f'].map((l, i) => ({ vendor: 'claude', lens: l, colour: i === 1 ? 'dusk' : undefined })), { vendors: V });
  assert.equal(six[1].colour, 'dusk');
  assert.equal(six[5].colour, COLOURS[5 % COLOURS.length]);
  assert.deepEqual(six.map((s) => s.label), ['Claude 1', 'Claude 2', 'Claude 3', 'Claude 4', 'Claude 5', 'Claude 6']);
});

test('an account profile is optional, validated, and carried on seats and the chairman', () => {
  const [a, b] = normaliseSeats([{ vendor: 'claude', lens: 'a', account: ' work ' }, { vendor: 'claude', lens: 'b' }], { vendors: V });
  assert.equal(a.account, 'work');
  assert.equal(b.account, undefined, 'no profile: the real CLI state directory');
  assert.throws(() => normaliseSeats([{ vendor: 'claude', lens: 'a', account: '../etc' }, { vendor: 'claude', lens: 'b' }], { vendors: V }), /Account profile/);
  assert.equal(normaliseChairman({ vendor: 'codex', account: 'alt' }, { vendors: V }).account, 'alt');
});

test('chairman keeps model and effort, rejects a bad effort, and is null for an unknown vendor', () => {
  assert.deepEqual(normaliseChairman({ vendor: 'agy', model: 'gemini-4-argon-high', effort: 'high' }, { vendors: V }), { vendor: 'agy', colour: 'teal', model: 'gemini-4-argon-high', effort: 'high', account: undefined });
  assert.throws(() => normaliseChairman({ vendor: 'claude', effort: 'ultra' }, { vendors: V }), /Chairman/);
  assert.throws(() => normaliseChairman({ vendor: 'codex', model: 'gpt-6-luna', effort: 'ultra' }, { vendors: V, role: 'Searcher' }), /^Error: Searcher: /, 'the searcher is checked here too, under its own name');
  assert.equal(normaliseChairman({ vendor: 'nope' }, { vendors: V }), null);
});

test('pool keys: the default login is the vendor, a named profile is vendor@profile, a vendor without profiles has one pool', async () => {
  const { poolKey, poolVendor, poolAccount } = await import('../src/seats.js');
  assert.equal(poolKey('codex', undefined), 'codex');
  assert.equal(poolKey('codex', 'work'), 'codex@work');
  assert.equal(poolKey('agy', 'work', false), 'agy', 'no state directory, so no separate pool');
  assert.equal(poolVendor('codex@work:gpt-5'), 'codex');
  assert.equal(poolAccount('codex@work:gpt-5'), 'work');
  assert.equal(poolAccount('codex'), null);
});

test('an API endpoint seat: the URL, model and key variable are checked; its pool is its host; the label names the host', () => {
  const seats = normaliseSeats([
    { vendor: 'api', lens: 'local', endpoint: 'http://localhost:11434/v1/', model: 'llama3' },
    { vendor: 'api', lens: 'hosted', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyEnv: 'DEEPSEEK_API_KEY' },
    { vendor: 'claude', lens: 'risk' },
  ], { vendors: V });
  assert.deepEqual(seats.map((s) => s.label), ['API localhost-11434', 'API api.deepseek.com', 'Claude']);
  assert.deepEqual(seats.map((s) => s.account), ['localhost-11434', 'api.deepseek.com', undefined], 'one pool per host');
  assert.equal(seats[0].endpoint, 'http://localhost:11434/v1', 'trailing slash dropped');
  assert.deepEqual([seats[0].keyEnv, seats[1].keyEnv], [undefined, 'DEEPSEEK_API_KEY']);
  assert.equal(seats[0].colour, 'steel');
  const two = normaliseSeats([{ vendor: 'api', lens: 'a', endpoint: 'http://localhost:11434/v1', model: 'x' }, { vendor: 'api', lens: 'b', endpoint: 'http://localhost:11434/v1', model: 'y' }], { vendors: V });
  assert.deepEqual(two.map((s) => s.label), ['API localhost-11434 1', 'API localhost-11434 2']);
  const bad = (seat, re) => assert.throws(() => normaliseSeats([{ vendor: 'api', lens: 'a', ...seat }, { vendor: 'claude', lens: 'b' }], { vendors: V }), re);
  bad({ model: 'm' }, /needs its endpoint/);
  bad({ endpoint: 'http://localhost:11434/v1' }, /needs a model id/);
  bad({ endpoint: 'http://api.deepseek.com/v1', model: 'm', keyEnv: 'K' }, /plain http only/);
  bad({ endpoint: 'https://api.deepseek.com/v1', model: 'm' }, /needs the name of the environment variable/);
  bad({ endpoint: 'https://api.deepseek.com/v1', model: 'm', keyEnv: 'sk-abc123' }, /NAME of an environment variable/);
  bad({ endpoint: 'https://user:pw@api.deepseek.com/v1', model: 'm', keyEnv: 'K' }, /credentials/);
  bad({ endpoint: 'https://api.deepseek.com/v1?x=1', model: 'm', keyEnv: 'K' }, /without a query/);
  bad({ endpoint: 'ftp://x/v1', model: 'm' }, /http or https/);
  const chair = normaliseChairman({ vendor: 'api', endpoint: 'http://10.0.0.5:8000/v1', model: 'qwen', effort: 'low' }, { vendors: V });
  assert.deepEqual(chair, { vendor: 'api', colour: 'steel', model: 'qwen', effort: 'low', account: '10.0.0.5-8000', endpoint: 'http://10.0.0.5:8000/v1', keyEnv: undefined });
});

test('privateHost and seatKind: plain http stays on this machine or a private network; every card can say CLI or API', async () => {
  const { privateHost, seatKind, hostKey } = await import('../src/seats.js');
  for (const h of ['localhost', '127.0.0.1', '::1', '10.1.2.3', '192.168.0.9', '172.16.5.5', '172.31.0.1', 'fd12::1', 'fe80::1', 'myserver', 'gpu-box.local', 'ollama.internal']) assert.equal(privateHost(h), true, h);
  for (const h of ['api.deepseek.com', '172.32.0.1', '8.8.8.8', '2001:db8::1', 'example.org']) assert.equal(privateHost(h), false, h);
  assert.equal(seatKind(V.claude), 'CLI · subscription');
  assert.equal(seatKind(V.api, 'http://localhost:11434/v1'), 'API · local');
  assert.equal(seatKind(V.api, 'https://api.moonshot.ai/v1'), 'API · pay-per-token');
  assert.match(hostKey('http://[::1]:8080/v1'), /^[a-z0-9][a-z0-9_.-]{0,39}$/, 'an IPv6 host still yields a profile-shaped key');
  assert.equal(hostKey('nonsense'), '');
});

test('private IPv4 prefixes on DNS names never grant HTTP or keyless hosted access', async () => {
  const { checkEndpointUrl, privateHost, seatKind } = await import('../src/seats.js');
  for (const host of ['10.api.example.com', '127.api.example.com', '192.168.api.example.com', '169.254.api.example.com', '172.16.api.example.com', '172.31.api.example.com', '10.0.0.1.example.com', '10.api.example.com.']) {
    assert.equal(privateHost(host), false, host);
    const endpoint = `http://${host}/v1`;
    assert.throws(() => checkEndpointUrl(endpoint), /plain http only/, host);
    assert.throws(() => normaliseSeats([{ vendor: 'api', lens: 'risk', endpoint, model: 'm' }, { vendor: 'claude', lens: 'cost' }], { vendors: V }), /plain http only/);
    assert.throws(() => normaliseChairman({ vendor: 'api', endpoint, model: 'm' }, { vendors: V }), /plain http only/);
    const secure = `https://${host}/v1`;
    assert.equal(checkEndpointUrl(secure), secure, 'HTTPS stays available');
    assert.equal(seatKind(V.api, secure), 'API · pay-per-token');
    assert.throws(() => normaliseChairman({ vendor: 'api', endpoint: secure, model: 'm' }, { vendors: V }), /needs the name of the environment variable/);
  }
  assert.throws(() => checkEndpointUrl('http://%31%30.api.example.com/v1'), /plain http only/, 'URL decoding cannot turn a DNS prefix into a private address');
  for (const host of ['10.0.0.256', '127.999.0.1', '192.168.1.300', '172.16.0.999']) assert.equal(privateHost(host), false, host);
});

test('HTTP endpoint validation preserves canonical private IPs and intentional local names', async () => {
  const { checkEndpointUrl } = await import('../src/seats.js');
  for (const host of ['127.1', '2130706433', '0x7f000001', '0177.0.0.1', '10.1', '192.168.0.9', '172.16.0.1', '172.31.255.255', '169.254.1.1', '[0:0:0:0:0:0:0:1]', '[fd12::1]', '[fe80::1]', 'localhost', 'myserver', 'gpu-box.local', 'ollama.internal']) {
    const endpoint = `http://${host}:8000/v1`;
    assert.equal(checkEndpointUrl(endpoint), new URL(endpoint).href, host);
  }
  for (const host of ['172.15.255.255', '172.32.0.0', '8.8.8.8', '0x08080808', '[2001:db8::1]']) {
    assert.throws(() => checkEndpointUrl(`http://${host}/v1`), /plain http only/, host);
  }
});

test('a hidden mood unlocks only for the board, then runs on the lightest model at the lowest effort', async () => {
  const { HIDDEN_MOODS, hiddenMood, LIGHTEST } = await import('../src/seats.js');
  const { PERSONA_EDITION } = await import('../src/personas.js');
  assert.equal(HIDDEN_MOODS.length, PERSONA_EDITION === 'development' ? 5 : 2);
  for (const h of HIDDEN_MOODS) {
    const code = h.codes[0];
    assert.equal(hiddenMood(`  ${code.toUpperCase()} `)?.art, h.art, 'the code word is matched alone, in any case');
    assert.equal(hiddenMood(`${code} please`), null, 'a sentence that only contains it is an ordinary custom mood');
    const raw = [{ vendor: 'claude', lens: 'risk', model: 'opus', effort: 'high', mood: { preset: 'custom', text: code } },
      { vendor: 'codex', lens: 'cost', model: 'gpt-6-sol', effort: 'high', mood: { preset: 'custom', text: code } }];
    const board = normaliseSeats(raw, { vendors: V, hidden: true });
    assert.deepEqual(board.map((s) => [s.mood.hidden, s.model, s.effort]), [[h.art, LIGHTEST.claude, 'low'], [h.art, LIGHTEST.codex, 'low']]);
    assert.equal(moodLine(board[0].mood), h.text, 'the seat is prompted with the persona, not the code word');
    assert.match(h.text, /STANCE/, 'the persona still keeps the reply format, so the review can parse it');
    const agent = normaliseSeats(raw, { vendors: V });
    assert.deepEqual(agent.map((s) => [s.mood.hidden, s.model, s.effort]), [[undefined, 'opus', 'high'], [undefined, 'gpt-6-sol', 'high']], 'without the board the word is plain custom text');
    assert.equal(moodLine(agent[0].mood), code);
  }
  const { filterReply } = await import('../src/seats.js');
  const stripping = HIDDEN_MOODS.find((h) => h.stripParentheticals);
  assert.ok(stripping, 'one hidden mood cleans its replies in code');
  assert.equal(filterReply({ hidden: stripping.art }, 'AGREE_WITH: []\n- Mrrp mew (a translation)\n- Meow'), 'AGREE_WITH: []\n- Mrrp mew\n- Meow', 'bracketed asides go, the header stays');
  assert.equal(filterReply({ preset: 'grill' }, '- keep (this)'), '- keep (this)', 'every other seat is untouched');
  assert.equal(filterReply({ hidden: stripping.art }, 'a \n (one) b (two) c (unfinished'), 'a b c (unfinished');
});

test('only identifier-shaped key variable preferences survive persistence', async () => {
  const { keyEnvName } = await import('../src/seats.js');
  for (const value of ['EXAMPLE-NOT-A-KEY', 'lowercase', 'X'.repeat(65), {}, null]) assert.equal(keyEnvName(value), '');
  assert.equal(keyEnvName(' EXAMPLE_API_KEY '), 'EXAMPLE_API_KEY');
  assert.equal(keyEnvName('_KEY_2'), '_KEY_2');
});

test('a hidden mood on agy runs the lightest Gemini the account lists', async () => {
  const { lightestModel, LIGHTEST } = await import('../src/seats.js');
  const here = ['gemini-4-argon-low', 'gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'claude-opus-5-5-low', 'gpt-oss-120b-medium'];
  assert.equal(lightestModel('agy', here.map((id) => ({ id }))), 'gemini-3.8-flash-low');
  const current = ['gemini-4-carbon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'];
  assert.equal(lightestModel('agy', current), 'gemini-4-hydrogen-low');
  assert.equal(lightestModel('agy', [...here, ...current]), 'gemini-4-hydrogen-low');
  assert.equal(lightestModel('agy', [...current, 'gemini-3.8-flash-lite-medium']), 'gemini-3.8-flash-lite-medium');
  assert.equal(lightestModel('agy', [...here, 'gemini-3.8-flash-lite-medium', 'gemini-3.8-flash-lite-low']), 'gemini-3.8-flash-lite-low', 'Flash Lite where offered');
  assert.equal(lightestModel('agy', [{ id: 'new-neon' }]), undefined, 'an old Flash fallback may have disappeared');
  assert.equal(lightestModel('codex', [{ id: 'new-sol' }]), undefined, 'a removed Luna is not selected automatically');
  assert.equal(lightestModel('agy', []), LIGHTEST.agy, 'no list yet: the measured default');
  assert.equal(lightestModel('claude', here), LIGHTEST.claude);
});

test('Antigravity preview normalization checks variant IDs for each role and handles an unavailable catalogue', () => {
  const ctx = { vendors: V, models: { agy: [{ id: 'gemini-4-neon-xhigh' }] }, efforts: { agy: ['xhigh'] } };
  const seat = { vendor: 'agy', model: 'gemini-4-neon-xhigh', lens: 'risk', effort: 'xhigh' };
  const invalid = { ...seat, model: 'gemini-4-neon-xhigh-medium' };
  const other = { vendor: 'codex', lens: 'cost' };
  assert.equal(normaliseSeats([seat, other], ctx)[0].model, seat.model);
  assert.throws(() => normaliseSeats([invalid, other], ctx), /Antigravity model.*unavailable/);
  for (const role of ['Chairman', 'Searcher']) assert.throws(() => normaliseChairman(invalid, { ...ctx, role }), /unavailable/);
  assert.throws(() => normaliseChairman(invalid, { ...ctx, models: {} }), /unavailable/);
  assert.throws(() => normaliseChairman({ ...seat, model: 'unlisted' }, ctx), /unavailable/);
  assert.equal(normaliseChairman({ ...seat, model: 'new-id' }, { ...ctx, models: {} }).model, 'new-id');
});

test('named review providers route seats, chairman and caps through saved profiles', () => {
  const profiles = [{ name: 'work', provider: 'codex' }, { name: 'claude', provider: 'claude' }, { name: 'agy', provider: 'antigravity' }];
  const input = { seats: [{ vendor: 'codex', lens: 'risk' }, { vendor: 'agy', lens: 'cost' }], chairman: { vendor: 'claude' }, options: { budget: { codex: { tokens: 50 } } } };
  const plan = routeReviewProfiles(input, profiles);
  assert.deepEqual(plan.seats.map((s) => [s.vendor, s.account]), [['acp', 'work'], ['acp', 'agy']]);
  assert.deepEqual(plan.chairman, { vendor: 'acp', account: 'claude' });
  assert.deepEqual(plan.options.budget, { 'acp@work': { tokens: 50 } });
  assert.deepEqual(input.options.budget, { codex: { tokens: 50 } });
  const budget = { codex: { tokens: 30 }, 'acp@work': { tokens: 50 } };
  assert.deepEqual(routeReviewProfiles({ ...input, options: { research: { vendor: 'codex' }, budget } }, profiles).options.budget, budget);
  assert.throws(() => routeReviewProfiles(input, []), /agentlink add codex/);
  assert.throws(() => routeReviewProfiles(input, [...profiles, { name: 'another', provider: 'codex' }]), /Choose a saved/);
  const direct = { seats: [{ vendor: 'codex', transport: 'cli', account: 'local' }] };
  assert.deepEqual(routeReviewProfiles(direct, []).seats, direct.seats);
  assert.throws(() => routeReviewProfiles({ ...input, seats: [...input.seats, ...direct.seats] }, profiles), /separate caps/);
});
