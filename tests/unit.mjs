// Fast checks of everything that is not the model: cleaning issue text, finding a repo's
// template, keyword search, ranking, how the test questions are built, PR links, the backlog
// sweep's requests and the Action's comment.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { issueText, templateLines } from '../src/text.js';
import { BM25, tokens } from '../src/bm25.js';
import { Matcher, candidates } from '../src/match.js';
import { parseRepo } from '../src/github.js';
import { groups, questions, embedCached } from '../scripts/data.mjs';
import { score, rankOfRight } from '../scripts/measure.mjs';
import { linkedIssues, dupLinks, sameIssue, prText, prTemplate, isBot } from '../src/prs.js';
import { clusters, closeRequests, send } from '../src/sweep.js';
import { LIKELY } from '../src/threshold.js';
import { itemOf, commentBody, MARKER } from '../action/check.mjs';

let passed = 0;
const pending = [];
const t = (name, fn) => {
  const r = fn();
  if (r instanceof Promise) pending.push(r.then(() => passed++, (e) => { e.message = `${name}: ${e.message}`; throw e; }));
  else passed++;
};

const TEMPLATE = '### What is the issue?\n\n### OS\n\n### GPU\n\n### Ollama version\n';
const mk = (n, title, body = '', extra = {}) => ({ n, title, body, created: `2026-01-${String(n % 28 + 1).padStart(2, '0')}`, state: 'open', ...extra });

t('template lines are found from the repo itself, not hard-coded', () => {
  const issues = Array.from({ length: 50 }, (_, i) => mk(i + 1, `bug ${i}`, `${TEMPLATE}something unique ${i}`));
  const tpl = templateLines(issues);
  assert.ok(tpl.has('### what is the issue?'));
  assert.ok(tpl.has('### ollama version'));
  assert.ok(!tpl.has('something unique 3'));
  const text = issueText(issues[3], tpl);
  assert.equal(text, 'bug 3\nsomething unique 3');
});

t('only the first lines of a log are kept; comments, links and images go', () => {
  const body = '<!-- please fill in -->\nIt crashes on start, see [the docs](https://x.y/z).\n![shot](https://img/a.png)\n```\nError: CUDA out of memory\nline 2\nline 3\nline 4\nline 5\nline 6\n```\nThanks';
  const text = issueText(mk(1, 'Crash on start', body));
  assert.ok(text.includes('see the docs'));
  assert.ok(!text.includes('https'));
  assert.ok(!text.includes('please fill in'));
  assert.ok(text.includes('Error: CUDA out of memory'));
  assert.ok(text.includes('line 4') && !text.includes('line 5'));
  assert.ok(text.endsWith('Thanks'));
  assert.equal(issueText(mk(2, '  Just a title  ', '')), 'Just a title');
});

t('keyword search ranks shared rare words first', () => {
  const ix = new BM25();
  ix.add('model fails to load on AMD GPU with ROCm');
  ix.add('feature request: dark mode');
  ix.add('the the the model');
  const s = ix.scores('ROCm GPU not detected');
  assert.ok(s[0] > s[1] && s[0] > s[2]);
  assert.deepEqual(tokens('Why does v0.3.1 crash?'), ['why', 'v0.3.1', 'crash']);
});

t('the matcher mixes body, title and keywords, and ranks best first', () => {
  const v = (a) => { const n = Math.hypot(...a); return Float32Array.from(a.map((x) => x / n)); };
  const body = [v([1, 0, 0]), v([0, 1, 0]), v([0.9, 0.1, 0]), v([1, 0.05, 0])];
  const title = [v([0, 0, 1]), v([0, 1, 0]), v([0, 0.2, 1]), v([0, 0, 1])];
  const texts = ['gpu not found', 'dark mode', 'gpu missing', 'gpu not found on linux'];
  const m = new Matcher(body, title, texts, { body: 1, title: 0, keywords: 0 });
  assert.deepEqual(m.top(2, [0, 1]).map(([j]) => j), [0, 1]);
  // Keywords alone: shared rare words win.
  const k = new Matcher(body, title, texts, { body: 0, title: 0, keywords: 1 });
  assert.equal(k.top(3, [0, 1, 2], 1)[0][0], 0);
  assert.equal(k.top(3, [0, 1, 2], 1)[0][1], 1); // the best keyword match is scaled to 1
  // A draft that is not in the matrix.
  assert.equal(new Matcher(body, title, texts).top({ body: v([0, 1, 0]), title: v([0, 1, 0]), text: 'dark mode please' }, [0, 1, 2, 3], 1)[0][0], 1);
});

