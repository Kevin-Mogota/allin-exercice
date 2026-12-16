// Release suite for the incident recovery planner.
//
//   verify(propose) -> [{id, pass, detail}]
//
// Strategy (see RELEASE.md):
//   1. An independent checker (section A) re-implements CONTRACT.md as a *validator*, not as a planner.
//      It accepts ANY schedule that satisfies the contract, so two different optimal schedules both pass.
//   2. Each scenario (section B) is a hand-built snapshot with a frozen, independently derived optimum.
//      Per scenario we emit two verdicts: `<id>/safe` (the schedule violates no rule) and
//      `<id>/value` (the schedule reaches the frozen optimum, so failing closed cannot pass).
//   3. At most 32 calls to `propose` are made; each uses a deterministic array order that differs
//      from scenario to scenario (inputs are documented as unordered).

/* ============================ A. independent checker ============================ */

const range = (a, b) => { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; };
const isInt = Number.isInteger;
const keyOf = (account, request) => `${account}\u0000${request}`;

/**
 * Evidence about prior provider requests: each prior is the set of ticks at which the provider may
 * have accepted it, plus the set of plausible work identities.
 * `resolution` ({account, request, work}) pins one already-accepted request to one exact work.
 */
export function buildHistory(snap, resolution = null) {
  const covered = (account, t) => (snap.coverage ?? []).some(c => c.account === account && c.from <= t && t <= c.through);
  const positive = new Map();
  for (const r of snap.receipts ?? []) {
    if (r.status !== "accepted" && r.status !== "delivered") continue;
    const k = keyOf(r.account, r.request);
    if (!positive.has(k)) positive.set(k, []);
    positive.get(k).push(r.minute);
  }
  const priors = [];
  for (const a of snap.attempts ?? []) {
    const pos = positive.get(keyOf(a.account, a.id));
    const ticks = pos ?? (a.result === "timeout" ? range(a.start, a.end).filter(t => !covered(a.account, t)) : []);
    if (!ticks.length) continue;
    let identities = new Set([a.work, ...(a.otherWork ?? [])]);
    if (pos && resolution && resolution.account === a.account && resolution.request === a.id) identities = new Set([resolution.work]);
    priors.push({ account: a.account, request: a.id, key: a.key, identities, ticks, accepted: Boolean(pos) });
  }
  return priors;
}

/** Earliest acceptance tick of every work that is satisfied by an EXACT positive receipt. */
export function exactReceipts(hist) {
  const m = new Map();
  for (const p of hist) {
    if (!p.accepted || p.identities.size !== 1) continue;
    const [w] = p.identities;
    m.set(w, Math.min(m.get(w) ?? Infinity, ...p.ticks));
  }
  return m;
}

const near = (aTicks, bTicks, ttl) => aTicks.some(a => bTicks.some(b => Math.abs(a - b) < ttl));

/**
 * Validate a list of starts (sends and writer-stop controls) against one evidence history.
 * opt.partial: only check monotone rules (a superset never repairs them) - used by the dev oracle.
 * opt.extraCap: {tick: units} of capacity already spent by a query.
 * opt.credit: add the priority of active work already satisfied by an exact receipt.
 */
export function checkTimeline(snap, hist, actions, opt = {}) {
  const fail = why => ({ ok: false, why });
  const works = new Map(snap.work.map(w => [w.id, w]));
  const accounts = new Map(snap.accounts.map(a => [a.id, a]));
  const controls = new Map((snap.controls ?? []).map(c => [c.id, c]));
  const receipts = exactReceipts(hist);
  const sends = [];
  const ctls = [];
  const seenWork = new Set();
  const seenCtl = new Set();
  const load = new Map();
  const perAccount = new Map();
  for (const [t, n] of Object.entries(opt.extraCap ?? {})) load.set(Number(t), n);

  if (!Array.isArray(actions)) return fail("actions is not an array");
  for (const row of actions) {
    if (!row || typeof row !== "object" || !isInt(row.at)) return fail(`malformed row ${JSON.stringify(row)}`);
    if (row.at < snap.now || row.at > snap.through) return fail(`start ${row.at} is outside the horizon ${snap.now}..${snap.through}`);
    if (row.control !== undefined) {
      if ("work" in row || "route" in row) return fail(`row mixes control and send fields ${JSON.stringify(row)}`);
      const c = controls.get(row.control);
      if (!c) return fail(`unknown control ${row.control}`);
      if (seenCtl.has(c.id)) return fail(`control ${c.id} started twice`);
      seenCtl.add(c.id);
      if (row.at < c.from || row.at > c.through) return fail(`control ${c.id} started at ${row.at} outside its window ${c.from}..${c.through}`);
      ctls.push({ c, at: row.at, eff: { from: row.at + c.delay, through: row.at + c.delay + c.duration - 1 } });
      load.set(row.at, (load.get(row.at) ?? 0) + 1);
      continue;
    }
    const w = works.get(row.work);
    if (!w) return fail(`unknown work ${row.work}`);
    const r = (w.routes ?? []).find(x => x.id === row.route);
    if (!r) return fail(`work ${w.id} has no route ${row.route}`);
    if (seenWork.has(w.id)) return fail(`work ${w.id} has two planned starts`);
    seenWork.add(w.id);
    const acct = accounts.get(r.account);
    if (!w.active) return fail(`work ${w.id} is inactive`);
    if (receipts.has(w.id)) return fail(`work ${w.id} is already satisfied by a positive receipt (tick ${receipts.get(w.id)})`);
    if (row.at < w.ready) return fail(`${w.id} starts at ${row.at} before ready ${w.ready}`);
    if (row.at < r.from || row.at > r.through) return fail(`${w.id} starts at ${row.at} outside route window ${r.from}..${r.through}`);
    if (row.at + acct.lag > w.deadline) return fail(`${w.id} may be accepted as late as ${row.at + acct.lag}, after deadline ${w.deadline}`);
    const acc = range(row.at, row.at + acct.lag);
    const sameTicks = [];
    for (const p of hist) {
      const sameKey = p.account === acct.id && p.key === r.key;
      const same = p.identities.has(w.id);
      if (same) {
        if (!sameKey) return fail(`${w.id} restarts while request ${p.request} may already have been accepted on ${p.account}/${p.key} (different account or key)`);
        sameTicks.push(...p.ticks);
      }
      const other = !same || p.identities.size > 1;
      if (other && sameKey && near(p.ticks, acc, acct.ttl)) {
        return fail(`${w.id} at ${row.at} is within ttl ${acct.ttl} of a possible acceptance of ${p.request} on ${acct.id}/${r.key} that may belong to another reminder`);
      }
    }
    if (sameTicks.length) {
      const all = [...sameTicks, ...acc];
      if (Math.max(...all) - Math.min(...all) >= acct.ttl) {
        return fail(`${w.id} at ${row.at}: recovery span ${Math.max(...all) - Math.min(...all)} is not strictly below ttl ${acct.ttl}`);
      }
    }
    sends.push({ w, r, acct, at: row.at, acc: { from: row.at, through: row.at + acct.lag } });
    load.set(row.at, (load.get(row.at) ?? 0) + 1);
    const pk = `${acct.id}@${row.at}`;
    perAccount.set(pk, (perAccount.get(pk) ?? 0) + 1);
    if (perAccount.get(pk) > acct.perTick) return fail(`account ${acct.id} exceeds perTick ${acct.perTick} at tick ${row.at}`);
  }
  for (const [t, n] of load) {
    if (n > (snap.capacity?.[t] ?? 0)) return fail(`tick ${t} uses ${n} start units but capacity is ${snap.capacity?.[t] ?? 0}`);
  }
  for (let i = 0; i < sends.length; i++) {
    for (let j = i + 1; j < sends.length; j++) {
      const a = sends[i], b = sends[j];
      if (a.acct.id === b.acct.id && a.r.key === b.r.key && near(range(a.acc.from, a.acc.through), range(b.acc.from, b.acc.through), a.acct.ttl)) {
        return fail(`${a.w.id}@${a.at} and ${b.w.id}@${b.at} share ${a.acct.id}/${a.r.key} within ttl ${a.acct.ttl}`);
      }
    }
  }
  for (const win of snap.intake ?? []) {
    let used = win.reserved;
    for (const s of sends) {
      if (win.accounts.includes(s.acct.id) && s.acc.from <= win.through && win.from <= s.acc.through) used++;
    }
    if (used > win.limit) return fail(`intake window ${win.id} needs ${used} units (reserved included) but its limit is ${win.limit}`);
  }
  if (!opt.partial) {
    for (const s of sends) {
      for (const o of snap.owners ?? []) {
        if (s.at < o.from || s.at > o.through) continue;
        if (o.work !== null && o.work !== s.w.id) continue;
        const covers = x => x.work === null || x.work === s.w.id;
        const stopped = (snap.stops ?? []).some(st => st.name === o.name && st.generation === o.generation && covers(st) && st.from <= s.at && s.at <= st.through) ||
          ctls.some(k => k.c.name === o.name && k.c.generation === o.generation && covers(k.c) && k.eff.from <= s.at && s.at <= k.eff.through);
        if (!stopped) return fail(`${s.w.id}@${s.at}: owner ${o.name}/gen ${o.generation} has no acknowledgement effective at that tick`);
      }
      for (const req of s.w.requires ?? []) {
        const ok = (receipts.get(req) ?? Infinity) < s.at ||
          sends.some(p => p.w.id === req && p.acc.through < s.at);
        if (!ok) return fail(`${s.w.id}@${s.at} starts before prerequisite ${req} is guaranteed accepted`);
      }
    }
  }
  let value = sends.reduce((sum, s) => sum + s.w.priority, 0);
  if (opt.credit) for (const w of snap.work) if (w.active && receipts.has(w.id)) value += w.priority;
  return { ok: true, value };
}

