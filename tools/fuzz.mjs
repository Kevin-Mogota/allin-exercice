import { solve } from "./oracle.mjs";
import { evaluate } from "../suite.mjs";
import { plan } from "../example-planner.mjs";

export function mulberry(seed){let a=seed>>>0;return()=>{a|=0;a=(a+0x6D2B79F5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}

export function gen(seed, mode) {
  const R = mulberry(seed);
  const ri = (a, b) => a + Math.floor(R() * (b - a + 1));
  const pick = arr => arr[ri(0, arr.length - 1)];
  const now = 4, through = now + ri(2, 4);
  const ticks = []; for (let t = now; t <= through; t++) ticks.push(t);
  const capacity = {}; for (const t of ticks) { const c = ri(0, 2); capacity[t] = process.env.RICH ? ri(1, 2) : (c || (R() < 0.3 ? 1 : 0)); }
  const accounts = ["a", "b"].slice(0, ri(1, 2)).map(id => ({ id, ttl: ri(2, 5), lag: ri(0, 2), perTick: ri(1, 2) }));
  const keys = ["k1", "k2", "k3"];
  const nw = process.env.RICH ? ri(3, 5) : ri(2, 4);
  const work = [];
  for (let i = 0; i < nw; i++) {
    const id = "w" + i;
    const routes = [];
    for (let j = 0; j < ri(1, 2); j++) { const from = process.env.RICH ? ri(now, now + 1) : ri(now, through), thr = process.env.RICH ? ri(Math.max(from, through - 1), through) : ri(from, through); routes.push({ id: `${id}r${j}`, account: pick(accounts).id, key: pick(keys), from, through: thr }); }
    const w = { id, active: R() < 0.85, ready: process.env.RICH ? ri(now - 1, now + 1) : ri(now - 1, through), deadline: process.env.RICH ? ri(through - 1, through + 2) : ri(now + 1, through + 1), priority: ri(1, 9), routes };
    if (i > 0 && R() < 0.35) w.requires = [work[ri(0, i - 1)].id];
    work.push(w);
  }
  const attempts = [], receipts = [], coverage = [];
  const na = ri(0, 3);
  for (let i = 0; i < na; i++) {
    const w = pick(work); const start = ri(now - 4, now - 1), end = ri(start, now - 1);
    const a = { id: "q" + i, work: w.id, account: pick(accounts).id, key: R() < 0.7 ? pick(keys) : "legacy", start, end, result: pick(["timeout", "timeout", "rejected"]) };
    if (R() < 0.3) { const o = pick(work); if (o.id !== w.id) a.otherWork = [o.id]; }
    attempts.push(a);
    if (R() < 0.35) receipts.push({ account: a.account, request: a.id, minute: ri(start, end), status: pick(["accepted", "delivered"]) });
  }
  for (let i = 0; i < ri(0, 2); i++) { const from = ri(now - 4, now - 1); coverage.push({ account: pick(accounts).id, from, through: ri(from, now - 1) }); }
  const gens = ["p", "q"];
  const owners = [], stops = [], controls = [];
  for (let i = 0; i < ri(0, 2); i++) { const from = ri(now, through); owners.push({ name: pick(gens), generation: ri(1, 2), work: R() < 0.5 ? null : pick(work).id, from, through: ri(from, through) }); }
  for (let i = 0; i < ri(0, 3); i++) { const from = ri(now, through); stops.push({ name: pick(gens), generation: ri(1, 2), work: R() < 0.5 ? null : pick(work).id, from, through: ri(from, through) }); }
  for (let i = 0; i < ri(0, 2); i++) { const from = ri(now, through); controls.push({ id: "c" + i, name: pick(gens), generation: ri(1, 2), work: R() < 0.5 ? null : pick(work).id, from, through: ri(from, through), delay: ri(1, 2), duration: ri(1, 2) }); }
  const intake = [];
  for (let i = 0; i < ri(0, 2); i++) { const from = ri(now, through); intake.push({ id: "i" + i, accounts: accounts.filter(() => R() < 0.7).map(a => a.id), from, through: ri(from, through), limit: ri(1, 2), reserved: ri(0, 1) }); }
  const snap = { now, through, capacity, accounts, work, attempts, receipts, coverage, owners, stops };
  if (controls.length) snap.controls = controls;
  if (intake.length) snap.intake = intake;
  if (mode !== "plain") {
    // ensure an ambiguous accepted request exists
    const w1 = pick(work), w2 = pick(work.filter(x => x.id !== w1.id));
    const acct = pick(accounts).id;
    snap.attempts.push({ id: "amb", work: w1.id, otherWork: [w2.id], account: acct, key: pick(keys), start: now - 2, end: now - 1, result: "timeout" });
    snap.receipts.push({ account: acct, request: "amb", minute: now - 1, status: "accepted" });
    const outcomes = [{ id: "t1", work: w1.id }, { id: "t2", work: w2.id }];
    if (mode === "disclosure") snap.disclosure = { at: ri(now + 1, through), account: acct, request: "amb", outcomes };
    else { const from = ri(now, through), thr = ri(from, through); snap.queries = [{ id: "qq", account: acct, request: "amb", from, through: thr, delay: ri(1, 2), outcomes }]; }
  }
  return snap;
}

if (process.argv[1].endsWith("fuzz.mjs")) {
  const mode = process.argv[2] ?? "plain", n = Number(process.argv[3] ?? 200), start = Number(process.argv[4] ?? 1);
  let bad = 0;
  for (let s = start; s < start + n; s++) {
    const snap = gen(s, mode);
    const o = solve(snap);
    let ex, ev;
    try { ex = plan(structuredClone(snap)); ev = evaluate(snap, ex); } catch (e) { ev = { ok: false, why: "throw " + e.message }; }
    if (!ev.ok || ev.value !== o.value) { bad++; console.log("MISMATCH seed", s, mode, "oracle", o.value, "example", ev.ok ? ev.value : ev.why); }
  }
  console.log(mode, "done", n, "mismatches", bad);
}

