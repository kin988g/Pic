import test from "node:test";
import assert from "node:assert/strict";
import { normalizeShadow, drawShadow } from "./shadow.js";

test("shadow defaults preserve older projects and skip all drawing", () => {
  assert.deepEqual(normalizeShadow(), {
    enabled: false,
    opacity: 30,
    softness: 50,
    offset: 12,
  });
  assert.equal(drawShadow(null, null, null, null), undefined);
  assert.equal(
    drawShadow(null, null, null, null, { enabled: true, opacity: 0 }),
    undefined,
  );
});
test("shadow settings reject nonnumeric values and limit strength and offset", () => {
  assert.deepEqual(
    normalizeShadow({
      enabled: "false",
      opacity: 999,
      softness: NaN,
      offset: -900,
    }),
    { enabled: false, opacity: 80, softness: 50, offset: -100 },
  );
});