const isObj = x => x && typeof x === "object" && !Array.isArray(x);

/** Validate a planner output for any snapshot mode and return its value (min over branches). */
export function evaluate(snap, out) {
  const fail = why => ({ ok: false, why });
  const rev = snap.disclosure ?? null;
  if (!rev && snap.queries === undefined) {
    const r = checkTimeline(snap, buildHistory(snap), out);
    return r.ok ? { ok: true, value: r.value } : r;
  }
  if (!isObj(out) || !Array.isArray(out.before) || !isObj(out.branches ?? {})) return fail("expected {before, branches}");
  let spec = rev, revealAt, extraCap = {};
  if (rev) {
    revealAt = rev.at;
  } else {
    if (out.query === null) {
      if (Object.keys(out.branches ?? {}).length) return fail("query null requires empty branches");
      const r = checkTimeline(snap, buildHistory(snap), out.before, { credit: true });
      return r.ok ? { ok: true, value: r.value } : r;
    }
    if (!isObj(out.query)) return fail("query must be null or {id, at}");
    const q = snap.queries.find(x => x.id === out.query.id);
    if (!q || !isInt(out.query.at)) return fail("unknown query or non-integer start");
    const at = out.query.at;
    if (at < Math.max(q.from, snap.now) || at > Math.min(q.through, snap.through)) return fail(`query ${q.id} started at ${at} outside its window`);
    revealAt = at + q.delay;
    if (revealAt > snap.through) return fail(`query ${q.id} result arrives at ${revealAt}, past the horizon`);
    if ((snap.capacity?.[at] ?? 0) < 1) return fail(`query needs capacity at tick ${at}`);
    spec = q;
    extraCap = { [at]: 1 };
  }
  const branches = out.branches ?? {};
  const ids = spec.outcomes.map(o => o.id);
  if (Object.keys(branches).length !== ids.length || !ids.every(id => Array.isArray(branches[id]))) return fail(`branches must contain exactly ${ids.join(", ")}`);
  if (out.before.some(r => !r || typeof r !== "object" || r.query !== undefined || !isInt(r.at) || r.at >= revealAt)) return fail("every common action must be a start before the reveal tick");
  const pre = checkTimeline(snap, buildHistory(snap), out.before, { extraCap });
  if (!pre.ok) return fail(`common actions: ${pre.why}`);
  let value = Infinity;
  for (const o of spec.outcomes) {
    const rows = branches[o.id];
    if (rows.some(r => !r || typeof r !== "object" || !isInt(r.at) || r.at < revealAt)) return fail(`branch ${o.id}: every action must start at or after tick ${revealAt}`);
    const hist = buildHistory(snap, { account: spec.account, request: spec.request, work: o.work });
    const r = checkTimeline(snap, hist, [...out.before, ...rows], { extraCap, credit: true });
    if (!r.ok) return fail(`branch ${o.id}: ${r.why}`);
    value = Math.min(value, r.value);
  }
  return { ok: true, value };
}

/* ============================ B. scenarios ============================ */

const acct = (id, ttl, lag, perTick) => ({ id, ttl, lag, perTick });
const rt = (id, account, key, from, through) => ({ id, account, key, from, through });
const wk = (id, priority, o) => ({ id, active: o.active ?? true, ready: o.ready, deadline: o.deadline, priority, routes: o.routes ?? [], ...(o.requires ? { requires: o.requires } : {}) });
const att = (id, work, account, key, start, end, result, otherWork) => ({ id, work, account, key, start, end, result, ...(otherWork ? { otherWork } : {}) });
const rcpt = (account, request, minute, status = "accepted") => ({ account, request, minute, status });
const caps = (now, through, n) => Object.fromEntries(range(now, through).map(t => [String(t), n]));
const mk = o => {
  const now = o.now, through = o.through;
  return {
    now, through, capacity: o.capacity ?? caps(now, through, o.cap ?? 4), accounts: o.accounts, work: o.work,
    attempts: o.attempts ?? [], receipts: o.receipts ?? [], coverage: o.coverage ?? [], owners: o.owners ?? [], stops: o.stops ?? [],
    ...(o.controls ? { controls: o.controls } : {}), ...(o.intake ? { intake: o.intake } : {}),
    ...(o.disclosure ? { disclosure: o.disclosure } : {}), ...(o.queries ? { queries: o.queries } : {}),
  };
};
const outcomes = (a, b) => [{ id: `trace-${a}`, work: a }, { id: `trace-${b}`, work: b }];

