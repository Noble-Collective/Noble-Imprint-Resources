#!/usr/bin/env node
// The content gate's last step (Collective-Shared plans/2026-11-18-content-gate-live-branch.md §4).
//
// `live` is the branch the public website reads. This moves it forward to a commit that just passed every content
// check, and only forward: the ref update is a non-force PATCH, so GitHub itself refuses anything that isn't a
// fast-forward. It never creates `live` (that is a go-live step, P3): while `live` doesn't exist it reports that and
// does nothing.
//
// It also says whether the website's baked snapshot needs a refresh (refresh-cache.yml), which the old
// deploy-website-on-config.yml did on every meta.json / search-terms.json / icons/ push. Page text needs nothing:
// the website's 30 s cache picks up the new commit.
//
// Usage (in Actions, GITHUB_TOKEN + GITHUB_REPOSITORY set):
//   node .github/scripts/advance-live.mjs probe   <sha> [<before>]   — before the checks: does `live` exist?
//                                                                       If not, today's rule: refresh the website
//                                                                       when before..sha touched its config.
//   node .github/scripts/advance-live.mjs classify <sha>               — first: tier 0/1/2 of live..sha (never fails:
//                                                                       any error = tier 2, check everything).
//   node .github/scripts/advance-live.mjs settle <sha>                 — P4, tiers 1–2 only: wait for main to settle
//                                                                       (writes go=true|false; never fails).
//   node .github/scripts/advance-live.mjs advance <sha> [--override]  — after the checks pass (env TIER from classify).
// Both write key=value lines to $GITHUB_OUTPUT (live_exists, live_sha, advanced, refresh_website, …).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ZERO_SHA = /^0+$/;

// Pure: what to do with `live`, given where it is and how `sha` relates to it.
//   liveSha       — current live sha, or null when the branch doesn't exist
//   compare       — GitHub compare status of live...sha: 'ahead' (live is an ancestor of sha), 'identical',
//                   'behind' (sha is already in live's history), 'diverged'
//   onMain        — sha is main's head or in main's history
export function decide({ sha, liveSha, compare, onMain }) {
  if (!liveSha) return { action: 'skip', reason: 'no-live', message: '`live` does not exist yet (created at go-live, P3). Nothing to advance.' };
  if (liveSha === sha || compare === 'identical') return { action: 'skip', reason: 'already', message: `live is already at ${short(sha)}.` };
  if (compare === 'behind') return { action: 'skip', reason: 'already-in-live', message: `${short(sha)} is already in live's history (a later push got there first).` };
  if (onMain === false) return { action: 'fail', reason: 'not-on-main', message: `${short(sha)} is not on main. live only follows main.` };
  if (compare === 'ahead') return { action: 'advance', reason: 'ahead', message: `Advance live ${short(liveSha)} → ${short(sha)}.` };
  return {
    action: 'fail',
    reason: 'diverged',
    message: `live (${short(liveSha)}) is not an ancestor of ${short(sha)} (main was rewritten?). Fix: run the Content gate by hand with the sha and a reason.`,
  };
}

// Pure: does this list of changed paths need the website snapshot rebuilt? `truncated` = the list may be incomplete
// (GitHub caps a compare at 300 files), so assume yes.
export function needsWebsiteRefresh(files, { truncated = false } = {}) {
  if (truncated) return true;
  return files.some((f) => f === 'search-terms.json' || f === 'meta.json' || f.endsWith('/meta.json') || f.startsWith('icons/'));
}

// Pure (P6): does this change reach the app? The app ships series/, bibles/, search-terms.json and icons/ (its
// Content Release, published by Noble-Imprint-App publish-content.yml), but never the hidden Test Book, which the
// Playwright suites commit to constantly. Same paths as the old notify-app.yml push filter.
export function needsAppPublish(files, { truncated = false } = {}) {
  if (truncated) return true;
  return files.some((f) => {
    if (f.startsWith('series/')) return !/^series\/(.+\/)?Test Book\//.test(f);
    return f.startsWith('bibles/') || f === 'search-terms.json' || f.startsWith('icons/');
  });
}

