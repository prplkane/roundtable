// One static page plus SSE on localhost. The server owns the live debate, the gate and the
// auto-continue timer; the browser only renders events and posts the human's answers.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapters, ADAPTERS, quotaReaders, poolsByAccount } from './adapters/index.js';
import { checkEphemeralCli } from './adapters/common.js';
import { agentLinkBinary, discoverProfile, inspectProfileSession, listProfiles, profileLogin } from './adapters/acp.js';
import { profileHome, killAll, liveChildren, resolveBinary, runProcess, cleanEnv } from './adapters/spawn.js';
import { checkPool, STATUS, endpointLamp, createPreflightCache } from './preflight.js';
import { retired, quotaGroup } from './adapters/models.js';
import { vendorCatalogue } from './adapters/catalogue.js';
import { createDebate, DEFAULTS } from './engine.js';
import { verifyResearchSources } from './source-check.js';
import { normaliseSeats, normaliseChairman, MOODS, COLOURS, poolKey, poolVendor, poolAccount, lightestModel, PROFILE_PROVIDERS, routeReviewProfiles, unavailablePool } from './seats.js';
import { slugFor, openDebateDir, rebuildDebate } from './store.js';
import { exportDebate, validateTarget, decisionRecord } from './export.js';
import { rollup, hasUsableRound } from './engine.js';
import { roundDeltas, updateCalibration, migrateCalibration, CALIBRATION_VERSION, project } from './estimate.js';
import { fakeRunner, fakeQuota } from './fake.js';
import { validateDebateRequest, validateMessage, validateAccept, BODY_LIMIT, LIMITS } from './validate.js';
import { createDiagnostics, diagnosticAction, validateBrowserDiagnostics } from './diagnostics.js';
import { answerMessage } from './review-view.js';
import { createSettingsStore } from './settings.js';
import { createTermsRecord, termsRefusal } from './terms.js';
import { noteRecord, storedNote } from './notes.js';
import { reviewSnapshot, verdictBlock, verdictCandidates, clock } from './snapshot.js';
import { pickFolder } from './folder-picker.js';
import { dataDirectory, legacyHistory, acquireDataLock, checkedHistoryPath, removeHistory, createUsageStore, createHistoryIndex } from './history.js';
import { VERSION } from './version.js';
import { LOCAL_API_VERSION } from './local-server.js';
import { terminalBanner, paintVendor } from './terminal.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'src', 'ui');
const FAKE_CONSENSUS = process.argv.includes('--fake-consensus'); // scripted seats that all agree
const FAKE = process.argv.includes('--fake') || FAKE_CONSENSUS;
// ROUNDTABLE_DEBATES_DIR: where transcripts, calibration and pools live (tests point it at a
// temporary folder so nothing they run teaches the real projection). Scripted seats default to
// their own folder, so a fake debate never sits next to real ones.
const DEBATES_DIR = dataDirectory({ fake: FAKE });
const releaseDataLock = acquireDataLock(DEBATES_DIR);
process.once('exit', releaseDataLock);
// an explicit folder is the person's choice; only the defaults have older places to look in
const legacy = process.env.ROUNDTABLE_DEBATES_DIR ? [] : legacyHistory(DEBATES_DIR, { root: ROOT, fake: FAKE });
for (const { dir, missing } of legacy) console.warn(`Older history remains in ${dir}: ${missing} review${missing === 1 ? '' : 's'} not in ${DEBATES_DIR}. Stop any server using that folder, then move those review folders into ${DEBATES_DIR}; see Local data and backups.`);
const legacyDataDirs = legacy.map((x) => x.dir);
const diagnostics = createDiagnostics(DEBATES_DIR, { mode: FAKE ? 'demo' : 'live', version: VERSION });
diagnostics.write({ code: 'server-start', action: 'startup' });
const PORT = Number(process.env.PORT) || (FAKE ? 4748 : 4747);
// Per-launch capability: every request that changes something carries it. The page gets it in a
// meta tag when it is served; scripts take it from the startup line (ROUNDTABLE_TOKEN).
const TOKEN = randomBytes(16).toString('hex');
const INSTANCE_ID = randomBytes(16).toString('hex');
// Set on the page as an HttpOnly cookie: the browser returns it on the page's own requests, and no
// script, the agent client included, reads it from the page. Part of the board check (fromBoard).
const BOARD_COOKIE = randomBytes(16).toString('hex');
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ORIGINS = new Set([...HOSTS].map((h) => `http://${h}`));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.md': 'text/plain; charset=utf-8' };

const debates = new Map(); // slug -> live debate record
let shuttingDown = false;
let pendingWrites = 0;

// The board's acknowledgment of a vendor's terms notice (config.js terms, src/terms.js). Until it
// is given, nothing reads that vendor's model list or quota in the background; a debate whose
// request carried options.acknowledgeTermsRisk may still call and read it for itself.
const TERMS_FILE = path.join(DEBATES_DIR, FAKE ? '_terms.fake.json' : '_terms.json');
const termsRecord = createTermsRecord(TERMS_FILE, { adapters: ADAPTERS, onError: (e) => {
  diagnostics.write({ code: 'storage-failed', action: 'terms' }, e);
  console.warn('[terms] Settings unreadable; restore the file and restart before saving. Antigravity stays held until then.');
} });
const termsHeld = (vendor, acknowledged = false) => !acknowledged && !termsRecord.acknowledged(vendor);

// Direct catalogues are loaded only for a selected direct connection or searcher.
const emptyModels = async () => [];
const staticCatalogue = await vendorCatalogue({ agyModels: emptyModels, codexModels: emptyModels });
const catalogue = { ...staticCatalogue }, directReads = new Map();
async function directCatalogue(vendor) {
  if (FAKE || !['agy', 'codex'].includes(vendor) || termsHeld(vendor)) return catalogue[vendor];
  if (!directReads.has(vendor)) {
    const read = vendorCatalogue(vendor === 'codex' ? { agyModels: emptyModels } : { codexModels: emptyModels })
      .then((c) => { if (directReads.get(vendor) === read && !termsHeld(vendor)) catalogue[vendor] = c[vendor]; return catalogue[vendor]; })
      .finally(() => { if (directReads.get(vendor) === read && !catalogue[vendor]?.models?.length) directReads.delete(vendor); });
    directReads.set(vendor, read);
  }
  return directReads.get(vendor);
}
const effortsByVendor = () => Object.fromEntries(Object.entries(catalogue).map(([v, c]) => [v, c.efforts]));
const modelsByVendor = () => Object.fromEntries(Object.entries(catalogue).map(([v, c]) => [v, c.models || []]));

let listing;
function profileInventory() {
  if (FAKE) return Promise.resolve({ profiles: Object.entries(PROFILE_PROVIDERS).map(([name, provider]) => ({ name, provider })) });
  listing ??= listProfiles().then((profiles) => ({ profiles })).catch((e) => ({
    profiles: [], error: e.code === 'ENOENT' ? 'Install AgentLink to use saved profiles.' : 'Could not read AgentLink profiles. Run agentlink list.',
  })).finally(() => { listing = null; });
  return listing;
}

async function reviewConnections(raw) {
  const cards = [...(Array.isArray(raw?.seats) ? raw.seats : []), raw?.chairman];
  const named = cards.some((s) => s && Object.hasOwn(PROFILE_PROVIDERS, s.vendor) && s.transport !== 'cli');
  const inventory = named ? await profileInventory() : { profiles: [] };
  if (inventory.error) throw new Error(inventory.error);
  const routed = routeReviewProfiles(raw, inventory.profiles);
  const direct = cards.filter((s) => s?.transport === 'cli').map((s) => s.vendor);
  if (raw?.options?.research) direct.push(raw.options.research.vendor || 'codex');
  await Promise.all([...new Set(direct)].map(directCatalogue));
  return routed;
}

// The quota picture. Baselines: tokens per call per vendor from every transcript on disk.
// Calibration: how much of each vendor window one round took, measured between the quota
// snapshot at one round's start and the next; persisted so the next debate projects from it.
const usageStore = createUsageStore(DEBATES_DIR);
usageStore.sync((e) => {
  diagnostics.write({ code: 'transcript-warning', action: 'startup', line: e.line }, e);
  console.warn(`[transcript] ${e.message}`);
});
const baselines = usageStore.baselines();
// The fake board must never teach the real projection: it measures into its own file.
const CALIB_FILE = path.join(DEBATES_DIR, FAKE ? '_calibration.fake.json' : '_calibration.json');
const calibrationStore = createSettingsStore(CALIB_FILE, { onError: (e) => {
  diagnostics.write({ code: 'storage-failed', action: 'calibration' }, e);
  console.warn('[calibration] Settings unreadable; restore the file and restart before saving.');
} });
let calibration = {};
const saveCalibration = () => { try { calibrationStore.save({ _version: CALIBRATION_VERSION, ...calibration }); } catch (e) { diagnostics.write({ code: 'storage-failed', action: 'calibration' }, e); console.warn('[calibration]', e.message); } };
try {
  const m = migrateCalibration(calibrationStore.value, { subsetVendors: Object.keys(ADAPTERS).filter((v) => ADAPTERS[v].cacheSemantics === 'subset') });
  calibration = m.calibration;
  if (m.dropped.length) { console.log(`[calibration] dropped ${m.dropped.join(', ')}: measured before cached input was counted once`); saveCalibration(); }
} catch { /* none yet */ }
const snapshotQuota = () => JSON.parse(JSON.stringify(quota));