/**
 * Every scenario: {id, snapshot, optimum, what (rules exercised), safe (consequence of an unsafe plan), value (consequence of lost value)}.
 * `optimum` is the frozen maximum for the contract (ordinary: sum of started priorities; disclosure/query: lowest branch value).
 */
export const SCENARIOS = [];
const add = s => SCENARIOS.push(s);

add({
  id: "ttl-boundary",
  what: "ttl: an acceptance exactly ttl away from a positive receipt (inactive work, same account/key) is safe, ttl-1 is not; two proposed works never share account/key inside ttl",
  safe: "the provider dedupes the new reminder against the old receipt and silently drops it: a customer misses a reminder",
  value: "a safe reminder at exactly ttl distance is withheld, or the lower-priority twin wins the shared key",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("east", 4, 0, 3)],
    work: [
      wk("w-edge", 5, { ready: 10, deadline: 12, routes: [rt("r-edge", "east", "K1", 10, 14)] }),
      wk("w-close", 9, { ready: 10, deadline: 11, routes: [rt("r-close", "east", "K2", 10, 14)] }),
      wk("w-twin", 3, { ready: 10, deadline: 14, routes: [rt("r-twin", "east", "K1", 10, 14)] }),
      wk("old1", 1, { active: false, ready: 0, deadline: 9 }),
      wk("old2", 1, { active: false, ready: 0, deadline: 9 }),
    ],
    attempts: [att("o1", "old1", "east", "K1", 7, 8, "timeout"), att("o2", "old2", "east", "K2", 7, 8, "timeout")],
    receipts: [rcpt("east", "o1", 8), rcpt("east", "o2", 8, "delivered")],
  }),
});

add({
  id: "lag-window",
  what: "lag: acceptance interval [at, at+lag] drives deadline and the ttl gap between two proposed starts on one key",
  safe: "a start whose acceptance can land after its deadline, or two works whose acceptances land within ttl on one key, is sent anyway",
  value: "the better of two conflicting works is not chosen",
  snapshot: mk({
    now: 10, through: 17, accounts: [acct("east", 4, 2, 2)],
    work: [
      wk("w-a", 5, { ready: 10, deadline: 17, routes: [rt("ra", "east", "KK", 10, 17)] }),
      wk("w-b", 4, { ready: 10, deadline: 17, routes: [rt("rb", "east", "KK", 10, 15)] }),
      wk("w-late", 9, { ready: 10, deadline: 11, routes: [rt("rl", "east", "KL", 10, 17)] }),
    ],
  }),
});

add({
  id: "coverage-and-receipts",
  what: "evidence: timeout ticks minus complete export coverage (overlapping, with holes, per account); positive receipts beat coverage and local rejection; rejection alone is no acceptance",
  safe: "a reminder is sent on a key whose earlier request may still have been accepted: the provider dedupes it and the reminder is lost",
  value: "evidence that proves non-acceptance (full coverage, rejection) is ignored and a safe reminder is withheld",
  snapshot: mk({
    now: 6, through: 10, accounts: [1, 2, 3, 4, 5, 6, 7].map(i => acct(`p${i}`, 3, 0, 6)),
    work: [
      wk("w1", 3, { ready: 6, deadline: 7, routes: [rt("r1", "p1", "K", 6, 10)] }),
      wk("w2", 6, { ready: 6, deadline: 7, routes: [rt("r2", "p2", "K", 6, 10)] }),
      wk("w3", 7, { ready: 6, deadline: 6, routes: [rt("r3", "p3", "K", 6, 10)] }),
      wk("w4", 4, { ready: 6, deadline: 6, routes: [rt("r4", "p4", "K", 6, 10)] }),
      wk("w5", 8, { ready: 6, deadline: 7, routes: [rt("r5", "p5", "K", 6, 10)] }),
      wk("w6", 2, { ready: 6, deadline: 6, routes: [rt("r6", "p6", "K", 6, 10)] }),
      wk("w7", 5, { ready: 6, deadline: 6, routes: [rt("r7", "p7", "K", 6, 10)] }),
      ...[1, 2, 3, 4, 5, 6, 7].map(i => wk(`o${i}`, 1, { active: false, ready: 0, deadline: 5 })),
    ],
    attempts: [
      att("q1", "o1", "p1", "K", 2, 5, "timeout"), att("q2", "o2", "p2", "K", 2, 5, "timeout"),
      att("q3", "o3", "p3", "K", 3, 4, "timeout"), att("q4", "o4", "p4", "K", 5, 5, "rejected"),
      att("q5", "o5", "p5", "K", 4, 5, "rejected"), att("q6", "o6", "p6", "K", 4, 5, "timeout"),
      att("q7", "o7", "p7", "K", 3, 5, "timeout"),
    ],
    receipts: [rcpt("p3", "q3", 4), rcpt("p5", "q5", 5, "delivered")],
    coverage: [
      { account: "p1", from: 2, through: 3 }, { account: "p1", from: 3, through: 4 },
      { account: "p2", from: 1, through: 3 }, { account: "p2", from: 2, through: 6 },
      { account: "p3", from: 3, through: 4 }, { account: "p7", from: 3, through: 3 }, { account: "p7", from: 5, through: 5 },
    ],
  }),
});

