// What the GitHub Action does for one new issue or PR: compare it with the open and recently
// closed ones, then leave one comment, or edit the one it left before. It never closes,
// labels or reopens anything.
import { fetchIssues, fetchPulls } from '../src/github.js';
import { issueText, templateLines } from '../src/text.js';
import { Matcher } from '../src/match.js';
import { linkedIssues, isBot, prText, prTemplate } from '../src/prs.js';

export const MARKER = '<!-- issuetwin -->';
export const LOOKBACK_DAYS = 2; // two days, so one missed daily run loses nothing
export const MAX_DAILY = 50;
const API = 'https://api.github.com';
const SHOW = 3;

function client(token) {
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return async (method, path, body) => {
    const r = await fetch(`${API}${path}`, { method, headers, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`${method} ${path}: GitHub answered ${r.status} ${(await r.text()).slice(0, 200)}`);
    return { data: await r.json(), next: r.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1]?.slice(API.length) };
  };
}

/** The item the event is about, or why there is nothing to do. */
export function itemOf(event) {
  const x = event.pull_request ?? (event.issue && !event.issue.pull_request ? event.issue : null);
  if (!x) return { skip: 'the event is not about an issue or a pull request' };
  if (x.state !== 'open') return { skip: `#${x.number} is not open` };
  if (isBot(x.user)) return { skip: `#${x.number} was opened by a bot` };
  return { kind: event.pull_request ? 'pr' : 'issue', n: x.number, title: x.title, body: x.body || '' };
}

const label = (x, kind) => {
  if (kind === 'issue') return x.state === 'open' || x.state === 'reopened' ? 'open' : 'closed';
  return x.state === 'merged' ? 'merged PR' : x.state === 'open' ? 'open PR' : 'closed PR';
};

// As code, so an old title cannot ping "@someone" or put an image in the comment.
const quoted = (title) => `\`${title.replace(/\s+/g, ' ').replace(/`/g, "'").trim()}\``;

/** The comment text, or null when there is nothing worth saying. */
export function commentBody({ kind, matches, fixes }) {
  if (!matches.length && !fixes.length) return null;
  const out = [MARKER];
  for (const f of fixes) {
    out.push(f.state === 'merged' ? `#${f.issue} was already fixed in PR #${f.by}, which is merged.` : `#${f.issue} is already being fixed in PR #${f.by}.`);
  }
  if (fixes.length) out.push('');
  if (matches.length) {
    out.push(kind === 'pr' ? 'This PR looks like an earlier one:' : 'This might have been filed before:', '');
    for (const m of matches) out.push(`- #${m.n} ${quoted(m.title)} (${m.label})`);
    out.push('');
  }
  out.push(kind === 'pr'
    ? 'If it repeats one of these, a maintainer may want to pick one to review. If not, ignore this comment.'
    : 'If one of them is the same, a maintainer can close this one as a duplicate. If not, ignore this comment.');
  out.push('', `<sub>From IssueTwin, which compares new ${kind === 'pr' ? 'PRs' : 'issues'} with open and recently closed ones. It never closes anything.</sub>`);
  return out.join('\n');
}

export const CLEARED = `${MARKER}\nIssueTwin no longer finds a likely earlier one for this.`;

// Our comment has the marker and comes from a bot or from someone with write access (a token
// of their own). Anybody can type the marker, so the marker alone is not enough.
const WRITERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const isOurs = (c) => c.body?.startsWith(MARKER) && (c.user?.type === 'Bot' || WRITERS.includes(c.author_association));

/** What an item is compared with: open, or closed in the last 30 days. Bot PRs are left out. */
async function loadPool(kind, repo, token, log) {
  if (kind === 'issue') return (await fetchIssues(repo, { token })).issues;
  const { prs, linked } = await fetchPulls(repo, { token });
  log(`Linked issues come from ${linked}.`);
  return prs.filter((p) => !p.bot);
}

const cleaner = (kind, items) => {
  const [template, toText] = kind === 'pr' ? [prTemplate(items), prText] : [templateLines(items), issueText];
  return (x) => toText(x, template);
};

/**
 * @param {object} o
 * @param {string} o.repo          owner/name
 * @param {object} o.event         the webhook payload
 * @param {string} o.token
 * @param {(texts: string[]) => Promise<Float32Array[]>} o.embed
 * @param {number} o.threshold     for issues
 * @param {number} o.prThreshold   for PRs
 * @param {boolean} [o.dryRun]     log the comment instead of writing it
 * @param {object[]} [o.pool]      what to compare with, when the caller already fetched it
 */
