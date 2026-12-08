#!/usr/bin/env node
// Content gate C5 (Collective-Shared plans/2026-11-21-content-contract.md §3 Layer 3 / §5 C5): ONE report per gate run.
//
// The gate's last step gathers what held `live` (contract errors in public books, any older check that failed, the
// app's acceptance) and the warnings, and posts them as a check run named REPORT_NAME on the commit:
//   output.summary = the findings in plain words, grouped by book (also written to the run summary);
//   output.text    = the same as JSON (v1), which the website's content-gate tick reads (it has Checks: read on this
//                    repo; Actions artifacts would need more) to send the hold email after 15 minutes, the all-clear,
//                    and the Monday warnings digest. Nothing is emailed from here: this repo is public.
// The check run is always "neutral": the gate's own run is what passes or fails.
//
// CLI (in the gate): node gate-report.mjs --contract <findings.json> --logs <dir with <step id>.log>
//   env STEPS = toJSON(steps), GITHUB_SHA, RUN_URL, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const REPORT_NAME = 'Content gate report';
export const MAX_TEXT = 60000; // GitHub's limit is 65,535 characters

// The gate's checking steps, by step id, in the order they run. Anything failing here holds live.
export const CHECK_STEPS = [
  ['g_live', 'Gate tests (advance-live)'],
  ['g_audience', 'Guard tests (audience)'],
  ['audience', 'Every audience is a known value'],
  ['g_ids', 'Guard tests (book ids)'],
  ['ids', 'Every public book has a good, unique "id"'],
  ['g_icons', 'Guard tests (infographic icons)'],
  ['icons', 'Every infographic icon has a usable drawing'],
  ['g_terms', 'Guard tests (search terms)'],
  ['terms', 'Check search-terms.json'],
  ['g_contract', 'Guard tests (content contract)'],
  ['contract', 'Content contract'],
  ['app', 'App acceptance'],
  ['website', 'Website acceptance'],
  ['institute', 'Institute acceptance'],
];

// The products whose content-acceptance run the gate waits for (scripts/acceptance.sh), by step id.
const PRODUCTS = { app: 'app', website: 'website', institute: 'Institute' };