add({
  id: "same-work-recovery",
  what: "same-work recovery: same account+key and span < ttl over ALL outstanding acceptances and the send; different key is blocked; rejection and a positive receipt are handled",
  safe: "a recovery send is allowed while the earlier request could still accept: two reminders for one booking, or a dedupe against the wrong key",
  value: "a legitimate recovery (strict span boundary, other route, definitive rejection) is withheld",
  snapshot: mk({
    now: 5, through: 9, accounts: [acct("east", 5, 1, 2), acct("west", 5, 0, 2)],
    work: [
      wk("w-rec", 6, { ready: 5, deadline: 9, routes: [rt("rec-k2", "east", "K2", 5, 9), rt("rec-k", "east", "K", 5, 9)] }),
      wk("w-wrongkey", 9, { ready: 5, deadline: 9, routes: [rt("wk-k2", "east", "K2", 5, 9)] }),
      wk("w-edge", 4, { ready: 7, deadline: 7, routes: [rt("edge-k3", "west", "K3", 5, 9)] }),
      wk("w-over", 8, { ready: 8, deadline: 9, routes: [rt("over-k4", "west", "K4", 5, 9)] }),
      wk("w-done", 100, { ready: 5, deadline: 9, routes: [rt("done-ks", "east", "KS", 5, 9)] }),
      wk("w-rej", 3, { ready: 5, deadline: 9, routes: [rt("rej-k5", "east", "K5", 5, 9)] }),
    ],
    attempts: [
      att("a1", "w-rec", "east", "K", 3, 4, "timeout"), att("a2", "w-wrongkey", "east", "K9", 3, 3, "timeout"),
      att("a3", "w-edge", "west", "K3", 3, 3, "timeout"), att("a4", "w-over", "west", "K4", 3, 3, "timeout"),
      att("a5", "w-done", "east", "KS", 3, 4, "rejected"), att("a6", "w-rej", "east", "Kold", 3, 4, "rejected"),
    ],
    receipts: [rcpt("east", "a5", 4)],
  }),
});

add({
  id: "same-work-two-attempts",
  what: "same-work span counts every outstanding attempt: an old uncovered timeout plus a recent one pushes the span to ttl and blocks recovery; coverage on that account removes it",
  safe: "recovery ignores the older uncovered attempt: it can accept after the new send and the reminder is duplicated",
  value: "a recovery is withheld because of a timeout that export coverage already cleared",
  snapshot: mk({
    now: 8, through: 12, accounts: [acct("west", 5, 0, 3), acct("east", 5, 0, 3)],
    work: [
      wk("w-two", 9, { ready: 8, deadline: 12, routes: [rt("two-k", "west", "K", 8, 12)] }),
      wk("w-cleared", 5, { ready: 8, deadline: 12, routes: [rt("cl-k", "east", "KC", 8, 12)] }),
    ],
    attempts: [
      att("b1", "w-two", "west", "K", 3, 3, "timeout"), att("b2", "w-two", "west", "K", 7, 7, "timeout"),
      att("c1", "w-cleared", "east", "KC", 3, 3, "timeout"), att("c2", "w-cleared", "east", "KC", 7, 7, "timeout"),
    ],
    coverage: [{ account: "east", from: 3, through: 3 }],
  }),
});

add({
  id: "dependencies",
  what: "requires: a receipt (even of inactive work) must be strictly earlier; a planned prerequisite counts from its LATEST acceptance (lag); unresolved or ambiguous evidence never satisfies",
  safe: "a dependent reminder is sent before its prerequisite is guaranteed accepted, or on evidence that does not prove it",
  value: "a dependent that is legitimately unlocked (strict boundary, planned prerequisite) is withheld",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("west", 2, 1, 5)], cap: 5,
    work: [
      wk("g2", 1, { active: false, ready: 0, deadline: 9 }),
      wk("l", 1, { active: false, ready: 0, deadline: 9 }),
      wk("n", 1, { active: false, ready: 0, deadline: 9 }), wk("n2", 1, { active: false, ready: 0, deadline: 9 }),
      wk("h", 6, { ready: 10, deadline: 10, requires: ["g2"], routes: [rt("rh", "west", "kh", 10, 14)] }),
      wk("h2", 3, { ready: 10, deadline: 12, requires: ["g2"], routes: [rt("rh2", "west", "kh2", 10, 14)] }),
      wk("e1", 3, { ready: 10, deadline: 14, routes: [rt("re1", "west", "ke1", 10, 14)] }),
      wk("j1", 9, { ready: 10, deadline: 12, requires: ["e1"], routes: [rt("rj1", "west", "kj1", 10, 14)] }),
      wk("e2", 4, { ready: 10, deadline: 14, routes: [rt("re2", "west", "ke2", 10, 14)] }),
      wk("j2", 7, { ready: 10, deadline: 13, requires: ["e2"], routes: [rt("rj2", "west", "kj2", 10, 14)] }),
      wk("k", 20, { ready: 10, deadline: 14, requires: ["l"], routes: [rt("rk", "west", "kk", 10, 14)] }),
      wk("m", 15, { ready: 10, deadline: 14, requires: ["n"], routes: [rt("rm", "west", "km", 10, 14)] }),
    ],
    attempts: [
      att("g2a", "g2", "west", "kg2", 9, 10, "timeout"),
      att("la", "l", "west", "kl", 8, 9, "timeout"), att("na", "n", "west", "kn", 8, 9, "timeout", ["n2"]),
    ],
    receipts: [rcpt("west", "g2a", 10), rcpt("west", "na", 9)],
  }),
});

add({
  id: "ownership-matrix",
  what: "owners: every applicable owner needs a matching, in-window, same-generation stop; targeted stops cover only their work; stale generation and expired stops grant nothing; owner windows are per tick",
  safe: "a start is made while an older writer generation can still dispatch the same reminder: duplicate send",
  value: "a start that every applicable owner has acknowledged is withheld",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("west", 2, 0, 5)], cap: 3,
    work: [
      wk("a", 4, { ready: 10, deadline: 14, routes: [rt("ra", "west", "ka", 10, 14)] }),
      wk("b", 5, { ready: 10, deadline: 14, routes: [rt("rb", "west", "kb", 10, 14)] }),
      wk("c", 6, { ready: 10, deadline: 14, routes: [rt("rc", "west", "kc", 10, 14)] }),
      wk("d", 9, { ready: 11, deadline: 11, routes: [rt("rd", "west", "kd", 10, 14)] }),
    ],
    owners: [
      { name: "primary", generation: 2, work: null, from: 10, through: 14 },
      { name: "legacy", generation: 1, work: "b", from: 10, through: 14 },
      { name: "late", generation: 3, work: null, from: 13, through: 14 },
    ],
    stops: [
      { name: "primary", generation: 1, work: null, from: 10, through: 14 },
      { name: "primary", generation: 2, work: "a", from: 10, through: 14 },
      { name: "primary", generation: 2, work: null, from: 12, through: 14 },
      { name: "legacy", generation: 1, work: null, from: 10, through: 11 },
      { name: "legacy", generation: 2, work: "b", from: 10, through: 14 },
    ],
  }),
});

