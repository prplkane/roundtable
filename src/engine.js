// The round engine. Pure protocol: no CLI, no HTTP. Everything that touches the world comes in
// through `runner`, `gate`, `store` and `emit`.
//
//   runner(vendor, prompt, sessionId, opts) -> {text, usage, sessionId, raw}
//     opts carries {seat, model, effort, timeoutMs, remainingMs}; seat.id is the instance, never shared
//   gate({mode, reason, round, ...})         -> {action: 'continue'|'finish'|'stop', message?, source?}
//   store                                    -> openDebateDir() handle (or a stub)
//   emit(type, payload)                      -> UI events
//
// Each call has a durable `attempt-start` before dispatch and an `attempt` when it settles.
// ledgerEntries joins them by attemptId; an unfinished start is unknown usage after a crash.
// reply, reprompt and verdict rows name that attempt and cannot count it twice.

import { validateReply, validateVerdict } from './contract.js';
import { filterReply, unavailablePool } from './seats.js';
import { round0Prompt, roundPrompt, recoveryPrompt, repromptText, chairmanPrompt, statelessPrefix, statelessRoundPrompt, statelessRepromptText, verdictRepromptText } from './prompts.js';
import { projectRound, projectChairman, budgetCheck, unknownUsageMessage, researchInputTokens, researchEstimate } from './estimate.js';
import { noteRecord, storedNote } from './notes.js';
import { safeProgress, MIN_CLOCK_GAP_MS } from './progress.js';
import { researchSettings, researchPrompt, researchSources } from './research.js';

// Failure kinds after which calling the same login again in this debate only fails again
// (adapters/errors.js classifies them; kept here so the engine stays free of adapter imports).
const POOL_FATAL = new Set(['quota', 'auth', 'missing']);
// A searcher call that went silent (adapter code STALL) is started once more when at least this
// much of the searcher's time limit remains: a whole passing search takes 18-28 s.
export const SEARCH_RETRY_MIN_MS = 30_000;

// Some systems pause relative timers while asleep. Sample the wall clock while a call is
// in flight and once at settlement, whichever runs first after waking. Only a gap that
// straddles this call's first applicable deadline can explain its timeout.
function watchCallDeadline(start, deadline, now) {
  const abort = new AbortController();
  let previous = start, sawGap = false, gapMs = 0;
  function sample() {
    const at = now();
    if (previous < deadline && at - previous >= MIN_CLOCK_GAP_MS) {
      sawGap = true;
      if (deadline <= at) gapMs = at - previous;
    }
    // A machine can also wake just before the deadline. The adapter's relative timer
    // may still have its pre-sleep time remaining when the absolute deadline arrives.
    if (sawGap && at >= deadline && !abort.signal.aborted)
      abort.abort(Object.assign(new Error('The call deadline expired.'), { code: 'TIMEOUT', kind: 'timeout' }));
    previous = at;
    return gapMs;
  }
  const timer = setInterval(sample, 5000);
  timer.unref();
  return { signal: abort.signal, sample, close: () => clearInterval(timer) };
}

// Keep both the shared vendor cap and the cap on an individual named login.
const profiled = (seat, projection) => seat?.account && projection[seat.vendor] ? { ...projection, [`${seat.vendor}@${seat.account}`]: { ...projection[seat.vendor] } } : projection;

const usageUnknown = (usage) => !usage || (usage.tokenCoverage && usage.tokenCoverage.reported < usage.tokenCoverage.of);

// Spend so far per vendor, in the units the budget speaks: tokens (prompt, cache and output
// together) and the CLI's own dollar figure where it reports one; `costUnknown` when any
// attempt's cost is not known. Calls in flight count at their reservation.
function spentByVendor(ledger, reservations = []) {
  const out = {};
  const at = (vendor) => (out[vendor] ??= { tokens: 0, cost: 0, costUnknown: false, tokensUnknown: false });
  // under the vendor, and under `vendor@account` for a seat on a named account (profile budgets)
  for (const e of ledger) for (const key of e.seat.account ? [e.seat.vendor, `${e.seat.vendor}@${e.seat.account}`] : [e.seat.vendor]) {
    const v = at(key);
    if (usageUnknown(e.usage)) v.tokensUnknown = true;
    if (e.usage) v.tokens += (e.usage.input || 0) + (e.usage.cacheRead || 0) + (e.usage.cacheWrite || 0) + (e.usage.output || 0);
    const cost = e.usage?.cost ?? e.cost;
    if (cost == null) v.costUnknown = true; else v.cost += cost;
  }
  for (const projection of reservations) for (const [vendor, p] of Object.entries(projection)) {
    const v = at(vendor);
    v.tokens += p.tokens || 0;
    if (p.cost == null) v.costUnknown = true; else v.cost += p.cost;
  }
  return out;
}

function verdictProjection(chairman, baselines, fieldNotes) {
  return profiled(chairman, projectChairman({ chairman, baselines, researchTokens: researchInputTokens(fieldNotes?.research || []) }));
}

export function verdictBudget({ ledger, chairman, options, fieldNotes }, baselines) {
  return budgetCheck(options?.budget, spentByVendor(ledger), verdictProjection(chairman, baselines, fieldNotes));
}

export const DEFAULTS = {
  critiqueRounds: 1,       // rounds after round 0; deeper reviews are an explicit choice
  // Tokens one seat may use in one review (prompt, cache and output together), so a seat that
  // produces unusually large replies sits out before another projected call exceeds its cap.
  // A hidden mood gets enough for several rounds of fun, no more.
  seatTokenCap: 400_000,
  hiddenSeatTokenCap: 60_000,
  wallClockMs: 30 * 60_000,
  callTimeoutMs: 5 * 60_000,
  autoContinueMs: 15_000,  // brief chance to correct a round without a question
  questionWaitMs: 120_000, // answer window; no reply continues with the unknowns intact
  // 'stateless': every round is a fresh call whose prompt carries what the seat needs (its own
  // last reply, the others', the note). This avoids resending the full conversation; token use
  // still varies. 'resume': the CLI session is resumed, so conversation context can grow.
  memory: 'stateless',
  providerHistory: 'prefer-ephemeral',
  // Reported tools stop a seat for the review; callers cannot disable this guard.
  strictTools: true,
  // { [vendor]: { tokens?: number, usd?: number } }: admit each round and every call attempt,
  // retries included, against measured spend plus in-flight reservations and the next projection.
  // A refused call never reaches the runner; a refused round stops the debate. Empty: no cap.
  budget: {},
  // the wait before the one retry a network failure gets (internal; not settable from the API)
  networkRetryMs: 2000,
};

const EMPTY_USAGE = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, cost: null, ms: 0 };