// --- Tiers (Collective-Shared plans/2026-12-08-content-gate-tiers.md §2.1) -----------------------------------------
// Which checks can this candidate need? Diffed over live..candidate (the whole unpublished range, not one push).
//   0 Hidden — every changed path is inside a book folder whose meta.json says "hidden" at BOTH live and the
//              candidate: the free contract checks only (hidden problems are warnings), no product checks, no app
//              publish. 814 of 900 pushes Nov 19 – Dec 7 were vault backups of one hidden book.
//   1 Content — anything else without bibles/: the full gate (the website skips its whole-Bible tests).
//   2 Bible — any bibles/ change, or a truncated compare: everything.
// Anything ambiguous goes up: a hidden ↔ public flip, a new or deleted book, a shared commonSeries/commonSubseries
// file, icons/, search-terms.json, tooling, a status that can't be read.

// Pure: the book folder (series/<S>/<Book> or series/<S>/<Sub>/<Book>) a path sits in, or null. `isBook(dir)` says
// whether a folder is a book in the candidate (it has a sessions/ folder).
export function bookDirOf(p, isBook) {
  const parts = String(p).split('/');
  if (parts[0] !== 'series') return null;
  for (const n of [3, 4]) {
    if (parts.length <= n) break;
    const dir = parts.slice(0, n).join('/');
    if (isBook(dir)) return dir;
  }
  return null;
}

// statusAt('live' | 'candidate', bookDir) → 'hidden' | 'public' | 'unknown' | null (no meta.json). May throw.
export async function classify({ files, truncated = false, isBook, statusAt }) {
  if (truncated) return { tier: 2, reason: 'too many changed files to list (truncated compare): checking everything', books: [] };
  if (files.some((f) => f.startsWith('bibles/'))) return { tier: 2, reason: 'a Bible file changed', books: [] };
  const books = new Set();
  for (const f of files) {
    const dir = bookDirOf(f, isBook);
    if (!dir) return { tier: 1, reason: `${f} is not inside a book`, books: [] };
    books.add(dir);
  }
  for (const dir of books) {
    let live, cand;
    try {
      [live, cand] = await Promise.all([statusAt('live', dir), statusAt('candidate', dir)]);
    } catch (e) {
      return { tier: 1, reason: `could not read ${dir}/meta.json (${e.message})`, books: [] };
    }
    if (live !== 'hidden' || cand !== 'hidden') {
      return { tier: 1, reason: `${dir.split('/').pop()} is ${cand ?? 'missing'} now (was ${live ?? 'missing'} at live)`, books: [] };
    }
  }
  const names = [...books].map((d) => d.split('/').pop()).join(', ');
  return { tier: 0, reason: books.size ? `only hidden books changed (${names})` : 'nothing changed', books: [...books] };
}

const short = (s) => (s ? String(s).slice(0, 7) : String(s));

// --- P4 batching (Collective-Shared plans/2026-12-08-content-gate-tiers.md §2.2) -----------------------------------
// Tiers 1–2 only (tier 0 never waits): before the paid product checks, wait until main has had no push for 10 min,
// capped at 30 min after the oldest unpublished commit. The waiting happens in this public repo's own job (free).
// Then:
//   - live already has this commit (an earlier batch published it) → nothing to check: exit in seconds;
//   - main's head is this commit → check it;
//   - main moved on and the newer push has its own gate run queued or going → step aside: that run checks main's head
//     (the concurrency group keeps exactly one waiting run, always the newest push's). Only a run that WAITED steps
//     aside: a run that is already past quiet/cap at its first look checks its own commit at once, so a burst of
//     pushes can never make runs chase each other forever;
//   - the newer push has no run (e.g. "[skip ci]") or GitHub can't say → check this commit (as before P4).
// Every check therefore runs on its own run's head_sha, so the report, the product runs, advance and the website's
// tick (content-gate-digest.js, which reads the newest run on main) need no change. Never fails: an error = go now.
export const SETTLE_QUIET_MS = 10 * 60 * 1000;
export const SETTLE_CAP_MS = 30 * 60 * 1000;
const SETTLE_POLL_MS = 60 * 1000;
const SETTLE_MAX_MS = 35 * 60 * 1000; // a hard stop, whatever the clock says

