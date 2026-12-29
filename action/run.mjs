// The GitHub Action's entry point (see action.yml). Reads the event, loads EmbeddingGemma
// through transformers.js from the cached model folder, and runs check.mjs.
import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import * as tf from '@huggingface/transformers';
import { embedder, MODELS } from '../src/embed.js';
import { LIKELY, PR_LIKELY } from '../src/threshold.js';
import { check, daily } from './check.mjs';
import { vectorCache } from './vectors.mjs';

const env = process.env;
const number = (s, fallback) => {
  if (s == null || s === '') return fallback;
  const x = Number(s);
  if (!(x > 0 && x < 1)) throw new Error(`A threshold must be between 0 and 1, not "${s}".`);
  return x;
};

const cacheDir = env.ISSUETWIN_CACHE || join(env.HOME || '.', '.cache', 'issuetwin');
tf.env.cacheDir = join(cacheDir, 'models');

const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
const raw = await embedder(tf, 'gemma');
// Issues and PRs keep separate files, so a run of one never drops the other's vectors.
const store = (kind) => vectorCache(
  raw,
  join(cacheDir, 'vectors', `${(env.GITHUB_REPOSITORY || 'repo').replace('/', '__')}-${kind}`),
  `${MODELS.gemma.id}:${MODELS.gemma.dtype}:${MODELS.gemma.prefix}`,
);
const options = {
  repo: env.GITHUB_REPOSITORY,
  token: env.ISSUETWIN_TOKEN,
  threshold: number(env.ISSUETWIN_THRESHOLD, LIKELY),
  prThreshold: number(env.ISSUETWIN_PR_THRESHOLD, PR_LIKELY),
  dryRun: env.ISSUETWIN_DRY_RUN === 'true',
  log: (s) => console.log(s),
};

let results, caches;
if (['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) {
  const [issue, pr] = caches = [store('issues'), store('prs')];
  results = await daily({ ...options, embed: { issue: issue.embed, pr: pr.embed }, save: () => caches.forEach((c) => c.save()) });
} else {
  caches = [store(event.pull_request ? 'prs' : 'issues')];
  results = [await check({ ...options, event, embed: caches[0].embed })];
  caches[0].save();
}
const sum = (key) => caches.reduce((n, c) => n + c.stats[key], 0);
console.log(`Vectors: ${sum('embedded')} embedded, ${sum('reused')} reused from the cache.`);

if (env.GITHUB_OUTPUT) {
  const matches = results.flatMap((r) => r.matches ?? []).map((m) => m.n);
  appendFileSync(env.GITHUB_OUTPUT, `comment=${results.map((r) => r.action).join(',') || 'none'}\nmatches=${[...new Set(matches)].join(',')}\n`);
}