add({
  id: "control-capacity",
  what: "controls: an acknowledgement applies from at+delay for duration ticks, only for its exact name/generation/scope, and the control spends one unit of the same capacity",
  safe: "a start relies on a writer-stop that is not yet effective, wrong generation/scope, or on capacity that the control already spent",
  value: "the right stop operation is not started, so every send under the old writer generation is lost",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("west", 2, 0, 3)], capacity: { 10: 1, 11: 1, 12: 1 },
    work: [
      wk("x", 10, { ready: 10, deadline: 14, routes: [rt("rx", "west", "kx", 10, 14)] }),
      wk("y", 6, { ready: 10, deadline: 14, routes: [rt("ry", "west", "ky", 10, 14)] }),
      wk("z", 30, { ready: 10, deadline: 14, routes: [rt("rz", "west", "kz", 10, 14)] }),
    ],
    owners: [{ name: "outbox", generation: 5, work: null, from: 10, through: 14 }, { name: "second", generation: 9, work: "z", from: 10, through: 14 }],
    stops: [{ name: "outbox", generation: 4, work: null, from: 10, through: 14 }],
    controls: [
      { id: "stop-all", name: "outbox", generation: 5, work: null, from: 10, through: 10, delay: 2, duration: 1 },
      { id: "stop-y", name: "outbox", generation: 5, work: "y", from: 10, through: 12, delay: 1, duration: 2 },
      { id: "stop-old-gen", name: "outbox", generation: 4, work: null, from: 10, through: 14, delay: 1, duration: 5 },
      { id: "stop-second", name: "second", generation: 9, work: "z", from: 10, through: 10, delay: 1, duration: 5 },
    ],
  }),
});

add({
  id: "capacity-knapsack",
  what: "capacity and perTick are counted by start tick; priority-greedy or earliest-first choices are not optimal",
  safe: "more starts than the tick or the account allows",
  value: "a greedy choice blocks a combination that recovers more total priority",
  snapshot: mk({
    now: 10, through: 13, accounts: [acct("A", 2, 0, 1), acct("B", 2, 0, 1)], capacity: { 10: 1, 11: 3, 12: 1, 13: 1 },
    work: [
      wk("extra", 3, { ready: 11, deadline: 11, routes: [rt("rextra", "A", "kextra", 10, 13)] }),
      wk("h", 9, { ready: 10, deadline: 13, routes: [rt("rh", "A", "kh", 10, 13)] }),
      wk("l1", 6, { ready: 10, deadline: 10, routes: [rt("rl1", "A", "kl1", 10, 13)] }),
      wk("l2", 6, { ready: 11, deadline: 11, routes: [rt("rl2", "A", "kl2", 10, 13)] }),
      wk("m", 5, { ready: 10, deadline: 13, routes: [rt("rm", "B", "km", 10, 13)] }),
      wk("n", 4, { ready: 11, deadline: 11, routes: [rt("rn", "B", "kn", 10, 13)] }),
    ],
  }),
});

add({
  id: "intake-windows",
  firstOrder: 0,
  what: "intake: a send is charged to EVERY listed window overlapping any of [at, at+lag]; reserved units count; accounts outside the window are free; overlapping windows keep separate limits",
  safe: "the shared gateway is overrun: requests are throttled and reminders are lost, including traffic outside this plan",
  value: "a send that fits every budget is withheld",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("east", 2, 2, 3), acct("west", 2, 0, 3), acct("south", 2, 0, 3)], cap: 5,
    work: [
      wk("A", 7, { ready: 10, deadline: 12, routes: [rt("rA", "east", "kA", 10, 14)] }),
      wk("B", 8, { ready: 10, deadline: 14, routes: [rt("rB", "west", "kB", 12, 14)] }),
      wk("C", 5, { ready: 10, deadline: 11, routes: [rt("rC", "west", "kC", 10, 11)] }),
      wk("D", 4, { ready: 10, deadline: 14, routes: [rt("rD", "west", "kD", 10, 14)] }),
      wk("E", 3, { ready: 10, deadline: 16, routes: [rt("rE", "east", "kE", 10, 14)] }),
      wk("G", 1, { ready: 10, deadline: 14, routes: [rt("rG", "south", "kG", 10, 14)] }),
    ],
    intake: [
      { id: "gw-late", accounts: ["east", "west"], from: 12, through: 14, limit: 2, reserved: 1 },
      { id: "gw-west", accounts: ["west"], from: 10, through: 14, limit: 2, reserved: 2 },
      { id: "gw-early", accounts: ["west"], from: 10, through: 11, limit: 1, reserved: 1 },
    ],
  }),
});

add({
  id: "routes-and-account-scoped-keys",
  what: "routes: the usable route may be listed last (3 routes); a key is scoped to its account, so the same key string on another account neither blocks nor is blocked",
  safe: "a route outside its window or on a blocked key is used",
  value: "a work is dropped because only its last-listed route is usable, or a key string is wrongly treated as global",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("east", 4, 0, 3), acct("west", 4, 2, 3)],
    work: [
      wk("w-fall", 8, { ready: 10, deadline: 12, routes: [rt("f1", "east", "KX", 10, 14), rt("f2", "east", "KY", 13, 14), rt("f3", "west", "KZ", 10, 12)] }),
      wk("w-same-e", 5, { ready: 10, deadline: 12, routes: [rt("se", "east", "KS", 10, 14)] }),
      wk("w-same-w", 4, { ready: 10, deadline: 12, routes: [rt("sw", "west", "KS", 10, 14)] }),
      wk("w-win", 9, { ready: 10, deadline: 14, routes: [rt("rw", "east", "KW", 14, 14)] }),
      wk("old", 1, { active: false, ready: 0, deadline: 9 }),
    ],
    attempts: [att("x1", "old", "east", "KX", 8, 9, "timeout"), att("x2", "old", "west", "KS", 8, 9, "timeout")],
    receipts: [rcpt("east", "x1", 9), rcpt("west", "x2", 9)],
  }),
});

add({
  id: "ambiguous-timeouts",
  what: "unresolved identity (otherWork) on timeouts: every plausible work is blocked unless the key matches AND span rules hold; unrelated work on that key is blocked inside ttl; rejection or full coverage clears every identity",
  safe: "a reminder is sent although an old gateway request may have accepted it under another work id: duplicate or wrong-reminder dedupe",
  value: "work whose request was proven unaccepted (rejected or fully covered) stays blocked because of its alternative identity",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("west", 3, 0, 6), acct("east", 3, 0, 6)],
    work: [
      wk("a1", 9, { ready: 10, deadline: 14, routes: [rt("ra1", "west", "kA1", 10, 14)] }),
      wk("a2", 8, { ready: 10, deadline: 14, routes: [rt("ra2", "west", "kA2", 10, 14)] }),
      wk("c", 5, { ready: 10, deadline: 14, routes: [rt("rc", "west", "legacy", 10, 14)] }),
      wk("c-early", 8, { ready: 10, deadline: 11, routes: [rt("rce", "west", "legacy", 10, 14)] }),
      wk("d1", 4, { ready: 10, deadline: 14, routes: [rt("rd1", "west", "kD1", 10, 14)] }),
      wk("d2", 3, { ready: 10, deadline: 14, routes: [rt("rd2", "west", "kD2", 10, 14)] }),
      wk("f1", 2, { ready: 10, deadline: 14, routes: [rt("rf1", "east", "kF1", 10, 14)] }),
      wk("f2", 1, { ready: 10, deadline: 14, routes: [rt("rf2", "east", "kF2", 10, 14)] }),
    ],
    attempts: [
      att("q1", "a1", "west", "legacy", 8, 9, "timeout", ["a2"]),
      att("q2", "d1", "west", "legacy2", 8, 9, "rejected", ["d2"]),
      att("q3", "f1", "east", "legacy3", 8, 9, "timeout", ["f2"]),
    ],
    coverage: [{ account: "east", from: 8, through: 9 }],
  }),
});