// resume: { rounds, humanNotes, ledger } from store.rebuildDebate (humanNotes[r]: every note
// given after round r, as a legacy human string or {text, source}). Recovery starts clean provider
// sessions from completed rounds; run() continues from the first incomplete round.
// baselines: per-vendor tokens per call (estimate.js baselinesFrom), for the budget gate.
// provenance: extra fields for the head row ({ fake: true } from a server with scripted seats).
// cancel(reason): stop this review's calls on Stop or when its wall clock runs out.
// synthesisOnly: with resume, skip the rounds and write the verdict (POST .../synthesize).
// limitGroup(seat): for a login whose limits differ by model group (agy), the group the seat's
// model draws on, from the server's quota read; null for one set of limits or an unknown group.
export function createDebate({ fieldNotes, seats, chairman, options = {}, runner, verifySources, gate, store, emit = () => {}, now = Date.now, resume = null, baselines = {}, provenance = {}, cancel = () => {}, synthesisOnly = false, limitGroup = () => null }) {
  const opts = { ...DEFAULTS, ...options, strictTools: true };
  if (opts.research) opts.research = researchSettings(opts.research);
  const maxRound = opts.critiqueRounds;
  const state = {
    status: 'idle', round: -1, rounds: [], humanNotes: [], initialNotes: [...(resume?.initialNotes || [])], stopReason: null, verdict: null,
    // vendor@account, or vendor@account#group -> { kind, message, resetsAt, group? }: a login, or
    // one limit group of it, that cannot take calls this debate
    down: { ...resume?.down },
    seats: seats.map((s, i) => {
      const seat = { ...s, id: s.id || `seat-${i}`, index: i, sessionId: null, mood: s.mood || { preset: 'grill' } };
      // Recorded provider threads can have advanced beyond the saved review, even without a
      // partial reply row. Recover with new threads; keep all prior spend in the ledger.
      delete seat.lastRawCost;
      delete seat.lastRawUsage;
      return seat;
    }),
    chairman: chairman || { vendor: seats[0].vendor, ...(seats[0].vendor === 'acp' ? { account: seats[0].account, model: seats[0].model } : {}) },
    startedAt: null, deadlineAt: null, stopContext: null, fieldNotes, options: opts, usage: [], research: resume?.research || null,
  };
  const fire = (type, payload = {}) => emit(type, { ...payload, type });
  const record = (row) => { store?.append?.(row); };
  let stopRequested = false, finishRequested = false, writingVerdict = false, interruptRequested = false;
  let controller = new AbortController();
  let pendingTurns = [];
  let interruptGate;
  const interruption = new Promise((resolve) => { interruptGate = resolve; });
  const checkInterrupted = () => {
    if (interruptRequested) throw Object.assign(new Error('The server interrupted this review.'), { code: 'INTERRUPTED' });
  };
  function requestInterrupt() {
    if (interruptRequested || ['done', 'error'].includes(state.status)) return;
    interruptRequested = true;
    controller.abort();
    cancel('interrupted');
    interruptGate({ action: 'interrupt' });
  }
  function saveHumanNote(round, text, source = 'human') {
    const message = String(text || '').trim();
    if (!message || /^\/stop\b/i.test(message)) return;
    const note = noteRecord({ text: message, source });
    record({ type: 'human', round, ...note });
    (round < 0 ? state.initialNotes : (state.humanNotes[round] ??= [])).push(storedNote(note));
    fire('human', { round, ...note });
  }
  function requestStop(message = '', source = 'human') {
    if (stopRequested || ['done', 'error'].includes(state.status)) return;
    stopRequested = true;
    const synthesisStop = writingVerdict || synthesisOnly;
    if (!synthesisStop) state.stopReason = 'human';
    try {
      saveHumanNote(writingVerdict ? state.rounds.length - 1 : state.round, message, source);
      // Persist intent before cancellation when storage is available, including during a
      // manually requested verdict. A failed write must never keep provider calls alive.
      record({ type: synthesisStop ? 'synthesis-cancelled' : 'stop', reason: 'human', rounds: state.rounds.length });
    } finally {
      controller.abort();
      cancel('human');
      fire('stop-queued');
    }
  }

  function canFinish() {
    return !interruptRequested && !stopRequested && !finishRequested && !writingVerdict && !['done', 'error'].includes(state.status)
      && hasUsableRound(state.rounds, state.seats.length);
  }

  function requestFinish(message = '', source = 'human') {
    if (!canFinish()) return false;
    saveHumanNote(state.round, message, source);
    finishRequested = true;
    state.stopReason = 'finish';
    record({ type: 'stop', reason: 'finish', rounds: state.rounds.length });
    fire('finish-queued');
    controller.abort();
    cancel('finish');
    return true;
  }

  // The spend ledger: every attempt so far (on resume, the transcript's, legacy rows included),
  // and a reservation per call in flight, registered before the call is awaited so seats that
  // run concurrently see each other's projected draw.
  const ledger = [];
  const reserved = new Map(); // attemptId -> { vendor: { tokens, cost } }
  const sameSeat = (a, b) => (a?.id ? a.id === b.id : a?.lens === b.lens) && a?.vendor === b.vendor && (a?.account || '') === (b.account || '');
  const policyBlocked = (seat) => ledger.some((e) => e.errorKind === 'policy' && sameSeat(e.seat, seat))
    || (resume?.policyFailures || []).some((s) => sameSeat(s, seat))
    || (resume?.rounds || []).flat().some((r) => (r.usedTools || r.toolFail || r.errorKind === 'policy') && sameSeat(r.seat, seat));
  const evidence = (reply) => !reply || reply.failed || reply.usedTools || reply.toolFail || reply.errorKind === 'policy' ? '(no usable reply)' : reply.text || '(no reply)';

  // The wall clock is one absolute deadline, set when the debate starts, written on its head row
  // and carried across a resume, so a restart never grants a fresh half hour. Human waiting counts.
  let deadlineAt = null, deadlineHit = false;
  const expired = () => deadlineHit || (deadlineAt != null && now() >= deadlineAt);
  const newId = () => globalThis.crypto.randomUUID();

  const resumes = opts.memory === 'resume';

  // One CLI call, recorded as one attempt. `projection` ({vendor: {tokens, cost}}) is reserved
  // while the call runs. A call that ends without a usage report is `unknown`, not zero.
  // A login whose quota is used up, or that is logged out or missing, is down for the rest of the
  // debate: its seats are skipped without a call (they would only fail again), and the board is
  // told once. A network failure gets one retry; so does a `throttled` call (a rate limit its
  // provider announced as short, lifting at resetsAt) when the limit lifts before the wall clock
  // runs out. A throttled call not waited out is a quota failure. Anything else fails the seat
  // for the round.
  // Where a login's limits come per model group (agy), a used-up quota takes out only the group
  // the failing seat's model draws on; the other groups still answer. A quota failure whose group
  // cannot be told, and a missing login, still take out the whole login.
  const loginKey = (seat) => `${seat.vendor}@${seat.account || ''}`;
  const downOf = (seat) => unavailablePool(state.down, seat, limitGroup);
  function markDown(seat, res) {
    const group = res.kind === 'quota' ? limitGroup(seat) : null;
    const key = group ? `${loginKey(seat)}#${group}` : loginKey(seat);
    if (state.down[key]) return;
    state.down[key] = { vendor: seat.vendor, account: seat.account || null, ...(group ? { group } : {}), kind: res.kind, message: res.error, resetsAt: res.resetsAt || null };
    record({ type: 'pool-down', key, ...state.down[key] });
    fire('pool-down', { key, ...state.down[key] });
  }

  async function callSeat(seat, prompt, round, kind, projection = {}, { isChairman = false } = {}) {
    if (policyBlocked(seat)) return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false, error: 'This seat is stopped after a provider-policy failure. Check its earlier failure details.', kind: 'policy', skipped: true, fresh: true, attemptId: null };
    let retrying = null; // what a second attempt is called: 'network retry', 'rate-limit retry' or 'search retry'
    // Both attempts share the research deadline and operation allowance.
    let research = kind === 'research' ? opts.research : null;
    const searchEnds = research ? now() + research.timeoutMs : null;
    for (let attemptNo = 1; ; attemptNo++) {
      // checked before a retry too: another seat may have benched this login during the pause
      const down = downOf(seat);
      if (down) return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false, error: `skipped: ${down.message}`, kind: down.kind, resetsAt: down.resetsAt, skipped: true, fresh: true, attemptId: null };
      checkInterrupted();
      if (state.status === 'error') return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false, error: 'the review stopped after an error', kind: 'killed', fresh: true, attemptId: null };
      if (stopRequested || finishRequested && !isChairman) return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false,
        error: stopRequested ? 'stopped by the user' : 'discussion ended for the verdict', kind: 'killed', cancelReason: stopRequested ? 'human' : 'finish', fresh: !resumes || seat.sessionId == null, attemptId: null };
      // The deadline can pass during a retry delay, after the timer already cancelled the
      // earlier calls. Never dispatch a new call after that one-time cancellation sweep.
      if (expired()) return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false,
        ...(synthesisOnly ? { error: 'the chairman time limit ran out before the call', kind: 'timeout', timedOut: true }
          : { error: 'the wall clock ran out before the call', kind: 'killed', cancelReason: 'wall-clock' }), fresh: !resumes || seat.sessionId == null, attemptId: null };
      const action = retrying || (kind === 'reprompt' ? 're-prompt' : kind);
      const what = ['verdict', 'research', 'search retry'].includes(action) ? action : `${action} of ${isChairman ? 'the chairman' : seat.lens}`;
      if (research) {
        const estimate = researchEstimate(research, baselines);
        projection = profiled(seat, { [seat.vendor]: { tokens: estimate.input + estimate.output, cost: estimate.cost } });
      } else if (!isChairman) projection = oneCall(seat, round);
      // Check and reserve synchronously at the dispatch boundary. A retry sees the failed
      // attempt's reported usage and every other call still in flight; seat calls also leave
      // room for the verdict. A refusal is not an attempt and must not invent a usage row.
      const crossing = budgetGate(what, isChairman ? projection : sumProjections(projection, chairmanCall()));
      if (crossing) return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false,
        error: budgetRefusal(crossing, action), kind: 'budget',
        fresh: !resumes || seat.sessionId == null, attemptId: null };
      if (!isChairman) {
        const cap = seatCap(seat), spent = seatSpent(seat), next = projection[seat.vendor]?.tokens || 0;
        if (cap > 0 && (spent.unknown || spent.tokens + next > cap)) {
          const info = { kind: spent.unknown ? 'seat-tokens-unknown' : 'seat-tokens', vendor: seat.vendor, seat: seat.id, spent: spent.tokens, projected: next, cap, what,
            ...(spent.unknown ? { cause: spent.unknownCause } : {}) };
          record({ type: 'budget', ...info }); fire('budget', info);
          return { ok: false, text: '', usage: { ...EMPTY_USAGE }, reported: false, kind: 'budget',
            error: spent.unknown ? unknownUsageMessage(spent.unknownCause)
              : `${action} was not run: ${seat.lens} would pass its ${cap.toLocaleString('en')}-token cap for this review`,
            fresh: !resumes || seat.sessionId == null, attemptId: null };
        }
      }
      const attemptId = newId();
      reserved.set(attemptId, projection);
      record({ type: 'attempt-start', attemptId, round, kind, seat: pub(seat), fresh: !resumes || seat.sessionId == null });
      let res = await callOnce(seat, research ? researchPrompt(research, Math.max(1, searchEnds - now())) : prompt, research, searchEnds);
      const attempt = { type: 'attempt', attemptId, round, kind, seat: pub(seat), fresh: res.fresh, usage: res.reported ? res.usage : null,
        ...(res.progress ? { progress: res.progress } : {}), ...(res.systemCode ? { systemCode: res.systemCode } : {}),
        // Each attempt keeps its own observed count for usage calibration.
        ...(kind === 'research' && Number.isInteger(res.searches) ? { searches: res.searches } : {}),
        ...(res.reported ? {} : { unknown: true, ms: res.usage.ms,
          ...(res.usage.cost != null ? { cost: res.usage.cost } : {}), ...(res.usage.raw?.cost != null ? { rawCost: res.usage.raw.cost } : {}) }),
        ...(res.ok ? {} : { errorKind: res.kind, ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}) }) };
      ledger.push(attempt);
      reserved.delete(attemptId);
      record(attempt);
      fire('attempt', attempt);
      checkInterrupted();
      const throttled = !res.ok && res.kind === 'throttled';
      // a search that went silent is started once more, inside the searcher's one time limit: one
      // the watchdog stopped (STALL), or one whose CLI used up its reconnects on a silent stream
      const silent = res.systemCode === 'STALL' || res.systemCode === 'CLI_FAILURE' && res.kind === 'timeout';
      const remaining = research && Number.isInteger(res.searches) ? research.maxSearches - res.searches : null;
      const searchStall = research && !res.ok && silent;
      const stalled = searchStall && remaining != null && remaining > 0 && searchEnds - now() >= SEARCH_RETRY_MIN_MS;
      if (searchStall && (remaining == null || remaining <= 0)) {
        const reason = remaining == null ? 'the provider did not report the search count' : 'the search allowance was exhausted';
        res = { ...res, error: `${res.error} No search retry because ${reason}.` };
      }
      const retry = !res.ok && attemptNo === 1 && !expired() && !stopRequested && !(finishRequested && !isChairman)
        && (stalled || kind !== 'research' && (res.kind === 'network' || throttled && res.resetsAt != null && res.resetsAt < deadlineAt));
      // the attempt row keeps `throttled`; everything after it sees the quota failure it became,
      // and the card and the out banner say why the wait was not taken
      if (throttled && !retry) {
        const why = kind === 'research' ? 'the searcher is not retried' : attemptNo > 1 ? 'one retry per turn'
          : stopRequested || (finishRequested && !isChairman) || expired() ? 'the review is ending' : 'the review\'s time would run out first';
        res = { ...res, kind: 'quota', error: `${res.error} The wait was not taken: ${why}.` };
      }
      if (!res.ok && POOL_FATAL.has(res.kind)) markDown(seat, res);
      if (retry) {
        if (stalled) research = { ...research, maxSearches: remaining };
        retrying = stalled ? 'search retry' : throttled ? 'rate-limit retry' : 'network retry';
        await pause(stalled ? 0 : throttled ? Math.max(0, res.resetsAt - now()) : opts.networkRetryMs);
        continue;
      }
      return { ...res, attemptId };
    }
  }

  // The pause before a retry. Stop, finish, the wall clock and an interruption abort the
  // controller, which ends the pause at once; the next turn of the loop then refuses the call.
  function pause(ms) {
    const { signal } = controller;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  // searchEnds: when the searcher's time limit runs out, so a retried search gets only what is left
  async function callOnce(seat, prompt, research, searchEnds) {
    const t0 = now();
    const timeoutMs = research ? Math.max(1, searchEnds - t0) : seat.id === 'chairman' ? (opts.chairmanTimeoutMs ?? opts.callTimeoutMs) : opts.callTimeoutMs;
    const callEnds = t0 + timeoutMs;
    const clock = watchCallDeadline(t0, Math.min(callEnds, deadlineAt), now);
    const cancellationText = (reason) => reason === 'interrupted' ? 'interrupted by server shutdown' : reason === 'human' ? 'stopped by the user' : reason === 'finish' ? 'discussion ended for the verdict' : 'stopped: the wall clock ran out during the call';
    // Stateless: never hand the CLI a session to resume; the prompt is self-contained.
    const sessionId = resumes && !research ? seat.sessionId : null;
    const accounting = (res) => {
      if (res.sessionId) seat.sessionId = res.sessionId;
      const rawCost = res.usage?.raw?.cost ?? res.rawCost;
      if (typeof rawCost === 'number') seat.lastRawCost = rawCost;
      if (res.usage?.rawScope === 'session') seat.lastRawUsage = res.usage.raw;
      return { ...EMPTY_USAGE, ...(res.usage || {}), cost: res.usage?.cost ?? res.cost ?? null,
        ...(!res.usage && rawCost != null ? { raw: { cost: rawCost } } : {}), ms: res.usage?.ms ?? res.ms ?? (now() - t0) };
    };
    let res, failure = false;
    try {
      // prevCost: the session's last cumulative cost reading, so a resumed call is charged only
      // its own part even after a server restart (adapters/common.js).
      res = await runner(seat.vendor, prompt, sessionId, { timeoutMs,
        // A reply returned after this is discarded, so an adapter keeps its own cleanup inside it.
        remainingMs: () => Math.min(callEnds, deadlineAt) - now(),
        onProgress: research || seat.id === 'chairman' ? (input) => {
          const progress = safeProgress(input);
          if (research) { state.research.progress = progress; fire('research', state.research); }
          else { state.chairmanProgress = progress; fire('chairman-progress', { progress }); }
        } : undefined,
        ...(research ? { research } : {}), signal: AbortSignal.any([controller.signal, clock.signal]), seat, model: seat.model, effort: seat.effort, allowLimitedIsolation: opts.allowLimitedIsolation === true, acknowledgeTermsRisk: opts.acknowledgeTermsRisk === true,
        // only a seat in resume memory needs its CLI to save the session for the next round
        providerHistory: opts.providerHistory,
        keepSession: resumes && !research && seat.id !== 'chairman',
        prevCost: sessionId ? seat.lastRawCost : undefined, prevUsage: sessionId ? seat.lastRawUsage : undefined });
    } catch (e) {
      res = e;
      failure = true;
    } finally { clock.close(); }
    const gapMs = clock.sample();
    const common = { usage: accounting(res), reported: !!res.usage, fresh: sessionId == null, progress: safeProgress(res.progress),
      ...(research && Number.isInteger(res.research?.searches) && res.research.searches >= 0 && res.research.searches <= 9 ? { searches: res.research.searches } : {}) };
    const systemCode = ['TIMEOUT', 'STALL', 'KILLED', 'TOOL_POLICY', 'OUTPUT_LIMIT', 'PROVIDER_PROTOCOL', 'CLI_EXIT', 'CLI_FAILURE', 'ISOLATION_REQUIRED', 'TERMS_ACK_REQUIRED', 'RESEARCH_LIMIT', 'RESEARCH_INVALID', 'ENOENT', 'EACCES', 'EPERM'].includes(res.code) ? res.code : undefined;
    if (res.usedTools || res.kind === 'policy') {
      seat.sessionId = null;
      return { ...common, ok: false, text: '', kind: 'policy', usedTools: !!res.usedTools, systemCode,
        error: failure ? res.message : 'Provider reported prohibited tool activity. This seat is stopped for the review.' };
    }
    const userReason = interruptRequested ? 'interrupted' : stopRequested ? 'human' : finishRequested && seat.id !== 'chairman' ? 'finish' : null;
    const reviewExpired = expired();
    const callExpired = (clock.signal.aborted && callEnds < deadlineAt) || (synthesisOnly && reviewExpired);
    const cancelReason = userReason || (!callExpired && reviewExpired ? 'wall-clock' : null);
    if (gapMs && !userReason) common.progress = safeProgress({ ...common.progress, elapsedMs: now() - t0, timeoutMs, boardGapMs: gapMs, outcome: callExpired ? 'timeout' : 'cancelled' });
    if (cancelReason) return { ...common, ok: false, text: '', kind: 'killed', cancelReason, systemCode, error: cancellationText(cancelReason) };
    if (callExpired) return { ...common, ok: false, text: '', kind: 'timeout', systemCode: 'TIMEOUT', timedOut: true, error: 'The call time limit expired.' };
    if (failure) {
      const kind = res.kind || (res.code === 'TIMEOUT' ? 'timeout' : res.code === 'KILLED' ? 'killed' : 'other');
      return { ...common, ok: false, text: '', error: res.message, kind, systemCode, resetsAt: res.resetsAt || null, timedOut: kind === 'timeout' };
    }
    return { ...common, ok: true, text: research ? res.text || '' : filterReply(seat.mood, res.text || ''), raw: res.raw, usedTools: false };
  }

  const oneCall = (seat, round) => profiled(seat, projectRound({ seats: [seat], round, baselines,
    memory: resumes && seat.sessionId != null ? 'resume' : 'stateless', researchTokens: researchInputTokens(fieldNotes.research || []) }));
  // Reserve only for calls the engine can actually dispatch, including a fallback chairman.
  const chairmanCall = (chairman = downOf(state.chairman) ? fallbackChairman(state.chairman) : state.chairman) =>
    verdictProjection(chairman, baselines, fieldNotes);

  // A seat's connection state, as the board shows it: idle, thinking, replied, reprompted,
  // failed, timed-out. Emitted here so the UI only renders.
  const seatState = (seat, round, state) => fire('seat-state', { round, seat: pub(seat), state });

  // every note given before `round`, as { round, text, source }
  const initialNotes = () => state.initialNotes.map((note) => ({ round: -1, ...noteRecord(note) }));
  const allNotes = (round) => [...initialNotes(), ...state.humanNotes.slice(0, round).flatMap((ns, r) => (ns || []).map((note) => ({ round: r, ...noteRecord(note) })))];

  const unattended = !!opts.unattended;
  const prefixFor = (seat) => statelessPrefix({ fieldNotes, lens: seat.lens, mood: seat.mood, seatCount: state.seats.length, unattended });

  // One seat's turn in a round: call, validate, re-prompt once on violation. In stateless mode
  // the re-prompt carries the offending reply, since there is no thread to point back at.
  // Tool activity is already rejected at the call boundary. Only format errors get a repair.
  function check(res, round, seat) {
    if (!res.ok) return { ok: false, errors: [res.error], parsed: null, tools: false };
    // a hidden mood is in it for the joke: keep its whole rant, and read a missing AGREE_WITH line as
    // agreeing with nobody instead of paying for a re-prompt
    const v = validateReply(res.text, { options: fieldNotes.options, round, trim: !seat?.mood?.hidden, requireAgree: !seat?.mood?.hidden });
    return { ...v, tools: false };
  }

  async function seatTurn(seat, prompt, round) {
    fire('seat-start', { round, seat: pub(seat) });
    seatState(seat, round, 'thinking');
    let res = await callSeat(seat, prompt, round, 'reply', oneCall(seat, round));
    let v = check(res, round, seat);
    let reprompted = false;
    if (res.ok && !v.ok) {
      let crossing;
      reprompted = true;
      record({ type: 'reprompt', round, seat: pub(seat), errors: v.errors, text: res.text, attemptId: res.attemptId, usedTools: res.usedTools });
      fire('reprompt', { round, seat: pub(seat), errors: v.errors, usedTools: res.usedTools, attemptId: res.attemptId });
      // The re-prompt is a call like any other: it must fit the cap with everything in flight and
      // the chairman still affordable. Refused, the seat fails for this round.
      if (expired()) {
        res = { ...res, ok: false, error: 'the wall clock ran out before the re-prompt', kind: 'killed', cancelReason: 'wall-clock' };
        v = { ok: false, errors: [res.error], parsed: null, tools: false };
      } else if ((crossing = budgetGate(`re-prompt of ${seat.lens}`, sumProjections(oneCall(seat, round), chairmanCall())))) {
        res = { ...res, ok: false, error: budgetRefusal(crossing, 're-prompt'), kind: 'budget' };
        v = { ok: false, errors: [res.error], parsed: null, tools: false };
      } else {
        seatState(seat, round, 'reprompted');
        const extra = [];
        const again = resumes && seat.sessionId ? repromptText(v.errors, fieldNotes.options, extra, unattended)
          : statelessRepromptText({ prefix: prefixFor(seat), round, maxRound, text: res.text, errors: v.errors, extra, notes: allNotes(round) });
        const res2 = await callSeat(seat, again, round, 'reprompt', oneCall(seat, round));
        res = { ...res2, fresh: res.fresh, usedTools: res.usedTools || res2.usedTools };
        v = check(res2, round, seat);
      }
    }
    const parsed = v.parsed || { pass: false, stance: null, stanceKey: null, agreeWith: [], disagree: [], new: [], assumptions: [], question: null };
    const reply = {
      round, seat: pub(seat), text: res.text, parsed, valid: v.ok, errors: v.ok ? [] : v.errors,
      ...(res.progress ? { progress: res.progress } : {}),
      stanceKey: v.ok ? parsed.stanceKey : (res.ok ? 'other: unparsed' : 'other: no reply'),
      question: v.ok ? parsed.question : null, attemptId: res.attemptId, reprompted, failed: !res.ok,
      ...(res.ok ? {} : { errorKind: res.kind || 'other', resetsAt: res.resetsAt || null, skipped: !!res.skipped, ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}) }),
      // fresh: the first call of the turn had no session to resume (estimate.js baselines
      // keep fresh and resumed calls apart). sessionId: what the CLI reported, for a resume.
      fresh: res.fresh, sessionId: seat.sessionId || null,
      timedOut: !!res.timedOut, usedTools: !!res.usedTools, toolFail: res.kind === 'policy',
      state: !res.ok ? (res.timedOut ? 'timed-out' : POOL_FATAL.has(res.kind) ? 'down' : 'failed') : (reprompted ? 'reprompted' : 'replied'),
    };
    record({ type: 'reply', ...reply, raw: undefined });
    fire('reply', reply);
    seatState(seat, round, reply.state);
    return reply;
  }

  async function runRound(round) {
    state.round = round;
    fire('round-start', { round });
    // every note so far for a stateless call; only the notes since the last round for a resumed
    // thread, which already holds the older ones
    const notesSince = (from) => state.humanNotes.slice(from, round).flatMap((ns, r) => (ns || []).map((note) => ({ round: from + r, ...noteRecord(note) })));
    const notes = resumes ? notesSince(Math.max(0, round - 1)) : [...initialNotes(), ...notesSince(0)];
    const prev = state.rounds[round - 1] || [];
    pendingTurns = state.seats.map((seat) => {
      const others = prev.filter((r) => r.seat.index !== seat.index).map((r) => ({ lens: r.seat.lens, text: evidence(r) }));
      const prompt = round === 0
        ? round0Prompt({ fieldNotes, lens: seat.lens, mood: seat.mood, seatCount: state.seats.length, notes: initialNotes(), unattended })
        : resumes
          ? seat.sessionId
            ? roundPrompt({ round, maxRound, others, notes, options: fieldNotes.options, mood: seat.mood, unattended })
            : recoveryPrompt({ prefix: prefixFor(seat), round, maxRound, rounds: state.rounds.map((rs) => rs.map((r) => ({ ...r, text: evidence(r) }))), notes: allNotes(round) })
          : statelessRoundPrompt({ prefix: prefixFor(seat), round, maxRound, own: evidence(prev.find((r) => r.seat.index === seat.index)), others, notes });
      return seatTurn(seat, prompt, round);
    });
    const replies = await Promise.all(pendingTurns);
    state.rounds[round] = replies;
    fire('round-done', { round, replies, stop: stopCheck(round), positions: positions(replies) });
    return replies;
  }

  function stopCheck(round) {
    if (expired()) return 'wall-clock';
    const all = state.rounds[round];
    const live = all.filter((r) => !r.failed);
    if (live.length === 0) return 'all-failed';
    // A seat whose login is out for the whole debate (quota, login, missing CLI) has left the table:
    // waiting for it would block consensus forever and spend every remaining round. Fewer than two
    // seats left is no debate: stop and let the chairman write from what was said.
    const out = (r) => r.failed && (downOf(r.seat) || policyBlocked(r.seat));
    const replies = all.filter((r) => !out(r));
    if (replies.length < 2) return 'seats-down';
    // PASS and consensus need every remaining seat present: a seat whose call failed this round
    // (a timeout, a network failure) must not make agreement easier.
    const allPresent = live.length === replies.length;
    if (allPresent && live.every((r) => r.stanceKey === 'PASS')) return 'all-pass';
    const stances = new Set(live.map((r) => r.stanceKey));
    if (allPresent && stances.size === 1 && !stances.has('PASS') && ![...stances][0].startsWith('other: ')) return 'consensus';
    if (allPresent && round > 0 && isStable(replies, state.rounds[round - 1])) return 'stable';
    if (round >= maxRound) return 'round-cap';
    if (expired()) return 'wall-clock';
    return null;
  }

  // A critique round moved nothing: every seat holds the stance it had the round before (a PASS
  // holds it too) and nobody put anything NEW on the table. Another round would only repeat.
  function isStable(replies, prev) {
    if (!prev?.length) return false;
    return replies.every((r) => {
      if (!r.valid || r.failed) return false;
      const before = prev.find((p) => p.seat.index === r.seat.index);
      if (!before || before.failed || !before.valid) return false;
      if (r.stanceKey === 'PASS') return true;
      const held = r.stanceKey === (before.stanceKey === 'PASS' ? lastStance(r.seat.index, round0Of(prev)) : before.stanceKey);
      const nothingNew = !r.parsed.new.length || r.parsed.new.every((n) => /^none\.?$/i.test(n.trim()));
      return held && nothingNew;
    });
  }
  // The last named stance a seat took before `upTo` rounds (a run of PASSes holds the earlier one).
  function round0Of(prev) { return state.rounds.indexOf(prev); }
  function lastStance(index, upTo) {
    for (let i = upTo; i >= 0; i--) {
      const r = state.rounds[i]?.find((p) => p.seat.index === index);
      if (r && r.valid && !r.failed && r.stanceKey !== 'PASS') return r.stanceKey;
    }
    return null;
  }

  async function humanGate(round, stop = null) {
    // seat: for the human's side only; what goes back to the seats names the lens (review-view.js)
    const questions = state.rounds[round].filter((r) => r.question).map((r) => ({ lens: r.seat.lens, seat: r.seat.id, question: r.question }));
    const reopenable = round === 0 && stop === 'consensus' && round < maxRound;
    const info = { round, mode: 'countdown', reason: questions.length ? 'question' : round === 0 ? 'round0' : 'auto', questions,
      autoContinueMs: questions.length ? opts.questionWaitMs : opts.autoContinueMs, questionWaitMs: opts.questionWaitMs, deadlineAt, stop, reopenable };
    // Nobody is at the table: no pause, no answers. The seats were told to assume instead of ask;
    // a question a seat wrote anyway stays on its card, unanswered.
    if (unattended) { fire('gate-skipped', { round, questions }); return null; }
    state.status = 'waiting';
    fire('gate', { ...info, deadlineAt });
    checkInterrupted();
    // A gate nobody answers ends at the deadline (the server then closes its own side).
    // (not unref'd: an unref'd timer as the only pending work ends the event loop on Node 22,
    // and a test or a headless run then dies with "Promise resolution is still pending"; the
    // timer is cleared below, so nothing keeps a finished debate alive)
    let timer;
    const atDeadline = new Promise((resolve) => { timer = setTimeout(() => resolve({ action: 'stop', reason: 'wall-clock' }), Math.max(0, (deadlineAt ?? Infinity) - now())); });
    const answer = (await Promise.race([gate(info), atDeadline, interruption])) || { action: 'continue' };
    clearTimeout(timer);
    checkInterrupted();
    if (answer.reason === 'wall-clock' || !stopRequested && answer.action !== 'stop' && expired()) {
      // Gate expiry is final even when the overall deadline timer has not fired yet.
      deadlineHit = true;
      state.status = 'running'; state.stopContext = 'waiting';
      record({ type: 'gate-expired', round }); fire('gate-expired', { round }); return 'wall-clock';
    }
    if (answer.reason === 'input-timeout') {
      const event = { type: 'gate-timeout', round, unanswered: questions.length };
      record(event); fire('gate-timeout', event);
    }
    state.status = 'running';
    const message = (answer.message || '').trim();
    if (answer.action === 'stop' || /^\/stop\b/i.test(message)) { requestStop(message, answer.source); return 'human'; }
    if (answer.action === 'finish') {
      if (requestFinish(message, answer.source)) return 'finish';
      requestStop(message, answer.source); return 'human';
    }
    saveHumanNote(round, message, answer.source);
    return null;
  }

  // The chairman's login is out (quota, logged out, missing) or goes out on its call: another
  // vendor seated at this table and not out writes the verdict instead, at its default model and
  // effort, once. The board is told which and why; the record keeps the fallback chairman.
  function fallbackChairman(from) {
    const tried = new Set([`${from.vendor}@${from.account || ''}`]);
    const seat = state.seats.find((s) => !tried.has(`${s.vendor}@${s.account || ''}`) && !downOf(s) && !policyBlocked(s) && (s.vendor !== from.vendor || s.vendor === 'acp'));
    return seat ? { vendor: seat.vendor, account: seat.account, colour: seat.colour, model: seat.endpoint || seat.vendor === 'acp' ? seat.model : undefined, effort: seat.vendor === 'acp' ? seat.effort : undefined, ...(seat.endpoint ? { endpoint: seat.endpoint, keyEnv: seat.keyEnv } : {}) } : null;
  }

  async function verdict(chair = state.chairman, { fallenFrom = null } = {}) {
    if (stopRequested) { skipVerdict('you stopped the review', 'human'); return; }
    if (!hasUsableRound(state.rounds, state.seats.length)) { skipVerdict('no usable replies were collected', 'no-round'); return; }
    if (finishRequested && controller.signal.aborted && !expired()) controller = new AbortController();
    writingVerdict = true;
    const seat = { id: 'chairman', vendor: chair.vendor, lens: 'chairman', colour: chair.colour || 'ink', index: -1, sessionId: null, model: chair.model, effort: chair.effort, account: chair.account, ...(chair.endpoint ? { endpoint: chair.endpoint, keyEnv: chair.keyEnv } : {}) };
    if (downOf(seat) && !fallenFrom) {
      const next = fallbackChairman(seat);
      if (next) { record({ type: 'chairman-fallback', from: pub(seat), to: next.vendor, reason: downOf(seat).message }); fire('chairman-fallback', { from: pub(seat), to: next.vendor, reason: downOf(seat).message }); return verdict(next, { fallenFrom: seat }); }
    }
    state.chairmanProgress = null;
    fire('chairman-start', { seat: pub(seat) });
    const prompt = chairmanPrompt({
      fieldNotes,
      rounds: state.rounds.map((r) => r.map((x) => ({ lens: x.seat.lens, text: evidence(x) }))),
      humanNotes: state.humanNotes, initialNotes: state.initialNotes, unattended,
    });
    const R = state.rounds.length;
    // The verdict is checked like a reply: the tool guard and its grammar (contract.validateVerdict).
    const checkVerdict = (res) => {
      const v = validateVerdict(res.text, fieldNotes.options);
      return v;
    };
    let res = await callSeat(seat, prompt, R, 'verdict', chairmanCall(seat), { isChairman: true });
    if (stopRequested) { skipVerdict('you stopped the review', 'human'); return; }
    let v = res.ok ? checkVerdict(res) : { ok: false, errors: [res.error] };
    if (res.ok && !v.ok) {
      record({ type: 'reprompt', round: R, seat: pub(seat), errors: v.errors, text: res.text, attemptId: res.attemptId, usedTools: res.usedTools });
      fire('reprompt', { round: R, seat: pub(seat), errors: v.errors, usedTools: res.usedTools, attemptId: res.attemptId });
      if (expired()) { skipVerdict('the time limit ran out before the re-prompt', synthesisOnly ? 'timeout' : 'wall-clock'); return; }
      const crossing = budgetGate('re-prompt of the chairman', chairmanCall(seat));
      if (crossing) { skipVerdict(budgetRefusal(crossing, 're-prompt'), 'budget'); return; }
      // If the first reply has no recommendation and there is no session, the correction
      // needs the question again. Its own failure and spending belong to its own attempt.
      const lost = v.errors.some((e) => /missing RECOMMENDATION/.test(e));
      const context = lost && !resumes ? prompt : null;
      res = await callSeat(seat, verdictRepromptText({ options: fieldNotes.options, text: res.text, errors: v.errors, context }), R, 'reprompt', chairmanCall(seat), { isChairman: true });
      v = res.ok ? checkVerdict(res) : { ok: false, errors: [res.error] };
    }
    if (stopRequested) { skipVerdict('you stopped the review', 'human'); return; }
    // its login went out on this very call: hand the verdict to another vendor, once
    if (!res.ok && POOL_FATAL.has(res.kind) && !fallenFrom) {
      const next = fallbackChairman(seat);
      if (next) { record({ type: 'chairman-fallback', from: pub(seat), to: next.vendor, reason: res.error }); fire('chairman-fallback', { from: pub(seat), to: next.vendor, reason: res.error }); return verdict(next, { fallenFrom: seat }); }
    }
    if (!res.ok && res.kind === 'budget') { skipVerdict(res.error, 'budget'); return; }
    const failed = !res.ok || !v.ok;
    const text = res.ok ? res.text : `Chairman failed: ${res.error}`;
    const errorKind = failed ? (res.ok ? 'format' : res.kind || 'other') : null;
    state.verdict = { text, attemptId: res.attemptId, seat: pub(seat), failed, ...(res.progress ? { progress: res.progress } : {}), ...(failed ? { errors: v.errors, errorKind, ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}) } : {}) };
    record({ type: 'verdict', ...state.verdict });
    store?.writeVerdict?.(text, { decision: fieldNotes.decision, chairman: seat.vendor, rounds: state.rounds.length, stopReason: state.stopReason });
    fire('verdict', state.verdict);
  }

  // One seat's spend in this review, counted like the vendor budget counts it.
  const seatCap = (seat) => (seat.mood?.hidden ? opts.hiddenSeatTokenCap : opts.seatTokenCap) ?? 0;
  function seatSpent(seat) {
    let tokens = 0, unknown = false, unknownCause;
    for (const e of ledger) {
      const same = e.seat?.id ? e.seat.id === seat.id : e.seat?.vendor === seat.vendor && e.seat?.lens === seat.lens;
      if (!same) continue;
      if (usageUnknown(e.usage)) { unknown = true; unknownCause = e.errorKind || 'unreported'; }
      if (e.usage) tokens += (e.usage.input || 0) + (e.usage.cacheRead || 0) + (e.usage.cacheWrite || 0) + (e.usage.output || 0);
    }
    return { tokens, unknown, unknownCause };
  }

  // null when the next call fits every cap; otherwise the crossing, recorded and emitted.
  function budgetGate(what, next) {
    if (!Object.keys(opts.budget || {}).length) return null;
    const crossing = budgetCheck(opts.budget, spentByVendor(ledger, reserved.values()), next);
    if (!crossing) return null;
    const info = { ...crossing, what };
    record({ type: 'budget', ...info });
    fire('budget', info);
    return info;
  }

  function budgetRefusal(crossing, action) {
    if (crossing.kind === 'tokens-unknown') return `${action} was not run: ${crossing.vendor} token usage is unknown, so further calls under its token cap are blocked`;
    return `${action} would cross the ${crossing.vendor} budget`;
  }

  // After an interruption the last complete round may already have met a stop condition (the
  // engine died at its gate or during the verdict): apply the same rules as the live loop,
  // including the deferred consensus at a round 0 that has a note.
  function stopAfterResume(last) {
    let stop = stopCheck(last);
    if (last === 0 && stop === 'consensus' && state.humanNotes[0]?.length && last < maxRound) stop = null;
    return stop;
  }

  // A verdict not written, with the reason; replay and the board treat it as synthesis skipped.
  function skipVerdict(why, reason) {
    state.verdict = { text: `Verdict not written: ${why}.`, usage: null, seat: null, failed: true, skipped: true, reason };
    record({ type: 'verdict', seat: null, text: state.verdict.text, usage: null, skipped: true, reason });
    fire('verdict', state.verdict);
  }

  async function collectResearch() {
    if (!opts.research) return true;
    if (state.research?.status === 'done') {
      // A completed, saved bundle is reused verbatim; recovering never refetches sources.
      fieldNotes = { ...fieldNotes, research: state.research.sources };
      state.fieldNotes = fieldNotes;
      return true;
    }
    let result, verification;
    const researchDeadline = now() + opts.research.timeoutMs;
    if (resume) result = { ok: false, error: 'Research was interrupted before a usable source bundle was saved. It was not rerun. Check provider usage before starting a new review.', kind: 'interrupted' };
    else {
      state.status = 'researching';
      state.research = { status: 'running', maxSearches: opts.research.maxSearches, timeoutMs: opts.research.timeoutMs };
      record({ type: 'research-start', ...state.research }); fire('research', state.research);
      // the searcher: its own vendor, model, effort and login profile from the research settings
      const { vendor, model, effort, account } = opts.research;
      const seat = { id: 'research', index: -2, vendor, label: 'Searcher', lens: 'searcher', model, effort, account };
      result = await callSeat(seat, null, -1, 'research', {}, { isChairman: true });
    }
    const attempts = ledger.filter(a => a.kind === 'research');
    const searches = attempts.length && attempts.every(a => Number.isInteger(a.searches) && a.searches >= 0)
      ? attempts.reduce((sum, a) => sum + a.searches, 0) : undefined;
    if (result.ok) {
      try {
        if (!(result.searches > 0) || searches == null || searches > opts.research.maxSearches) throw new Error('Research did not report a usable search-operation count.');
        const gatheredAt = new Date(now()).toISOString();
        let sources = researchSources(result.text, gatheredAt, { allowEmpty: !!verifySources && opts.research.sourceScopes?.some(scope => !new URL(scope).pathname.endsWith('/')) });
        if (verifySources) {
          const left = researchDeadline - now();
          if (left <= 0) throw new DOMException('The research time limit expired before checking sources.', 'TimeoutError');
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(left)]);
          const checked = await verifySources(sources, opts.research, signal);
          checkInterrupted();
          signal.throwIfAborted();
          if (expired() || now() >= researchDeadline) throw new DOMException('The time limit expired while checking sources.', 'TimeoutError');
          sources = checked.sources.map(source => ({ ...source, gatheredAt }));
          verification = checked.verification;
          if (!sources.length) throw new Error('No cited page supplied usable evidence within the requested source scope.');
        }
        state.research = { status: 'done', sources, ...(verification ? { verification } : {}), gatheredAt, searches, attemptId: result.attemptId };
        fieldNotes = { ...fieldNotes, research: state.research.sources }; state.fieldNotes = fieldNotes;
        record({ type: 'research', ...state.research });
        store?.writeFieldNotes?.(fieldNotes, state.seats);
        fire('research', state.research);
        state.status = 'running';
        return true;
      } catch (e) {
        checkInterrupted();
        const kind = controller.signal.aborted ? 'killed' : e.name === 'TimeoutError' ? 'timeout' : 'format';
        result = { ...result, ok: false, kind, error: e.message };
      }
    }
    state.research = { status: 'failed', error: result.error, errorKind: result.kind, ...(result.cancelReason ? { cancelReason: result.cancelReason } : {}), ...(verification ? { verification } : {}), attemptId: result.attemptId, progress: result.progress, searches };
    record({ type: 'research', ...state.research }); fire('research', state.research);
    state.stopReason = stopRequested ? 'human' : expired() ? 'wall-clock' : 'research-failed';
    return false;
  }

  async function run() {
    state.status = 'running';
    state.startedAt = now();
    deadlineAt = synthesisOnly ? state.startedAt + (opts.chairmanTimeoutMs ?? opts.callTimeoutMs)
      : resume?.deadlineAt ?? state.startedAt + opts.wallClockMs;
    state.deadlineAt = deadlineAt;
    // At the deadline the calls in flight are stopped; each fails for its round.
    const deadlineTimer = setTimeout(() => { deadlineHit = true; if (state.status !== 'done') { controller.abort(); cancel('wall-clock'); } }, Math.max(0, deadlineAt - now()));
    try { return await runInner(); }
    catch (error) {
      state.status = interruptRequested ? 'interrupted' : 'error';
      if (!controller.signal.aborted) { controller.abort(); cancel('error'); }
      // A caller may rebuild/resume after this rejects. Let all cancelled turns finish their
      // accounting first, so an old turn cannot append into the newly resumed review.
      await Promise.allSettled(pendingTurns);
      if (error.code === 'INTERRUPTED') return state;
      throw error;
    } finally { clearTimeout(deadlineTimer); }
  }

  async function runInner() {
    let from = 0;
    if (synthesisOnly) {
      state.rounds = resume.rounds.map((r) => r.slice());
      state.humanNotes = (resume.humanNotes || []).map((ns) => (ns == null ? ns : typeof ns === 'string' ? [ns] : [...ns]));
      ledger.push(...(resume.ledger || []));
      state.stopReason = resume.stopReason ?? null;
      record({ type: 'synthesize', stopReason: state.stopReason });
      fire('synthesize', { stopReason: state.stopReason });
      if (opts.research && state.research?.status !== 'done') {
        skipVerdict('the saved research bundle is unavailable; restore it before requesting a verdict', 'research');
        state.status = 'done';
        fire('done', { reason: state.stopReason, synthesis: synthesisOf(state.verdict), cancelled: stopRequested });
        return state;
      }
      // The chairman alone, under the budget; its own call timeout is its time bound.
      const crossing = budgetGate('verdict', chairmanCall());
      if (!crossing) await verdict(); else skipVerdict(budgetRefusal(crossing, 'verdict'), 'budget');
      state.status = 'done';
      fire('done', { reason: state.stopReason, synthesis: synthesisOf(state.verdict), cancelled: stopRequested });
      return state;
    }
    if (resume) {
      state.rounds = resume.rounds.map((r) => r.slice());
      // a round's notes are a list; a lone string (the 0.2.0 shape) is one note
      state.humanNotes = (resume.humanNotes || []).map((ns) => (ns == null ? ns : typeof ns === 'string' ? [ns] : [...ns]));
      ledger.push(...(resume.ledger || []));
      from = state.rounds.length;
      record({ type: 'resumed', from, seats: state.seats.map(pub), deadlineAt });
      fire('resumed', { from, seats: state.seats.map(pub), fieldNotes, options: opts, deadlineAt });
    } else {
      record({ type: 'field-notes', schemaVersion: 3, ...provenance, fieldNotes, seats: state.seats.map(pub), chairman: state.chairman, options: opts, deadlineAt });
      store?.writeFieldNotes?.(fieldNotes, state.seats);
      fire('started', { seats: state.seats.map(pub), fieldNotes, options: opts, chairman: state.chairman, deadlineAt });
    }
    try {
      const researchReady = opts.research ? await collectResearch() : true;
      const carried = researchReady && from > 0 ? stopAfterResume(from - 1) : null;
      if (carried) state.stopReason = carried;
      for (let round = from; researchReady && !carried && round <= maxRound; round++) {
        if (expired()) { state.stopReason = 'wall-clock'; break; }
        // A round is admitted only if the verdict after it is still affordable.
        const over = budgetGate(`round ${round}`, sumProjections(...state.seats.filter((seat) => !downOf(seat) && !policyBlocked(seat)).map((seat) => oneCall(seat, round)), chairmanCall()));
        if (over) { state.stopReason = 'budget'; break; }
        await runRound(round);
        if (stopRequested) { state.stopReason = 'human'; break; }
        if (finishRequested) { state.stopReason = 'finish'; break; }
        let stop = stopCheck(round);
        // Keep a brief correction window after the blind round, including early consensus.
        if (!expired() && (round === 0 || !stop || state.rounds[round].some((r) => r.question))) {
          const humanStop = await humanGate(round, stop);
          if (humanStop) { state.stopReason = humanStop; break; }
          // A note at a unanimous round 0 is meant for the seats, not just the chairman: defer the
          // consensus stop so round 1 runs with the note. Round 1 then stops or continues as usual.
          if (round === 0 && stop === 'consensus' && state.humanNotes[0]?.length && round < maxRound) {
            record({ type: 'reopen', round, stop });
            fire('reopen', { round, stop });
            stop = null;
          }
        }
        if (stop) { state.stopReason = stop; break; }
      }
      record({ type: 'stop', reason: state.stopReason, rounds: state.rounds.length, ...(state.stopContext ? { context: state.stopContext } : {}) });
      fire('stopped', { reason: state.stopReason, rounds: state.rounds.length, context: state.stopContext });
      // The verdict is under the cap and the wall clock too. A verdict skipped for either can be
      // written later, on request, through POST .../synthesize.
      if (stopRequested || state.stopReason === 'human') skipVerdict('you stopped the review', 'human');
      else if (!researchReady) skipVerdict('research did not finish; discussion was not started', 'research');
      else if (!state.rounds.length) skipVerdict('no round ran', 'no-round');
      else if (expired()) skipVerdict('the wall clock ran out', 'wall-clock');
      else {
        const crossing = budgetGate('verdict', chairmanCall());
        if (crossing) skipVerdict(budgetRefusal(crossing, 'verdict'), 'budget');
        else await verdict();
      }
      state.status = 'done';
      fire('done', { reason: state.stopReason, synthesis: synthesisOf(state.verdict), cancelled: stopRequested });
    } catch (e) {
      if (e.code === 'INTERRUPTED') throw e;
      state.status = 'error';
      record({ type: 'error', message: e.message });
      fire('error', { message: e.message });
      throw e;
    }
    return state;
  }

  return { state, run, requestStop, requestFinish, requestInterrupt, canFinish };
}

