/** Return the highest guaranteed recovery value under the visible evidence. */
export function plan(snapshot) {
  const problem = prepare(snapshot);
  const initial = buildModel(problem);
  const schedule = new Schedule(problem);

  if (snapshot.disclosure) {
    const { at, ...disclosure } = snapshot.disclosure;
    const models = outcomeModels(problem, disclosure);
    const { before, branches } = bestDisclosure(schedule, initial, at, models, -1);
    return { before, branches };
  }

  const noDisclosure = bestContinuation(schedule, initial, snapshot.now, -1);
  if (snapshot.queries === undefined) return noDisclosure.rows;

  let bestValue = noDisclosure.value;
  let best = { query: null, before: noDisclosure.rows, branches: {} };
  for (const query of snapshot.queries) {
    const models = outcomeModels(problem, query);
    const lastStart = Math.min(snapshot.through, query.through);
    for (let at = Math.max(snapshot.now, query.from); at <= lastStart; at++) {
      const revealAt = at + query.delay;
      if (revealAt < snapshot.now || revealAt > snapshot.through || !schedule.slotsAt(at)) {
        continue;
      }

      schedule.changeSlots(at, -1);
      const result = bestDisclosure(schedule, initial, revealAt, models, bestValue);
      schedule.changeSlots(at, 1);
      if (result) {
        bestValue = result.value;
        best = { query: { id: query.id, at }, before: result.before, branches: result.branches };
      }
    }
  }
  return best;
}

function prepare(snapshot) {
  const ticks = [];
  for (let at = snapshot.now; at <= snapshot.through; at++) ticks.push(at);

  const controlStarts = (snapshot.controls ?? []).flatMap(control =>
    ticks.filter(at => snapshot.capacity[at] && inWindow(at, control)).map(at => ({
      at,
      control,
      effect: { from: at + control.delay, through: at + control.delay + control.duration - 1 },
      row: { control: control.id, at },
    }))
  );

  const coverage = new Map();
  for (const interval of snapshot.coverage) {
    if (!coverage.has(interval.account)) coverage.set(interval.account, []);
    coverage.get(interval.account).push(interval);
  }
  for (const intervals of coverage.values()) intervals.sort((a, b) => a.from - b.from);

  const receipts = new Map();
  for (const receipt of snapshot.receipts) {
    if (receipt.status !== "accepted" && receipt.status !== "delivered") continue;
    if (!receipts.has(receipt.account)) receipts.set(receipt.account, new Map());
    const requests = receipts.get(receipt.account);
    if (!requests.has(receipt.request)) requests.set(receipt.request, []);
    requests.get(receipt.request).push({ from: receipt.minute, through: receipt.minute });
  }

  const history = [];
  for (const attempt of snapshot.attempts) {
    const positives = receipts.get(attempt.account)?.get(attempt.id);
    const times = positives ?? (
      attempt.result === "timeout"
        ? uncoveredTimes(attempt, coverage.get(attempt.account) ?? [])
        : []
    );
    if (times.length) {
      history.push({
        account: attempt.account,
        request: attempt.id,
        key: attempt.key,
        identities: new Set([attempt.work, ...(attempt.otherWork ?? [])]),
        accepted: Boolean(positives),
        times,
      });
    }
  }

  return {
    snapshot,
    ticks,
    history,
    active: snapshot.work.filter(work => work.active).sort((a, b) => b.priority - a.priority),
    accounts: new Map(snapshot.accounts.map(account => [account.id, account])),
    intake: snapshot.intake ?? [],
    controlStarts,
  };
}

function uncoveredTimes(attempt, coverage) {
  const times = [];
  let from = attempt.start;
  for (const interval of coverage) {
    if (interval.through < from) continue;
    if (interval.from > attempt.end) break;
    if (interval.from > from) times.push({ from, through: interval.from - 1 });
    from = interval.through + 1;
    if (from > attempt.end) break;
  }
  if (from <= attempt.end) times.push({ from, through: attempt.end });
  return times;
}

function inWindow(at, { from, through }) {
  return from <= at && at <= through;
}

function gap(first, second) {
  return Math.max(0, first.from - second.through, second.from - first.through);
}

