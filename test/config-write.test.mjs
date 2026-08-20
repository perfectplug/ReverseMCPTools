import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readJsonSafe, writeJsonWithBackup } from "../dist/core/fs-utils.js";
import { installHadFailures } from "../dist/engine.js";

test("the backup keeps the config as it was before the first write", async () => {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "remcp-backup-"));
  try {
    const config = path.join(scratch, "claude_desktop_config.json");
    const backup = `${config}.remcp.bak`;
    const original = { mcpServers: { mine: { command: "keep-me" } } };
    await fsp.writeFile(config, JSON.stringify(original));

    const first = await writeJsonWithBackup(
      config,
      { mcpServers: { ghidra: { command: "a" } } },
      { backupStamp: "remcp" },
    );
    assert.equal(first.backupPath, backup);
    assert.equal(first.backupCreated, true);

    // A second install must not replace the user's original with our own
    // previous output — that would leave nothing to restore.
    const second = await writeJsonWithBackup(
      config,
      { mcpServers: { ghidra: { command: "b" } } },
      { backupStamp: "remcp" },
    );
    assert.equal(second.backupPath, backup);
    assert.equal(second.backupCreated, false);

    assert.deepEqual(await readJsonSafe(backup), original);
    assert.deepEqual(await readJsonSafe(config), {
      mcpServers: { ghidra: { command: "b" } },
    });
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
});

test("writeJsonWithBackup makes no backup when there is no prior config", async () => {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "remcp-nobackup-"));
  try {
    const config = path.join(scratch, "nested", "mcp.json");
    const result = await writeJsonWithBackup(config, { mcpServers: {} });
    assert.equal(result.backupPath, undefined);
    assert.equal(result.backupCreated, false);
    assert.deepEqual(await readJsonSafe(config), { mcpServers: {} });
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
});

test("readJsonSafe names the file it could not parse instead of dropping entries", async () => {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "remcp-badjson-"));
  try {
    const broken = path.join(scratch, "mcp.json");
    await fsp.writeFile(broken, '{"mcpServers": {"a": }');
    await assert.rejects(readJsonSafe(broken), /mcp\.json is not valid JSON/);

    // A trailing comma is a hand-edit artifact, not a corrupt file.
    const lenient = path.join(scratch, "trailing.json");
    await fsp.writeFile(lenient, '{"mcpServers": {"a": 1},}');
    assert.deepEqual(await readJsonSafe(lenient), { mcpServers: { a: 1 } });

    assert.equal(await readJsonSafe(path.join(scratch, "absent.json")), undefined);
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
});

test("installHadFailures reports a partial install", () => {
  const recipe = { id: "x", name: "X" };
  const client = { id: "c", name: "C" };
  assert.equal(
    installHadFailures({
      recipes: [{ recipe, ok: true, servers: {}, placedFiles: [], unmetDeps: [] }],
      clients: [{ client, ok: true, written: [] }],
    }),
    false,
  );
  assert.equal(
    installHadFailures({
      recipes: [{ recipe, ok: false, servers: {}, placedFiles: [], unmetDeps: [], error: "boom" }],
      clients: [{ client, ok: true, written: [] }],
    }),
    true,
  );
  assert.equal(
    installHadFailures({
      recipes: [{ recipe, ok: true, servers: {}, placedFiles: [], unmetDeps: [] }],
      clients: [{ client, ok: false, written: [], error: "unwritable" }],
    }),
    true,
  );
});