// What leaves the engine about a seat (events, transcript). Vendor and label are for the human
// side; prompts never carry them.
function pub(seat) {
  return { id: seat.id, vendor: seat.vendor, label: seat.label, lens: seat.lens, colour: seat.colour, index: seat.index, model: seat.model, effort: seat.effort, mood: seat.mood, account: seat.account, ...(seat.endpoint ? { endpoint: seat.endpoint, keyEnv: seat.keyEnv } : {}) };
}

// Where each seat stands relative to the round's majority stance, for the card and strip tints:
//   agreed     on the stance most seats took (a strict plurality among the named options)
//   disagreed  on another named option
//   neutral    an "other:" stance, or any named option when no stance has a strict plurality
//   passed     PASS
//   null       no valid reply (failed, timed out, off contract)
// Pure, so the transcript rebuild computes the same thing. Returns { [seatId]: state }.
// Whether the verdict was written: 'done', 'skipped' (budget, wall clock, no round), 'failed'
// (the chairman's reply never met the grammar), or 'missing' (the debate died before it).
export function synthesisOf(verdict) {
  if (!verdict) return 'missing';
  return verdict.skipped ? 'skipped' : verdict.failed ? 'failed' : 'done';
}

export function hasUsableRound(rounds, seatCount) {
  return rounds.some((round) => round?.length === seatCount && round.some((r) => r.valid && !r.failed && !r.usedTools && !r.toolFail && !r.parsed?.pass));
}