function coversWork(scope, work) {
  return scope.work === null || scope.work === work;
}

function matchesOwner(stop, owner, work) {
  return stop.name === owner.name &&
    stop.generation === owner.generation &&
    coversWork(stop, work);
}

function safeAgainstHistory(work, account, key, acceptance, history) {
  let earliest = acceptance.from;
  let latest = acceptance.through;
  let hasSameWorkRisk = false;
  for (const prior of history) {
    const sameKey = prior.account === account.id && prior.key === key;
    const couldBeSameWork = prior.identities.has(work.id);
    if (couldBeSameWork) {
      if (!sameKey) return false;
      hasSameWorkRisk = true;
      for (const time of prior.times) {
        earliest = Math.min(earliest, time.from);
        latest = Math.max(latest, time.through);
      }
    }
    const couldBeOtherWork = !couldBeSameWork || prior.identities.size > 1;
    if (sameKey && couldBeOtherWork && prior.times.some(time => gap(time, acceptance) < account.ttl)) {
      return false;
    }
  }
  return !hasSameWorkRisk || latest - earliest < account.ttl;
}

function buildModel(problem, resolution) {
  const { snapshot, ticks, accounts, active, intake, controlStarts } = problem;
  const history = problem.history.map(prior =>
    prior.account === resolution?.account && prior.request === resolution.request
      ? { ...prior, identities: new Set([resolution.work]) }
      : prior
  );
  const receipts = new Map();
  for (const prior of history) {
    if (!prior.accepted || prior.identities.size !== 1) continue;
    const [work] = prior.identities;
    for (const time of prior.times) recordEarliest(receipts, work, time.from);
  }

  const sends = [];
  for (const work of active) {
    if (receipts.has(work.id)) continue;
    const equivalentStarts = new Set();
    for (const route of work.routes) {
      const account = accounts.get(route.account);
      if (account.perTick < 1) continue;
      for (const at of ticks) {
        const acceptance = { from: at, through: at + account.lag };
        if (!snapshot.capacity[at] || at < work.ready || !inWindow(at, route) ||
            acceptance.through > work.deadline ||
            !safeAgainstHistory(work, account, route.key, acceptance, history)) {
          continue;
        }
        // Eligible routes with the same account, key and tick have identical effects.
        const identity = JSON.stringify([account.id, route.key, at]);
        if (equivalentStarts.has(identity)) continue;
        equivalentStarts.add(identity);

        const stopOptions = snapshot.owners
          .filter(owner => inWindow(at, owner) && coversWork(owner, work.id))
          .filter(owner => !snapshot.stops.some(stop =>
            inWindow(at, stop) && matchesOwner(stop, owner, work.id)
          ))
          .map(owner => controlStarts.filter(start =>
            inWindow(at, start.effect) && matchesOwner(start.control, owner, work.id)
          ));
        if (stopOptions.some(options => options.length === 0)) continue;

        const budgets = [];
        for (const [index, window] of intake.entries()) {
          if (window.accounts.includes(account.id) && gap(acceptance, window) === 0) {
            budgets.push(index);
          }
        }
        if (budgets.some(index => intake[index].reserved >= intake[index].limit)) continue;

        sends.push({
          at, work, account, key: route.key, acceptance, stopOptions, budgets,
          row: { work: work.id, route: route.id, at },
        });
      }
    }
  }
  sends.sort((a, b) => a.at - b.at);
  const usedControls = new Set(sends.flatMap(send => send.stopOptions.flat()));
  const starts = [...sends, ...usedControls].sort((a, b) => a.at - b.at);
  return {
    receipts,
    sends,
    starts,
    receiptValue: active.reduce((sum, work) => sum + (receipts.has(work.id) ? work.priority : 0), 0),
  };
}

function recordEarliest(times, work, minute) {
  if (minute < (times.get(work) ?? Infinity)) times.set(work, minute);
}

function outcomeModels(problem, { account, request, outcomes }) {
  return outcomes.map(({ id, work }) => ({
    id,
    model: buildModel(problem, { account, request, work }),
  }));
}

