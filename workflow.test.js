import test from "node:test";
import assert from "node:assert/strict";
import { normalizeWorkflow } from "./workflow.js";

test("旧预设与无效配置恢复默认步骤", () => {
  const defaults = ["subject", "ocr", "text", "logo", "layers"];
  for (const input of [undefined, null, {}, ["invalid"], ""])
    assert.deepEqual(normalizeWorkflow(input), defaults);
});
test("工作流保留顺序，排除无效或重复步骤，支持只导出背景", () => {
  const steps = ["logo", "subject", "invalid", "logo", {}, "layers"];
  assert.deepEqual(normalizeWorkflow(steps), ["logo", "subject", "layers"]);
  assert.deepEqual(normalizeWorkflow([]), []);
});
