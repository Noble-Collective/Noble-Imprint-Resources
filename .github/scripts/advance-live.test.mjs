// node --test .github/scripts/advance-live.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, needsWebsiteRefresh, probe, advance, githubApi } from './advance-live.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

test('decide: no live branch → skip, never fail (P3 creates it)', () => {
  const d = decide({ sha: B, liveSha: null });
  assert.equal(d.action, 'skip');
  assert.equal(d.reason, 'no-live');
});

test('decide: live is an ancestor and sha is on main → advance', () => {
  assert.equal(decide({ sha: B, liveSha: A, compare: 'ahead', onMain: true }).action, 'advance');
});

test('decide: already there / already in history → skip', () => {
  assert.equal(decide({ sha: A, liveSha: A, compare: 'identical' }).reason, 'already');
  assert.equal(decide({ sha: A, liveSha: B, compare: 'behind' }).reason, 'already-in-live');
});

test('decide: diverged (main rewritten) → fail loudly', () => {
  const d = decide({ sha: B, liveSha: A, compare: 'diverged' });
  assert.equal(d.action, 'fail');
  assert.match(d.message, /not an ancestor/);
});

test('decide: a commit not on main never becomes live', () => {
  assert.equal(decide({ sha: B, liveSha: A, compare: 'ahead', onMain: false }).reason, 'not-on-main');
});

test('needsWebsiteRefresh: meta.json, search-terms.json, icons/ only', () => {
  assert.equal(needsWebsiteRefresh(['series/X/Book/meta.json']), true);
  assert.equal(needsWebsiteRefresh(['search-terms.json']), true);
  assert.equal(needsWebsiteRefresh(['icons/infographic/heart.svg']), true);
  assert.equal(needsWebsiteRefresh(['series/X/Book/sessions/01.md', 'bibles/bsb/John.md']), false);
  assert.equal(needsWebsiteRefresh(['series/X/meta.json.bak']), false);
  assert.equal(needsWebsiteRefresh([], { truncated: true }), true);
});

function fakeApi({ live = null, compares = {}, failMove = false } = {}) {
  const calls = { moved: [] };
  return {
    calls,
    async liveSha() { return live; },
    async compare(base, head) {
      const c = compares[`${base}...${head}`];
      if (c instanceof Error) throw c;
      return c ?? null;
    },
    async moveLive(sha) {
      if (failMove) throw new Error('422 Update is not a fast forward');
      calls.moved.push(sha);
    },
  };
}

test('advance: no live → does nothing, reports it', async () => {
  const api = fakeApi();
  const r = await advance({ api, sha: B });
  assert.equal(r.decision.reason, 'no-live');
  assert.deepEqual(api.calls.moved, []);
  assert.equal(r.out.advanced, 'false');
  assert.equal(r.out.refresh_website, 'false');
});

test('advance: fast-forward moves live and flags a snapshot refresh for config changes', async () => {
  const api = fakeApi({
    live: A,
    compares: {
      [`${A}...${B}`]: { status: 'ahead', files: ['series/S/Book/meta.json'], truncated: false },
      [`${B}...main`]: { status: 'identical', files: [], truncated: false },
    },
  });
  const r = await advance({ api, sha: B });
  assert.deepEqual(api.calls.moved, [B]);
  assert.equal(r.out.advanced, 'true');
  assert.equal(r.out.live_after, B);
  assert.equal(r.out.refresh_website, 'true');
});

test('advance: text-only change moves live without a snapshot refresh', async () => {
  const api = fakeApi({
    live: A,
    compares: {
      [`${A}...${B}`]: { status: 'ahead', files: ['series/S/Book/sessions/01.md'], truncated: false },
      [`${B}...main`]: { status: 'ahead', files: [], truncated: false },
    },
  });
  const r = await advance({ api, sha: B });
  assert.equal(r.out.advanced, 'true');
  assert.equal(r.out.refresh_website, 'false');
});

test('advance: an older run after a newer one already advanced → skip', async () => {
  const api = fakeApi({ live: C, compares: { [`${C}...${B}`]: { status: 'behind', files: [], truncated: false } } });
  const r = await advance({ api, sha: B });
  assert.equal(r.decision.reason, 'already-in-live');
  assert.deepEqual(api.calls.moved, []);
});

