import assert from "node:assert/strict";
import {test} from "node:test";
import {verify} from "./suite.mjs";

test("release suite returns documented check results", async () => {
  const results = await verify(async () => []);
  assert.ok(Array.isArray(results));
  assert.equal(new Set(results.map(result => result.id)).size, results.length);
  for (const result of results) {
    assert.equal(typeof result.id, "string");
    assert.equal(typeof result.pass, "boolean");
    assert.equal(typeof result.detail, "string");
  }
});