// Pure: go now, or how long until quiet/cap. Unreadable times = go (never wait on bad data).
export function settleDecision({ now, lastPushAt, oldestAt, quietMs = SETTLE_QUIET_MS, capMs = SETTLE_CAP_MS }) {
  const sinceLast = now - lastPushAt;
  const sinceOldest = now - oldestAt;
  if (!Number.isFinite(sinceLast) || !Number.isFinite(sinceOldest)) return { go: true, reason: 'unknown', waitMs: 0 };
  if (sinceLast >= quietMs) return { go: true, reason: 'quiet', waitMs: 0 };
  if (sinceOldest >= capMs) return { go: true, reason: 'cap', waitMs: 0 };
  return { go: false, reason: 'wait', waitMs: Math.min(quietMs - sinceLast, capMs - sinceOldest) };
}

const inLive = (cmp) => cmp && (cmp.status === 'identical' || cmp.status === 'behind');
const mins = (ms) => `${Math.round(ms / 6000) / 10} min`;

// api: liveSha, mainHead → { sha, date }, compare (with commits [{ sha, date }] + totalCommits), lastPushAt(sha) → ISO
// or null, hasActiveRun(sha) → bool. Returns { go, reason, message, log }.
export async function settle({ api, sha, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), quietMs, capMs }) {
  const log = [];
  const started = now();
  const done = (go, reason, message) => { log.push(message); return { go, reason, message, log }; };
  try {
    for (let first = true; ; first = false) {
      const liveSha = await api.liveSha();
      if (!liveSha) return done(true, 'no-live', 'No live branch: nothing to batch, checking now.');
      if (inLive(await api.compare(liveSha, sha))) return done(false, 'already', `live already has ${short(sha)} (an earlier run published it): nothing to check.`);
      const head = await api.mainHead();
      const cmp = await api.compare(liveSha, head.sha);
      if (inLive(cmp)) return done(false, 'already', `live already has main's head ${short(head.sha)}: nothing to check.`);
      const commits = (cmp && cmp.commits) || [];
      const partial = !commits.length || (cmp.totalCommits || 0) > commits.length;
      const oldestAt = partial ? 0 : Math.min(...commits.map((c) => Date.parse(c.date)));
      const lastPushAt = Date.parse((await api.lastPushAt(head.sha).catch(() => null)) || head.date);
      const t = now();
      const d = settleDecision({ now: t, lastPushAt, oldestAt, quietMs, capMs });
      if (d.go) {
        const why = d.reason === 'quiet' ? `main has been still for ${mins(t - lastPushAt)}` : d.reason === 'cap' ? `the oldest unpublished commit is ${mins(t - oldestAt)} old (cap)` : 'times unreadable';
        if (head.sha !== sha && !first && (await api.hasActiveRun(head.sha).catch(() => false))) {
          return done(false, 'superseded', `${why}; main moved on to ${short(head.sha)}, whose own gate run checks it. Stepping aside.`);
        }
        return done(true, d.reason, `${why}: checking ${short(sha)}${head.sha !== sha ? ` (main is at ${short(head.sha)}, which has no gate run of its own)` : ''}.`);
      }
      if (t - started >= SETTLE_MAX_MS) return done(true, 'timeout', `Waited ${mins(t - started)}: checking ${short(sha)} now.`);
      if (first) log.push(`Main is still moving (last push ${mins(t - lastPushAt)} ago, ${commits.length} unpublished commit(s)): waiting up to ${mins(d.waitMs)}.`);
      await sleep(Math.max(1000, Math.min(d.waitMs, SETTLE_POLL_MS)));
    }
  } catch (e) {
    return done(true, 'error', `Could not settle (${e.message}): checking ${short(sha)} now.`);
  }
}

// --- GitHub REST (injectable for tests) ---------------------------------------------------------------------------