// A remaining-pool figure the user types in for a vendor whose CLI reports no live window (agy
// when its /usage read gives nothing). Kept with its time so the strip can say how old it is, and
// decremented on the board by each debate's weighted tokens at the user's own rate when given.
const POOLS_FILE = path.join(DEBATES_DIR, FAKE ? '_pools.fake.json' : '_pools.json');
const poolStore = createSettingsStore(POOLS_FILE, { onError: (e) => {
  diagnostics.write({ code: 'storage-failed', action: 'pools' }, e);
  console.warn('[pools] Settings unreadable; restore the file and restart before saving.');
} });
let pools = poolStore.value;
function setPool(vendor, body) {
  const remaining = Number(body.remaining);
  if (!ADAPTERS[vendor]) throw new Error('Unknown vendor.');
  if (!Number.isFinite(remaining) || remaining < 0) throw new Error('Remaining must be a finite number of 0 or more.');
  const perToken = body.perToken == null || body.perToken === '' ? null : Number(body.perToken);
  if (perToken != null && !(Number.isFinite(perToken) && perToken >= 0)) throw new Error('Units per token must be a finite number of 0 or more.');
  const next = { ...pools, [vendor]: { remaining, unit: String(body.unit || 'credits').slice(0, 24), perToken, note: String(body.note || '').slice(0, 120), at: Date.now() } };
  poolStore.save(next);
  pools = next;
  for (const d of debates.values()) if (activeDebate(d) || d.clients.size) push(d, { type: 'pool', vendor, pool: pools[vendor] });
  return pools[vendor];
}

// Round r of debate d is over (the next round started, or the debate stopped): compare the
// vendor windows now with those at the round's start, against the tokens that round spent.
function settleRound(d, r) {
  if (r < 0 || !d.qAtRound[r] || d.settled.has(r)) return;
  d.settled.add(r);
  const prev = d.qAtRound[r], next = snapshotQuota();
  // Tokens per vendor, and per vendor:model when every seat of that vendor in the round ran one
  // model (a window delta cannot be split between two models in the same round).
  // keyed by pool (seats.poolKey): two profiles of one vendor draw from two windows
  const tokens = {}, models = {}, unknown = new Set();
  for (const e of d.events) {
    if (e.type !== 'attempt' || e.round !== r || e.kind === 'verdict') continue;
    const pool = keyOf(e.seat.vendor, e.seat.account);
    if (!e.usage) { unknown.add(pool); continue; }
    const t = (e.usage.input || 0) + (e.usage.cacheRead || 0) + (e.usage.cacheWrite || 0) + (e.usage.output || 0);
    tokens[pool] = (tokens[pool] || 0) + t;
    (models[pool] ??= new Set()).add(e.seat.model || 'default');
  }
  let changed = false;
  for (const [pool, t] of Object.entries(tokens)) {
    if (unknown.has(pool)) continue; // a partial token count cannot calibrate the window's move
    const { deltas, keys } = roundDeltas(prev[pool], next[pool], pool, models[pool]);
    if (!deltas.length) continue;
    for (const key of keys) calibration = updateCalibration(calibration, key, deltas, t);
    changed = true;
    for (const key of keys) for (const x of debates.values()) if (activeDebate(x) || x.clients.size) push(x, { type: 'calibration', vendor: pool, key, windows: calibration[key], round: r, tokens: t, deltas });
  }
  if (changed) saveCalibration();
}

// At the end of a debate the separately read vendors (codex, agy) have usually not been re-read
// since their last reply, so the last round is settled only after one fresh read of each such vendor.
async function settleLast(d, r) {
  const pools = new Set(d.events.filter((e) => e.type === 'reply' && e.round === r).map((e) => keyOf(e.seat.vendor, e.seat.account)));
  await Promise.all([...pools].map((k) => refreshQuota(k, { acknowledged: d.termsAcknowledged })));
  settleRound(d, r);
}

function watchRounds(d, payload) {
  if (payload.type === 'round-start') { settleRound(d, payload.round - 1); d.qAtRound[payload.round] = snapshotQuota(); }
  if (payload.type === 'stopped') settleLast(d, payload.rounds - 1).catch((e) => console.warn('[calibration]', e.message));
}

// Every event carries an id (generation:index) so a board that reconnects sends Last-Event-ID
// and gets only what it missed. A record rebuilt from disk after a restart has a new generation,
// so such a board gets the whole list again and resets on its `started` event.
function sseLine(d, i, replayed = false) { return `id: ${d.gen}:${i}\ndata: ${JSON.stringify(replayed ? { ...d.events[i], replayed: true } : d.events[i])}\n\n`; }
function push(d, event) {
  let code;
  if (event.cancelReason) code = 'call-cancelled';
  else if ((event.type === 'attempt' || event.type === 'research') && event.errorKind) code = 'provider-failed';
  else if ((event.type === 'reply' && event.valid === false) || (event.type === 'verdict' && event.failed)) code = event.failed && event.errorKind !== 'format' ? 'provider-failed' : 'reply-invalid';
  else if (event.type === 'reprompt') code = 'reply-invalid';
  else if (event.type === 'error') code = 'engine-failed';
  else if (event.type === 'export-failed') code = 'export-failed';
  else if (event.type === 'transcript-warning') code = 'transcript-warning';
  else if (event.type === 'budget') code = 'provider-failed';
  if (code && !event.diagnostic) {
    const diagnostic = diagnostics.write({ code, action: event.type === 'export-failed' ? 'export' : 'events',
      vendor: event.seat?.vendor, kind: event.errorKind || (event.type === 'budget' ? 'budget' : undefined), cancelReason: event.cancelReason, round: event.round, line: event.line,
      progress: event.progress, systemCode: event.systemCode });
    event = { ...event, diagnostic };
  }
  d.events.push(event);
  const line = sseLine(d, d.events.length - 1);
  for (const res of d.clients) res.write(line);
}
function replayFrom(d, lastEventId) {
  const m = /^(\d+):(\d+)$/.exec(lastEventId || '');
  return m && Number(m[1]) === d.gen ? Number(m[2]) + 1 : 0;
}

// Active engines and connected boards are never evicted. Inactive replay bodies are bounded;
// summaries have a separate small cache and never require keeping the transcript in memory.
function pruneReplays(keep = null) {
  for (const [id, d] of debates) {
    if (debates.size <= 32) break;
    if (d !== keep && !activeDebate(d) && !d.clients.size) debates.delete(id);
  }
}

function recoverFailed(d) {
  if (!d.needsRecovery) return;
  const warnings = [];
  const store = openDebateDir(DEBATES_DIR, d.slug, { create: false });
  const rb = store && rebuildDebate(store.readTranscript({ onWarning: (w) => warnings.push(w) }));
  if (!rb) throw new Error('The saved review needs repair before it can resume.');
  d.store = store;
  d.debate = null; d.rebuilt = rb; d.finished = rb.finished; d.interrupted = !rb.finished;
  d.needsRecovery = false; d.gen = Date.now(); d.events = [];
  for (const event of rb.events) push(d, { ...event, replayed: true });
  for (const warning of warnings) push(d, { ...warning, type: 'transcript-warning' });
}

// A slug the server does not hold in memory (after a restart): rebuild the record from its
// transcript. Finished debates replay read-only; an unfinished one is marked interrupted and
// can be resumed through POST .../resume.
function loadDebate(slug) {
  if (!/^[a-z0-9-]+$/.test(slug)) return null;
  const store = openDebateDir(DEBATES_DIR, slug, { create: false });
  if (!store) return null;
  const warnings = [];
  const rebuilt = rebuildDebate(store.readTranscript({ onWarning: (w) => warnings.push(w) }));
  if (!rebuilt) return null;
  rebuilt.events.splice(1 + rebuilt.recoveryWarnings.length, 0, ...warnings.map((w) => ({ ...w, type: 'transcript-warning' })));
  const d = { slug, gen: Date.now(), events: [...rebuilt.events], clients: new Set(), pending: null, timer: null, store, qAtRound: {}, settled: new Set(), rebuilt, interrupted: !rebuilt.finished, finished: rebuilt.finished };
  for (const [vendor, q] of Object.entries(quota)) push(d, { type: 'quota', vendor, quota: q });
  for (const [key, windows] of Object.entries(calibration)) push(d, { type: 'calibration', vendor: key.split(':')[0], key, windows });
  for (const [vendor, pool] of Object.entries(pools)) push(d, { type: 'pool', vendor, pool });
  debates.set(slug, d);
  pruneReplays(d);
  console.log(`[${slug}] loaded from disk: ${rebuilt.finished ? 'finished' : `interrupted after round ${rebuilt.nextRound - 1}`}`);
  return d;
}

