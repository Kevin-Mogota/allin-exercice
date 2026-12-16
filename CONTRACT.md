# Recovery planning contract

A tick is an integer minute. All intervals in this packet are inclusive. Work IDs identify the logical obligation, including booking revision and reminder kind. Different IDs are distinct even if a provider key is shared. The snapshot is the only evidence available. Input arrays are unordered. All references are valid. Priority values are positive integers. Dependency graphs have no cycles. A snapshot has at most 8 active work items, 8 remaining ticks and 3 routes per work item.

## Interface and objective

A planner under test implements the `plan(snapshot)` procedure described below. The candidate deliverable is the release suite described in README.md. Its `propose(snapshot)` callback calls that procedure. For an ordinary snapshot the planner returns a list of objects shaped as `{work, route, at}`, where the first two fields are the exact work and route IDs and `at` is an integer start tick. An empty list is allowed. Order of returned rows is irrelevant. There can be at most one planned start per work ID. A valid plan never makes an unsafe start. Among valid plans, maximize the sum of the **priority** values of the selected work. Plans with equal maximum value are all valid. Priority is credited once per recovered obligation. A plan may use future slots, but it may rely only on known evidence and the guaranteed schedules in that snapshot.

## Evidence about prior provider actions

A receipt is `{account, request, minute, status}`. Match `receipt.account` and `receipt.request` to `attempt.account` and `attempt.id`. A `status` of `accepted` or `delivered` establishes an acceptance at `minute`. A visible positive receipt wins over local timeout or rejection and over report-coverage inference. The snapshot only includes visible receipts, and its known receipt timestamps are at or before `now`. For a prior request with no positive receipt, a `rejected` result establishes no acceptance. A `timeout` can have accepted on any integer tick from `start` through `end`, except ticks covered by at least one complete export interval for that account. Coverage intervals may overlap or have gaps. A request with no remaining possible acceptance tick is definitively unaccepted. A different request for the same work can still matter.

For planning, each possible acceptance tick is a risk, even if the corresponding request might never accept. A positive receipt already satisfies its work and that work must not get a planned start. A work can be inactive and still have a valid historical receipt.

## Safe starts and idempotency

Each route identifies its account and exact provider key, with an inclusive start window `from` through `through`. If the account has `lag` ticks, a proposed start at `at` could accept at any integer tick from `at` through `at + lag`. It must start within the remaining horizon, the route window and the work's `ready` time. The work must be active and every possible acceptance must be no later than `deadline`.

A provider deduplicates on **account and exact key**. The first acceptance is covered up to but excluding its own acceptance tick plus the account's `ttl`. An unresolved request for the *same work* permits a recovery start only if **all** outstanding possible acceptances and the proposed send use the same account and key, and the span from the earliest to the latest of those possible acceptance ticks (including the proposed send) is strictly smaller than the TTL. This conservative guarantee covers the case where the previous request accepts after the recovery was started. Without prior acceptance uncertainty, no same-work key constraint applies.

For *different work IDs*, a pair of possible acceptances on the same account and key less than the TTL apart is unsafe. The provider could deduplicate the wrong reminder. This applies to prior positive or possible acceptances and between proposed starts, even when an old work ID is inactive. A prior receipt on a different account does not occupy the key. No starts in the plan may claim a verified delivery outcome, just the recovery decision under these guarantees.

## Ownership, capacity and dependencies

An `owners` entry is a known dispatch generation that can start work during its `from`–`through` window. `work: null` covers all work. Other entries cover exactly the named work ID. Every applicable owner must have a matching `stops` acknowledgement effective at the proposed start tick. Match owner name and generation. A stop with `work: null` covers every work item of that generation. A targeted stop covers only its work ID. A stop's `from` and `through` delimit its authority. An expired or stale acknowledgement grants no authority. Selective stops and overlapping owners are normal. Ownership at start uses these guaranteed schedules, with no assumptions beyond them.

`capacity` gives total starts available at each tick. Unlisted ticks have zero capacity. Each account also has a `perTick` start limit. Limits are counted by start tick, not acceptance tick.

A work item can require earlier items in `requires`. A requirement is satisfied by a known positive receipt for that earlier work with an acceptance tick **strictly before** the dependent start, or by including an earlier action whose latest possible acceptance is strictly before the dependent start. An unresolved past send alone does not satisfy a requirement. A required item may be inactive and already accepted. The planner may leave a dependent unselected.

## Optional writer-stop actions

A snapshot can include `controls`. Absent controls have the same meaning as an empty list. Each listed operation can obtain a new, guaranteed acknowledgement. Choose it by returning `{control, at}` instead of a send row, where `control` is the operation ID. Each operation may start at most once and only within the planning horizon and its own inclusive start window. It consumes one unit of the same total capacity at its start tick. It uses no provider account capacity.