t('candidates: earlier issues still open then, or closed in the 30 days before', () => {
  const day = (d) => new Date(Date.UTC(2026, 0, 1) + d * 864e5).toISOString();
  const issues = [
    { n: 1, created: day(0), closed: null },        // still open
    { n: 2, created: day(1), closed: day(5) },      // closed long before #4
    { n: 3, created: day(2), closed: day(60) },     // closed 10 days before #4
    { n: 4, created: day(70), closed: null },
  ];
  assert.deepEqual(candidates(issues)(3), [0, 2]);
  assert.deepEqual(candidates(issues)(1), [0]);
});

t('duplicate links become groups; each later member is a question', () => {
  const issues = [mk(1, 'a'), mk(2, 'b', '', { dupOf: 1 }), mk(3, 'c'), mk(4, 'd', '', { dupOf: 1 }), mk(5, 'e', '', { state: 'duplicate' }), mk(6, 'f', '', { dupOf: 9 })];
  const g = groups(issues);
  assert.equal(g[0], g[1]); assert.equal(g[0], g[3]); assert.equal(g[2], -1);
  const q = questions(issues);
  assert.deepEqual(q.dups, [1, 3]);          // #2 and #4; #1 is the first of its group
  assert.deepEqual(q.others, [2, 5]);        // #3 and #6 (its target is outside the repo); #5 left out
  // #4 is answered correctly by #2 as well as by #1: both are the same bug.
  assert.equal(rankOfRight([[2, 0.9], [1, 0.8]], 3, g), 2);
  assert.equal(rankOfRight([[1, 0.9]], 3, g), 1);
});

t('scoring: top-k, and what a threshold catches and costs', () => {
  const issues = [mk(1, 'a'), mk(2, 'b', '', { dupOf: 1 }), mk(3, 'c'), mk(4, 'd')];
  const q = questions(issues);
  const ranks = new Map([[1, [[0, 0.9]]], [2, [[0, 0.5]]], [3, [[2, 0.7]]]]);
  assert.deepEqual(score(ranks, q, 0.6), { at1: 1, at3: 1, at5: 1, caught: 1, alarms: 0.5 });
  assert.equal(score(ranks, q, 0.95).caught, 0);
});

t('repo names in every form people paste', () => {
  assert.equal(parseRepo('ollama/ollama'), 'ollama/ollama');
  assert.equal(parseRepo('https://github.com/zed-industries/zed/issues'), 'zed-industries/zed');
  assert.equal(parseRepo(' neovim/neovim.git '), 'neovim/neovim');
  assert.equal(parseRepo('just-a-word'), null);
});

t('PR links: closing keywords, same repo only, not inside comments', () => {
  const body = 'This PR fixes #23995\n<!-- fixes #1 -->\nCloses meshery/meshery#12, resolves https://github.com/meshery/meshery/issues/99\nfixes other/repo#5. Fixed: #7. Related to #8';
  assert.deepEqual(linkedIssues(body, 'meshery/meshery'), [7, 12, 99, 23995]);
  assert.deepEqual(linkedIssues('', 'a/b'), []);
});

t('said duplicates: only lines that say duplicate or superseded, never quotes', () => {
  const text = '> duplicate of #1\nI guess this is a duplicate of #20541\nLooks good, see #6\nSuperseded by https://github.com/meshery/meshery/pull/22715';
  assert.deepEqual(dupLinks(text, 21605, 'meshery/meshery'), [20541, 22715]);
  assert.deepEqual(dupLinks('duplicate of #5', 5, 'a/b'), []);
});