test('advance: diverged → fail, live untouched', async () => {
  const api = fakeApi({ live: A, compares: { [`${A}...${B}`]: { status: 'diverged', files: [], truncated: false } } });
  const r = await advance({ api, sha: B });
  assert.equal(r.decision.action, 'fail');
  assert.deepEqual(api.calls.moved, []);
});

test('advance: GitHub refusing a non-fast-forward surfaces as an error', async () => {
  const api = fakeApi({
    live: A,
    failMove: true,
    compares: {
      [`${A}...${B}`]: { status: 'ahead', files: [], truncated: false },
      [`${B}...main`]: { status: 'identical', files: [], truncated: false },
    },
  });
  await assert.rejects(advance({ api, sha: B }), /fast forward/);
});

test('probe: live exists → no legacy refresh', async () => {
  const r = await probe({ api: fakeApi({ live: A }), sha: B, before: A });
  assert.equal(r.out.live_exists, 'true');
  assert.equal(r.out.refresh_website, 'false');
});

test('probe: no live → keeps the old deploy-website-on-config rule', async () => {
  const cfg = fakeApi({ compares: { [`${A}...${B}`]: { status: 'ahead', files: ['icons/infographic/x.svg'], truncated: false } } });
  assert.equal((await probe({ api: cfg, sha: B, before: A })).out.refresh_website, 'true');
  const text = fakeApi({ compares: { [`${A}...${B}`]: { status: 'ahead', files: ['series/S/B/sessions/1.md'], truncated: false } } });
  const r = await probe({ api: text, sha: B, before: A });
  assert.equal(r.out.live_exists, 'false');
  assert.equal(r.out.refresh_website, 'false');
});

test('probe: no live, unknown range (new branch / compare error) → refresh to be safe', async () => {
  assert.equal((await probe({ api: fakeApi(), sha: B, before: '0'.repeat(40) })).out.refresh_website, 'true');
  const err = fakeApi({ compares: { [`${A}...${B}`]: new Error('boom') } });
  assert.equal((await probe({ api: err, sha: B, before: A })).out.refresh_website, 'true');
});

test('githubApi: 404 on the live ref = no live; PATCH is never a force', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/git/ref/heads/live')) return { status: 404, ok: false, text: async () => '' };
    return { status: 200, ok: true, text: async () => '{}' };
  };
  const api = githubApi({ token: 't', repo: 'o/r', fetchImpl });
  assert.equal(await api.liveSha(), null);
  await api.moveLive(B);
  const patch = seen.find((s) => s.init.method === 'PATCH');
  assert.equal(patch.url, 'https://api.github.com/repos/o/r/git/refs/heads/live');
  assert.deepEqual(JSON.parse(patch.init.body), { sha: B, force: false });
});

// --- P6: the app's content publish runs after the gate, only for changes the app ships ------------------------------
import { needsAppPublish } from './advance-live.mjs';

test('needsAppPublish: series, bibles, search terms, icons — never the hidden Test Book, never tooling', () => {
  assert.equal(needsAppPublish(['series/S/Book/sessions/01.md']), true);
  assert.equal(needsAppPublish(['bibles/bsb/references.json']), true);
  assert.equal(needsAppPublish(['search-terms.json']), true);
  assert.equal(needsAppPublish(['icons/infographic/heart.svg']), true);
  assert.equal(needsAppPublish(['series/Narrative Journey Series/Foundations/Test Book/sessions/3.md']), false);
  assert.equal(needsAppPublish(['.github/workflows/content-gate.yml', 'README.md']), false);
  assert.equal(needsAppPublish(['series/Narrative Journey Series/Foundations/Test Book/meta.json', 'series/X/Y/meta.json']), true);
  assert.equal(needsAppPublish([], { truncated: true }), true);
});

