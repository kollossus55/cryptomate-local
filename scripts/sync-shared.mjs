#!/usr/bin/env node
/**
 * Regenerates the function directories' copies of /shared/trading.
 *
 * Every trading function imports its own copy of the trading library
 * (base44/functions/<name>/shared/*.js), because Deno-style functions are
 * normally self-contained folders that get copied over from Base44 as a unit.
 * The copies are GENERATED — editing one directly creates divergence, which is
 * exactly how the old code drifted. This script brings them back in line.
 *
 * The script itself was recreated 2026-10-26 (the original was lost in the
 * port) after the generated copies had drifted by blank lines alone — which is
 * another reason to regenerate rather than hand-patch copies.
 */

import { copyFileSync, mkdirSync, readdirSync, statSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'shared', 'trading');

const LEGACY_DIRS = ['autoTradingWorker', 'altcoinScannerWorker', 'technicalAnalysis', 'resolveCommitteeOutcomes', 'strategyLabWorker'];
// V6 folders take every v6*.js, so a new V6 module cannot be silently left out.
const V6_DIRS = ['v6Engine', 'v6Control'];
// V7 folders take every v7*.js plus the V6 modules they import.
const V7_DIRS = ['v7Workbench'];
const V7_DEPS = new Set(['v6Stats.js', 'v6Exchanges.js']);
const FUNCTION_DIRS = [...LEGACY_DIRS, ...V6_DIRS, ...V7_DIRS];

const header =
  '// GENERATED FILE — DO NOT EDIT.\n' +
  '// Copied from /shared/trading by scripts/sync-shared.mjs.\n' +
  '// Edit the source in /shared/trading and re-run: npm run sync:functions\n';

if (!existsSync(SRC)) {
  console.error(`Source folder missing: ${SRC}`);
  process.exit(1);
}

const sources = readdirSync(SRC).filter((f) => f.endsWith('.js'));
let errors = 0;

for (const dir of FUNCTION_DIRS) {
  const destDir = path.join(ROOT, 'base44', 'functions', dir, 'shared');
  const isV7 = V7_DIRS.includes(dir);
  const isV6 = V6_DIRS.includes(dir) || isV7;
  if (isV6) mkdirSync(destDir, { recursive: true });
  if (!existsSync(destDir)) {
    console.error(`Missing destination folder (skipping): ${destDir}`);
    errors++;
    continue;
  }
  for (const file of sources) {
    if (isV7 ? !(file.startsWith('v7') || V7_DEPS.has(file)) : isV6 && !file.startsWith('v6')) continue;
    const body = readFileSync(path.join(SRC, file), 'utf8');
    // A destination file that is NOT also a source file is not ours to replace
    // (the folders may carry local-only modules); report it so nobody blindly
    // assumes the trees are identical.
    const destPath = path.join(destDir, file);
    try {
      if (!isV6) statSync(destPath);
    } catch {
      console.log(`  note: ${file} exists only in shared/trading — not present in ${dir}/shared (not copied)`);
      continue;
    }
    // Match the body's line endings: a mixed file shows as modified on a CRLF checkout.
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    writeFileSync(destPath, header.replace(/\n/g, eol) + body, 'utf8');
    console.log(`synced ${dir}/shared/${file}`);
  }
}

// A generated copy no longer backed by any source is drift-in-waiting.
for (const dir of FUNCTION_DIRS) {
  const destDir = path.join(ROOT, 'base44', 'functions', dir, 'shared');
  for (const f of readdirSync(destDir)) {
    if (!f.endsWith('.js')) continue;
    if (!sources.includes(f)) console.warn(`WARN: ${dir}/shared/${f} has no /shared/trading counterpart — local-only or orphaned`);
  }
}

console.log(errors ? `done with ${errors} error(s)` : 'done');
process.exit(errors ? 1 : 0);