t('bots are left out', () => {
  assert.ok(isBot({ login: 'dependabot[bot]', type: 'Bot' }));
  assert.ok(isBot({ login: 'renovate-bot' }));
  assert.ok(!isBot({ login: 'octocat', type: 'User' }));
});

t('same issue: later open PRs, against open or merged earlier ones', () => {
  const prs = [{ n: 1, state: 'merged', closes: [9] }, { n: 2, state: 'closed', closes: [9] }, { n: 3, state: 'open', closes: [9, 10] }, { n: 4, state: 'open', closes: [10] }, { n: 5, state: 'open', closes: [] }];
  assert.deepEqual(sameIssue(prs), [{ pr: 4, issue: 10, by: [3] }, { pr: 3, issue: 9, by: [1] }]);
});

t('PR text: template and issue references taken out', () => {
  const prs = Array.from({ length: 30 }, (_, i) => ({ title: `Fix ${i}`, body: `**Notes for Reviewers**\nThis PR fixes #${100 + i}\nchange ${i} see #4 and https://github.com/a/b/pull/3` }));
  assert.equal(prText(prs[3], prTemplate(prs)), 'Fix 3\nchange 3 see and');
});

const issues = [
  { n: 10, id: 1010, state: 'open' }, { n: 11, id: 1011, state: 'open' }, { n: 12, id: 1012, state: 'open' },
  { n: 13, id: 1013, state: 'duplicate' }, { n: 14, id: 1014, state: 'open' }, { n: 15, id: 1015, state: 'completed' },
];

t('sweep: open issues linked to their best match form groups around the oldest', () => {
  const best = (i) => ({ 1: [0, 0.95], 2: [1, 0.93], 4: [3, 0.99] })[i] ?? (i === 5 ? [0, 0.99] : undefined);
  const ids = (g) => g.map((c) => [c.canonical, c.members.map((m) => m.i)]);
  // #14 only looks like #13, itself closed as a duplicate, so it has nothing to be closed against.
  assert.deepEqual(ids(clusters(issues, best, 0.9)), [[0, [1, 2]]]);
  assert.deepEqual(ids(clusters(issues, best, 0.94)), [[0, [1]]]);
});

t('sweep: GitHub close-as-duplicate requests, with the original id', () => {
  const [r] = closeRequests('o/r', [{ issue: issues[1], original: issues[0] }]);
  assert.deepEqual(r, { issue: 11, original: 10, method: 'PATCH', path: '/repos/o/r/issues/11', body: { state: 'closed', state_reason: 'duplicate', duplicate_issue_id: 1010 } });
  assert.equal(closeRequests('o/r', [{ issue: { n: 2 }, original: { n: 1 } }])[0].body.duplicate_issue_id, null);
});

t('sweep: sends one at a time, looks up missing ids once, stops when GitHub refuses the token', async () => {
  const calls = [];
  const fake = async (u, init = {}) => {
    calls.push([init.method || 'GET', u.replace('https://api.github.com', ''), init.body && JSON.parse(init.body)]);
    if (u.endsWith('/issues/1')) return { ok: true, json: async () => ({ id: 5001 }) };
    if (u.endsWith('/issues/4')) return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) };
    return { ok: true, json: async () => ({}) };
  };
  const reqs = closeRequests('o/r', [2, 3, 4, 5].map((n) => ({ issue: { n }, original: { n: 1 } })));
  const out = await send(reqs, { token: 't', fetch: fake });
  assert.deepEqual(out.map((r) => r.ok), [true, true, false]);
  assert.equal(out[2].error, 'Bad credentials');
  assert.deepEqual(calls.map(([m, p]) => `${m} ${p}`), ['GET /repos/o/r/issues/1', 'PATCH /repos/o/r/issues/2', 'PATCH /repos/o/r/issues/3', 'PATCH /repos/o/r/issues/4']);
  assert.deepEqual(calls[1][2], { state: 'closed', state_reason: 'duplicate', duplicate_issue_id: 5001 });
});