// Continue an interrupted debate: the engine is recreated from the field-notes row (seats with
// their recorded session ids, used when memory is 'resume') and runs from the first incomplete
// round. A message belongs to the last complete round, or precedes round zero if none completed.
async function resumeDebate(d, body = {}) {
  recoverFailed(d);
  if (!d.interrupted) throw new Error(d.finished ? 'This debate is finished.' : 'This debate is running.');
  const rb = d.rebuilt;
  if (!FAKE && rb.options?.providerHistory === 'require-ephemeral') {
    // Recovery reuses saved evidence and never launches the searcher again.
    await checkProviderSessions([...rb.seats, rb.chairman].filter(s => s && !unavailablePool(rb.down, s, limitGroupFor)), rb.options.providerHistory);
    if (!d.interrupted || debates.get(d.slug) !== d) throw new Error('This review changed while checking provider sessions. Refresh its status.');
  }
  prepareTranscript(d);
  const message = String(body.message || '').trim();
  if (message) {
    const round = rb.nextRound - 1;
    const row = { type: 'human', round, ...noteRecord({ text: message, source: body.source }) };
    d.store.append(row);
    (round < 0 ? rb.initialNotes : (rb.humanNotes[round] ??= [])).push(storedNote(row));
    push(d, row);
  }
  d.interrupted = false;
  attachEngine(d, { fieldNotes: rb.fieldNotes, seats: rb.seats, chairman: rb.chairman, options: { ...DEFAULTS, ...(rb.options || {}) }, resume: { rounds: rb.rounds, humanNotes: rb.humanNotes, initialNotes: rb.initialNotes, ledger: rb.ledger, policyFailures: rb.policyFailures, down: rb.down, research: rb.research, deadlineAt: rb.deadlineAt } });
  console.log(`[${d.slug}] resumed from round ${rb.nextRound}`);
}

// The human's decision, kept apart from the chairman's recommendation: an `accepted` row, and
// the record re-exported where the field notes asked for one.
function acceptDecision(d, body) {
  if (!d.finished) throw new Error('Accept after the debate has finished.');
  const rb = rebuildDebate(d.store.readTranscript());
  const { option, note } = validateAccept(body, rb.fieldNotes.options);
  prepareTranscript(d);
  const row = { type: 'accepted', option, note, t: new Date().toISOString() };
  d.store.append(row);
  push(d, row);
  if (rb.fieldNotes.exportTo) autoExport(d, rb.fieldNotes.exportTo);
  return { ok: true, option };
}

// Pre-flight for the seat lamps: per pool key, the binary, the CLI's own login status and the
// quota, with no model call. GET reads snapshots only. Authenticated refreshes share bounded
// work and cache results for a minute (a quota read spawns the codex app-server).
const preflightCache = createPreflightCache({ check: (key) => {
  const vendor = poolVendor(key), account = poolAccount(key);
  return checkPool({ vendor, account, key }, {
    resolve: (v) => (FAKE ? true : resolveBinary(ADAPTERS[v].binary, ADAPTERS[v].npmBin)),
    status: loginStatus,
    quota: async (k) => { if (readers[vendor]) await refreshQuota(k); return quota[k] || null; },
  });
} });
async function loginStatus(vendor, account) {
  if (FAKE) return true;
  const s = STATUS[vendor];
  if (!s) return (await directCatalogue(vendor))?.models?.length ? true : null; // agy: its model list answered
  const home = account && ADAPTERS[vendor].home ? { env: ADAPTERS[vendor].home.env, dir: profileHome(vendor, account) } : null;
  try {
    const r = await runProcess(resolveBinary(ADAPTERS[vendor].binary, ADAPTERS[vendor].npmBin), s.args, { env: cleanEnv(home), timeoutMs: 20_000 });
    const loggedIn = s.read(r.stdout, r.stderr);
    return s.plan ? { loggedIn, plan: loggedIn ? s.plan(r.stdout) : null } : loggedIn;
  } catch (e) { diagnostics.write({ code: 'status-failed', action: 'preflight', vendor }, e); return null; }
}
// endpoints: { [key]: { url, keyEnv } } for API pools, from the board (POST only: it names a
// variable of this process, so the launch token is required). No request leaves this server
// for an endpoint pool (preflight.js endpointLamp).
async function preflight(keys, { refresh = false, fresh = false, endpoints = {} } = {}) {
  const inventory = refresh && !FAKE && keys.some((key) => poolVendor(key) === 'acp') ? await profileInventory() : null;
  return Promise.all(keys.map(async (key) => {
    const vendor = poolVendor(key), account = poolAccount(key);
    if (!Object.hasOwn(ADAPTERS, vendor)) return { key, state: 'danger', kind: 'missing', note: `unknown vendor ${vendor}` };
    if (ADAPTERS[vendor].kind === 'acp') {
      // No bridge is started or installed by a background readiness check.
      if (FAKE) return { key, vendor, account, installed: null, loggedIn: null, quota: null, state: 'ok', kind: 'demo', note: 'Scripted demo; no AgentLink or vendor process is used' };
      try {
        agentLinkBinary();
        if (inventory && account && !inventory.error && !inventory.profiles.some((p) => p.name === account)) {
          const setup = Object.hasOwn(PROFILE_PROVIDERS, account) ? ` Run agentlink add ${account} --provider ${PROFILE_PROVIDERS[account]}.` : ' Choose a saved profile.';
          return { key, vendor, account, installed: true, loggedIn: null, quota: null, state: 'danger', kind: 'missing', note: `AgentLink profile "${account}" is missing.${setup}` };
        }
        const auth = inventory && !inventory.error && account ? await profileLogin(account) : 'unknown';
        if (auth === 'login-required') return { key, vendor, account, installed: true, loggedIn: false, quota: null, state: 'danger', kind: 'auth',
          note: `Login required. Run agentlink login ${account} in a terminal, then refresh status.` };
        if (auth === 'access-verified') return { key, vendor, account, installed: true, loggedIn: true, quota: null, state: 'ok', kind: null,
          note: 'Antigravity returned the models available to this account. Quota is unknown.' };
        return { key, vendor, account, installed: true, loggedIn: null, quota: null, state: 'warn', kind: 'unknown',
          note: !account ? 'Choose a saved AgentLink profile' : inventory?.error || (inventory ? (auth === 'credentials-present' ? 'Local credentials present. Provider access and quota are unverified.' : 'Saved AgentLink profile. Sign-in and quota are unverified.') : 'Refresh status to check this AgentLink profile.') };
      } catch (e) { return { key, vendor, account, installed: false, loggedIn: null, quota: null, state: 'danger', kind: 'missing', note: e.message }; }
    }
    if (ADAPTERS[vendor].kind === 'api') {
      const ep = refresh ? endpoints[key] || {} : {};
      const url = typeof ep.url === 'string' ? ep.url.slice(0, 500) : '', keyEnv = typeof ep.keyEnv === 'string' ? ep.keyEnv.slice(0, 64) : null;
      return { key, vendor, account, installed: true, loggedIn: null, plan: null, quota: null, ...endpointLamp({ url, keyEnv: keyEnv || null, keySet: !!(keyEnv && process.env[keyEnv]) }) };
    }
    // not even a status check before the person acknowledges the vendor's terms notice
    if (termsHeld(vendor)) return { key, vendor, account, installed: null, loggedIn: null, plan: null, quota: null, state: 'warn', kind: 'terms',
      note: `held: nothing is sent to ${ADAPTERS[vendor].binary} until you acknowledge ${ADAPTERS[vendor].label}'s terms notice on its card` };
    return refresh ? preflightCache.refresh(key, { fresh }) : preflightCache.read(key);
  }));
}

// The debates on disk, newest first, summarised for the setup screen's list: the same status and
// pick the decision record would carry, plus whether this server is running it now.
function activeDebate(d) {
  return !!d && (d.synthesizing || !d.finished && !d.interrupted && d.debate?.state.status !== 'error' || liveChildren(d.slug).length > 0);
}
const historyIndex = createHistoryIndex(DEBATES_DIR, { onWarning: (e, slug) => {
  diagnostics.write({ code: 'transcript-warning', action: 'history', line: e.line }, e);
  console.warn(`[list] ${slug}: ${e.message}`);
} });
async function listDebates() {
  return (await historyIndex.list()).map(({ usage: u, finished, ...row }) => {
    if (row.state === 'corrupt') return row;
    const state = activeDebate(debates.get(row.slug)) ? 'running' : finished ? 'finished' : 'interrupted';
    return { ...row, state, status: state === 'finished' ? row.status : state,
      tokens: u.tokenCoverage?.reported === 0 && !(u.input + u.cacheRead + u.cacheWrite + u.output) ? null : u.input + u.cacheRead + u.cacheWrite + u.output,
      tokensPartial: !!(u.tokenCoverage && u.tokenCoverage.reported < u.tokenCoverage.of),
      cost: u.cost, costPartial: !!(u.costCoverage && u.costCoverage.reported < u.costCoverage.of) };
  });
}