function connect(from, to, capacity) {
  const forward = { to, capacity };
  const reverse = { to: from, capacity: 0, reverse: forward };
  forward.reverse = reverse;
  from.push(forward);
  to.push(reverse);
}

function findSlot(node, sink, seen) {
  if (node === sink) return true;
  seen.add(node);
  for (const edge of node) {
    if (edge.capacity > 0 && !seen.has(edge.to) && findSlot(edge.to, sink, seen)) {
      edge.capacity--;
      edge.reverse.capacity++;
      return true;
    }
  }
  return false;
}

function startCapacityBound(ranked, schedule) {
  const sink = [];
  const ticks = schedule.slots.map(capacity => {
    const node = [];
    connect(node, sink, capacity);
    return { node, accounts: new Map() };
  });

  let value = 0;
  for (const item of ranked) {
    const work = [];
    const choices = new Set();
    for (const send of item.starts) {
      const index = send.at - schedule.now;
      const tick = ticks[index];
      if (!tick.accounts.has(send.account)) {
        const account = [];
        connect(account, tick.node, schedule.accountSlots.get(send.account)[index]);
        tick.accounts.set(send.account, account);
      }
      choices.add(tick.accounts.get(send.account));
    }
    for (const account of choices) connect(work, account, 1);
    // Augmenting in priority order maximizes the count for every priority prefix.
    // Already matched work can move slots without losing its match.
    if (findSlot(work, sink, new Set())) value += item.priority;
  }
  return value;
}

class Schedule {
  constructor({ snapshot, ticks, accounts, intake }) {
    this.now = snapshot.now;
    this.afterHorizon = snapshot.through + 1;
    this.slots = ticks.map(at => snapshot.capacity[at] ?? 0);
    this.accountSlots = new Map([...accounts.values()].map(account => [
      account,
      ticks.map(() => account.perTick),
    ]));
    this.intake = intake.map(window => window.limit - window.reserved);
    this.sends = new Map();
    this.controls = new Map();
    this.rows = [];
  }

  slotsAt(at) {
    return this.slots[at - this.now];
  }

  changeSlots(at, delta) {
    this.slots[at - this.now] += delta;
  }

  fitsSend(send) {
    if (this.sends.has(send.work.id) || !this.slotsAt(send.at) ||
        !this.accountSlots.get(send.account)[send.at - this.now] ||
        send.budgets.some(index => this.intake[index] <= 0)) {
      return false;
    }
    for (const prior of this.sends.values()) {
      if (prior.account === send.account && prior.key === send.key &&
          gap(prior.acceptance, send.acceptance) < send.account.ttl) {
        return false;
      }
    }
    return true;
  }

  canStart(start, receipts) {
    if (start.control) return this.slotsAt(start.at) > 0 && !this.controls.has(start.control);
    return this.fitsSend(start) &&
      start.stopOptions.every(options =>
        options.some(option => this.controls.get(option.control) === option)
      ) &&
      (start.work.requires ?? []).every(work =>
        (receipts.get(work) ?? Infinity) < start.at ||
        (this.sends.get(work)?.acceptance.through ?? Infinity) < start.at
      );
  }

  change(start, add) {
    const delta = add ? -1 : 1;
    this.changeSlots(start.at, delta);
    if (start.control) {
      if (add) this.controls.set(start.control, start);
      else this.controls.delete(start.control);
    } else {
      if (add) this.sends.set(start.work.id, start);
      else this.sends.delete(start.work.id);
      this.accountSlots.get(start.account)[start.at - this.now] += delta;
      for (const index of start.budgets) this.intake[index] += delta;
    }
    if (add) this.rows.push(start.row);
    else this.rows.pop();
  }

  value(model) {
    let value = model.receiptValue;
    for (const { work } of this.sends.values()) {
      if (!model.receipts.has(work.id)) value += work.priority;
    }
    return value;
  }