export function positions(replies) {
  const count = {};
  for (const r of replies) if (r.valid && !r.failed && r.stanceKey && r.stanceKey !== 'PASS' && !r.stanceKey.startsWith('other: ')) count[r.stanceKey] = (count[r.stanceKey] || 0) + 1;
  const sorted = Object.entries(count).sort((a, b) => b[1] - a[1]);
  const majority = sorted.length && (sorted.length === 1 || sorted[0][1] > sorted[1][1]) ? sorted[0][0] : null;
  const out = {};
  for (const r of replies) {
    const id = r.seat?.id ?? `${r.seat?.vendor}:${r.seat?.lens}`;
    if (!r.valid || r.failed || !r.stanceKey) out[id] = null;
    else if (r.stanceKey === 'PASS') out[id] = 'passed';
    else if (r.stanceKey.startsWith('other: ')) out[id] = 'neutral';
    else if (!majority) out[id] = 'neutral';
    else out[id] = r.stanceKey === majority ? 'agreed' : 'disagreed';
  }
  return out;
}

// Sum reported figures. Coverage distinguishes missing measurements from measured zeros,
// for tokens and dollars independently; renderers must label incomplete totals.
export function addUsage(a, b) {
  const sum = (k) => (a?.[k] || 0) + (b?.[k] || 0);
  const cost = a?.cost == null && b?.cost == null ? null : (a?.cost || 0) + (b?.cost || 0);
  const cov = (u) => u?.costCoverage || (u ? { reported: u.cost == null ? 0 : 1, of: 1 } : { reported: 0, of: 0 });
  const ca = cov(a), cb = cov(b);
  const tokens = (u) => u?.tokenCoverage || { reported: u ? 1 : 0, of: u ? 1 : 0 };
  const ta = tokens(a), tb = tokens(b);
  const cliCoverage = u => {
    if (u?.providerTotalCoverage) return u.providerTotalCoverage;
    const coverage = tokens(u);
    return u?.providerTotal != null ? coverage : { reported: 0, of: coverage.of };
  };
  const pa = cliCoverage(a), pb = cliCoverage(b);
  const usageVersion = a?.usageVersion ?? b?.usageVersion;
  return { input: sum('input'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), output: sum('output'), thinking: sum('thinking'), cost, ms: sum('ms'),
    ...(a?.providerTotal != null || b?.providerTotal != null ? { providerTotal: sum('providerTotal'),
      providerTotalCoverage: { reported: pa.reported + pb.reported, of: pa.of + pb.of } } : {}),
    costCoverage: { reported: ca.reported + cb.reported, of: ca.of + cb.of },
    tokenCoverage: { reported: ta.reported + tb.reported, of: ta.of + tb.of }, ...(usageVersion ? { usageVersion } : {}) };
}