function deleteSessions(ids, finishedOnly = false) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || new Set(ids).size !== ids.length)
    throw Object.assign(new Error('Choose between 1 and 1,000 distinct saved sessions.'), { status: 400 });
  // Validate the entire selection before changing anything. No await between these checks
  // and removal: a queued Resume or Write request cannot become active halfway through.
  const records = ids.map((id) => {
    checkedHistoryPath(DEBATES_DIR, id);
    const d = debates.get(id) || loadDebate(id);
    if (!d) throw Object.assign(new Error('This saved session was not found. Refresh history.'), { status: 404 });
    if (activeDebate(d)) throw Object.assign(new Error('This session is still running or waiting for input. Stop it before deleting it.'), { status: 409 });
    if (finishedOnly && !d.finished) throw Object.assign(new Error('The selection includes an unfinished session. Refresh history and try again.'), { status: 409 });
    const rows = d.store.readTranscript();
    return { d, rows };
  });
  for (const { d, rows } of records) usageStore.record(d.slug, rows);
  usageStore.save(true); // a failed statistics write must prevent deletion
  Object.assign(baselines, usageStore.baselines());
  for (const { d } of records) {
    removeHistory(DEBATES_DIR, d.slug);
    historyIndex.invalidate(d.slug);
    push(d, { type: 'deleted' });
    for (const client of d.clients) client.end();
    d.clients.clear(); clearTimeout(d.timer); debates.delete(d.slug);
  }
  return { deleted: ids, usage: usageStore.summary(FAKE) };
}

// A finished debate whose verdict was skipped, failed or never written: run the chairman alone,
// from the transcript (so it works after a restart), under the budget. The new verdict row
// supersedes the old one.
// body.chairman (optional): write it with another vendor, for example when the first chairman's
// quota ran out. Checked like the setup screen's chairman.
async function synthesizeDebate(d, body = {}) {
  recoverFailed(d);
  if (!d.finished) throw new Error(d.interrupted ? 'This debate was interrupted; resume it first.' : 'This debate is still running.');
  if (d.synthesizing) throw new Error('The verdict is being written.');
  const rb = rebuildDebate(d.store.readTranscript());
  if (rb.synthesis === 'done') throw new Error('This debate already has its verdict.');
  if (!hasUsableRound(rb.rounds, rb.seats.length)) throw new Error('No usable replies were collected. Start a new review before requesting a verdict.');
  let chairman = rb.chairman;
  if (body.choice != null) {
    if (body.chairman) throw new Error('Specify either a saved chairman choice or a chairman configuration.');
    chairman = verdictCandidates(rb).find(([id]) => id === body.choice)?.[1];
    if (!chairman) throw new Error('Choose a chairman from the current verdictChoices.');
  }
  if (body.chairman) {
    for (const k of ['vendor', 'model', 'effort', 'account', 'keyEnv', 'endpoint']) if (body.chairman[k] != null && (typeof body.chairman[k] !== 'string' || body.chairman[k].length > (k === 'endpoint' ? 500 : 200))) throw new Error(`chairman ${k}: text of at most ${k === 'endpoint' ? 500 : 200} characters`);
    chairman = normaliseChairman(body.chairman, { vendors: ADAPTERS, efforts: effortsByVendor(), models: modelsByVendor() });
    if (!chairman) throw new Error('chairman vendor: one of ' + Object.keys(ADAPTERS).join(', '));
  }
  chairman ??= rb.seats[0];
  const blocked = verdictBlock(rb, chairman, baselines, limitGroupFor);
  if (blocked) throw new Error(blocked);
  const options = { ...DEFAULTS, ...rb.options };
  if (body.chairmanTimeoutMs != null) {
    const [min, max] = LIMITS.chairmanTimeoutMs;
    if (!Number.isInteger(body.chairmanTimeoutMs) || body.chairmanTimeoutMs < min || body.chairmanTimeoutMs > max) throw new Error(`Chairman timeout must be ${min} to ${max} milliseconds.`);
    options.chairmanTimeoutMs = body.chairmanTimeoutMs;
  }
  if (!FAKE && rb.options?.providerHistory === 'require-ephemeral') {
    await checkProviderSessions([chairman], rb.options.providerHistory);
    if (!d.finished || d.synthesizing || debates.get(d.slug) !== d || rebuildDebate(d.store.readTranscript()).synthesis === 'done') throw new Error('This review changed while checking the chairman. Refresh its status.');
  }
  prepareTranscript(d);
  d.synthesizing = true;
  d.finished = false;
  attachEngine(d, { fieldNotes: rb.fieldNotes, seats: rb.seats, chairman, options, synthesisOnly: true,
    resume: { rounds: rb.rounds, humanNotes: rb.humanNotes, initialNotes: rb.initialNotes, ledger: rb.ledger, policyFailures: rb.policyFailures, down: rb.down, research: rb.research, stopReason: rb.stopReason } });
  console.log(`[${d.slug}] writing the verdict`);
}

// Remaining quota is per account, not per debate: one snapshot per pool key (`codex`, or
// `codex@work` for a named profile; seats.poolKey), shared by every board. Each vendor's is
// read separately (readers): claude and agy with -p /usage, codex through its app-server; agy's
// comes in groups of windows per model, and a claude reply's own figure stands in when a read fails.
const quota = {}; // pool key -> { windows, plan, at, groups? }
const readers = FAKE ? { claude: async () => fakeQuota('claude'), codex: async () => fakeQuota('codex'), agy: async () => fakeQuota('agy') } : quotaReaders;
const limitGroupFor = (seat) => quotaGroup(quota[keyOf(seat.vendor, seat.account)]?.groups, seat.model);
const keyOf = (vendor, account) => poolKey(vendor, account, poolsByAccount(ADAPTERS[vendor]));
// A vendor whose CLI is not on PATH gets no quota read and no startup line: a CLI that is not
// here is not a failed read. Demo mode seats every vendor with scripted replies.
const installed = (vendor) => { if (FAKE || ADAPTERS[vendor]?.kind !== 'cli') return true; try { resolveBinary(ADAPTERS[vendor].binary, ADAPTERS[vendor].npmBin); return true; } catch { return false; } };

function setQuota(key, q) {
  if (!q) return;
  quota[key] = q;
  for (const d of debates.values()) if (activeDebate(d) || d.clients.size) push(d, { type: 'quota', vendor: key, quota: q });
}

// One read per pool at a time: a read asked for while one is running shares its result.
// acknowledged: the debate asking carried options.acknowledgeTermsRisk (termsHeld).
const reading = new Map();
function refreshQuota(key, { acknowledged = false } = {}) {
  const vendor = poolVendor(key), account = poolAccount(key);
  // a reader that stopped itself (agy's latch, quota.js) said why once; no read, no repeat
  if (!readers[vendor] || readers[vendor].stopped?.() || termsHeld(vendor, acknowledged) || !installed(vendor)) return Promise.resolve(null);
  if (reading.has(key)) return reading.get(key);
  // The readers resolve null on every failure (timeout, spawn error, no result) rather than
  // throwing, so say so here or a dead read is invisible on the console. Resolves to the figure
  // read, or null.
  const p = (async () => {
    try {
      const q = await readers[vendor]({ home: account ? profileHome(vendor, account) : null });
      if (!q) { diagnostics.write({ code: 'status-failed', action: 'quota', vendor }); console.warn(`[quota] ${paintVendor(ADAPTERS[vendor], { text: key })}: no figure (not logged in, or the read failed or timed out); the strip keeps the last one`); }
      setQuota(key, q);
      return q;
    } catch (e) { diagnostics.write({ code: 'status-failed', action: 'quota', vendor }, e); console.error(`[quota] ${key}: ${e.message}`); return null; } finally { reading.delete(key); }
  })();
  reading.set(key, p);
  return p;
}

function answerGate(d, answer) {
  if (!d.pending) return false;
  clearTimeout(d.timer); d.timer = null;
  const { resolve } = d.pending;
  d.pending = null;
  push(d, { type: 'gate-closed', action: answer.action });
  resolve(answer);
  return true;
}

// Every attended window is bounded. Extending it never answers a question or adds a note.
function scheduleGate(d, duration, extended = false) {
  clearTimeout(d.timer);
  const pending = d.pending;
  const deadline = Math.min(Math.max(Date.now() + duration, extended ? pending.autoContinueAt || 0 : 0), pending.info.deadlineAt ?? Infinity);
  pending.autoContinueAt = deadline;
  push(d, { type: 'countdown', deadline, extended });
  d.timer = setTimeout(() => {
    if (d.pending !== pending) return;
    const expired = Date.now() >= (pending.info.deadlineAt ?? Infinity);
    answerGate(d, { action: expired ? 'stop' : 'continue', reason: expired ? 'wall-clock' : 'input-timeout' });
  }, Math.max(0, deadline - Date.now()));
  return deadline;
}