test('advance: publish_app follows the files live moved over', async () => {
  const mk = (files) => fakeApi({
    live: A,
    compares: {
      [`${A}...${B}`]: { status: 'ahead', files, truncated: false },
      [`${B}...main`]: { status: 'identical', files: [], truncated: false },
    },
  });
  assert.equal((await advance({ api: mk(['series/S/B/sessions/1.md']), sha: B })).out.publish_app, 'true');
  assert.equal((await advance({ api: mk(['.github/scripts/x.mjs']), sha: B })).out.publish_app, 'false');
  const none = await advance({ api: fakeApi(), sha: B });
  assert.equal(none.out.publish_app, 'false');
});

// --- Tiers (Collective-Shared plans/2026-12-08-content-gate-tiers.md §2.1) -----------------------------------------
// 0 = only hidden books changed (hidden at BOTH live and the candidate) → no product checks, no app publish.
// 1 = anything else without bibles/. 2 = any bibles/ change. Anything ambiguous = the higher tier.
import { classify, bookDirOf } from './advance-live.mjs';

const ALAS = 'series/Liturgies/Alas and Did My Savior Bleed';
const TEST = 'series/Narrative Journey Series/Foundations/Test Book';
const PUB = 'series/Liturgies/Come Let Us Adore Him';
const BOOKS = new Set([ALAS, TEST, PUB]);
const isBook = (d) => BOOKS.has(d);
function statuses(map) {
  // map: { [dir]: { live, candidate } } — value 'hidden' | 'public' | null (no meta.json there)
  return async (which, dir) => (map[dir] ? map[dir][which] : null);
}
const bothHidden = { [ALAS]: { live: 'hidden', candidate: 'hidden' }, [TEST]: { live: 'hidden', candidate: 'hidden' }, [PUB]: { live: 'public', candidate: 'public' } };

test('bookDirOf: the book folder (3 or 4 deep) a path sits in, or null', () => {
  assert.equal(bookDirOf(`${ALAS}/sessions/1.md`, isBook), ALAS);
  assert.equal(bookDirOf(`${TEST}/meta.json`, isBook), TEST);
  assert.equal(bookDirOf(`${TEST}/images/a.png`, isBook), TEST);
  assert.equal(bookDirOf('series/Liturgies/meta.json', isBook), null);
  assert.equal(bookDirOf('series/Narrative Journey Series/Foundations/commonSubseries/x.md', isBook), null);
  assert.equal(bookDirOf('search-terms.json', isBook), null);
});

test('classify: only hidden-book files (vault backups of a hidden book) → tier 0', async () => {
  const c = await classify({ files: [`${ALAS}/sessions/1.md`, `${ALAS}/sessions/2.md`, `${TEST}/meta.json`], isBook, statusAt: statuses(bothHidden) });
  assert.equal(c.tier, 0);
  assert.deepEqual(c.books.sort(), [ALAS, TEST].sort());
});

test('classify: nothing changed → tier 0', async () => {
  assert.equal((await classify({ files: [], isBook, statusAt: statuses(bothHidden) })).tier, 0);
});

test('classify: a public book → tier 1', async () => {
  const c = await classify({ files: [`${ALAS}/sessions/1.md`, `${PUB}/sessions/1.md`], isBook, statusAt: statuses(bothHidden) });
  assert.equal(c.tier, 1);
  assert.match(c.reason, /Come Let Us Adore Him/);
});

test('classify: hidden → public flip (or public → hidden) → tier 1', async () => {
  const flip = { [ALAS]: { live: 'hidden', candidate: 'public' } };
  assert.equal((await classify({ files: [`${ALAS}/meta.json`], isBook, statusAt: statuses(flip) })).tier, 1);
  const unflip = { [ALAS]: { live: 'public', candidate: 'hidden' } };
  assert.equal((await classify({ files: [`${ALAS}/meta.json`], isBook, statusAt: statuses(unflip) })).tier, 1);
});

test('classify: a new hidden book (no meta.json at live) or a deleted one → tier 1', async () => {
  const added = { [ALAS]: { live: null, candidate: 'hidden' } };
  assert.equal((await classify({ files: [`${ALAS}/meta.json`], isBook, statusAt: statuses(added) })).tier, 1);
  // Deleted / renamed book folder: not a book in the candidate → the path isn't in any book → tier 1.
  assert.equal((await classify({ files: ['series/Liturgies/Old Name/sessions/1.md'], isBook, statusAt: statuses(bothHidden) })).tier, 1);
});