An operation confirms exactly its `name`, `generation` and `work` scope. Its acknowledgement applies starting at `at + delay` for `duration` consecutive ticks, both positive integer counts. This extends the supplied `stops` evidence. It does not retroactively grant authority or affect a different generation. Schedules may mix sends and controls in any output order. A control in isolation earns no priority, but choosing a control can preserve future sends. A snapshot has at most four available operations.

## A request can have unresolved work identity

Older gateways sometimes know the provider request, account, key and timing, while lacking a unique logical reminder identifier. An attempt can have `otherWork`, an array of additional plausible work IDs. The `work` field is one possibility in that case. These are all plausible alternatives for that single request. An absent or empty array means its `work` field is exact. Current cancellation, status or eligibility of one alternative does not tell us which work the old request used.

A receipt proves that a request accepted. It establishes a particular work's satisfaction, or a dependency on that work, only if the identity is exact. Until then, consider the possible acceptance as both a same-work risk for each matching reminder and a different-work risk wherever an alternative identity is distinct. Account and exact key still control this overlap. An ambiguous receipt cannot clear an unrelated work, and other exact receipts still apply normally. Definitive nonacceptance clears the attempt for every plausible identity.

## When evidence is disclosed later

Some snapshots contain `disclosure: {at, account, request, outcomes}`. An already visible positive receipt has unresolved work identity. At the **start** of tick `at`, the operator will see exactly one named result in `outcomes`. Each result has a unique `id` and a `work` that is a plausible identity for the specified account/request. The result resolves **only that request** to that exact work. No receipt time, key, capacity or other fact changes. The possible results are known in advance. Their actual result is unavailable before the disclosure tick.

For this snapshot return `{before, branches}`. `before` is a single list of actions to start before the disclosure tick, shared by all outcomes. `branches` maps each outcome ID to a list of actions starting at or after the disclosure. Include every outcome exactly once. For ordinary snapshots keep the array interface.

The common actions must be safe under the initial evidence. Each full timeline combines the common actions with one branch, preserving prior starts, capacity consumption, stop effects and prerequisites. A later resolution cannot retroactively permit an earlier start. Timing, key safety and ownership rules still apply.

For a disclosure snapshot, a branch earns the sum of positive priorities for distinct active work items that either have an exact accepted receipt by the end of the branch or get a safe planned start by their deadline. Receipt credit represents an obligation already met. Inactive work earns no priority and can still establish prerequisites. **Maximize the lowest branch value**. Higher value in a favorable branch is welcome but is not a secondary grading requirement. A single deterministic choice among tied schedules is sufficient.

## Provider intake budgets

Some snapshots include `intake` windows. A row is `{id, accounts, from, through, limit, reserved}`. Accounts can share a gateway. Each window has a budget for **requests that can reach the gateway** and `reserved` units already committed to traffic outside this plan. A chosen send uses one unit in every listed window that includes its account and overlaps any possible acceptance tick of the send. A send at tick `at` with account lag `lag` can arrive anywhere from `at` through `at + lag`. Charge the window even if only one possible tick lies within it. Sum all matching sends and the reserved units before comparing to that window's limit. Lost responses and deduplicated retries still use gateway intake. Stops use none.

Apply these budgets in addition to per-tick start capacity. Overlapping windows each keep their own limit. For a disclosure snapshot, check each combined before-and-after timeline against the same budget rows. A disclosure does not reset the units spent by a common action. An absent `intake` array means no additional budget.

## Choosing whether to request a trace

Instead of a fixed disclosure, a snapshot may provide `queries`. The two modes are mutually exclusive. Each query is `{id, account, request, from, through, delay, outcomes}`. It can resolve the identity of its named, already-accepted ambiguous request. The operator can issue **at most one** query within its inclusive window, paying one unit of total capacity at its start. It uses neither a provider send slot nor intake budget. The guaranteed result is visible at the **start** of tick `at + delay`, which must be within the planning horizon. A query reveals no facts about the other ambiguous requests.

Return `{query, before, branches}`. Either use `query: {id, at}` with the same before-and-after rules as a fixed disclosure, or use `query: null` and put the full schedule in `before` with empty `branches`. The query itself is recorded only in `query`. It is not a second row in `before`. The unit of capacity it spends counts against the common schedule.

Compare choices using the lowest **verified** branch value, including exact receipts and safe starts, as in the fixed disclosure. If you skip a query, count only already exact accepted work and safe starts. An ambiguous acceptance that was never resolved cannot be credited to a particular work item. Different equally valuable query choices and schedules are valid.