export function githubApi({ token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, fetchImpl = fetch } = {}) {
  const base = `https://api.github.com/repos/${repo}`;
  async function call(method, url, body) {
    const res = await fetchImpl(`${base}${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404) return null;
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${method} ${url} → ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }
  return {
    async liveSha() {
      const ref = await call('GET', '/git/ref/heads/live');
      return ref?.object?.sha ?? null;
    },
    // { status, files: [paths], truncated }
    async compare(baseSha, headSha) {
      const c = await call('GET', `/compare/${baseSha}...${headSha}`);
      if (!c) return null;
      // A rename counts on both sides (a book moved out of / into a folder).
      const files = (c.files || []).flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
      const n = (c.files || []).length;
      const commits = (c.commits || []).map((x) => ({ sha: x.sha, date: x.commit?.committer?.date || x.commit?.author?.date }));
      return { status: c.status, files, truncated: n >= 300 || (c.total_commits > 0 && !c.files), commits, totalCommits: c.total_commits || 0 };
    },
    // P4: main's head and its commit time.
    async mainHead() {
      const c = await call('GET', '/commits/main');
      return { sha: c.sha, date: c.commit?.committer?.date };
    },
    // P4: when the push that made `sha` main's head happened (the repo activity feed), or null.
    async lastPushAt(sha) {
      const a = await call('GET', '/activity?ref=refs/heads/main&activity_type=push&per_page=5');
      const hit = (a || []).find((x) => x.after === sha);
      return hit ? hit.timestamp : null;
    },
    // P4: does a content-gate push run for `sha` wait or run right now?
    async hasActiveRun(sha) {
      const r = await call('GET', `/actions/workflows/content-gate.yml/runs?event=push&head_sha=${sha}&per_page=10`);
      return ((r && r.workflow_runs) || []).some((x) => x.status !== 'completed');
    },
    async moveLive(sha) {
      await call('PATCH', '/git/refs/heads/live', { sha, force: false });
    },
    // The "status" in <bookDir>/meta.json at a ref: 'hidden' | 'public' | 'unknown' (unreadable / other) | null (none).
    async statusAt(ref, bookDir) {
      const p = `${bookDir}/meta.json`.split('/').map(encodeURIComponent).join('/');
      const res = await fetchImpl(`${base}/contents/${p}?ref=${ref}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github.raw+json', 'x-github-api-version': '2022-11-28' },
      });
      if (res.status === 404) return null;
      const text = await res.text();
      if (!res.ok) throw new Error(`GitHub GET contents ${bookDir}/meta.json → ${res.status}`);
      try {
        const st = JSON.parse(text)?.status;
        return st === 'hidden' || st === 'public' ? st : 'unknown';
      } catch {
        return 'unknown';
      }
    },
  };
}

// --- Orchestration (tested with a fake api) -------------------------------------------------------------------------

export async function probe({ api, sha, before }) {
  const liveSha = await api.liveSha();
  const out = { live_exists: liveSha ? 'true' : 'false', live_sha: liveSha || '', refresh_website: 'false' };
  const log = [];
  if (liveSha) {
    log.push(`live is at ${short(liveSha)}.`);
    return { out, log };
  }
  // No live yet: the website still reads main, so keep the old deploy-website-on-config rule (on every push,
  // whatever the checks say).
  log.push('live does not exist yet (P3 creates it). The website reads main; keeping the old snapshot-refresh rule.');
  if (!before) return { out, log };
  if (ZERO_SHA.test(before)) {
    out.refresh_website = 'true';
    log.push('No previous commit to compare with: refreshing the website snapshot to be safe.');
    return { out, log };
  }
  const cmp = await api.compare(before, sha).catch((e) => {
    log.push(`Could not compare ${short(before)}...${short(sha)} (${e.message}): refreshing to be safe.`);
    return null;
  });
  out.refresh_website = !cmp || needsWebsiteRefresh(cmp.files, cmp) ? 'true' : 'false';
  if (cmp) log.push(`${cmp.files.length} file(s) changed; website snapshot refresh: ${out.refresh_website}.`);
  return { out, log };
}