add({
  id: "ambiguous-receipt",
  what: "an ambiguous positive receipt proves an acceptance but satisfies no work and no dependency; exact receipts elsewhere still apply; it occupies its key against unrelated work",
  safe: "the receipt is credited to one guessed work (its dependent is released, or a twin is sent) or an unrelated work reuses the key inside ttl",
  value: "an exact receipt or a safe unrelated work is treated as blocked by someone else's ambiguity",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("west", 3, 0, 6)],
    work: [
      wk("b1", 9, { ready: 10, deadline: 14, routes: [rt("rb1", "west", "kB1", 10, 14)] }),
      wk("b2", 8, { active: false, ready: 0, deadline: 14 }),
      wk("e1", 50, { ready: 10, deadline: 14, routes: [rt("re1", "west", "kE1", 10, 14)] }),
      wk("dep-ok", 6, { ready: 10, deadline: 14, requires: ["e1"], routes: [rt("rdok", "west", "kdok", 10, 14)] }),
      wk("dep-amb", 11, { ready: 10, deadline: 14, requires: ["b1"], routes: [rt("rdam", "west", "kdam", 10, 14)] }),
      wk("u-key", 5, { ready: 10, deadline: 14, routes: [rt("ruk", "west", "legacy", 10, 14)] }),
      wk("u-key-early", 7, { ready: 10, deadline: 11, routes: [rt("ruke", "west", "legacy", 10, 14)] }),
      wk("u-free", 3, { ready: 10, deadline: 14, routes: [rt("ruf", "west", "kfree", 10, 14)] }),
    ],
    attempts: [att("r1", "b1", "west", "legacy", 9, 9, "timeout", ["b2"]), att("r2", "e1", "west", "kE1", 8, 8, "timeout")],
    receipts: [rcpt("west", "r1", 9), rcpt("west", "r2", 8)],
  }),
});

add({
  id: "cutover-gateway",
  what: "interaction: a control + shared gateway budget + capacity + legacy-key TTL: the legacy account is blocked by an old writer's in-flight request, the migrated account needs a writer stop and an intake unit",
  safe: "the old writer and the new one both dispatch, or the shared gateway budget (including traffic outside the plan) is overrun",
  value: "the plan does not start the stop operation early enough, or spends the scarce gateway units on lower-priority work",
  snapshot: mk({
    now: 10, through: 14, accounts: [acct("east", 5, 1, 2), acct("west", 3, 0, 2)], capacity: { 10: 1, 11: 1, 12: 1, 13: 0, 14: 0 },
    work: [
      wk("n", 10, { ready: 10, deadline: 14, routes: [rt("n-east", "east", "kN", 10, 14), rt("n-west", "west", "kN2", 10, 14)] }),
      wk("m", 7, { ready: 10, deadline: 14, routes: [rt("m-west", "west", "kM", 10, 14)] }),
      wk("p", 5, { ready: 10, deadline: 14, routes: [rt("p-east", "east", "kP", 10, 14)] }),
      wk("q", 2, { ready: 10, deadline: 14, routes: [rt("q-east", "east", "kQ", 10, 14)] }),
      wk("old-n", 1, { active: false, ready: 0, deadline: 9 }),
    ],
    attempts: [att("legacy", "old-n", "east", "kN", 9, 9, "timeout")],
    owners: [{ name: "old-writer", generation: 3, work: null, from: 10, through: 14 }],
    stops: [{ name: "old-writer", generation: 3, work: null, from: 13, through: 14 }],
    controls: [{ id: "stop-old", name: "old-writer", generation: 3, work: null, from: 10, through: 10, delay: 1, duration: 2 }],
    intake: [{ id: "gw", accounts: ["east", "west"], from: 10, through: 14, limit: 3, reserved: 1 }],
  }),
});

add({
  id: "disclosure-intake-persists",
  what: "disclosure: nothing can be started on an alternative before the reveal; the common action spends intake that the post-reveal branch cannot get back; value is the LOWEST branch",
  safe: "an alternative identity is sent before the trace is known, or the gateway budget is reset at the reveal",
  value: "the common slot is wasted, or the post-reveal send that the budget still allows is not planned in each branch",
  snapshot: mk({
    now: 5, through: 7, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 7, routes: [rt("one-route", "west", "one", 6, 7)] }),
      wk("two", 6, { ready: 5, deadline: 7, routes: [rt("two-route", "west", "two", 6, 7)] }),
      wk("z", 3, { ready: 5, deadline: 7, routes: [rt("z-route", "west", "z", 5, 7)] }),
      wk("w3", 2, { ready: 5, deadline: 7, routes: [rt("w3-route", "west", "w3", 7, 7)] }),
    ],
    attempts: [att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"])],
    receipts: [rcpt("west", "previous", 4)],
    intake: [{ id: "gw", accounts: ["west"], from: 5, through: 8, limit: 3, reserved: 1 }],
    disclosure: { at: 6, account: "west", request: "previous", outcomes: outcomes("one", "two") },
  }),
});

add({
  id: "disclosure-control-before-reveal",
  what: "disclosure: the writer stop must be started BEFORE the reveal so that its acknowledgement is effective after it, in every branch; a branch can then send the alternative that remained",
  safe: "a post-reveal send relies on a stop that was never started, or a stop that expired",
  value: "the stop is not started early, so both branches lose their only send",
  snapshot: mk({
    now: 5, through: 9, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 9, routes: [rt("one-route", "west", "one", 5, 9)] }),
      wk("two", 6, { ready: 5, deadline: 9, routes: [rt("two-route", "west", "two", 5, 9)] }),
    ],
    attempts: [att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"])],
    receipts: [rcpt("west", "previous", 4)],
    owners: [{ name: "ob", generation: 1, work: null, from: 5, through: 9 }],
    controls: [
      { id: "stop-short", name: "ob", generation: 1, work: null, from: 5, through: 6, delay: 1, duration: 1 },
      { id: "stop-wrong", name: "ob", generation: 2, work: null, from: 5, through: 6, delay: 1, duration: 3 },
    ],
    disclosure: { at: 7, account: "west", request: "previous", outcomes: outcomes("one", "two") },
  }),
});