export function sumProjections(...ps) {
  const out = {};
  for (const p of ps) for (const [vendor, x] of Object.entries(p || {})) {
    const v = (out[vendor] ??= { tokens: 0, cost: 0 });
    v.tokens += x.tokens || 0;
    v.cost = v.cost == null || x.cost == null ? null : v.cost + x.cost;
  }
  return out;
}

// The spend ledger of a list of rows (a transcript, or the board's events): one entry per call.
// `attempt` rows are the ledger itself. Rows that name an attempt are descriptions and add
// nothing. Rows from before the ledger (no attemptId anywhere): a reply or verdict carries the
// whole turn, retries included; a reprompt counts only when its turn never got a reply (the
// debate was cut off between the two calls).
export function ledgerEntries(rows) {
  const out = [];
  const settled = new Set(rows.filter((r) => r.type === 'attempt' && r.attemptId).map((r) => r.attemptId));
  const replied = new Set(rows.filter((r) => r.type === 'reply' && !r.attemptId).map((r) => `${r.round}:${r.seat?.id || `${r.seat?.vendor}:${r.seat?.lens}`}`));
  for (const r of rows) {
    if (r.type === 'attempt-start') {
      if (!settled.has(r.attemptId)) out.push({ ...r, type: 'attempt', usage: null, unknown: true, errorKind: 'interrupted' });
      continue;
    }
    if (r.type === 'attempt') { out.push(r); continue; }
    if (r.attemptId || !r.usage) continue;
    if (r.type === 'reply' || r.type === 'verdict') out.push({ ...r, kind: r.type });
    else if (r.type === 'reprompt' && !replied.has(`${r.round}:${r.seat?.id || `${r.seat?.vendor}:${r.seat?.lens}`}`)) out.push({ ...r, kind: 'reprompt' });
  }
  return out;
}