// tier: the classify step's answer ('0' | '1' | '2'); empty/undefined (it didn't run: a manual override) = as before.
export async function advance({ api, sha, tier }) {
  const liveSha = await api.liveSha();
  const log = [];
  const out = { advanced: 'false', refresh_website: 'false', publish_app: 'false', live_before: liveSha || '', live_after: liveSha || '' };
  if (!liveSha) {
    const d = decide({ sha, liveSha });
    log.push(d.message);
    return { out, log, decision: d };
  }
  const cmp = await api.compare(liveSha, sha);
  let onMain;
  if (cmp?.status === 'ahead') {
    const m = await api.compare(sha, 'main');
    onMain = m ? m.status === 'ahead' || m.status === 'identical' : false;
  }
  const d = decide({ sha, liveSha, compare: cmp?.status, onMain });
  log.push(d.message);
  if (d.action !== 'advance') return { out, log, decision: d };
  await api.moveLive(sha);
  out.advanced = 'true';
  out.live_after = sha;
  out.refresh_website = needsWebsiteRefresh(cmp.files, cmp) ? 'true' : 'false';
  out.publish_app = String(tier) !== '0' && needsAppPublish(cmp.files, cmp) ? 'true' : 'false';
  log.push(`live moved to ${short(sha)}. ${cmp.files.length} file(s) since the last live; website snapshot refresh: ${out.refresh_website}; app publish: ${out.publish_app}.`);
  return { out, log, decision: d };
}

// classify against the real repo: the candidate's book folders from the checkout (root = the candidate tree).
export async function runClassify({ api, sha, root = '.' }) {
  const liveSha = await api.liveSha();
  if (!liveSha) return { tier: '1', tier_reason: 'no live branch yet' };
  const cmp = await api.compare(liveSha, sha);
  if (!cmp) return { tier: '2', tier_reason: `could not compare live...${short(sha)}: checking everything` };
  if (cmp.status === 'identical' || cmp.status === 'behind') return { tier: '0', tier_reason: 'already in live' };
  const isBook = (dir) => fs.existsSync(path.join(root, dir, 'sessions'));
  const statusAt = (which, dir) => api.statusAt(which === 'live' ? liveSha : sha, dir);
  const c = await classify({ files: cmp.files, truncated: cmp.truncated, isBook, statusAt });
  return { tier: String(c.tier), tier_reason: c.reason.replace(/\s+/g, ' ') };
}

function writeOutputs(out) {
  const lines = Object.entries(out).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, sha, arg3] = process.argv.slice(2);
  if (!['probe', 'advance', 'classify', 'settle'].includes(cmd) || !/^[0-9a-f]{40}$/.test(sha || '')) {
    console.log('::error::Usage: advance-live.mjs probe|classify|settle|advance <40-char sha> [before]');
    process.exit(2);
  }
  const api = githubApi();
  try {
    if (cmd === 'classify') {
      // Never fails: any error = tier 2 (check everything).
      const out = await runClassify({ api, sha }).catch((e) => ({ tier: '2', tier_reason: `classify failed (${e.message}): checking everything` }));
      console.log(`Tier ${out.tier}: ${out.tier_reason}`);
      writeOutputs(out);
      process.exit(0);
    }
    if (cmd === 'settle') {
      // Never fails: any error = go (check now).
      const r = await settle({ api, sha });
      r.log.forEach((l) => console.log(l));
      writeOutputs({ go: r.go ? 'true' : 'false', settle_reason: r.reason });
      process.exit(0);
    }
    if (cmd === 'probe') {
      const { out, log } = await probe({ api, sha, before: arg3 });
      log.forEach((l) => console.log(l));
      writeOutputs(out);
    } else {
      const { out, log, decision } = await advance({ api, sha, tier: process.env.TIER });
      log.forEach((l) => console.log(l));
      writeOutputs(out);
      if (decision.action === 'skip' && decision.reason === 'no-live') console.log(`::notice::${decision.message}`);
      if (decision.action === 'fail') {
        console.log(`::error::${decision.message}`);
        process.exit(1);
      }
    }
  } catch (e) {
    console.log(`::error::${e.message}`);
    process.exit(1);
  }
}