test('classify: shared files, icons, search terms, tooling, unreadable status → tier 1', async () => {
  for (const f of ['series/Narrative Journey Series/commonSeries/x.md', 'series/Narrative Journey Series/Foundations/commonSubseries/y.md',
    'icons/infographic/heart.svg', 'search-terms.json', '.github/workflows/content-gate.yml', 'README.md', 'series/Liturgies/meta.json']) {
    assert.equal((await classify({ files: [`${ALAS}/sessions/1.md`, f], isBook, statusAt: statuses(bothHidden) })).tier, 1, f);
  }
  const odd = { [ALAS]: { live: 'hidden', candidate: 'Hidden' } };
  assert.equal((await classify({ files: [`${ALAS}/sessions/1.md`], isBook, statusAt: statuses(odd) })).tier, 1);
  const boom = async () => { throw new Error('GitHub 502'); };
  assert.equal((await classify({ files: [`${ALAS}/sessions/1.md`], isBook, statusAt: boom })).tier, 1);
});

test('classify: any bibles/ change → tier 2, and a truncated compare → tier 2', async () => {
  assert.equal((await classify({ files: [`${ALAS}/sessions/1.md`, 'bibles/bsb/John.md'], isBook, statusAt: statuses(bothHidden) })).tier, 2);
  assert.equal((await classify({ files: [`${ALAS}/sessions/1.md`], truncated: true, isBook, statusAt: statuses(bothHidden) })).tier, 2);
});

test('advance: tier 0 never publishes the app (hidden-aware needsAppPublish); tier unknown = as before', async () => {
  const mk = () => fakeApi({
    live: A,
    compares: {
      [`${A}...${B}`]: { status: 'ahead', files: [`${ALAS}/sessions/1.md`], truncated: false },
      [`${B}...main`]: { status: 'identical', files: [], truncated: false },
    },
  });
  assert.equal((await advance({ api: mk(), sha: B, tier: '0' })).out.publish_app, 'false');
  assert.equal((await advance({ api: mk(), sha: B, tier: '1' })).out.publish_app, 'true');
  assert.equal((await advance({ api: mk(), sha: B })).out.publish_app, 'true');
});

test('githubApi.statusAt: reads the book meta.json at a ref; missing = null; bad JSON = unknown', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('Missing')) return { status: 404, ok: false, text: async () => '' };
    if (url.includes('Broken')) return { status: 200, ok: true, text: async () => '{not json' };
    assert.match(url, /\/contents\/series\/Liturgies\/Alas%20and%20Did%20My%20Savior%20Bleed\/meta\.json\?ref=a{40}$/);
    return { status: 200, ok: true, text: async () => JSON.stringify({ title: 'x', status: 'hidden' }) };
  };
  const api = githubApi({ token: 't', repo: 'o/r', fetchImpl });
  assert.equal(await api.statusAt(A, ALAS), 'hidden');
  assert.equal(await api.statusAt(A, 'series/Liturgies/Missing'), null);
  assert.equal(await api.statusAt(A, 'series/Liturgies/Broken'), 'unknown');
});

// Found by the tier drills (2026-12-08): a step `node check.mjs | tee log` under Actions' default `bash -e` returns
// tee's status, so a failing check never held live (since C5 added the tees on 2026-11-22). The gate job must run
// every step with pipefail: `defaults.run.shell: bash` (= bash --noprofile --norc -eo pipefail).
test('content-gate.yml: every step runs with pipefail, so a check piped into tee still fails the gate', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(new URL('../workflows/content-gate.yml', import.meta.url), 'utf8').replace(/\r/g, '');
  const job = yml.slice(yml.indexOf('\n  gate:\n'));
  assert.match(job, /\n    defaults:\n      run:\n        shell: bash\n/);
  // and no step overrides it with a shell that drops pipefail
  assert.doesNotMatch(job, /\n\s+shell: (sh|bash -e \{0\})/);
});
