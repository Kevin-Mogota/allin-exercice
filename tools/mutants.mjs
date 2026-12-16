// Mutation run: every mutant is the supplied example planner with ONE regression injected by exact text replacement.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verify } from "../suite.mjs";
const SRC = readFileSync(new URL("../example-planner.mjs", import.meta.url), "utf8");
const dir = process.env.MUT_DIR ?? "/tmp/claude-0/-home-claude/01711163-fad4-5dff-8545-cbac98c849c4/scratchpad/mutants";
mkdirSync(dir, { recursive: true });

const M = [
  ["coverage-ignored", "uncoveredTimes(attempt, coverage.get(attempt.account) ?? [])", "[{ from: attempt.start, through: attempt.end }]"],
  ["coverage-any-account", "coverage.get(attempt.account) ?? []", "[...coverage.values()].flat().sort((a, b) => a.from - b.from)"],
  ["timeout-not-risk", 'attempt.result === "timeout"\n        ? uncoveredTimes', 'attempt.result === "never"\n        ? uncoveredTimes'],
  ["rejected-is-risk", 'attempt.result === "timeout"\n        ? uncoveredTimes', 'attempt.result !== "never"\n        ? uncoveredTimes'],
  ["receipt-ignored-if-rejected", "const times = positives ?? (", 'const times = (attempt.result === "rejected" ? undefined : positives) ?? ('],
  ["coverage-beats-receipt", "const times = positives ?? (", "const times = (positives && !(coverage.get(attempt.account) ?? []).some(c => positives.some(p => c.from <= p.from && p.from <= c.through)) ? positives : undefined) ?? ("],
  ["delivered-ignored", '&& receipt.status !== "delivered"', ""],
  ["receipts-ignored", 'if (receipt.status !== "accepted" && receipt.status !== "delivered") continue;', "continue;"],
  ["satisfied-work-resent", "if (receipts.has(work.id)) continue;", "if (false) continue;"],
  ["ttl-cross-le", "gap(time, acceptance) < account.ttl", "gap(time, acceptance) <= account.ttl"],
  ["ttl-cross-permissive", "gap(time, acceptance) < account.ttl", "gap(time, acceptance) < account.ttl - 1"],
  ["ttl-pair-permissive", "gap(prior.acceptance, send.acceptance) < send.account.ttl", "gap(prior.acceptance, send.acceptance) < send.account.ttl - 1"],
  ["ttl-pair-ignores-lag", "gap(prior.acceptance, send.acceptance) < send.account.ttl", "Math.abs(prior.at - send.at) < send.account.ttl"],
  ["span-le", "latest - earliest < account.ttl", "latest - earliest <= account.ttl"],
  ["span-strict-minus1", "latest - earliest < account.ttl", "latest - earliest < account.ttl - 1"],
  ["same-work-other-key-ok", "if (!sameKey) return false;", "if (!sameKey) continue;"],
  ["same-work-rule-dropped", "return !hasSameWorkRisk || latest - earliest < account.ttl;", "return true;"],
  ["otherwork-ignored", "new Set([attempt.work, ...(attempt.otherWork ?? [])])", "new Set([attempt.work])"],
  ["ambiguous-receipt-credited", "if (!prior.accepted || prior.identities.size !== 1) continue;", "if (!prior.accepted) continue;"],
  ["inactive-history-ignored", "if (times.length) {", "if (times.length && snapshot.work.find(w => w.id === attempt.work)?.active) {"],
  ["inactive-receipt-no-dependency", "const [work] = prior.identities;", "const [work] = prior.identities; if (!snapshot.work.find(w => w.id === work)?.active) continue;"],
  ["deadline-ignores-lag", "acceptance.through > work.deadline", "at > work.deadline"],
  ["ready-ignored", "at < work.ready ||", "false ||"],
  ["route-window-ignored", "!inWindow(at, route)", "false"],
  ["last-tick-missed", "for (let at = snapshot.now; at <= snapshot.through; at++) ticks.push(at);", "for (let at = snapshot.now; at < snapshot.through; at++) ticks.push(at);"],
  ["perTick-ignored", "!this.accountSlots.get(send.account)[send.at - this.now] ||", "false ||"],
  ["only-first-route", "for (const route of work.routes) {\n      const account", "for (const route of work.routes.slice(0, 1)) {\n      const account"],
  ["key-global-across-accounts", "const sameKey = prior.account === account.id && prior.key === key;", "const sameKey = prior.key === key;"],
  ["pair-key-global", "prior.account === send.account && prior.key === send.key &&", "prior.key === send.key &&"],
  ["intake-ignores-lag", "gap(acceptance, window) === 0", "inWindow(at, window)"],
  ["intake-ignores-reserved", "this.intake = intake.map(window => window.limit - window.reserved);", "this.intake = intake.map(window => window.limit);"],
  ["intake-all-accounts", "window.accounts.includes(account.id) &&", "true &&"],
  ["intake-first-window-only", "budgets.push(index);", "if (budgets.length === 0) budgets.push(index);"],
  ["dependency-nonstrict-receipt", "(receipts.get(work) ?? Infinity) < start.at ||", "(receipts.get(work) ?? Infinity) <= start.at ||"],
  ["dependency-ignores-lag", "(this.sends.get(work)?.acceptance.through ?? Infinity) < start.at", "(this.sends.get(work)?.at ?? Infinity) < start.at"],
  ["dependency-nonstrict-plan", "(this.sends.get(work)?.acceptance.through ?? Infinity) < start.at", "(this.sends.get(work)?.acceptance.through ?? Infinity) <= start.at"],
  ["dependency-dropped", "(start.work.requires ?? []).every(work =>", "(start.work.requires ?? []).every(work => true || "],
  ["stop-generation-ignored", "stop.generation === owner.generation &&", ""],
  ["stop-window-ignored", "inWindow(at, stop) && matchesOwner(stop, owner, work.id)", "matchesOwner(stop, owner, work.id)"],
  ["stop-target-covers-all", "coversWork(stop, work);", "true;"],
  ["owner-window-ignored", ".filter(owner => inWindow(at, owner) && coversWork(owner, work.id))", ".filter(owner => coversWork(owner, work.id))"],
  ["first-owner-only", ".filter(owner => inWindow(at, owner) && coversWork(owner, work.id))", ".filter(owner => inWindow(at, owner) && coversWork(owner, work.id)).slice(0, 1)"],
  ["control-window-ignored", "ticks.filter(at => snapshot.capacity[at] && inWindow(at, control))", "ticks.filter(at => snapshot.capacity[at])"],
  ["query-window-ignored", "const lastStart = Math.min(snapshot.through, query.through);\n    for (let at = Math.max(snapshot.now, query.from);", "const lastStart = snapshot.through;\n    for (let at = snapshot.now;"],
  ["control-free-capacity", "    this.changeSlots(start.at, delta);\n    if (start.control) {", "    if (!start.control) this.changeSlots(start.at, delta);\n    if (start.control) {"],
  ["control-delay-ignored", "effect: { from: at + control.delay, through: at + control.delay + control.duration - 1 }", "effect: { from: at, through: at + control.duration - 1 }"],
  ["control-forever", "through: at + control.delay + control.duration - 1 }", "through: snapshot.through }"],
  ["control-scope-ignored", "matchesOwner(start.control, owner, work.id)", "start.control.name === owner.name"],
  ["first-leaf-greedy", "walk(index + 1);\n      schedule.change(start, false);", "walk(index + 1);\n      schedule.change(start, false);\n      if (bestValue() > -1) return;"],
  ["disclosure-best-branch", "let value = Infinity;\n      for (const { id, model } of outcomes) {", "let value = -1;\n      for (const { id, model } of outcomes) {"],
  ["disclosure-best-branch-b", "value = Math.min(value, branch.value);", "value = Math.max(value, branch.value);"],
  ["query-never", "for (const query of snapshot.queries) {", "for (const query of []) {"],
  ["query-free", "      schedule.changeSlots(at, -1);\n      const result", "      const result"],
  ["query-free-b", "      schedule.changeSlots(at, 1);\n      if (result) {", "      if (result) {"],
  ["reveal-horizon-ignored", "if (revealAt < snapshot.now || revealAt > snapshot.through || !schedule.slotsAt(at)) {", "if (revealAt < snapshot.now || !schedule.slotsAt(at)) {"],
  ["common-at-reveal", ".filter(start => start.at < revealAt)", ".filter(start => start.at <= revealAt)"],
];
const wrappers = [
  ["fail-closed", async () => async () => []],
  ["throws", async () => async () => { throw new Error("boom"); }],
];

