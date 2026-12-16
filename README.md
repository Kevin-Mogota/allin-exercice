# Release review after a booking reminder incident

An incident recovery planner has been rewritten. The patch can return plausible schedules for the public examples, but the same proposals would be used by an on-call operator to make time-sensitive decisions. Your job is to design the local release checks that let the operator distinguish a safe reimplementation from one that can send the wrong reminder or lose a recovery opportunity.

## 1. Release test suite

Implement `export async function verify(propose)` in `suite.mjs`. `await propose(snapshot)` runs a particular planner and returns the proposed schedule. Write self-contained checks using valid snapshots you construct. Return an array of `{id, pass, detail}` results, where each check has a unique string ID, a Boolean verdict, and one short explanation. Freeze the same suite for all planners. A rejection needs a concrete failing check and a reproducible consequence. The private replay will run the suite against multiple conforming implementations and implementations with material regressions. A check cannot reject a different conforming schedule when it gets the same safe result.

The rollout may overlap older writers and partially migrated provider accounts. Include checks where individually sound safeguards interact, because a test of each safeguard in isolation can miss a bad cutover. Use [the planning rules](CONTRACT.md). Cover realistic ways a simplification can lose evidence, authorization, timing, priority, or capacity across the stages of a rollout. You can write scenario assertions, a small independent checker, metamorphic comparisons, or a mix. Include some checks where progress is possible, so that failing closed on every case cannot pass. Use at most 32 calls to `propose` per suite run to keep it practical as a release check. Supply only snapshots within the documented input bounds. A conforming snapshot can be run with the files here. The supplied `example-planner.mjs` is an illustrative implementation with incomplete coverage, so its outputs have no special status.

## 2. Written recommendation

Write a one-page `RELEASE.md`. Describe two credible ways to roll out the planner, the evidence that would make you prefer each one, and a case where your own test strategy could miss an unsafe change. Give an exact command for a check you ran. Explain what your checks prove and what the on-call operator still needs to verify.

## 3. Required video walkthrough

Record a short screen share with your voice. Walk us through how your solution works and how you decided what to do. Aim for about five minutes. Your screen and voice are enough.

- Show how your suite works and walk through one check you ran. Explain what could happen to a reminder or an operator if that check were missing.
- Compare at least two credible rollout approaches. Explain what each buys you, what it costs, and where it can fail. Tell us why you chose one for this incident and what evidence would make you choose differently.
- Explain what your suite could still miss and what you would verify before an operator relies on it.

Reply in the same email thread with your suite, `RELEASE.md`, and a recording link we can open. You can use Loom, unlisted YouTube, Google Drive, or another viewable link. English or French is fine.

Use Node.js 24. `npm test` checks the harness shape. `npm run review` runs your suite against the example. The local exercise needs no install, credentials, network, or live messages. Aim for about 45 minutes total with your usual AI tools. All providers and data are fictional.
