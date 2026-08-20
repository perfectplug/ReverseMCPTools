import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(projectRoot, "dist", "index.js");

test("--version reports the package version rather than a hardcoded copy", async () => {
  const manifest = JSON.parse(
    await fsp.readFile(path.join(projectRoot, "package.json"), "utf8"),
  );
  const { stdout } = await run(process.execPath, [entry, "--version"]);
  assert.equal(stdout.trim(), manifest.version);
});

test("an unknown tool id exits non-zero and names the known ids", async () => {
  await assert.rejects(
    run(process.execPath, [entry, "install", "--tools", "not-a-tool", "--dry-run"]),
    (error) => {
      assert.equal(error.code, 2);
      assert.match(`${error.stdout}${error.stderr}`, /Unknown tool "not-a-tool"/);
      assert.match(`${error.stdout}${error.stderr}`, /ghidra/);
      return true;
    },
  );
});
