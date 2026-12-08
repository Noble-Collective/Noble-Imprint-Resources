// node --test .github/scripts/gate-report.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, parseLogErrors, renderSummary, fingerprint, packText, publish, REPORT_NAME, MAX_TEXT } from './gate-report.mjs';

const SHA = 'a'.repeat(40);
const RUN = 'https://github.com/o/r/actions/runs/1';
const BOOK = 'series/Narrative Journey Series/Foundations/The Call of Christ';
const err = (o = {}) => ({ rule: 'R12', severity: 'error', path: `${BOOK}/sessions/01-One.md`, book: BOOK, message: '<Foo> at 01-One.md line 12 is not a known tag.', fix: 'Use a known tag.', ...o });
const warn = (o = {}) => ({ rule: 'R7', severity: 'warning', path: `${BOOK}/sessions/x.md`, book: BOOK, message: 'x.md is not named NN-Name.md.', fix: 'Rename it next time.', ...o });
const ok = (id, name) => ({ id, name, outcome: 'success', log: '' });

test('parseLogErrors: ::error lines (with or without a title), nothing else', () => {
  const log = 'hello\n::error::Book "A" has no id.\n::warning::meh\n::error title=search-terms.json::"kjv" points at nothing\n\n3 problem(s).';
  assert.deepEqual(parseLogErrors(log), ['Book "A" has no id.', '"kjv" points at nothing']);
  assert.deepEqual(parseLogErrors(''), []);
});

test('all green: nothing holds, the warnings are kept', () => {
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [warn()], checks: [ok('contract', 'Content contract')] });
  assert.equal(r.v, 1);
  assert.equal(r.sha, SHA);
  assert.equal(r.held, false);
  assert.deepEqual(r.holding, []);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.fingerprint, null);
});

test('contract errors hold; warnings never do', () => {
  const r = buildReport({
    sha: SHA, runUrl: RUN, contract: [err(), warn()],
    checks: [{ id: 'contract', name: 'Content contract', outcome: 'failure', log: '' }],
  });
  assert.equal(r.held, true);
  assert.equal(r.holding.length, 1);
  assert.deepEqual(r.holding[0], { source: 'Content contract', rule: 'R12', book: BOOK, path: err().path, message: err().message, fix: 'Use a known tag.', kind: 'content' });
  assert.equal(r.warnings.length, 1);
  assert.match(r.fingerprint, /^[0-9a-f]{16}$/);
});

test('an older check that failed → each of its ::error lines holds', () => {
  const r = buildReport({
    sha: SHA, runUrl: RUN, contract: [],
    checks: [{ id: 'book_ids', name: 'Every public book has a good, unique "id"', outcome: 'failure', log: '::error::Book "X" has no "id".\n1 book id problem(s).' }],
  });
  assert.equal(r.held, true);
  assert.equal(r.holding[0].message, 'Book "X" has no "id".');
  assert.equal(r.holding[0].source, 'Every public book has a good, unique "id"');
});

test('a failed step with no ::error line still holds: the checking tools broke, with its last lines', () => {
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [], checks: [{ id: 't', name: 'Guard tests (audience)', outcome: 'failure', log: 'boom' }] });
  assert.equal(r.holding.length, 1);
  assert.equal(r.holding[0].kind, 'tooling');
  assert.match(r.holding[0].message, /"Guard tests \(audience\)" broke/);
  assert.deepEqual(r.holding[0].detail, ['boom']);
});

test('the contract could not run (no JSON) but its step failed → one holding item', () => {
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: null, checks: [{ id: 'contract', name: 'Content contract', outcome: 'failure', log: '' }] });
  assert.equal(r.holding.length, 1);
  assert.match(r.holding[0].message, /could not run/);
});

test('the app acceptance failed → a holding item with the app run link', () => {
  const r = buildReport({
    sha: SHA, runUrl: RUN, contract: [],
    checks: [{ id: 'app', name: 'App acceptance', outcome: 'failure', log: 'App acceptance run: https://github.com/N/App/actions/runs/9\n::error::The app\'s content acceptance failed for aaaaaaa' }],
  });
  assert.equal(r.holding.length, 1);
  assert.equal(r.holding[0].source, 'App acceptance');
  assert.equal(r.holding[0].link, 'https://github.com/N/App/actions/runs/9');
  assert.match(r.holding[0].message, /app/i);
});