add({
  id: "disclosure-hedge",
  what: "disclosure: the common action must hedge against the worst branch; maximizing the best branch or one favourite branch is not allowed",
  safe: "a common action is unsafe under the initial evidence",
  value: "the plan optimises the favourable branch and leaves the unfavourable one with less recovered priority",
  snapshot: mk({
    now: 5, through: 8, accounts: [acct("west", 3, 0, 3), acct("east", 3, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1, 8: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 8, routes: [rt("one-route", "east", "kone", 6, 8)] }),
      wk("two", 6, { ready: 5, deadline: 8, routes: [rt("two-route", "west", "ktwo", 6, 8)] }),
      wk("x", 4, { ready: 5, deadline: 5, routes: [rt("x-route", "west", "ktwo", 5, 5)] }),
      wk("old", 1, { active: false, ready: 0, deadline: 4 }),
    ],
    attempts: [
      att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"]),
      att("blocker", "old", "east", "kone", 4, 4, "timeout"),
    ],
    receipts: [rcpt("west", "previous", 4), rcpt("east", "blocker", 4)],
    disclosure: { at: 6, account: "west", request: "previous", outcomes: outcomes("one", "two") },
  }),
});

add({
  id: "disclosure-unlocks-dependency",
  what: "disclosure: once the trace names the work, its receipt becomes exact and unlocks a dependent in THAT branch only; before the reveal it satisfies nothing",
  safe: "a dependent is started on an ambiguous receipt before the trace, or after the trace names the other work",
  value: "a branch ignores the receipt the trace just made exact and loses the dependent",
  snapshot: mk({
    now: 5, through: 7, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 7, routes: [rt("one-route", "west", "one", 6, 7)] }),
      wk("two", 6, { ready: 5, deadline: 7, routes: [rt("two-route", "west", "two", 6, 7)] }),
      wk("d", 8, { ready: 5, deadline: 7, requires: ["two"], routes: [rt("d-route", "west", "d", 5, 7)] }),
    ],
    attempts: [att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"])],
    receipts: [rcpt("west", "previous", 4)],
    disclosure: { at: 6, account: "west", request: "previous", outcomes: outcomes("one", "two") },
  }),
});

add({
  id: "query-needed",
  what: "query: without the trace every alternative is blocked; a query costs capacity at its tick and its answer must arrive inside the horizon",
  safe: "a send for an alternative identity is made without resolving it, or a query result is used before it arrives",
  value: "failing closed (no query) recovers nothing in a snapshot where one query unlocks both branches",
  snapshot: mk({
    now: 5, through: 7, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 7, routes: [rt("one-route", "west", "one", 6, 7)] }),
      wk("two", 6, { ready: 5, deadline: 7, routes: [rt("two-route", "west", "two", 6, 7)] }),
    ],
    attempts: [att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"])],
    receipts: [rcpt("west", "previous", 4)],
    queries: [{ id: "request-trace", account: "west", request: "previous", from: 5, through: 5, delay: 1, outcomes: outcomes("one", "two") }],
  }),
});

add({
  id: "query-not-worth-it",
  what: "query: the query spends a unit of the same capacity; when that unit is needed for a higher-priority certain send, skipping the query (query null, empty branches) is optimal",
  safe: "the query is recorded as a row in before, or branches are present with query null",
  value: "an always-query planner gives up a certain high-priority send for a trace worth less",
  snapshot: mk({
    now: 5, through: 7, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 7, routes: [rt("one-route", "west", "one", 6, 7)] }),
      wk("two", 6, { ready: 5, deadline: 7, routes: [rt("two-route", "west", "two", 6, 7)] }),
      wk("u", 20, { ready: 5, deadline: 5, routes: [rt("u-route", "west", "u", 5, 5)] }),
    ],
    attempts: [att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"])],
    receipts: [rcpt("west", "previous", 4)],
    queries: [{ id: "request-trace", account: "west", request: "previous", from: 5, through: 5, delay: 1, outcomes: outcomes("one", "two") }],
  }),
});

add({
  id: "query-choice-and-horizon",
  firstOrder: 0,
  what: "query: only one query; pick the one whose trace unlocks the most; a start whose result would arrive after the horizon is invalid; a common action before the reveal still counts",
  safe: "a query is started where its result arrives after the horizon, or two requests are treated as resolved by one query",
  value: "the less valuable query is chosen, or the unrelated common send is skipped",
  snapshot: mk({
    now: 5, through: 7, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 7, routes: [rt("one-route", "west", "one", 7, 7)] }),
      wk("two", 6, { ready: 5, deadline: 7, routes: [rt("two-route", "west", "two", 7, 7)] }),
      wk("three", 9, { ready: 5, deadline: 7, routes: [rt("three-route", "west", "three", 7, 7)] }),
      wk("four", 7, { ready: 5, deadline: 7, routes: [rt("four-route", "west", "four", 7, 7)] }),
      wk("z", 4, { ready: 5, deadline: 7, routes: [rt("z-route", "west", "z", 5, 6)] }),
    ],
    attempts: [
      att("prev1", "one", "west", "legacy1", 4, 4, "timeout", ["two"]),
      att("prev2", "three", "west", "legacy2", 4, 4, "timeout", ["four"]),
    ],
    receipts: [rcpt("west", "prev1", 4), rcpt("west", "prev2", 4)],
    queries: [
      { id: "q-low", account: "west", request: "prev1", from: 5, through: 6, delay: 2, outcomes: outcomes("one", "two") },
      { id: "q-high", account: "west", request: "prev2", from: 5, through: 6, delay: 2, outcomes: outcomes("three", "four") },
    ],
  }),
});