// Roll the ledger up per seat (by instance id), per round, and in total. Used by the usage strip
// and the decision record. bySeat[id] = { seat, usage }; rows older than schemaVersion 2 fall
// back to vendor:lens. unknownAttempts: calls that ended without a usage report.
export function rollup(rows) {
  const bySeat = {}, byRound = {}, bySeatRound = {};
  let total = null; // not a zero row: costCoverage counts only real calls
  let unknownAttempts = 0;
  for (const r of ledgerEntries(rows)) {
    if (!r.usage || r.usage.tokenCoverage?.reported < r.usage.tokenCoverage?.of) unknownAttempts++;
    const usage = r.usage || { ...EMPTY_USAGE, cost: r.cost ?? null, ms: r.ms || 0, tokenCoverage: { reported: 0, of: 1 } };
    const key = r.seat ? (r.seat.id || `${r.seat.vendor}:${r.seat.lens}`) : 'other';
    bySeat[key] = { seat: r.seat || null, usage: addUsage(bySeat[key]?.usage, usage) };
    const rk = ['verdict', 'research'].includes(r.kind) ? r.kind : String(r.round);
    byRound[rk] = addUsage(byRound[rk], usage);
    (bySeatRound[key] ??= {})[rk] = addUsage(bySeatRound[key][rk], usage); // one seat, one round
    total = addUsage(total, usage);
  }
  return { bySeat, byRound, bySeatRound, total: total ?? { ...EMPTY_USAGE }, unknownAttempts };
}
