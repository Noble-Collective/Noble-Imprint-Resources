#!/usr/bin/env node
// Content gate tiers P3 (Collective-Shared plans/2026-12-08-content-gate-tiers.md §2.5 "Ready to publish?"): since
// tier 0 skips the product checks for hidden books and their contract problems are only warnings, nobody would hear
// about what WOULD hold a hidden book until the day it flips to public. So the gate also runs the (vendored, never
// edited) content contract on a scratch copy of the tree where every hidden book says "public", and reports, per
// hidden book, the errors it would then have. The Monday email shows it ("ready" or "N problems to fix first").
// Never fails the gate.
//   node ready-to-publish.mjs --content . --out <ready.json>   → { hidden: [book dirs], ready: [{ book, total, findings }] }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_PER_BOOK = 10;
const isTestBook = (dir) => dir.split('/').pop() === 'Test Book';

// Pure: book folders (series/<S>/<Book> or series/<S>/<Sub>/<Book>, with a sessions/ folder) whose meta.json says
// "status": "hidden". paths = every file path; read(p) = its text.
export function hiddenBookDirs(paths, read) {
  const books = new Set();
  for (const p of paths) {
    const parts = p.split('/');
    const i = parts.indexOf('sessions');
    if (parts[0] === 'series' && (i === 3 || i === 4) && i < parts.length - 1) books.add(parts.slice(0, i).join('/'));
  }
  const out = [];
  for (const dir of books) {
    if (isTestBook(dir)) continue;
    try {
      if (JSON.parse(read(`${dir}/meta.json`) || '{}').status === 'hidden') out.push(dir);
    } catch { /* unreadable meta: the contract already says so */ }
  }
  return out.sort();
}

// Pure: from the contract's findings on the all-public copy, each hidden book's errors (0 = ready to publish).
export function readyFrom(findings, hidden) {
  return hidden.map((book) => {
    const errs = (findings || []).filter((f) => f.severity === 'error' && f.book === book);
    return {
      book,
      total: errs.length,
      findings: errs.slice(0, MAX_PER_BOOK).map((f) => ({ rule: f.rule || null, path: f.path || null, message: f.message, fix: f.fix || null, ...(f.line ? { line: f.line } : {}) })),
    };
  });
}

function walk(root, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, r));
    else out.push(r);
  }
  return out;
}

function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  const root = path.resolve(arg('--content') || '.');
  const outFile = arg('--out');
  const contract = fileURLToPath(new URL('./content-contract.cjs', import.meta.url));
  const paths = walk(root, 'series').concat(['search-terms.json'].filter((p) => fs.existsSync(path.join(root, p))));
  const hidden = hiddenBookDirs(paths, (p) => (fs.existsSync(path.join(root, p)) ? fs.readFileSync(path.join(root, p), 'utf8') : null));
  let ready = [];
  if (hidden.length) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-'));
    // The whole tree minus .git (bibles/ and icons/ too: the contract reads them).
    fs.cpSync(root, tmp, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
    for (const dir of hidden) {
      const f = path.join(tmp, dir, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(f, 'utf8'));
      fs.writeFileSync(f, JSON.stringify({ ...meta, status: 'public' }, null, 2));
    }
    let findings = [];
    try {
      findings = JSON.parse(execFileSync(process.execPath, [contract, '--content', tmp, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    } catch (e) {
      // The CLI exits 1 when there are errors; its JSON is still on stdout.
      try { findings = JSON.parse(e.stdout); } catch { findings = []; }
    }
    ready = readyFrom(findings, hidden);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const result = { hidden, ready };
  for (const r of ready) console.log(`${r.book.split('/').pop()}: ${r.total ? `${r.total} problem(s) to fix before it can go public` : 'ready to publish'}`);
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(result));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try { main(process.argv.slice(2)); } catch (e) { console.log(`::warning::ready-to-publish: ${e.message}`); }
}