async function load(name, src) {
  const f = `${dir}/${name}.mjs`;
  writeFileSync(f, src);
  return import(pathToFileURL(f).href + `?v=${Date.now()}`);
}
let live = 0, equivalent = [];
const only = process.argv[2];
for (const [name, from, to] of M) {
  if (only && !name.includes(only)) continue;
  const n = SRC.split(from).length - 1;
  if (n < 1) { console.log(`!! ${name}: pattern not found`); continue; }
  const mod = await load(name, n > 1 && name !== "intake-first-window-only" ? SRC.replace(from, to) : SRC.replaceAll(from, to));
  let results;
  try { results = await verify(async s => mod.plan(s)); } catch (e) { results = [{ id: "crash", pass: false, detail: String(e) }]; }
  const bad = results.filter(r => !r.pass);
  if (!bad.length) { live++; equivalent.push(name); }
  console.log((bad.length ? "KILLED " : "SURVIVED ").padEnd(9), name.padEnd(32), bad.length, bad.slice(0, 3).map(r => r.id).join(", "));
  if (only) for (const r of bad.slice(0, 2)) console.log(`   - ${r.id}: ${r.detail}`);
}
for (const [name, make] of wrappers) {
  if (only) break;
  const results = await verify(await make());
  console.log("KILLED   ", name.padEnd(32), results.filter(r => !r.pass).length, "of", results.length);
}
console.log(`mutants: ${M.length}, survived: ${live}`, equivalent.join(","));
