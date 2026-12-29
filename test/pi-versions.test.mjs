import assert from "node:assert/strict";
import { test } from "node:test";
import { piVersions } from "../scripts/verify-pi.mjs";

const baseline = ["1.10.0", "1.11.0", "1.12.0"];

test("Pi checks include new patches and majors, but not old releases or prereleases", () => {
  const versions = piVersions(["1.6.0", "1.9.12", ...baseline, "1.10.1", "1.13.0-rc.1", "1.13.0", "2.0.0"]);
  assert.deepEqual(versions, ["1.10.0", "1.11.0", "1.10.1", "1.13.0", "2.0.0", "1.12.0"]);
});

test("empty or incomplete npm results cannot pass the Pi check", () => {
  assert.throws(() => piVersions([]), /Missing Pi/);
  for (const missing of baseline) {
    assert.throws(() => piVersions(baseline.filter((version) => version !== missing)), /Missing Pi/);
  }
});