test('the website / Institute acceptance failed → a holding item naming that product, with its run link', () => {
  for (const [id, name, product] of [['website', 'Website acceptance', 'website'], ['institute', 'Institute acceptance', 'Institute']]) {
    const r = buildReport({
      sha: SHA, runUrl: RUN, contract: [],
      checks: [{ id, name, outcome: 'failure', log: `${name} run: https://github.com/N/X/actions/runs/7\n::error::failed` }],
    });
    assert.equal(r.holding.length, 1);
    assert.equal(r.holding[0].source, name);
    assert.equal(r.holding[0].link, 'https://github.com/N/X/actions/runs/7');
    assert.match(r.holding[0].message, new RegExp(product));
  }
});

test('a skipped acceptance (no token) is a warning in the log, never a hold', () => {
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [], checks: [{ id: 'institute', name: 'Institute acceptance', outcome: 'success', log: '::warning::Institute acceptance skipped: no token' }] });
  assert.equal(r.held, false);
});

test('skipped / cancelled steps add nothing', () => {
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [], checks: [{ id: 'app', name: 'App acceptance', outcome: 'skipped', log: '' }] });
  assert.equal(r.held, false);
});

test('fingerprint: same problems on the next commit = same; line numbers and order do not matter; a new problem = new', () => {
  const a = fingerprint([err(), err({ rule: 'R10', message: 'pic.png is missing.' })].map((f) => ({ ...f, source: 'c' })));
  const b = fingerprint([err({ rule: 'R10', message: 'pic.png is missing.' }), err({ message: '<Foo> at 01-One.md line 40 is not a known tag.' })].map((f) => ({ ...f, source: 'c' })));
  const c = fingerprint([err(), err({ rule: 'R10', message: 'other.png is missing.' })].map((f) => ({ ...f, source: 'c' })));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(fingerprint([]), null);
});

test('renderSummary groups by book (its folder name), with each fix', () => {
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [err(), warn(), warn({ book: null, path: '.DS_Store', message: '.DS_Store is a system file.' })], checks: [{ id: 'contract', name: 'Content contract', outcome: 'failure', log: '' }] });
  const md = renderSummary(r);
  assert.match(md, /Held/);
  assert.match(md, /### The Call of Christ/);
  assert.match(md, /Fix: Use a known tag\./);
  assert.match(md, /Whole repository/);
});

test('packText keeps the JSON under the check-run limit by dropping warnings, and says so', () => {
  const many = Array.from({ length: 2000 }, (_, i) => warn({ message: `warning number ${i} `.padEnd(80, '.') }));
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [err(), ...many], checks: [] });
  const text = packText(r);
  assert.ok(text.length <= MAX_TEXT);
  const back = JSON.parse(text);
  assert.equal(back.holding.length, 1);
  assert.ok(back.warnings.length < many.length);
  assert.equal(back.warningsTotal, many.length);
});

test('publish posts ONE completed, neutral check run named for the website to find', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201, json: async () => ({ id: 5, html_url: 'h' }) }; };
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [err()], checks: [] });
  await publish(r, { token: 't', repo: 'o/r', fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/check-runs');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.name, REPORT_NAME);
  assert.equal(body.head_sha, SHA);
  assert.equal(body.status, 'completed');
  assert.equal(body.conclusion, 'neutral');
  assert.equal(JSON.parse(body.output.text).fingerprint, r.fingerprint);
  assert.match(body.output.title, /1 problem holds/);
});

// --- Tiers P3 (Collective-Shared plans/2026-12-08-content-gate-tiers.md §2.5) ---------------------------------------
import { failureDetail } from './acceptance-detail.mjs';
import { hiddenBookDirs, readyFrom } from './ready-to-publish.mjs';