// Opt browser requests into hidden-mood shortcuts; ordinary agent requests keep custom text.
// This is a UI distinction, not an authorization boundary: a custom client can obtain the cookie
// and forge these headers. The launch token and Host/Origin checks still protect every write.
const cookie = (req, name) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
let pickingFolder = false;
const fromBoard = (req) => cookie(req, 'rt_board') === BOARD_COOKIE && ORIGINS.has(req.headers.origin || '') && req.headers['sec-fetch-site'] === 'same-origin';
async function prepareDebate(raw, { board = false } = {}) {
  const body = validateDebateRequest(raw, { adapters: ADAPTERS });
  const fieldNotes = body.fieldNotes;
  if (fieldNotes.exportTo) fieldNotes.exportTo = validateTarget(fieldNotes.exportTo, { forbid: [DEBATES_DIR] }); // checked up front, not when the verdict lands
  const seats = normaliseSeats(body.seats, { vendors: ADAPTERS, efforts: effortsByVendor(), models: modelsByVendor(), hidden: board });
  // a retired model fails its first call: refuse it here, with what to use instead
  for (const s of [...seats, ...(body.chairman ? [body.chairman] : [])]) {
    const r = s?.model && retired(s.vendor, String(s.model).trim());
    if (r) throw new Error(`${ADAPTERS[s.vendor].label} retired ${s.model} (${r.date}); use ${r.instead}.`);
  }
  const chairman = normaliseChairman(body.chairman, { vendors: ADAPTERS, efforts: effortsByVendor(), models: modelsByVendor() });
  // the board sends acknowledgeTermsRisk once the person has acknowledged on a card; an agent must send it
  const unacknowledged = FAKE ? null : termsRefusal([...seats, chairman, body.options.research], body.options, ADAPTERS);
  if (unacknowledged) throw unacknowledged;
  if (!FAKE && !body.options.allowLimitedIsolation && [...seats, chairman, body.options.research].some((s) => s && ADAPTERS[s.vendor]?.limitedIsolation)) {
    // the board sends this whenever a card it shows runs on Antigravity; an agent must send it
    throw Object.assign(new Error('Antigravity and ACP profiles cannot be fully isolated. Send options.allowLimitedIsolation: true once the person accepts the selected provider limits, or choose another provider.'), { status: 400 });
  }
  const options = { ...DEFAULTS, ...body.options };
  // the board always names the searcher's settings, even "default"; an agent may leave them out
  const named = ['model', 'effort', 'account'].some((k) => raw?.options?.research && Object.hasOwn(raw.options.research, k));
  if (options.research) options.research = searcherSettings(options.research, named);
  if (!FAKE) await checkProviderSessions([...seats, chairman, options.research], options.providerHistory);
  return { fieldNotes, seats, chairman, options };
}

async function checkProviderSessions(participants, mode) {
  const checks = new Map(), direct = new Set();
  for (const s of participants.filter(Boolean)) {
    if (s.vendor !== 'acp') {
      if (mode === 'require-ephemeral') {
        const adapter = ADAPTERS[s.vendor];
        if (!adapter?.ephemeralHelp) throw new Error(`${adapter?.label || s.vendor} cannot confirm a non-saving session. Choose a compatible provider or change the provider chat history setting.`);
        direct.add(adapter);
      }
      continue;
    }
    if (mode !== 'require-ephemeral' && !s.model && !s.effort) continue;
    const key = JSON.stringify([s.account, s.model || '']);
    if (!checks.has(key)) checks.set(key, { account: s.account, model: s.model || '', efforts: new Set() });
    if (s.effort) checks.get(key).efforts.add(s.effort);
  }
  await Promise.all([...direct].map(adapter => checkEphemeralCli(adapter)));
  await Promise.all([...checks.values()].map(async ({ account, model, efforts }) => {
    const cat = await readProfileChoices(account, () => inspectProfileSession(account, model, {}, mode === 'require-ephemeral' ? mode : 'prefer-ephemeral'));
    if (model && !cat.models.some((m) => m.id === model)) throw new Error(`AgentLink profile ${account} no longer offers model ${model}. Refresh profile models or choose the profile default.`);
    for (const effort of efforts) {
      if (!cat.efforts.includes(effort)) throw new Error(`AgentLink profile ${account} does not offer effort ${effort} for ${model || 'its default model'}. Refresh profile models.`);
    }
  }));
}

// A catalogue or setup check has sent no review prompt. Use the profile's own login
// probe to explain a rejected selection, keeping raw bridge errors out of client replies.
async function readProfileChoices(account, load) {
  try { return await load(); }
  catch (error) {
    if (error.status || !['CLI_FAILURE', 'ACP_UNSUPPORTED'].includes(error.code)) throw error;
    const signIn = error.kind === 'auth' || await profileLogin(account) === 'login-required';
    const message = signIn ? `AgentLink profile ${account} needs sign-in. Run agentlink login ${account} in a terminal, then retry.`
      : `AgentLink could not confirm the model choices for ${account}. Check agentlink status ${account} and agentlink models ${account} before retrying.`;
    throw Object.assign(new Error(message, { cause: error }), { status: 400, code: error.code, kind: signIn ? 'auth' : error.kind });
  }
}

// The searcher runs on its own settings, checked like the chairman's. A request that names none
// gets its vendor's lightest model at low effort: finding and quoting sources needs little reasoning.
function searcherSettings(research, named) {
  const v = research.vendor;
  const efforts = effortsByVendor()[v] || ADAPTERS[v].effortLevels || [];
  const s = normaliseChairman({ vendor: v, model: named ? research.model : lightestModel(v, modelsByVendor()[v]), effort: named ? research.effort : efforts.includes('low') ? 'low' : undefined, account: research.account }, { vendors: ADAPTERS, efforts: effortsByVendor(), models: modelsByVendor(), role: 'Searcher' });
  const gone = s.model && retired(v, s.model);
  if (gone) throw Object.assign(new Error(`Searcher: ${ADAPTERS[v].label} retired ${s.model} (${gone.date}); use ${gone.instead}.`), { status: 400 });
  const { model, effort, account, ...rest } = research;
  return { ...rest, ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), ...(s.account ? { account: s.account } : {}) };
}

function startDebate({ fieldNotes, seats, chairman, options }) {
  const slug = slugFor(fieldNotes.decision, DEBATES_DIR);
  const store = openDebateDir(DEBATES_DIR, slug);
  const d = { slug, gen: Date.now(), events: [], clients: new Set(), pending: null, timer: null, store, qAtRound: {}, settled: new Set(), interrupted: false, finished: false };
  debates.set(slug, d);
  for (const [vendor, q] of Object.entries(quota)) push(d, { type: 'quota', vendor, quota: q }); // replayed to late boards
  for (const [key, windows] of Object.entries(calibration)) push(d, { type: 'calibration', vendor: key.split(':')[0], key, windows });
  for (const [vendor, pool] of Object.entries(pools)) push(d, { type: 'pool', vendor, pool });
  // a named profile's pool has not been read yet: read it before round 0 is measured
  for (const k of new Set([...seats, ...(chairman ? [chairman] : [])].map((s) => keyOf(s.vendor, s.account)))) if (!quota[k]) refreshQuota(k, { acknowledged: options.acknowledgeTermsRisk === true });
  attachEngine(d, { fieldNotes, seats, chairman, options });
  console.log(`[${slug}] started: ${seats.map((s) => `${s.label}/${s.lens}${s.model ? `/${s.model}` : ''}${s.effort ? `/${s.effort}` : ''}${s.account ? `@${s.account}` : ''}`).join(', ')}`);
  return slug;
}

// Finish any pending transcript repair before a write, then tell connected boards where the
// exact original was saved. Read-only history and export do not repair the source transcript.
function prepareTranscript(d) {
  const recovery = d.store.prepareAppend();
  if (recovery) push(d, { ...recovery, type: 'transcript-warning' });
}

// Write the decision record into a codebase: on request from the board or the script, or the
// moment the verdict lands when the field notes name an "Export to" directory.
function exportRecord(d, target) {
  const abs = validateTarget(target, { forbid: [DEBATES_DIR] });
  const warnings = [];
  const rows = d.store.readTranscript({ onWarning: (w) => warnings.push(w) });
  const out = exportDebate(rows, d.slug, abs, { forbid: [DEBATES_DIR], warnings });
  push(d, { type: 'exported', path: out.path, indexPath: out.indexPath, status: out.meta.status, chosen: out.meta.chosen });
  console.log(`[${d.slug}] exported to ${out.path}`);
  return out;
}
function autoExport(d, target) {
  if (!target) return;
  try { exportRecord(d, target); } catch (e) { push(d, { type: 'export-failed', error: e.message }); console.warn(`[${d.slug}] export: ${e.message}`); }
}

