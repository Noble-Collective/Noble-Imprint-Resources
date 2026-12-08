#!/usr/bin/env node
// Content gate tiers P3 (Collective-Shared plans/2026-12-08-content-gate-tiers.md §2.5 (a)): when a product's content
// acceptance FAILS, the hold email should say what the product said, not just "the app couldn't use this commit".
// acceptance.sh pipes `gh run view <run> --log-failed` (job \t step \t timestamp line) through this; it prints up to
// 12 "DETAIL: <line>" lines, which gate-report.mjs puts on the product's finding.
//   gh run view … --log-failed | node acceptance-detail.mjs
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MAX = 12;
const NOISE = [
  /^##\[(group|endgroup)\]Run /, /^##\[endgroup\]/, /Process completed with exit code/, /^shell: /, /^env:/, /^\s+[A-Z_][A-Z0-9_]*: /,
  /^\x1b\[/, /^\[36;1m/, /^\s*$/, /^Post job cleanup/, /^(npm|yarn) (warn|notice)/,
];
const SIGNAL = /##\[error\]|❌|✖|\bFAIL|\berror\b|Error:|problem|series\/|bibles\/|icons\/|search-terms\.json|meta\.json|Expected|Actual/i;

export function failureDetail(log) {
  const out = [];
  const seen = new Set();
  for (const raw of String(log || '').split(/\r?\n/)) {
    // Drop "job<TAB>step<TAB>" and the timestamp.
    let line = raw.split('\t').pop().replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
    if (NOISE.some((re) => re.test(line))) continue;
    if (!SIGNAL.test(line)) continue;
    line = line.replace(/^##\[(error|group)\]/, '').replace(/\/home\/runner\/work\/[^/]+\/[^/]+\//g, '').trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    out.push(line.length > 300 ? `${line.slice(0, 297)}…` : line);
    if (out.length >= MAX) break;
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { input += c; });
  process.stdin.on('end', () => { for (const l of failureDetail(input)) console.log(`DETAIL: ${l}`); });
}
