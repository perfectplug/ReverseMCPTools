import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensurePythonVenv } from "../dist/core/managed-packages.js";
import { bridgeDependencies } from "../dist/recipes/ghidra.js";

const PEP723_BRIDGE = `# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "requests>=2,<3",
#     "mcp>=1.2.0,<2",
# ]
# ///

from mcp.server.fastmcp import FastMCP
`;

/**
 * Build a scratch root plus a context whose \`run\` fakes uv and the managed
 * interpreter. \`importable\` decides whether the environment can import the
 * modules the emitted server needs.
 */
async function harness(options = {}) {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "remcp-venv-"));
  const venvDir = path.join(scratch, "envs", "ghidra-mcp");
  const python = path.join(venvDir, "Scripts", "python.exe");
  const calls = [];
  let importable = options.importableAfterInstall ?? true;

  const ctx = {
    platform: "win32",
    arch: "x64",
    toolsDir: path.join(scratch, "root"),
    home: scratch,
    dryRun: false,
    autoInstallDeps: true,
    depStatus: new Map(),
    logger: { info() {}, success() {}, warn() {}, error() {}, step() {}, detail() {}, async task(_l, fn) { return fn(); } },
    async run(command, args) {
      calls.push([path.basename(command), ...args.slice(0, 2)].join(" "));
      if (path.basename(command) === "python.exe") {
        return { code: importable ? 0 : 1, ok: importable, stdout: "", stderr: importable ? "" : "ModuleNotFoundError" };
      }
      if (args[0] === "venv") {
        await fsp.mkdir(path.dirname(python), { recursive: true });
        await fsp.writeFile(python, "");
      }
      if (args[0] === "pip") importable = options.importableAfterInstall ?? true;
      return { code: 0, ok: true, stdout: "", stderr: "" };
    },
  };

  return {
    scratch,
    venvDir,
    python,
    calls,
    ctx,
    marker: path.join(venvDir, ".remcp-complete"),
    setImportable(value) {
      importable = value;
    },
    args: { uvPath: path.join(scratch, "uv.exe"), pythonPath: path.join(scratch, "python.exe"), venvDir },
  };
}

test("bridgeDependencies honours the PEP 723 constraints the bridge ships", async () => {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "remcp-bridge-"));
  try {
    const bridge = path.join(scratch, "bridge_mcp_ghidra.py");
    await fsp.writeFile(bridge, PEP723_BRIDGE);
    // The upstream header caps mcp below the major that moved mcp.server.fastmcp.
    assert.deepEqual(await bridgeDependencies(bridge), [
      "requests>=2,<3",
      "mcp>=1.2.0,<2",
    ]);

    const noHeader = path.join(scratch, "plain.py");
    await fsp.writeFile(noHeader, "import requests\n");
    assert.deepEqual(await bridgeDependencies(noHeader), [
      "mcp>=1.2.0,<2",
      "requests>=2,<3",
    ]);

    // A missing file must still yield constrained requirements, never a bare
    // unpinned "mcp".
    const missing = await bridgeDependencies(path.join(scratch, "nope.py"));
    assert.ok(missing.every((dep) => /[<>=]/.test(dep)));
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
});

test("bridgeDependencies refuses requirements that are not plain PEP 508 specs", async () => {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "remcp-bridge-unsafe-"));
  try {
    const bridge = path.join(scratch, "bridge_mcp_ghidra.py");
    await fsp.writeFile(
      bridge,
      '# /// script\n# dependencies = [\n#     "--index-url=http://example.invalid/simple",\n#     "mcp",\n# ]\n# ///\n',
    );
    // Anything that could reach uv as a flag or URL falls back to the pins.
    assert.deepEqual(await bridgeDependencies(bridge), [
      "mcp>=1.2.0,<2",
      "requests>=2,<3",
    ]);
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
});

test("a completed environment that cannot import its modules is rebuilt", async () => {
  const h = await harness();
  try {
    await fsp.mkdir(path.dirname(h.python), { recursive: true });
    await fsp.writeFile(h.python, "");
    await fsp.writeFile(h.marker, "mcp>=1.2.0,<2\nrequests>=2,<3\n");
    // Marker matches, but the environment holds an unusable resolution.
    h.setImportable(false);

    const python = await ensurePythonVenv(h.ctx, {
      ...h.args,
      packages: ["mcp>=1.2.0,<2", "requests>=2,<3"],
      imports: ["mcp.server.fastmcp", "requests"],
    });

    assert.equal(python, h.python);
    assert.ok(h.calls.some((call) => call.startsWith("uv.exe pip install")));
    assert.equal(
      await fsp.readFile(h.marker, "utf8"),
      "mcp>=1.2.0,<2\nrequests>=2,<3\n",
    );
  } finally {
    await fsp.rm(h.scratch, { recursive: true, force: true });
  }
});

test("a healthy environment is reused without touching uv", async () => {
  const h = await harness();
  try {
    await fsp.mkdir(path.dirname(h.python), { recursive: true });
    await fsp.writeFile(h.python, "");
    await fsp.writeFile(h.marker, "mcp>=1.2.0,<2\n");

    await ensurePythonVenv(h.ctx, {
      ...h.args,
      packages: ["mcp>=1.2.0,<2"],
      imports: ["mcp.server.fastmcp"],
    });

    assert.ok(!h.calls.some((call) => call.startsWith("uv.exe")));
  } finally {
    await fsp.rm(h.scratch, { recursive: true, force: true });
  }
});

test("an install that still cannot import fails and leaves no completion marker", async () => {
  const h = await harness({ importableAfterInstall: false });
  try {
    await assert.rejects(
      ensurePythonVenv(h.ctx, {
        ...h.args,
        packages: ["mcp"],
        imports: ["mcp.server.fastmcp"],
      }),
      /could not import mcp\.server\.fastmcp/,
    );
    assert.equal(await fsp.readFile(h.marker, "utf8").catch(() => undefined), undefined);
  } finally {
    await fsp.rm(h.scratch, { recursive: true, force: true });
  }
});
