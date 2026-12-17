import test from "node:test";
import assert from "node:assert/strict";
import { projectBackup, readBackup, withPath } from "./project-file.js";

const f = withPath(
  new File(["1234"], "A.png", { type: "image/png" }),
  "ABC/A.png",
);
const data = { SKU: "ABC", 商品名称: "测试" };
const example = { products: [{ data, files: [f] }], state: { title: "{SKU}" } };
test("backup preserves state, fields, files and relative paths", async () => {
  const { snapshot, name } = await readBackup(projectBackup("项目", example));
  assert.equal(name, "项目");
  assert.deepEqual(snapshot.state, example.state);
  assert.deepEqual(snapshot.products[0].data, data);
  const [file] = snapshot.products[0].files;
  assert.equal(file.webkitRelativePath, "ABC/A.png");
  assert.equal(await file.text(), "1234");
});
test("invalid manifests, truncation, unsafe field names and external SVG rejected", async () => {
  const blob = projectBackup("项目", example);
  await assert.rejects(readBackup(blob.slice(0, -1)));
  await assert.rejects(readBackup(new Blob([blob, "trailing"])));
  await assert.rejects(
    readBackup(
      projectBackup("项目", { ...example, state: { constructor: "x" } }),
    ),
  );
  await assert.rejects(
    readBackup(
      projectBackup("项目", {
        ...example,
        products: [{ data, files: [new File(["<svg/>"], "A.svg")] }],
      }),
    ),
  );
});
