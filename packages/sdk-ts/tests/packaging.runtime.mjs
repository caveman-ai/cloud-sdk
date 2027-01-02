import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const packageJSON = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

test("package declares zero runtime dependencies and every exported subpath loads via both CJS require() and ESM import()", async () => {
  assert.equal(packageJSON.dependencies, undefined, "SDK must remain zero-dependency at runtime");
  assert.equal(packageJSON.sideEffects, false);
  assert.equal(packageJSON.publishConfig?.access, "public");

  const require = createRequire(import.meta.url);
  const subpaths = Object.keys(packageJSON.exports ?? {});
  assert.ok(subpaths.length > 0, "package must declare exports");

  for (const subpath of subpaths) {
    const spec = subpath === "." ? packageJSON.name : `${packageJSON.name}${subpath.slice(1)}`;
    const cjsMod = require(spec);
    const esmMod = await import(spec);
    assert.ok(cjsMod && typeof cjsMod === "object" && Object.keys(cjsMod).length > 0, `CJS require(${spec}) returned empty module`);
    assert.ok(esmMod && typeof esmMod === "object" && Object.keys(esmMod).length > 0, `ESM import(${spec}) returned empty module`);
  }

  assert.equal(typeof require("@caveman-ai/sdk").Cave, "function");
  assert.equal(typeof (await import("@caveman-ai/sdk")).Cave, "function");
});
