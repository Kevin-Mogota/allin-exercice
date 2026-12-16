// Second, independent conforming planners (brute-force enumeration over the checker, different tie-breaks).
import { verify } from "../suite.mjs";
import { oraclePlanner } from "./oracle.mjs";
for (const [name, pick, seed] of [["oracle-first", "first", 1], ["oracle-last", "last", 1], ["oracle-random-7", "random", 7], ["oracle-random-99", "random", 99]]) {
  const r = await verify(oraclePlanner(pick, seed));
  console.log(name.padEnd(18), `${r.filter(x => x.pass).length}/${r.length} pass`, r.filter(x => !x.pass).map(x => x.id).join(", "));
}