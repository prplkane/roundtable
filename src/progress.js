// Safe transport metadata shared by adapters, saved attempts, diagnostics and the board.
// Never accept provider text, names, paths, IDs or arbitrary event fields here.
export const MIN_CLOCK_GAP_MS = 30_000;
const MAX_ELAPSED = 366 * 86_400_000; // a suspended machine can return days later
const BOUNDS = { elapsedMs: MAX_ELAPSED, timeoutMs: 10_800_000, firstOutputMs: MAX_ELAPSED,
  idleMs: MAX_ELAPSED, boardGapMs: MAX_ELAPSED, stdoutBytes: 16 * 1024 * 1024, stderrBytes: 16 * 1024 * 1024,
  searches: 9, completedSearches: 9, responseBytes: 16 * 1024 * 1024,
  eventCount: 1_000_000, exitCode: 4_294_967_295,
  reconnects: 100 }; // times the CLI reported starting the answer again on a stalled stream
const STAGES = new Set(['waiting', 'started', 'reasoning', 'reply', 'completed', 'tool', 'searching', 'awaiting-answer', 'reconnecting', 'provider-error', 'headers', 'body']);
const OUTCOMES = new Set(['exited', 'completed', 'timeout', 'cancelled', 'spawn-error', 'provider-error', 'policy', 'output-limit', 'protocol']);

const HISTORY = new Set(['ephemeral', 'archived', 'removed', 'provider-managed', 'unconfirmed']);

export function providerHistoryText(rows) {
  const counts = { ephemeral: 0, archived: 0, removed: 0, 'provider-managed': 0, unconfirmed: 0 };
  for (const row of rows) {
    const history = row.progress?.providerHistory;
    if (row.type === 'attempt' && HISTORY.has(history)) counts[history]++;
  }
  const parts = [];
  if (counts.ephemeral) parts.push(`${counts.ephemeral} never saved to chat history`);
  if (counts.archived) parts.push(`${counts.archived} archived`);
  if (counts.removed) parts.push(`${counts.removed} removed from active history`);
  if (counts['provider-managed']) parts.push(`${counts['provider-managed']} managed by the provider`);
  if (counts.unconfirmed) parts.push(`${counts.unconfirmed} with cleanup unconfirmed`);
  return parts.length ? `Internal provider chats · ${parts.join(' · ')}` : '';
}

export function safeProgress(input) {
  const out = {};
  for (const [key, max] of Object.entries(BOUNDS)) if (Number.isSafeInteger(input?.[key]) && input[key] >= 0 && input[key] <= max) out[key] = input[key];
  if (STAGES.has(input?.stage)) out.stage = input.stage;
  if (OUTCOMES.has(input?.outcome)) out.outcome = input.outcome;
  if (HISTORY.has(input?.providerHistory)) out.providerHistory = input.providerHistory;
  return out;
}

function duration(ms) {
  if (ms > 0 && ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return [`${m} min`, s % 60 && `${s % 60} s`].filter(Boolean).join(' ');
  return [`${Math.floor(m / 60)} h`, m % 60 && `${m % 60} min`].filter(Boolean).join(' ');
}

// A gap between board observations can also come from a stalled process or a clock change.
// Older transcripts only tell us when the result was recorded.
export function deadlineExplanation(reason, input) {
  if (reason !== 'timeout' && reason !== 'wall-clock') return '';
  const p = safeProgress(input);
  const limit = reason === 'wall-clock' ? 'review' : p.timeoutMs > 0 ? `${duration(p.timeoutMs)} call` : 'call';
  if (p.boardGapMs >= MIN_CLOCK_GAP_MS)
    return `The ${limit} deadline passed during a ${duration(p.boardGapMs)} gap between board clock checks. Computer sleep, a paused board process or a change to the system clock can cause this.`;
  if (p.timeoutMs > 0 && p.elapsedMs - p.timeoutMs >= MIN_CLOCK_GAP_MS && (reason === 'wall-clock' || p.outcome === 'timeout'))
    return `The board recorded the timeout ${duration(p.elapsedMs - p.timeoutMs)} after the ${duration(p.timeoutMs)} call limit. These saved timings cannot distinguish computer sleep, a paused board or delayed cleanup.`;
  return reason === 'wall-clock' ? 'The review reached its wall-clock limit during the call.' : '';
}

export function researchTimeoutHint(input, reason = 'timeout') {
  if (reason !== 'timeout' && reason !== 'wall-clock') return '';
  const timing = deadlineExplanation(reason, input);
  if (timing) return timing;
  const p = safeProgress(input);
  if (p.outcome !== 'timeout') return '';
  if (p.stage === 'searching') {
    const last = p.idleMs > 0 ? ` The last provider output arrived ${duration(p.idleMs)} before the timeout.` : '';
    return `Web search was the last reported activity. The research deadline expired before the board received a complete source bundle.${last}`;
  }
  if (!p.completedSearches || p.completedSearches !== p.searches || !['awaiting-answer', 'reasoning', 'reply'].includes(p.stage)) return '';
  return 'The searches finished before the deadline. The provider did not deliver a complete source bundle. For another run, choose lower research effort or allow more time for the answer.';
}

export function progressText(input) {
  const p = safeProgress(input);
  if (p.elapsedMs == null) return '';
  const time = p.elapsedMs >= 600_000 ? duration : (ms) => `${Math.round(ms / 1000)} s`;
  const parts = [`Elapsed ${time(p.elapsedMs)}${p.timeoutMs == null ? '' : ` with a ${time(p.timeoutMs)} limit`}.`];
  if (p.firstOutputMs == null && p.stdoutBytes === 0 && p.stderrBytes === 0) parts.push('No provider output arrived.');
  else if (p.firstOutputMs != null) {
    parts.push(`First output after ${time(p.firstOutputMs)}.`);
    if (p.idleMs != null) parts.push(`The board observed no output for the last ${time(p.idleMs)}.`);
  }
  const stages = { waiting: 'waiting for output', started: 'call started', reasoning: 'reasoning', reply: 'answer text received', completed: 'completion received', tool: 'tool activity', searching: 'web search', 'awaiting-answer': 'waiting for the provider’s answer', reconnecting: 'provider reconnecting', 'provider-error': 'provider reported failure', headers: 'HTTP headers received', body: 'HTTP body arriving' };
  if (p.stage) parts.push(`Last observed stage: ${stages[p.stage]}.`);
  if (p.searches != null) parts.push(p.completedSearches == null ? `${p.searches} searches reported.` : `${p.completedSearches} of ${p.searches} searches completed.`);
  if (p.responseBytes > 0) parts.push(`${p.responseBytes} bytes of answer text received.`);
  if (p.reconnects) parts.push(`Provider reconnected ${p.reconnects} time${p.reconnects === 1 ? '' : 's'} and started the answer again.`);
  if (p.exitCode != null) parts.push(`Exit code ${p.exitCode}.`);
  return parts.join(' ');
}