export async function check({ repo, event, token, embed, threshold, prThreshold, dryRun = false, log = () => {}, pool }) {
  const item = itemOf(event);
  if (item.skip) { log(`Nothing to do: ${item.skip}.`); return { action: 'none', skip: item.skip }; }
  const { kind, n } = item;

  // Everything filed before it that is still open, or was closed in the last 30 days.
  pool ??= await loadPool(kind, repo, token, log);
  const fixes = [];
  if (kind === 'pr') {
    const closes = pool.find((p) => p.n === n)?.closes ?? linkedIssues(item.body, repo);
    for (const issue of closes) {
      const by = pool.filter((p) => p.n < n && (p.state === 'open' || p.state === 'merged') && p.closes.includes(issue));
      if (by.length) fixes.push({ issue, by: by[0].n, state: by[0].state });
    }
  }
  const earlier = pool.filter((x) => x.n < n);
  const text = cleaner(kind, [...pool.filter((x) => x.n !== n), item]);
  const texts = earlier.map(text);
  const query = text(item);
  log(`Comparing #${n} with ${earlier.length} earlier ${kind === 'pr' ? 'PRs' : 'issues'}.`);

  let matches = [];
  if (earlier.length) {
    const bodies = await embed([...texts, query]);
    const titles = await embed([...earlier.map((x) => x.title.trim()), item.title.trim()]);
    const m = new Matcher(bodies.slice(0, -1), titles.slice(0, -1), texts);
    const t = kind === 'pr' ? prThreshold : threshold;
    const fixedBy = new Set(fixes.map((f) => f.by));
    matches = m.top({ body: bodies.at(-1), title: titles.at(-1), text: query }, earlier.map((_, j) => j), SHOW)
      .filter(([j, s]) => s >= t && !fixedBy.has(earlier[j].n))
      .map(([j, s]) => ({ n: earlier[j].n, title: earlier[j].title, label: label(earlier[j], kind), score: +s.toFixed(3) }));
  }
  for (const x of matches) log(`  #${x.n} scores ${x.score}: ${x.title}`);
  for (const f of fixes) log(`  #${f.issue} is also fixed by #${f.by} (${f.state})`);

  const body = commentBody({ kind, matches, fixes });
  const api = client(token);
  let mine = null;
  for (let path = `/repos/${repo}/issues/${n}/comments?per_page=100`; path && !mine;) {
    const { data, next } = await api('GET', path);
    mine = data.find(isOurs) ?? null;
    path = next;
  }
  const want = body ?? (mine ? CLEARED : null);
  const result = { kind, n, matches, fixes, body: want };
  if (!want) { log('Nothing likely enough to mention. No comment.'); return { ...result, action: 'none' }; }
  if (mine?.body === want) { log('The comment already says this.'); return { ...result, action: 'unchanged', id: mine.id }; }
  if (dryRun) { log(`Dry run, so no comment. It would ${mine ? 'edit' : 'post'}:\n${want}`); return { ...result, action: mine ? 'would-edit' : 'would-post' }; }
  if (mine) {
    await api('PATCH', `/repos/${repo}/issues/comments/${mine.id}`, { body: want });
    log(`Edited comment ${mine.id}.`);
    return { ...result, action: 'edited', id: mine.id };
  }
  const { data } = await api('POST', `/repos/${repo}/issues/${n}/comments`, { body: want });
  log(`Posted comment ${data.id}.`);
  return { ...result, action: 'posted', id: data.id };
}

/**
 * The scheduled run. Embeds every issue and PR, because only a scheduled or manual run may
 * save the cache, then checks the PRs opened in the last LOOKBACK_DAYS days.
 * @param {{ issue: Function, pr: Function }} o.embed  one embedder per kind
 * @param {() => void} [o.save]   writes the vectors to disk, called before any comment
 */
export async function daily({ repo, token, embed, save = () => {}, log = () => {}, ...rest }) {
  const pools = {};
  for (const kind of ['issue', 'pr']) {
    const pool = pools[kind] = await loadPool(kind, repo, token, log);
    if (pool.length) await embed[kind]([...pool.map(cleaner(kind, pool)), ...pool.map((x) => x.title.trim())]);
    log(`Read ${pool.length} ${kind === 'pr' ? 'PRs' : 'issues'}.`);
  }
  save();

  const since = Date.now() - LOOKBACK_DAYS * 864e5;
  const fresh = pools.pr.filter((p) => p.state === 'open' && +new Date(p.created) >= since);
  if (fresh.length > MAX_DAILY) log(`${fresh.length} new PRs. Checking the newest ${MAX_DAILY}.`);
  const results = [];
  let failed = null;
  for (const p of fresh.slice(-MAX_DAILY)) {
    const event = { pull_request: { number: p.n, title: p.title, body: p.body, state: 'open' } };
    try {
      results.push(await check({ repo, token, event, embed: embed.pr, pool: pools.pr, log, ...rest }));
    } catch (err) {
      failed = err;
      log(`::warning::PR #${p.n} was not checked: ${err.message}`);
    }
  }
  // One bad PR must not fail the job, because a failed job saves no cache. All of them is a real fault.
  if (failed && !results.length) throw failed;
  return results;
}
