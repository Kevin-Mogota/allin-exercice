// Checks every suite snapshot against the documented input bounds and reference validity.
import { SCENARIOS } from "../suite.mjs";
let bad = 0;
const fail = (id, m) => { bad++; console.log("BOUNDS", id, m); };
for (const { id, snapshot: s } of SCENARIOS) {
  const ticks = s.through - s.now + 1;
  if (ticks > 8) fail(id, `${ticks} ticks`);
  const active = s.work.filter(w => w.active).length;
  if (active > 8) fail(id, `${active} active work items`);
  for (const w of s.work) {
    if ((w.routes ?? []).length > 3) fail(id, `${w.id} has >3 routes`);
    if (!Number.isInteger(w.priority) || w.priority < 1) fail(id, `${w.id} priority`);
    for (const r of w.requires ?? []) if (!s.work.some(x => x.id === r)) fail(id, `${w.id} requires unknown ${r}`);
    for (const r of w.routes ?? []) if (!s.accounts.some(a => a.id === r.account)) fail(id, `route ${r.id} unknown account`);
  }
  if ((s.controls ?? []).length > 4) fail(id, `${s.controls.length} controls`);
  for (const r of s.receipts) if (r.minute > s.now) fail(id, `receipt ${r.request} after now`);
  for (const a of s.attempts) { if (a.end > s.now) fail(id, `attempt ${a.id} ends after now`); if (!s.work.some(w => w.id === a.work) || (a.otherWork ?? []).some(o => !s.work.some(w => w.id === o))) fail(id, `attempt ${a.id} unknown work`); }
  for (const r of s.receipts) if (!s.attempts.some(a => a.id === r.request && a.account === r.account)) fail(id, `receipt ${r.request} matches no attempt`);
}
console.log(bad ? `${bad} violations` : `all ${SCENARIOS.length} snapshots within bounds`);
process.exitCode = bad ? 1 : 0;
