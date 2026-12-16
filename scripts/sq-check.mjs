#!/usr/bin/env node
/**
 * Kontrolli i përkthimit shqip (src/locales/sq.json) kundrejt anglishtes (en.json).
 *
 * Çfarë verifikon:
 *   1. JSON i vlefshëm; asnjë string bosh.
 *   2. Asnjë çelës "jetim" (në sq.json por jo në en.json).
 *   3. Placeholder-at {{...}} dhe etiketat HTML janë identike me anglishten.
 *   4. Mbulimi: sa çelësa të en.json kanë përkthim (kjo është FAZA e përkthimit).
 *   5. Çelësat e VJETRUAR: anglishtja ka ndryshuar që nga përkthimi
 *      (krahasim me scripts/sq-baseline.json, ku ruhet hash-i i anglishtes).
 *
 * Perdorimi:
 *   node scripts/sq-check.mjs                  # raport; del me kod 1 vetem per gabime (1-3)
 *   node scripts/sq-check.mjs --strict         # del me kod 1 edhe per te vjetruarit
 *   node scripts/sq-check.mjs --write-baseline # regjistron hash-et e anglishtes per cdo cels te perkthyer
 *   node scripts/sq-check.mjs --json           # raport JSON (per workflow-n)
 *   node scripts/sq-check.mjs --missing        # liston cdo cels qe mungon
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const EN = 'src/locales/en.json';
const SQ = 'src/locales/sq.json';
const BASE = 'scripts/sq-baseline.json';
const args = new Set(process.argv.slice(2));

function flatten(o, p = '', out = {}) {
  if (Array.isArray(o)) o.forEach((v, i) => flatten(v, `${p}[${i}]`, out));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) flatten(v, p ? `${p}.${k}` : k, out);
  else if (typeof o === 'string') out[p] = o;
  return out;
}
const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const ph = (s) => (s.match(/\{\{[^}]*\}\}/g) || []).sort().join('|');
const tg = (s) => (s.match(/<\/?[a-zA-Z][^>]*>/g) || []).sort().join('|');

let en, sq;
try {
  en = flatten(JSON.parse(readFileSync(EN, 'utf8')));
  sq = flatten(JSON.parse(readFileSync(SQ, 'utf8')));
} catch (e) {
  console.error(`[sq-check] JSON i pavlefshem: ${e.message}`);
  process.exit(1);
}

const baseline = existsSync(BASE) ? JSON.parse(readFileSync(BASE, 'utf8')) : {};

if (args.has('--write-baseline')) {
  const next = {};
  for (const k of Object.keys(sq)) if (k in en) next[k] = hash(en[k]);
  writeFileSync(BASE, JSON.stringify(next, null, 0) + '\n');
  console.log(`[sq-check] baseline u shkrua per ${Object.keys(next).length} celesa.`);
  process.exit(0);
}

const errors = [];
const orphans = [];
const stale = [];
for (const [k, v] of Object.entries(sq)) {
  if (!(k in en)) { orphans.push(k); continue; }
  if (!v.trim()) errors.push(`bosh: ${k}`);
  if (ph(en[k]) !== ph(v)) errors.push(`placeholder: ${k}`);
  if (tg(en[k]) !== tg(v)) errors.push(`etikete HTML: ${k}`);
  if (baseline[k] && baseline[k] !== hash(en[k])) stale.push(k);
}
for (const k of orphans) errors.push(`jetim (nuk ekziston ne en.json): ${k}`);
const missing = Object.keys(en).filter((k) => !(k in sq));
const total = Object.keys(en).length;
const done = total - missing.length;
const report = {
  total, translated: done, coverage: +((done / total) * 100).toFixed(1),
  missing: missing.length, stale: stale.length, errors: errors.length,
  staleKeys: stale.slice(0, 200), errorList: errors.slice(0, 200),
};

if (args.has('--json')) console.log(JSON.stringify(report));
else {
  console.log(`[sq-check] mbulimi ${report.coverage}% (${done}/${total}), mungojne ${missing.length}, te vjetruar ${stale.length}, gabime ${errors.length}`);
  if (errors.length) errors.slice(0, 40).forEach((e) => console.log('  GABIM ' + e));
  if (stale.length) stale.slice(0, 20).forEach((k) => console.log('  VJETRUAR ' + k));
  if (args.has('--missing')) missing.forEach((k) => console.log('  MUNGON ' + k));
}
process.exit(errors.length || (args.has('--strict') && stale.length) ? 1 : 0);
