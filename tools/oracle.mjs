// Dev-only brute-force oracle. It enumerates schedules and judges them with the suite's checker.
// Used to (a) freeze expected optima, (b) act as a *second conforming planner* with different tie-breaking.
import { buildHistory, checkTimeline, exactReceipts } from "../suite.mjs";

function mulberry(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** best set of NEW actions in ticks [lo,hi] given fixed base actions. */
function searchBest(snap, hist, base, { lo, hi, extraCap = {}, credit, pick, rng }) {
  const used = new Set(base.filter(r => r.work).map(r => r.work));
  const usedCtl = new Set(base.filter(r => r.control).map(r => r.control));
  const receipts = exactReceipts(hist);
  const items = [];
  for (const w of snap.work) {
    if (!w.active || used.has(w.id) || receipts.has(w.id)) continue;
    const opts = [];
    for (const r of w.routes) for (let at = Math.max(lo, snap.now, r.from, w.ready); at <= Math.min(hi, snap.through, r.through); at++) opts.push({ work: w.id, route: r.id, at });
    if (opts.length) items.push(opts);
  }
  for (const c of snap.controls ?? []) {
    if (usedCtl.has(c.id)) continue;
    const opts = [];
    for (let at = Math.max(lo, snap.now, c.from); at <= Math.min(hi, snap.through, c.through); at++) opts.push({ control: c.id, at });
    if (opts.length) items.push(opts);
  }
  let best = null, bestValue = -1, ties = 0;
  const chosen = [];
  function consider(value) {
    const rows = chosen.slice();
    if (value > bestValue) { bestValue = value; best = rows; ties = 1; return; }
    if (value === bestValue) {
      ties++;
      if (pick === "last") best = rows;
      else if (pick === "random" && rng() < 1 / ties) best = rows;
    }
  }
  (function dfs(i) {
    if (i === items.length) {
      const r = checkTimeline(snap, hist, [...base, ...chosen], { extraCap, credit });
      if (r.ok) consider(r.value);
      return;
    }
    dfs(i + 1);
    for (const o of items[i]) {
      chosen.push(o);
      if (checkTimeline(snap, hist, [...base, ...chosen], { extraCap, credit, partial: true }).ok) dfs(i + 1);
      chosen.pop();
    }
  })(0);
  return best ? { value: bestValue, rows: best } : { value: -1, rows: null };
}

function planMode(snap, spec, revealAt, extraCap, pick, rng) {
  // enumerate common actions (ticks < revealAt) then best branch per outcome.
  const hist0 = buildHistory(snap);
  let bestVal = -1, bestOut = null, ties = 0;
  const before = [];
  const receipts0 = exactReceipts(hist0);
  // collect all valid befores by reusing searchBest's enumeration through a small enumerator
  const befores = enumerateAll(snap, hist0, { lo: snap.now, hi: revealAt - 1, extraCap });
  for (const B of befores) {
    let min = Infinity;
    const branches = {};
    for (const o of spec.outcomes) {
      const hist = buildHistory(snap, { account: spec.account, request: spec.request, work: o.work });
      const r = searchBest(snap, hist, B, { lo: revealAt, hi: snap.through, extraCap, credit: true, pick, rng });
      if (r.rows === null) { min = -1; break; }
      min = Math.min(min, r.value);
      branches[o.id] = r.rows;
    }
    if (min < 0) continue;
    const take = () => { bestOut = { before: B, branches }; };
    if (min > bestVal) { bestVal = min; take(); ties = 1; }
    else if (min === bestVal) { ties++; if (pick === "last" || (pick === "random" && rng() < 1 / ties)) take(); }
  }
  return { value: bestVal, out: bestOut };
}

function enumerateAll(snap, hist, { lo, hi, extraCap }) {
  const items = [];
  const receipts = exactReceipts(hist);
  for (const w of snap.work) {
    if (!w.active || receipts.has(w.id)) continue;
    const opts = [];
    for (const r of w.routes) for (let at = Math.max(lo, snap.now, r.from, w.ready); at <= Math.min(hi, snap.through, r.through); at++) opts.push({ work: w.id, route: r.id, at });
    if (opts.length) items.push(opts);
  }
  for (const c of snap.controls ?? []) {
    const opts = [];
    for (let at = Math.max(lo, snap.now, c.from); at <= Math.min(hi, snap.through, c.through); at++) opts.push({ control: c.id, at });
    if (opts.length) items.push(opts);
  }
  const outs = [];
  const chosen = [];
  (function dfs(i) {
    if (i === items.length) {
      if (checkTimeline(snap, hist, chosen, { extraCap }).ok) outs.push(chosen.slice());
      return;
    }
    dfs(i + 1);
    for (const o of items[i]) {
      chosen.push(o);
      if (checkTimeline(snap, hist, chosen, { extraCap, partial: true }).ok) dfs(i + 1);
      chosen.pop();
    }
  })(0);
  return outs;
}

/** Returns {value, out} where out has the interface shape required for the snapshot mode. */
export function solve(snap, { pick = "first", seed = 1 } = {}) {
  const rng = mulberry(seed);
  if (!snap.disclosure && snap.queries === undefined) {
    const r = searchBest(snap, buildHistory(snap), [], { lo: snap.now, hi: snap.through, credit: false, pick, rng });
    return { value: r.value, out: r.rows };
  }
  if (snap.disclosure) {
    const d = snap.disclosure;
    const r = planMode(snap, d, d.at, {}, pick, rng);
    return { value: r.value, out: r.out };
  }
  // query mode: skip option
  const skip = searchBest(snap, buildHistory(snap), [], { lo: snap.now, hi: snap.through, credit: true, pick, rng });
  let best = { value: skip.value, out: { query: null, before: skip.rows, branches: {} } };
  for (const q of snap.queries) {
    for (let at = Math.max(q.from, snap.now); at <= Math.min(q.through, snap.through); at++) {
      const reveal = at + q.delay;
      if (reveal > snap.through || (snap.capacity[at] ?? 0) < 1) continue;
      const r = planMode(snap, q, reveal, { [at]: 1 }, pick, rng);
      if (r.value > best.value) best = { value: r.value, out: { query: { id: q.id, at }, ...r.out } };
    }
  }
  return best;
}

/** A conforming planner built from the oracle (different tie-breaks). */
export const oraclePlanner = (pick, seed) => async snapshot => solve(structuredClone(snapshot), { pick, seed }).out;