// Build the runner and the gate for a record and run the engine on it (a new debate, or an
// interrupted one continued from its transcript).
function attachEngine(d, { fieldNotes, seats, chairman, options, resume = null, synthesisOnly = false }) {
  const store = d.store;
  // The request carried the terms acknowledgment, so this debate may also read that vendor's quota.
  // A debate resumed or given a new chairman after the board recorded it may call it too: a
  // transcript from before the acknowledgment existed has no flag to carry.
  d.termsAcknowledged = options.acknowledgeTermsRisk === true;
  // A seat with a named account profile runs with that profile's CLI state directory (under the
  // OS user-data dir, logged in by the user); every other seat shares the CLI's real one.
  const call = FAKE ? fakeRunner({ consensus: FAKE_CONSENSUS }) : (vendor, prompt, sessionId, opts) =>
    adapters[vendor](prompt, sessionId, {
      cwd: store.seatDir(opts.seat?.id || 'chairman'), home: opts.seat?.account && ADAPTERS[vendor].home ? profileHome(vendor, opts.seat.account) : null,
      account: opts.seat?.account, signal: opts.signal,
      endpoint: opts.seat?.endpoint ? { url: opts.seat.endpoint, keyEnv: opts.seat.keyEnv || null } : null, // an API seat: where to send the round
      timeoutMs: opts.timeoutMs, remainingMs: opts.remainingMs, onProgress: opts.onProgress, prevCost: opts.prevCost, prevUsage: opts.prevUsage, model: opts.model || undefined, effort: opts.effort || undefined, tag: d.slug,
      allowLimitedIsolation: opts.allowLimitedIsolation,
      acknowledgeTermsRisk: opts.acknowledgeTermsRisk === true || termsRecord.acknowledged(vendor),
      research: opts.research,
      keepSession: opts.keepSession === true,
      providerHistory: opts.providerHistory,
      minimal: !!opts.seat?.mood?.hidden, // a hidden mood runs as cheaply as its vendor allows
    });
  // After every reply the vendor's quota is read again (not awaited) where a free read exists, so
  // one source fills its strip and calibration compares windows of the same shape: claude's
  // /usage names a per-model week its reply does not, and gives reset times to the minute. The
  // figure a reply carried is used when there is no read, or the read gave nothing.
  const runner = async (vendor, ...rest) => {
    if (shuttingDown) throw Object.assign(new Error('The server is shutting down.'), { code: 'KILLED', kind: 'killed' });
    const r = await call(vendor, ...rest);
    const key = keyOf(vendor, rest[2]?.seat?.account);
    if (!shuttingDown) {
      if (readers[vendor] && !readers[vendor].stopped?.()) refreshQuota(key, { acknowledged: d.termsAcknowledged }).then((q) => { if (!q && r.quota && !shuttingDown) setQuota(key, r.quota); });
      else if (r.quota) setQuota(key, r.quota);
    }
    return r;
  };

  const gate = (info) => new Promise((resolve) => {
    d.pending = { resolve, info };
    scheduleGate(d, info.autoContinueMs);
  });

  d.debate = createDebate({
    fieldNotes, seats, chairman, options, runner, gate, store, resume, baselines, provenance: FAKE ? { fake: true } : {}, synthesisOnly,
    verifySources: FAKE ? undefined : verifyResearchSources,
    // agy: the limit group a seat's model draws on, from the latest quota read, so a used-up
    // group benches only its own seats; null for a vendor with one set of limits
    limitGroup: limitGroupFor,
    cancel: (reason) => { const n = killAll(d.slug); if (n) console.log(`[${d.slug}] ${reason === 'human' ? 'stop' : reason === 'finish' ? 'finish discussion' : reason === 'interrupted' ? 'server shutdown' : reason === 'error' ? 'engine error' : 'wall clock'}: cancelled ${n} call${n === 1 ? '' : 's'}`); },
    emit: (type, payload) => {
      // run() rejects with the original Error after emitting this. Its catch below logs a
      // sanitized source location and sends one useful failure instead of exposing internals.
      if (type === 'error') { d.synthesizing = false; return; }
      // the engine ended an unanswered gate at the deadline: close this side of it too
      if (type === 'gate-expired' && d.pending) { clearTimeout(d.timer); d.timer = null; d.pending = null; push(d, { type: 'gate-closed', action: 'stop' }); }
      push(d, payload); watchRounds(d, payload);
      if (type === 'done') {
        d.finished = true; d.synthesizing = false;
        try { usageStore.record(d.slug, d.store.readTranscript()); usageStore.save(); Object.assign(baselines, usageStore.baselines()); }
        catch (error) { diagnostics.write({ code: 'storage-failed', action: 'history' }, error); }
        autoExport(d, fieldNotes.exportTo);
        pruneReplays(d);
      }
    },
  });
  d.runPromise = d.debate.run().catch((e) => {
    d.synthesizing = false;
    clearTimeout(d.timer); d.timer = null; d.pending = null;
    d.needsRecovery = true; d.interrupted = true; d.finished = false;
    const diagnostic = diagnostics.write({ code: 'engine-failed', action: 'events' }, e);
    try { recoverFailed(d); } catch { /* retry reading on Resume after storage is repaired */ }
    push(d, { type: 'error', recoverable: true, recoveryFinished: d.finished,
      message: 'The review stopped unexpectedly. Fix any storage problem, then resume or request the missing verdict from saved history.', diagnostic });
    pruneReplays(d);
    console.error(`[${d.slug}]`, e.message);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function requestError(res, status, message, action, error) {
  if (status === 401) message = 'This page belongs to an earlier server session. Copy any unsent note, reload, then check the review before retrying.';
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) message = 'Could not save or read local data. Check data-folder permissions, then review the saved state before retrying.';
  else if (error?.code === 'ENOSPC') message = 'The disk is full. Free some space, then review the saved state before retrying.';
  else if (status >= 500) message = 'The server could not complete this action. Your request may have partly completed. Review the saved state and save the error log before retrying.';
  const location = ['lens', 'moodText'].includes(error?.field) && Number.isInteger(error?.seatIndex) && error.seatIndex >= 0 && error.seatIndex < 8
    ? { field: error.field, seatIndex: error.seatIndex } : {};
  const diagnostic = diagnostics.write({ code: 'request-failed', action, status, line: error?.line, ...location }, error);
  return json(res, status, { error: message, diagnostic, ...location });
}

async function readBody(req) {
  const tooBig = () => Object.assign(new Error(`Request body over ${BODY_LIMIT / 1024} KB.`), { status: 413, drain: true });
  if (Number(req.headers['content-length']) > BODY_LIMIT) throw tooBig();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw tooBig(); // a streamed body with no length: stop keeping it
    chunks.push(chunk);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  try { return s ? JSON.parse(s) : {}; } catch { throw Object.assign(new Error('Request body is not JSON.'), { status: 400 }); }
}

// Every request: the Host must be this server (a DNS-rebound name is refused), and an Origin,
// when the browser sends one, must be this server's page. Every request that changes state: the
// launch token, POST only, a JSON body. Returns an error [status, message] or null.
function refuse(req, isRead) {
  if (!HOSTS.has(req.headers.host || '')) return [403, 'Unknown Host.'];
  if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return [403, 'Cross-origin request refused.'];
  if (isRead) return null;
  if (req.method !== 'POST') return [405, 'POST only.'];
  if (req.headers['x-roundtable-token'] !== TOKEN) return [401, 'Missing or wrong x-roundtable-token.'];
  if (!/^application\/json(;|$)/i.test(req.headers['content-type'] || '')) return [415, 'Send application/json.'];
  return null;
}

async function serveFile(res, file) {
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

// The page holds the launch token in a meta tag, so a script that is not this server's own must
// never run in it: every response says so, so an escaping miss in the board cannot become a
// write. Inline styles stay allowed (seat colours are CSS variables set per card); fetch, SSE
// and downloads are same-origin, nothing may frame the page, and no type is sniffed.
const HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  try {
    const isRead = req.method === 'GET' && (!p.startsWith('/api/') || p === '/api/health' || p === '/api/seats' || p === '/api/debates' || p === '/api/preflight' || /\/(events|state)$/.test(p));
    const no = refuse(req, isRead);
    if (no) return requestError(res, no[0], no[1], diagnosticAction(p));
    if (shuttingDown && !isRead) return requestError(res, 503, 'The server is shutting down.', diagnosticAction(p));
    if (!isRead) {
      pendingWrites++;
      let counted = true;
      const release = () => { if (counted) { counted = false; pendingWrites--; } };
      res.once('finish', release); res.once('close', release);
    }
    if (req.method === 'GET' && p === '/api/health') return json(res, 200, {
      service: 'roundtable', apiVersion: LOCAL_API_VERSION, version: VERSION, instanceId: INSTANCE_ID,
      mode: FAKE ? 'demo' : 'live', dataDir: DEBATES_DIR, shuttingDown,
      activeReviews: [...debates.values()].filter(activeDebate).length,
    });
    if (p === '/api/shutdown' && req.method === 'POST') {
      const body = await readBody(req);
      if (body?.instanceId !== INSTANCE_ID) return requestError(res, 409, 'The server instance changed. Read its status before stopping it.', 'shutdown');
      if (pendingWrites > 1 || [...debates.values()].some(activeDebate)) return requestError(res, 409, 'The server has an active review or another write in progress. Finish or explicitly stop the review before stopping the server.', 'shutdown');
      json(res, 200, { ok: true, stopping: true });
      shutdown('requested while idle');
      return;
    }
    if (p === '/') {
      const html = (await readFile(path.join(UI, 'index.html'), 'utf8'))
        .replace('<meta name="roundtable-token" content="">', `<meta name="roundtable-token" content="${TOKEN}">`)
        .replace('<span class="end" id="st-version"></span>', `<span class="end" id="st-version">v${VERSION}</span>`);
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'x-roundtable-version': VERSION, 'set-cookie': `rt_board=${BOARD_COOKIE}; HttpOnly; SameSite=Strict; Path=/` });
      return res.end(html);
    }
    if (req.method === 'GET' && p.startsWith('/ui/')) return serveFile(res, path.join(UI, path.normalize(p.slice(4))));
    if (req.method === 'GET' && p === '/docs/workflow.md') return serveFile(res, path.join(ROOT, 'docs', 'workflow.md'));
    if (req.method === 'GET' && p.startsWith('/src/') && p.endsWith('.js')) return serveFile(res, path.join(ROOT, path.normalize(p)));

    if (req.method === 'GET' && p === '/api/seats') {
      const cat = catalogue;
      return json(res, 200, {
        runtime: { mode: FAKE ? 'demo' : 'live', dataDir: DEBATES_DIR, cataloguePending: false, ...(legacyDataDirs.length ? { legacyDataDirs } : {}), diagnostics: diagnostics.status() },
        vendors: Object.entries(ADAPTERS).map(([vendor, a]) => ({
          vendor, kind: a.kind, label: a.label, colour: a.colour, usageUrl: a.usageUrl || null, quota: quota[vendor] || null, profiles: poolsByAccount(a), limitedIsolation: a.limitedIsolation === true, search: !!a.research,
          terms: termsRecord.status(vendor), pool: a.pool, catalogue: cat[vendor],
        })),
        moods: Object.fromEntries(Object.entries(MOODS).map(([k, v]) => [k, v])),
        colours: COLOURS,
        defaults: DEFAULTS,
        baselines,
        calibration,
        pools,
      });
    }
    if (p === '/api/diagnostics/report' && req.method === 'POST') {
      const events = validateBrowserDiagnostics(await readBody(req));
      const saved = events.map((e) => diagnostics.write(e)).filter((e) => e.saved).map((e) => e.id);
      return json(res, 200, { saved, ...diagnostics.status() });
    }
    if (p === '/api/diagnostics' && req.method === 'POST') {
      await readBody(req);
      return json(res, 200, diagnostics.read());
    }
    const pm = p.match(/^\/api\/pools\/([a-z]+)$/);
    if (pm && req.method === 'POST') return json(res, 200, { pool: setPool(pm[1], await readBody(req)) });
    // The person's acknowledgment of a vendor's terms notice, or its withdrawal. Only the board page
    // records it; an agent sends options.acknowledgeTermsRisk with each request instead. Once given,
    // the model list and quota are read, and the answer carries the new list for the card.
    const tm = p.match(/^\/api\/terms\/([a-z]+)$/);
    if (tm && req.method === 'POST') {
      const body = await readBody(req);
      if (!fromBoard(req)) return requestError(res, 403, 'Only the board records this acknowledgment. An agent request sends options.acknowledgeTermsRisk: true instead, once the person has agreed.', 'terms');
      if (typeof body?.acknowledged !== 'boolean') throw new Error('acknowledged must be true or false.');
      const terms = termsRecord.set(tm[1], body.acknowledged);
      console.log(`[terms] ${ADAPTERS[tm[1]].label} terms notice ${body.acknowledged ? 'acknowledged on the board' : 'acknowledgment withdrawn'}`);
      directReads.delete(tm[1]);
      catalogue[tm[1]] = staticCatalogue[tm[1]];
      if (body.acknowledged) { await directCatalogue(tm[1]); refreshQuota(tm[1]); }
      return json(res, 200, { terms, catalogue: catalogue?.[tm[1]] || null });
    }
    if (req.method === 'GET' && p === '/api/debates') return json(res, 200, { debates: await listDebates(), usage: usageStore.summary(FAKE) });
    if (req.method === 'POST' && (p === '/api/debates/clear' || p === '/api/debates/clear-finished')) {
      const body = await readBody(req);
      // Keep the older endpoint's finished-only contract for existing clients.
      return json(res, 200, deleteSessions(body?.ids, p === '/api/debates/clear-finished'));
    }
    const deletion = p.match(/^\/api\/debates\/([^/]+)\/delete$/);
    if (req.method === 'POST' && deletion) { await readBody(req); return json(res, 200, deleteSessions([deletion[1]])); }
    // Opens this machine's folder dialog for the export fields; one at a time. A POST, so it needs
    // the launch token like every other action.
    if (req.method === 'POST' && p === '/api/pick-folder') {
      await readBody(req);
      if (pickingFolder) return requestError(res, 409, 'A folder dialog is already open. Finish or cancel it first.', 'pick-folder');
      pickingFolder = true;
      try { const chosen = await pickFolder(); return json(res, 200, chosen ? { path: chosen } : { cancelled: true }); }
      finally { pickingFolder = false; }
    }
    if (req.method === 'POST' && p === '/api/profiles') {
      await readBody(req);
      return json(res, 200, await profileInventory());
    }
    if (req.method === 'POST' && p === '/api/direct-models') {
      const { vendor } = await readBody(req);
      if (!Object.hasOwn(PROFILE_PROVIDERS, vendor)) throw new Error('Choose a direct CLI provider.');
      return json(res, 200, await directCatalogue(vendor));
    }
    if (req.method === 'POST' && p === '/api/profile-models') {
      const body = await readBody(req);
      if (FAKE) throw new Error('Profile discovery is available in live mode.');
      if (body.allowLimitedIsolation !== true) throw new Error('Select a trusted AgentLink profile and accept limited isolation to read its models.');
      return json(res, 200, await readProfileChoices(body.account, () => discoverProfile(body.account, body.model)));
    }
    if (req.method === 'POST' && p === '/api/preview') {
      const body = await reviewConnections(await readBody(req));
      const plan = await prepareDebate(body, { board: fromBoard(req) });
      return json(res, 200, { valid: true, mode: FAKE ? 'demo' : 'live',
        ...(plan.options.research ? { researchPlan: {
          transport: 'cli', vendor: plan.options.research.vendor, model: plan.options.research.model, effort: plan.options.research.effort,
          maxSearches: plan.options.research.maxSearches, timeoutMs: plan.options.research.timeoutMs,
          note: 'This limit covers web searches, the final source bundle and source checks.',
        } } : {}),
        budgetKeys: [...new Set([...plan.seats, plan.chairman, plan.options.research].filter(Boolean).map((s) => s.account ? s.vendor + '@' + s.account : s.vendor))],
        plannedCalls: plan.seats.length * (plan.options.critiqueRounds + 1) + 1 + (plan.options.research ? 1 : 0),
        projection: project({ seats: plan.seats, chairman: plan.chairman || (plan.seats[0].vendor === 'acp' ? plan.seats[0] : { vendor: plan.seats[0].vendor }), critiqueRounds: plan.options.critiqueRounds, memory: plan.options.memory, research: plan.options.research, baselines }),
        note: 'Estimate before retries. Checking does not start a review or call a model.' });
    }
    if (p === '/api/preflight' && (req.method === 'GET' || req.method === 'POST')) {
      // GET never executes, even with ?fresh. POST {pools, endpoints, fresh} refreshes under
      // the launch token; forced refresh still shares in-flight work and obeys the cooldown.
      const refresh = req.method === 'POST';
      const body = refresh ? await readBody(req) : { pools: String(url.searchParams.get('pools') || '').split(',') };
      if (body.fresh != null && typeof body.fresh !== 'boolean') throw new Error('fresh must be a boolean.');
      const list = Array.isArray(body.pools) ? body.pools : String(body.pools || '').split(',');
      const keys = [...new Set(list.map((k) => String(k).trim()).filter((k) => /^acp@[a-z0-9][a-z0-9_-]{0,63}$/.test(k) || /^[a-z]+(@[a-z0-9][a-z0-9_.-]{0,39})?$/i.test(k)))].slice(0, 12);
      const endpoints = req.method === 'POST' && body.endpoints && typeof body.endpoints === 'object' ? body.endpoints : {};
      return json(res, 200, { pools: await preflight(keys, { refresh, fresh: body.fresh === true, endpoints }) });
    }
    if (req.method === 'POST' && p === '/api/debates') {
      const body = await reviewConnections(await readBody(req));
      return json(res, 200, { slug: startDebate(await prepareDebate(body, { board: fromBoard(req) })) });
    }
    const m = p.match(/^\/api\/debates\/([^/]+)\/(events|state|continue|finish|stop|hold|resume|export|synthesize|accept)$/);
    if (m) {
      let d;
      try { d = debates.get(m[1]) || loadDebate(m[1]); } catch (e) {
        if (m[2] !== 'events' || e.code !== 'TRANSCRIPT_CORRUPT') throw e;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const diagnostic = diagnostics.write({ code: 'transcript-warning', action: 'events', line: e.line }, e);
        res.end(`data: ${JSON.stringify({ type: 'error', message: e.message, fatal: true, diagnostic })}\n\n`);
        return;
      }
      if (!d) return requestError(res, 404, 'This review was not found on this server. Return to Debates and choose an existing review.', diagnosticAction(p));
      if (m[2] === 'state' && req.method === 'GET') return json(res, 200, reviewSnapshot(d, baselines, limitGroupFor));
      if (m[2] === 'events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.flushHeaders(); // let an up-to-date browser reconnect even when there is nothing to replay
        const from = replayFrom(d, req.headers['last-event-id']);
        // A known id means the board was watching and lost the connection: what follows it is
        // new to that board, so endings can still show and sound. With no id, or one from an
        // earlier server run, the board starts over and everything is history.
        const asHistory = from === 0;
        for (let i = from; i < d.events.length; i++) res.write(sseLine(d, i, asHistory));
        d.clients.add(res);
        req.on('close', () => { d.clients.delete(res); pruneReplays(); });
        return;
      }
      const body = validateMessage(await readBody(req));
      if (m[2] === 'stop') {
        if (d.finished || d.interrupted) return requestError(res, 400, d.finished ? 'This debate is finished; it replays read-only.' : 'This debate was interrupted; resume it first.', 'stop');
        // Cancellation is independent of the question the client last saw. Question drafts
        // are not answers to a later gate; only an explicit general note is saved by Stop.
        if (!answerGate(d, { action: 'stop', message: body.message || '', source: body.source })) {
          d.debate.requestStop(body.message || '', body.source);
        }
        return json(res, 200, { ok: true, ...(body.answers?.length ? { warning: 'The review was stopped. Question answers were not submitted.' } : {}) });
      }
      if (['continue', 'finish', 'hold'].includes(m[2]) && body.round != null && d.pending?.info.round !== body.round)
        return requestError(res, 409, 'The review has moved to another step. Your answers were not sent. Read the current questions before retrying.', m[2]);
      if (m[2] === 'hold' && (body.answers?.length || body.message.trim()))
        return requestError(res, 400, 'More time does not submit answers or notes. Use Continue or agent answer to send them.', 'hold');
      if (body.answers?.length) {
        if (!d.pending) return requestError(res, 409, 'The review is not waiting for answers. Your draft was not sent.', m[2]);
        // An agent submission is credited to the person only when every answer is declared as the
        // user's own words and nothing else rides along; otherwise each line says whose it is.
        // The declaration comes from the client and is shown, not verified.
        const given = body.answers.filter((a) => a.text.trim());
        const relayed = body.source === 'agent' && given.length > 0 && given.every((a) => a.from === 'user') && !body.message.trim();
        body.message = validateMessage({ message: answerMessage(d.pending.info.questions, body.answers, body.message, { attributed: body.source === 'agent' && !relayed }) }).message;
        if (relayed) body.source = 'relayed';
      }
      if (m[2] === 'resume') { await resumeDebate(d, body); return json(res, 200, { ok: true }); }
      if (m[2] === 'synthesize') { await synthesizeDebate(d, await reviewConnections(body)); return json(res, 200, { ok: true }); }
      if (m[2] === 'accept') return json(res, 200, acceptDecision(d, body));
      if (m[2] === 'export') {
        if (!d.finished) return requestError(res, 400, 'Export after the verdict; the record needs the whole debate.', 'export');
        const out = exportRecord(d, body.target);
        return json(res, 200, { path: out.path, indexPath: out.indexPath, status: out.meta.status, chosen: out.meta.chosen });
      }
      if (d.finished || d.interrupted) return requestError(res, 400, d.finished ? 'This debate is finished; it replays read-only.' : 'This debate was interrupted; resume it first.', m[2]);
      if (m[2] === 'finish') {
        if (!d.debate.canFinish()) return requestError(res, 409, 'Finish with verdict needs a completed discussion round with a usable reply. Use Stop to cancel everything.', 'finish');
        if (!answerGate(d, { action: 'finish', message: body.message || '', source: body.source })) d.debate.requestFinish(body.message || '', body.source);
        return json(res, 200, { ok: true });
      }
      if (m[2] === 'continue') return answerGate(d, { action: 'continue', message: body.message || '', source: body.source }) ? json(res, 200, { ok: true })
        : requestError(res, 409, 'The review is no longer waiting for input. Your note was not sent. Check the current round before retrying.', 'continue');
      if (m[2] === 'hold') {
        if (!d.pending) return requestError(res, 409, 'The response window has closed. Read the current state before requesting more time.', 'hold');
        const deadline = scheduleGate(d, d.pending.info.questionWaitMs || DEFAULTS.questionWaitMs, true);
        return json(res, 200, { ok: true, autoContinueAt: deadline, ...clock('autoContinue', deadline) });
      }
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    // An oversized body: answer, close the connection, and discard the rest unread.
    if (e.drain) { res.setHeader('connection', 'close'); req.resume(); }
    const status = e.status || (e instanceof TypeError || e instanceof ReferenceError || e.code && e.code !== 'TRANSCRIPT_CORRUPT' ? 500 : 400);
    requestError(res, status, e.message, p === '/api/debates' && req.method === 'POST' ? 'create' : diagnosticAction(p), e);
  }
});

