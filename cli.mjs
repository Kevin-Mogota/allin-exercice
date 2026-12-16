import {verify} from "./suite.mjs";
import {plan} from "./example-planner.mjs";

const results = await verify(plan);
console.log(JSON.stringify(results, null, 2));
if (results.some(result => !result.pass)) process.exitCode = 1;