const LOG = [
  'Can the app read this content?\tContent gates\t2026-12-08T10:00:00.0000000Z ##[group]Run bash tool/content_acceptance.sh gates',
  'Can the app read this content?\tContent gates\t2026-12-08T10:00:01.0000000Z shell: /usr/bin/bash -e {0}',
  'Can the app read this content?\tContent gates\t2026-12-08T10:00:02.0000000Z ##[group]❌ /home/runner/work/App/test/book_cover_test.dart: books should have cover image (failed)',
  'Can the app read this content?\tContent gates\t2026-12-08T10:00:02.1000000Z Add a cover image under the assets/Noble-Imprint-Resources/series/Liturgies/Alas and Did My Savior Bleed/ — one of `cover.svg`, `cover.png`.',
  'Can the app read this content?\tContent gates\t2026-12-08T10:00:03.0000000Z ##[error]108 tests passed, 1 failed.',
  'Can the app read this content?\tContent gates\t2026-12-08T10:00:03.1000000Z ##[error]Process completed with exit code 1.',
].join('\n');

test('failureDetail: the lines of a failed product run that name the problem, without Actions noise', () => {
  const d = failureDetail(LOG);
  assert.ok(d.some((l) => /books should have cover image/.test(l)), d.join('\n'));
  assert.ok(d.some((l) => /Add a cover image under .*Alas and Did My Savior Bleed/.test(l)));
  assert.ok(!d.some((l) => /Process completed|shell:|##\[group\]Run/.test(l)), d.join('\n'));
  assert.ok(d.length <= 12);
  assert.deepEqual(failureDetail(''), []);
  // The website's own words come through too.
  assert.ok(failureDetail('j\ts\t2026-12-08T10:00:00Z series/X/Book/sessions/01-A.md: @include "Foo" has no block\nj\ts\t2026-12-08T10:00:00Z 1 problem(s): the site can\'t read this content as it should.').some((l) => /01-A\.md/.test(l)));
});

test('a product failure carries its run\'s own words, and the book + file they name', () => {
  const log = 'App acceptance run: https://github.com/N/App/actions/runs/9\n'
    + 'DETAIL: Add a cover image under the assets/Noble-Imprint-Resources/series/Liturgies/Alas and Did My Savior Bleed/ — one of `cover.svg`.\n'
    + 'DETAIL: 108 tests passed, 1 failed.\n'
    + "::error::App's content acceptance failed for aaaaaaa — live stays where it is.";
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [], checks: [{ id: 'app', name: 'App acceptance', outcome: 'failure', log }] });
  const f = r.holding[0];
  assert.equal(f.link, 'https://github.com/N/App/actions/runs/9');
  assert.equal(f.book, 'series/Liturgies/Alas and Did My Savior Bleed');
  assert.match(f.message, /app can't use Alas and Did My Savior Bleed/);
  assert.match(f.fix, /^Add a cover image under the series\/Liturgies\//);
  assert.deepEqual(f.detail.length, 2);
});

test('findings in hidden books are marked hidden; the ready-to-publish list rides in the report', () => {
  const HB = 'series/Liturgies/Alas and Did My Savior Bleed';
  const ready = [{ book: HB, total: 0, findings: [] }];
  const r = buildReport({ sha: SHA, runUrl: RUN, contract: [warn(), warn({ book: HB, path: `${HB}/sessions/1.md` })], checks: [], hidden: [HB], ready });
  assert.equal(r.warnings.find((w) => w.book === HB).hidden, true);
  assert.equal(r.warnings.find((w) => w.book === BOOK).hidden, undefined);
  assert.deepEqual(r.ready, ready);
  assert.deepEqual(buildReport({ sha: SHA, runUrl: RUN, contract: [], checks: [] }).ready, null);
});

test('hiddenBookDirs: books (with sessions/) whose meta.json says hidden — never the Test Book', () => {
  const files = {
    'series/L/Alas/meta.json': '{"status":"hidden"}', 'series/L/Alas/sessions/1.md': 'x',
    'series/L/Pub/meta.json': '{"status":"public"}', 'series/L/Pub/sessions/1.md': 'x',
    'series/N/F/Test Book/meta.json': '{"status":"hidden"}', 'series/N/F/Test Book/sessions/1.md': 'x',
    'series/N/F/Draft/meta.json': '{"status": "hidden"}', 'series/N/F/Draft/sessions/1.md': 'x',
  };
  assert.deepEqual(hiddenBookDirs(Object.keys(files), (p) => files[p]).sort(), ['series/L/Alas', 'series/N/F/Draft']);
});

test('readyFrom: per hidden book, the errors it would have if it were public (0 = ready)', () => {
  const findings = [
    { severity: 'error', book: 'series/L/Alas', path: 'series/L/Alas/meta.json', message: 'no id', fix: 'add one', rule: 'R2' },
    { severity: 'warning', book: 'series/L/Alas', path: 'p', message: 'w', rule: 'R7' },
    { severity: 'error', book: 'series/L/Pub', path: 'p', message: 'already public = already holds', rule: 'R3' },
  ];
  assert.deepEqual(readyFrom(findings, ['series/L/Alas', 'series/N/F/Draft']), [
    { book: 'series/L/Alas', total: 1, findings: [{ rule: 'R2', path: 'series/L/Alas/meta.json', message: 'no id', fix: 'add one' }] },
    { book: 'series/N/F/Draft', total: 0, findings: [] },
  ]);
});

// Steve 2026-12-08: the emails hold only REAL problems, each with how to fix it — never "go look at the run".
const VAGUE = /open the gate run|has the whole story|steve can open it/i;
const ICON_ERR = '::error::icon="zz" (in series/X/Book/sessions/1.md) has no drawing: add icons/infographic/zz.svg, or use the name of one that is there.';
const GUARD_DUP = 'not ok 6 - the real repo passes\n  error: |-\n    + \'icon="zz" (in series/X/Book/sessions/1.md) has no drawing\'';

test('a guard test that failed only because its check failed is not a second problem', () => {
  const r = buildReport({
    sha: SHA, runUrl: RUN, contract: [],
    checks: [
      { id: 'g_icons', name: 'Guard tests (infographic icons)', outcome: 'failure', log: GUARD_DUP },
      { id: 'icons', name: 'Every infographic icon has a usable drawing', outcome: 'failure', log: ICON_ERR },
    ],
  });
  assert.equal(r.holding.length, 1);
  assert.match(r.holding[0].message, /zz\.svg/);
  assert.equal(r.holding[0].kind, 'content');
});

test('every holding item is content (with what to change) or tooling (says so, with the failing lines) — never vague', () => {
  const r = buildReport({
    sha: SHA, runUrl: RUN, contract: null,
    checks: [
      { id: 'g_audience', name: 'Guard tests (audience)', outcome: 'failure', log: 'not ok 2 - decide: unknown value\n  error: expected 1 got 2' },
      { id: 'contract', name: 'Content contract', outcome: 'failure', log: 'TypeError: x is not a function' },
      { id: 'app', name: 'App acceptance', outcome: 'failure', log: 'App acceptance run: https://github.com/N/App/actions/runs/9\nDETAIL: resource_processor_test: expected 3 got 4' },
      { id: 'icons', name: 'Every infographic icon has a usable drawing', outcome: 'failure', log: ICON_ERR },
    ],
  });
  for (const f of r.holding) {
    assert.ok(['content', 'tooling'].includes(f.kind), JSON.stringify(f));
    assert.doesNotMatch(`${f.message} ${f.fix || ''}`, VAGUE, JSON.stringify(f));
  }
  const tooling = r.holding.filter((f) => f.kind === 'tooling');
  assert.deepEqual(tooling.map((f) => f.source), ['Guard tests (audience)', 'Content contract', 'App acceptance']);
  for (const f of tooling) {
    assert.match(f.message, /not (a|in the) content|not the content/i);
    assert.ok(f.detail && f.detail.length, `${f.source} carries its failing lines`);
  }
  assert.ok(tooling[0].detail.some((l) => /decide: unknown value/.test(l)));
  assert.ok(tooling[1].detail.some((l) => /x is not a function/.test(l)));
});

test('a product failure that names a content file is content: its own words, no "see the run" fix', () => {
  const log = 'App acceptance run: https://github.com/N/App/actions/runs/9\n'
    + 'DETAIL: Add a cover image under the assets/Noble-Imprint-Resources/series/Liturgies/Alas/ — one of `cover.svg`.\n';
  const f = buildReport({ sha: SHA, runUrl: RUN, contract: [], checks: [{ id: 'app', name: 'App acceptance', outcome: 'failure', log }] }).holding[0];
  assert.equal(f.kind, 'content');
  assert.doesNotMatch(`${f.message} ${f.fix || ''}`, VAGUE);
  assert.match(f.fix, /cover image/i);
});