t('Action: which events it acts on', () => {
  assert.equal(itemOf({ issue: { number: 3, state: 'open', title: 'a', body: null, user: { login: 'x', type: 'User' } } }).kind, 'issue');
  assert.equal(itemOf({ pull_request: { number: 4, state: 'open', title: 'b', body: '', user: { login: 'x' } } }).kind, 'pr');
  assert.match(itemOf({ issue: { number: 5, state: 'open', pull_request: {}, user: {} } }).skip, /not about/);
  assert.match(itemOf({ issue: { number: 6, state: 'closed', user: {} } }).skip, /not open/);
  assert.match(itemOf({ pull_request: { number: 7, state: 'open', user: { login: 'dependabot[bot]', type: 'Bot' } } }).skip, /bot/);
});

t('Action: one quiet comment, or none', () => {
  assert.equal(commentBody({ kind: 'issue', matches: [], fixes: [] }), null);
  const c = commentBody({ kind: 'pr', matches: [{ n: 8, title: 'Fix  login\n', label: 'open PR' }], fixes: [{ issue: 3, by: 5, state: 'open' }, { issue: 4, by: 6, state: 'merged' }] });
  assert.ok(c.startsWith(MARKER));
  assert.ok(c.includes('#3 is already being fixed in PR #5.'));
  assert.ok(c.includes('#4 was already fixed in PR #6, which is merged.'));
  assert.ok(c.includes('- #8 `Fix login` (open PR)'));
  const odd = commentBody({ kind: 'issue', matches: [{ n: 9, title: 'Bump `@types/node` ![x](https://img/a.png)', label: 'open' }], fixes: [] });
  assert.ok(odd.includes("- #9 `Bump '@types/node' ![x](https://img/a.png)` (open)"));
  assert.ok(!/close[sd]? #|fix(es)? #/i.test(c)); // never a keyword that would make GitHub link or close anything
});

t('the example on the page is true: #19044 finds #18861 first, and keywords alone do not', () => {
  const file = (ext) => readFileSync(new URL(`../data/snapshots/ollama__ollama.${ext}`, import.meta.url));
  const meta = JSON.parse(file('json'));
  const q = file('bin');
  const row = (r) => {
    const v = Float32Array.from({ length: meta.dims }, (_, x) => q.readInt8(r * meta.dims + x));
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const at = meta.issues.findIndex((x) => x.n === 19044);
  const body = meta.issues.map((_, k) => row(2 * k));
  const title = meta.issues.map((_, k) => row(2 * k + 1));
  const earlier = Array.from({ length: at }, (_, j) => j);
  const best = (weights) => new Matcher(body, title, meta.texts, weights).top(at, earlier, 3).map(([j, s]) => [meta.issues[j].n, s]);
  assert.equal(at, 2655); // "2,655 earlier issues"
  assert.equal(best()[0][0], 18861);
  assert.ok(best()[0][1] >= LIKELY);
  assert.ok(!best({ body: 0, title: 0, keywords: 1 }).some(([n]) => n === 18861));
});

t('embedding progress survives a killed run', async () => {
  const fake = async (texts) => texts.map((x) => Float32Array.from([x.length, 1]));
  const list = Array.from({ length: 2500 }, (_, i) => 'x'.repeat((i % 7) + 1));
  let calls = 0;
  await assert.rejects(embedCached('_unit-resume', list, async (x) => { if (++calls === 2) throw new Error('killed'); return fake(x); }, 2));
  let embedded = 0;
  const v = await embedCached('_unit-resume', list, async (x) => { embedded += x.length; return fake(x); }, 2);
  assert.equal(embedded, 1500); // the first 1,000 were saved before the kill
  assert.ok(v.every((x, i) => x[0] === list[i].length));
  rmSync(new URL('./.cache/_unit-resume.bin', import.meta.url));
});

await Promise.all(pending);
console.log(`${passed}/${passed} unit checks pass`);