export function parseLogErrors(log) {
  const out = [];
  for (const line of String(log || '').split(/\r?\n/)) {
    const m = /^::error(?:\s[^:]*)?::(.*)$/.exec(line);
    if (m && m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

const keyOf = (f) => [f.source, f.rule || '', f.path || '', String(f.message || '').replace(/\bline \d+/g, 'line #')].join('|');

// Same problems = same fingerprint, whatever the commit, the order, or the line a problem moved to.
export function fingerprint(holding) {
  if (!holding || !holding.length) return null;
  const keys = [...new Set(holding.map(keyOf))].sort();
  return crypto.createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 16);
}

const pick = (f, source) => {
  const o = { source, rule: f.rule || null, book: f.book || null, path: f.path || null, message: f.message, fix: f.fix || null };
  if (f.line) o.line = f.line;
  return o;
};

// Tiers P3: the "DETAIL: …" lines acceptance.sh writes from a failed product run (acceptance-detail.mjs).
const detailLines = (log) => String(log || '').split(/\r?\n/).map((l) => /^DETAIL: (.+)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());

// The book folder a product's words point at (the app names files under its assets/Noble-Imprint-Resources/ copy).
function bookIn(text) {
  const m = /(?:^|[\s"'`(/])(series\/[^/\n]+\/(?:[^/\n]+\/)?[^/\n]+?)\/(?:sessions\/|meta\.json|cover\.|\s|$)/.exec(String(text || ''));
  return m ? m[1] : null;
}
function fileIn(text) {
  const m = /(?:^|[\s"'`(/])((?:series|bibles|icons)\/[^\n:"'`]+?\.(?:md|json|svg|png|jpg|jpeg|webp))\b/.exec(String(text || ''));
  return m ? m[1] : null;
}

// Steve 2026-12-08: a holding item is REAL — kind 'content' (a file to change, and how) or kind 'tooling' (the checks
// themselves broke: it says so, nothing to change in the library, with the failing lines). Never "go look at the run".
// A guard test that failed only because its own check failed is the same problem: left out.
const GUARD_OF = { g_audience: 'audience', g_ids: 'ids', g_icons: 'icons', g_terms: 'terms', g_contract: 'contract' };
const APP_COPY = /assets\/Noble-Imprint-Resources\//g;
const TOOLING_FIX = 'Steve: fix the check (its failing lines are above), or move live by hand: run the Content gate with this commit and a reason.';

// The lines of a failed check's log that say what broke: failed test names, errors. Last lines when nothing matches.
export function toolingLines(log) {
  const out = [];
  const lines = String(log || '').split(/\r?\n/);
  for (const raw of lines) {
    const l = raw.trim();
    let m;
    if ((m = /^not ok \d+ - (.+)$/.exec(l))) out.push(`Failed test: ${m[1]}`);
    else if ((m = /^::error(?:\s[^:]*)?::(.+)$/.exec(l))) out.push(m[1].trim());
    else if (/^(?:\w*Error|error)\b:?/.test(l) && l.length > 6) out.push(l);
  }
  const picked = out.length ? out : lines.map((l) => l.trim()).filter(Boolean).slice(-5);
  return [...new Set(picked)].slice(0, 8).map((l) => l.slice(0, 300));
}

const tooling = (source, what, detail) => ({
  source, kind: 'tooling', rule: null, book: null, path: null,
  message: `${what} This is not a content problem: nothing to change in the library.`,
  fix: TOOLING_FIX, ...(detail && detail.length ? { detail } : {}),
});

// contract: the CLI's --json array, or null when it didn't produce one. checks: [{ id, name, outcome, log }].
// hidden: book dirs whose status is hidden (their findings get `hidden: true`, so emails list public books first);
// ready: ready-to-publish.mjs's list (null when it didn't run).
export function buildReport({ sha, runUrl, contract, checks, hidden = [], ready = null }) {
  const holding = [];
  const warnings = [];
  const hiddenSet = new Set(hidden || []);
  for (const f of contract || []) {
    const o = pick(f, 'Content contract');
    if (o.book && hiddenSet.has(o.book)) o.hidden = true;
    if (f.severity === 'error') holding.push({ ...o, kind: 'content' }); else warnings.push(o);
  }
  const failed = new Set((checks || []).filter((c) => c.outcome === 'failure').map((c) => c.id));
  for (const c of checks || []) {
    if (c.outcome !== 'failure') continue;
    if (c.id === 'contract') {
      if (!contract) holding.push(tooling(c.name, 'The content contract could not run on this commit.', toolingLines(c.log)));
      continue; // its errors are already in
    }
    if (GUARD_OF[c.id] && failed.has(GUARD_OF[c.id])) continue; // the same problem as its check's
    const product = PRODUCTS[c.id];
    if (product) {
      const link = (/acceptance run: (\S+)/.exec(c.log || '') || [])[1] || null;
      const detail = detailLines(c.log).map((l) => l.replace(APP_COPY, ''));
      const lead = detail.find((l) => fileIn(l) || bookIn(l)) || null;
      if (!lead) {
        holding.push({ ...tooling(c.name, `The ${product}'s own tests failed on this commit, but they don't point at any content file: most likely a problem in the ${product}.`, detail.length ? detail : toolingLines(c.log)), link });
        continue;
      }
      const book = bookIn(lead) || detail.map(bookIn).find(Boolean) || null;
      const filePath = fileIn(lead) || detail.map(fileIn).find(Boolean) || null;
      const where = filePath || (book ? bookName(book) : 'this content');
      holding.push({ source: c.name, kind: 'content', rule: null, book, path: filePath, message: `The ${product} can't use ${where}.`, fix: lead, link, detail });
      continue;
    }
    const msgs = parseLogErrors(c.log);
    if (msgs.length) for (const m of msgs) holding.push({ source: c.name, kind: 'content', rule: null, book: bookIn(m), path: fileIn(m), message: m, fix: null });
    else holding.push(tooling(c.name, `The check "${c.name}" broke on this commit.`, toolingLines(c.log)));
  }
  return { v: 1, sha, runUrl, held: holding.length > 0, fingerprint: fingerprint(holding), holding, warnings, warningsTotal: warnings.length, ready: ready || null };
}

const bookName = (book) => (book ? book.split('/').pop() : 'Whole repository');

function groupByBook(list) {
  const groups = new Map();
  for (const f of list) {
    const k = bookName(f.book);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  return groups;
}

function mdList(list) {
  const out = [];
  for (const [book, fs_] of groupByBook(list)) {
    out.push(`### ${book}`, '');
    for (const f of fs_) {
      out.push(`- ${f.message}${f.path ? ` (\`${f.path}\`)` : ''}`);
      if (f.fix) out.push(`  Fix: ${f.fix}`);
      if (f.link) out.push(`  ${f.link}`);
    }
    out.push('');
  }
  return out.join('\n');
}

export function renderSummary(r) {
  const head = r.held
    ? `**Held:** ${r.holding.length} problem${r.holding.length === 1 ? '' : 's'} keep this commit (${String(r.sha).slice(0, 7)}) from going public.`
    : `**Nothing holds** this commit (${String(r.sha).slice(0, 7)}).`;
  const parts = ['## Content gate report', '', head, ''];
  if (r.held) parts.push(mdList(r.holding));
  if (r.warningsTotal) parts.push(`<details><summary>${r.warningsTotal} warning${r.warningsTotal === 1 ? '' : 's'} (never hold; emailed weekly)</summary>`, '', mdList(r.warnings), '</details>');
  return parts.join('\n');
}

export function packText(r) {
  let out = { ...r };
  let text = JSON.stringify(out);
  let keep = r.warnings.length;
  while (text.length > MAX_TEXT && keep > 0) {
    keep = Math.floor(keep * 0.8);
    out = { ...r, warnings: r.warnings.slice(0, keep) };
    text = JSON.stringify(out);
  }
  if (text.length > MAX_TEXT && r.ready) { // last resort: the ready list keeps its counts, loses its details
    out = { ...out, ready: r.ready.map((b) => ({ ...b, findings: [] })) };
    text = JSON.stringify(out);
  }
  return text;
}

const title = (r) => (r.held ? `${r.holding.length} problem${r.holding.length === 1 ? '' : 's'} hold${r.holding.length === 1 ? 's' : ''} live` : `Nothing holds live · ${r.warningsTotal} warning${r.warningsTotal === 1 ? '' : 's'}`);

export async function publish(r, { token, repo, fetchImpl = fetch }) {
  let summary = renderSummary(r);
  if (summary.length > MAX_TEXT) summary = `${summary.slice(0, MAX_TEXT - 40)}\n\n… (cut; see the gate run)`;
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/check-runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
    body: JSON.stringify({
      name: REPORT_NAME, head_sha: r.sha, status: 'completed', conclusion: 'neutral', details_url: r.runUrl || undefined,
      output: { title: title(r), summary, text: packText(r) },
    }),
  });
  if (!res.ok) throw new Error(`check run POST → ${res.status}`);
  return res.json();
}

// --- CLI ---------------------------------------------------------------------------------------------------------
async function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  let contract = null;
  try { contract = JSON.parse(fs.readFileSync(arg('--contract'), 'utf8')); if (!Array.isArray(contract)) contract = null; } catch { contract = null; }
  let steps = {};
  try { steps = JSON.parse(process.env.STEPS || '{}'); } catch { steps = {}; }
  const logs = arg('--logs');
  const checks = CHECK_STEPS.filter(([id]) => steps[id]).map(([id, name]) => {
    let log = '';
    try { log = fs.readFileSync(path.join(logs, `${id}.log`), 'utf8'); } catch { /* no log */ }
    return { id, name, outcome: steps[id].outcome, log };
  });
  let readyJson = null;
  try { readyJson = JSON.parse(fs.readFileSync(arg('--ready'), 'utf8')); } catch { readyJson = null; }
  const r = buildReport({
    sha: process.env.GITHUB_SHA, runUrl: process.env.RUN_URL, contract, checks,
    hidden: (readyJson && readyJson.hidden) || [], ready: (readyJson && readyJson.ready) || null,
  });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${renderSummary(r)}\n`);
  console.log(`${title(r)} (fingerprint ${r.fingerprint || '—'})`);
  const out = await publish(r, { token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY });
  console.log(`Report: ${out.html_url}`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('gate-report.mjs')) {
  main(process.argv.slice(2)).catch((e) => { console.error(`::warning::Could not post the content gate report: ${e.message}`); process.exit(0); });
}