  upperBound(model, earliest) {
    const slots = this.slots.slice(Math.max(0, earliest - this.now)).reduce((sum, count) => sum + count, 0);
    const value = this.value(model);
    if (!slots) return value;

    // Collect candidates that could still fit. Dependencies and stops may use
    // optimistic earlier choices, so this can overestimate what fits together.
    const finishes = new Map(model.receipts);
    for (const send of this.sends.values()) {
      recordEarliest(finishes, send.work.id, send.acceptance.through);
    }
    const possible = new Map();
    for (const send of model.sends) {
      if (send.at < earliest || !this.fitsSend(send) ||
          !(send.work.requires ?? []).every(work => (finishes.get(work) ?? Infinity) < send.at) ||
          !send.stopOptions.every(options => options.some(option => {
            const chosen = this.controls.get(option.control);
            return chosen ? chosen === option : option.at >= earliest && this.slotsAt(option.at) > 0;
          }))) {
        continue;
      }
      recordEarliest(finishes, send.work.id, send.acceptance.through);
      const prior = possible.get(send.work.id);
      if (prior) {
        prior.starts.push(send);
        prior.unavoidable = prior.unavoidable.filter(index => send.budgets.includes(index));
      } else {
        possible.set(send.work.id, {
          priority: send.work.priority, starts: [send], unavoidable: send.budgets,
        });
      }
    }

    const ranked = [...possible.values()].sort((a, b) => b.priority - a.priority);
    let gain = ranked.slice(0, slots).reduce((sum, item) => sum + item.priority, 0);
    for (const [index, remaining] of this.intake.entries()) {
      let budget = remaining;
      let openSlots = slots;
      let windowGain = 0;
      for (const item of ranked) {
        if (!openSlots) break;
        if (item.unavoidable.includes(index)) {
          if (budget <= 0) continue;
          budget--;
        }
        windowGain += item.priority;
        openSlots--;
      }
      gain = Math.min(gain, windowGain);
    }
    return value + Math.min(gain, startCapacityBound(ranked, this));
  }
}

function search(schedule, { starts, receipts, nextPhaseAt, ceilingAt, bestValue, visit }) {
  function walk(from) {
    const ceiling = ceilingAt(starts[from]?.at ?? nextPhaseAt);
    if (ceiling <= bestValue()) return;

    visit();
    // Increasing candidate order enumerates each set of same-tick actions once.
    for (let index = from; index < starts.length && ceiling > bestValue(); index++) {
      const start = starts[index];
      if (!schedule.canStart(start, receipts)) continue;
      schedule.change(start, true);
      walk(index + 1);
      schedule.change(start, false);
    }
  }
  walk(0);
}

function bestContinuation(schedule, model, from, threshold) {
  let bestValue = threshold;
  let best;
  const inherited = schedule.rows.length;
  search(schedule, {
    starts: model.starts.filter(start => start.at >= from),
    receipts: model.receipts,
    nextPhaseAt: schedule.afterHorizon,
    ceilingAt: at => schedule.upperBound(model, at),
    bestValue: () => bestValue,
    visit: () => {
      const value = schedule.value(model);
      if (value <= bestValue) return;
      bestValue = value;
      best = { value, rows: schedule.rows.slice(inherited) };
    },
  });
  return best;
}

function bestDisclosure(schedule, initial, revealAt, outcomes, threshold) {
  let bestValue = threshold;
  let best;

  // A stop can help a branch even if no send is possible under the initial evidence.
  const starts = [...new Set([
    ...initial.starts,
    ...outcomes.flatMap(({ model }) => model.starts.filter(start => start.control)),
  ])].filter(start => start.at < revealAt).sort((a, b) => a.at - b.at);

  search(schedule, {
    starts,
    receipts: initial.receipts,
    nextPhaseAt: revealAt,
    // Allow each outcome to use its information early for the upper bound only.
    ceilingAt: at => Math.min(...outcomes.map(({ model }) => schedule.upperBound(model, at))),
    bestValue: () => bestValue,
    visit: () => {
      const branches = [];
      let value = Infinity;
      for (const { id, model } of outcomes) {
        const branch = bestContinuation(schedule, model, revealAt, bestValue);
        if (!branch) return;
        value = Math.min(value, branch.value);
        branches.push([id, branch.rows]);
      }
      bestValue = value;
      best = { value, before: schedule.rows.slice(), branches: Object.fromEntries(branches) };
    },
  });
  return best;
}