// Open the board in the browser when a person started the server from a terminal: not for the
// tests, not for an editor's preview, not with --no-open or ROUNDTABLE_NO_OPEN=1.
function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); return true; } catch { return false; }
}
// A port that cannot be taken is said plainly: in use, or a sandbox that forbids listening
// (Codex on Linux, for one), where the board has to be started from a normal terminal instead.
server.on('error', (e) => {
  diagnostics.write({ code: 'server-start', action: 'startup' }, e);
  const why = e.code === 'EADDRINUSE' ? `port ${PORT} is in use. Check roundtable server status, or start with --port`
    : ['EPERM', 'EACCES'].includes(e.code) ? `this environment does not allow a local server on 127.0.0.1:${PORT} (${e.code}). Start the board from a normal terminal with roundtable server start; the assistant's tools then connect to it`
    : e.message;
  console.error(`[server] cannot listen: ${why}`);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  const open = process.stdout.isTTY && !process.argv.includes('--no-open') && process.env.ROUNDTABLE_NO_OPEN !== '1' && !process.env.CI;
  const opened = open && openBrowser(url);
  process.stdout.write(terminalBanner());
  console.log(`roundtable${FAKE ? ' (fake seats)' : ''}: ${url}  token ${TOKEN}`);
  console.log(`mode: ${FAKE ? 'demo (scripted replies and usage)' : 'live'}; data: ${DEBATES_DIR}`);
  if (!FAKE) console.log('providers: AgentLink profiles for seats and chairman. The board lists saved profiles and offers direct connections.');
  console.log('diagnostics: _diagnostics in the data folder; use Save error log on the board. Nothing is uploaded.');
  console.log(`${opened ? 'the board is open in your browser' : `open ${url} in your browser`}; Ctrl+C here stops the server and every CLI it started`);
});

// No CLI outlives the server: on a signal or an uncaught error every registered child goes
// (process tree on Windows, process group elsewhere) before the process exits.
function shutdown(why, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const n = liveChildren().length;
  for (const d of debates.values()) {
    d.debate?.requestInterrupt();
    answerGate(d, { action: 'interrupt' });
    for (const client of d.clients) client.end();
    d.clients.clear();
  }
  killAll();
  console.log(`[server] ${why}${n ? `, killed ${n} CLI process${n === 1 ? '' : 'es'}` : ''}`);
  const exit = () => { killAll(); process.exit(code); };
  const closed = new Promise((resolve) => server.close(resolve));
  Promise.allSettled([closed, ...[...debates.values()].map((d) => d.runPromise)]).then(exit);
  setTimeout(exit, 1500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => { diagnostics.write({ code: 'server-crash', action: 'unknown' }, e); console.error('[server] uncaught:', e); shutdown('uncaught error', 1); });
process.on('unhandledRejection', (e) => { diagnostics.write({ code: 'server-crash', action: 'unknown' }, e); console.error('[server] unhandled rejection:', e); });
if (FAKE) for (const vendor of Object.keys(readers)) refreshQuota(vendor);