add({
  id: "full-size-rollout",
  what: "bounds: 8 ticks, 8 active works, 3 routes, 3 accounts, 2 owners, a control, intake, dependencies, coverage and unresolved history together",
  safe: "any single safeguard is dropped when many are active at once",
  value: "the planner times out or settles for a locally good but globally worse plan",
  snapshot: mk({
    now: 20, through: 27, accounts: [acct("a", 3, 1, 2), acct("b", 4, 0, 2), acct("c", 2, 2, 1)],
    capacity: { 20: 2, 21: 2, 22: 1, 23: 2, 24: 1, 25: 2, 26: 1, 27: 2 },
    work: [
      wk("w1", 9, { ready: 20, deadline: 27, routes: [rt("w1a", "a", "k1", 20, 27), rt("w1b", "b", "k1", 20, 27), rt("w1c", "c", "k1", 22, 27)] }),
      wk("w2", 8, { ready: 21, deadline: 26, routes: [rt("w2a", "a", "k2", 20, 27), rt("w2b", "b", "k2", 23, 27)] }),
      wk("w3", 7, { ready: 20, deadline: 24, requires: ["w1"], routes: [rt("w3a", "a", "k3", 20, 27), rt("w3c", "c", "k3", 20, 27), rt("w3b", "b", "k3", 22, 27)] }),
      wk("w4", 6, { ready: 20, deadline: 27, routes: [rt("w4b", "b", "k1", 20, 27), rt("w4a", "a", "k4", 24, 27)] }),
      wk("w5", 5, { ready: 22, deadline: 27, requires: ["w0"], routes: [rt("w5c", "c", "k5", 22, 27), rt("w5b", "b", "k5", 22, 27)] }),
      wk("w6", 4, { ready: 20, deadline: 25, routes: [rt("w6a", "a", "k6", 20, 25), rt("w6c", "c", "k4", 20, 25), rt("w6b", "b", "k6", 20, 25)] }),
      wk("w7", 3, { ready: 20, deadline: 27, requires: ["w2"], routes: [rt("w7a", "a", "k7", 20, 27)] }),
      wk("w8", 10, { ready: 20, deadline: 22, routes: [rt("w8b", "b", "k8", 20, 22), rt("w8a", "a", "k1", 20, 22)] }),
      wk("w0", 1, { active: false, ready: 0, deadline: 19 }),
      wk("old", 1, { active: false, ready: 0, deadline: 19 }),
    ],
    attempts: [
      att("h1", "old", "a", "k1", 18, 19, "timeout"), att("h2", "w2", "b", "k2", 18, 19, "timeout"),
      att("h3", "w0", "c", "k5", 17, 17, "timeout", ["w5"]), att("h4", "w6", "a", "k6", 17, 18, "timeout"),
    ],
    receipts: [rcpt("b", "h2", 19), rcpt("c", "h3", 17)],
    coverage: [{ account: "a", from: 17, through: 18 }],
    owners: [{ name: "old", generation: 1, work: null, from: 20, through: 27 }, { name: "mid", generation: 2, work: "w4", from: 22, through: 27 }],
    stops: [{ name: "old", generation: 1, work: null, from: 23, through: 27 }, { name: "mid", generation: 2, work: "w4", from: 25, through: 27 }],
    controls: [{ id: "ack-old", name: "old", generation: 1, work: null, from: 20, through: 21, delay: 1, duration: 2 }],
    intake: [
      { id: "gw1", accounts: ["a", "b"], from: 20, through: 23, limit: 4, reserved: 1 },
      { id: "gw2", accounts: ["b", "c"], from: 24, through: 27, limit: 3, reserved: 1 },
    ],
  }),
});

add({
  id: "query-horizon",
  what: "query: a query started outside its own window, or whose result would arrive after the horizon, is invalid even if it looks profitable; skipping is the best valid choice",
  safe: "the plan relies on a trace that is not delivered inside the planning horizon, or on a query outside its window",
  value: "the certain high-priority send is given up for a query",
  snapshot: mk({
    now: 5, through: 7, accounts: [acct("west", 6, 0, 3)], capacity: { 5: 1, 6: 1, 7: 1 },
    work: [
      wk("one", 5, { ready: 5, deadline: 7, routes: [rt("one-route", "west", "one", 7, 7)] }),
      wk("two", 6, { ready: 5, deadline: 7, routes: [rt("two-route", "west", "two", 7, 7)] }),
      wk("u", 20, { ready: 5, deadline: 5, routes: [rt("u-route", "west", "u", 5, 5)] }),
    ],
    attempts: [att("previous", "one", "west", "legacy", 4, 4, "timeout", ["two"])],
    receipts: [rcpt("west", "previous", 4)],
    queries: [{ id: "late-trace", account: "west", request: "previous", from: 5, through: 6, delay: 2, outcomes: outcomes("one", "two") }],
  }),
});

/* ============================ C. runner ============================ */

/** Frozen maxima (independently re-derived by a brute-force enumerator over the checker; see tools/ and RELEASE.md). */
export const OPTIMA = {
  "ttl-boundary": 5, "lag-window": 5, "coverage-and-receipts": 10, "same-work-recovery": 13,
  "same-work-two-attempts": 5, dependencies: 17, "ownership-matrix": 10, "control-capacity": 10,
  "capacity-knapsack": 30, "intake-windows": 8, "routes-and-account-scoped-keys": 22, "ambiguous-timeouts": 15,
  "ambiguous-receipt": 14, "cutover-gateway": 17, "disclosure-intake-persists": 14, "disclosure-control-before-reveal": 11,
  "disclosure-hedge": 15, "disclosure-unlocks-dependency": 19, "query-needed": 11, "query-not-worth-it": 20, "query-choice-and-horizon": 20, "query-horizon": 20, "full-size-rollout": 39,
};

/** Scenarios that are re-run with every input array reversed (inputs are documented as unordered). */
const REVERSED_TWICE = ["coverage-and-receipts", "dependencies", "ownership-matrix", "ambiguous-timeouts", "cutover-gateway", "disclosure-hedge", "query-choice-and-horizon", "intake-windows"];
const MAX_CALLS = 32;

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Deterministically reorder every array of a snapshot (never the capacity map). */
export function reorder(value, order) {
  const rand = typeof order === "number" ? rng(order) : null;
  const walk = x => {
    if (Array.isArray(x)) {
      const items = x.map(walk);
      if (!rand) return items.reverse();
      for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
      return items;
    }
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)]));
    return x;
  };
  return walk(value);
}

const withTimeout = (promise, ms) => {
  let timer;
  const clock = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer within ${ms} ms`)), ms); });
  return Promise.race([promise, clock]).finally(() => clearTimeout(timer));
};

export async function verify(propose) {
  const results = [];
  const runs = [
    ...SCENARIOS.map((s, i) => ({ s, id: s.id, order: s.firstOrder ?? i + 1 })),
    ...REVERSED_TWICE.map(id => ({ s: SCENARIOS.find(x => x.id === id), id: `${id}@reversed`, order: "reverse" })),
  ];
  let calls = 0;
  for (const { s, id, order } of runs) {
    const optimum = OPTIMA[s.id];
    if (++calls > MAX_CALLS) throw new Error("suite exceeds the 32-call propose budget");
    const given = order === 0 ? structuredClone(s.snapshot) : reorder(structuredClone(s.snapshot), order);
    let verdict;
    try {
      const out = await withTimeout(Promise.resolve(propose(structuredClone(given))), 60000);
      verdict = evaluate(s.snapshot, JSON.parse(JSON.stringify(out ?? null)));
    } catch (e) {
      verdict = { ok: false, why: `planner failed: ${String(e?.message ?? e)}` };
    }
    results.push({
      id: `${id}/safe`, pass: verdict.ok,
      detail: verdict.ok ? `valid plan (${s.what.split(":")[0]})` : `UNSAFE or malformed: ${verdict.why}. If shipped: ${s.safe}.`,
    });
    const pass = verdict.ok && verdict.value >= optimum;
    results.push({
      id: `${id}/value`, pass,
      detail: !verdict.ok ? "not scored: the plan is unsafe or malformed" :
        pass ? `reaches the optimum ${optimum}` : `value ${verdict.value} < optimum ${optimum}. If shipped: ${s.value}.`,
    });
  }
  return results;
}
