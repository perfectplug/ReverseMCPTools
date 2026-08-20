// Spawns the exact commands the installer wrote into the client configs and
// performs a real MCP initialize + tools/list handshake over stdio, proving the
// emitted configuration yields working MCP servers.
//
//   node scripts/verify-mcp-handshake.mjs [--config <path>] [--server <name>]
//
// Without --config every detected client config is probed. Remote entries are
// reported as SKIP: they need their host application (Ghidra, jadx-gui, x64dbg)
// to be running, which this script deliberately does not launch.
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";

import { CLIENTS } from "../dist/clients/registry.js";
import { toolsDir } from "../dist/core/platform.js";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const only = flag("--server");
const timeoutMs = Number(flag("--timeout") ?? 60_000);

async function readServers(configPath) {
  const raw = await fsp.readFile(configPath, "utf8").catch(() => undefined);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw).mcpServers ?? {};
  } catch {
    return undefined;
  }
}

async function configPaths() {
  const explicit = flag("--config");
  if (explicit) return [explicit];
  const ctx = {
    platform: process.platform,
    arch: process.arch,
    home: os.homedir(),
    toolsDir: toolsDir(),
  };
  const found = [];
  for (const client of CLIENTS) {
    const { configPath } = await client.detect(ctx);
    if ((await readServers(configPath)) !== undefined) found.push(configPath);
  }
  return found;
}

/** One initialize + tools/list round trip against a spawned stdio server. */
function handshake(spec) {
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args ?? [], {
      env: { ...process.env, ...(spec.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let err = "";
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, why: `no initialize response in ${timeoutMs}ms`, err }),
      timeoutMs,
    );
    const send = (message) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {}
    };

    // A server that dies on spawn closes stdin under us; report the exit
    // instead of crashing the probe on EPIPE.
    child.stdin.on("error", () => {});
    child.on("error", (e) => finish({ ok: false, why: `spawn error: ${e.message}` }));
    child.on("exit", (code) => finish({ ok: false, why: `exited early (code ${code})`, err }));
    child.stderr.on("data", (d) => (err += d.toString()));

    const messages = () =>
      out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("{"))
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });

    child.stdout.on("data", (d) => {
      out += d.toString();
      for (const message of messages()) {
        if (message.id === 1 && message.error) {
          finish({ ok: false, why: `initialize failed: ${JSON.stringify(message.error)}` });
        }
        if (message.id === 1 && message.result && !child.listed) {
          child.listed = true;
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
          // Tool lists can arrive well after initialize; give the server a
          // window, then report whatever it managed to advertise.
          setTimeout(() => {
            const tools = messages().find((m) => m.id === 2)?.result?.tools;
            finish({
              ok: true,
              info: message.result.serverInfo ?? {},
              tools: tools?.length,
            });
          }, 8_000);
        }
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "remcp-verify", version: "0.1.0" },
      },
    });
  });
}

const targets = await configPaths();
if (!targets.length) {
  console.log("No MCP client config found. Run an install first.");
  process.exit(2);
}

let failures = 0;
let probed = 0;
for (const configPath of targets) {
  const servers = await readServers(configPath);
  if (!servers) {
    console.log(`SKIP  ${configPath} (unreadable or not JSON)`);
    continue;
  }
  console.log(`\n${configPath}`);
  for (const [name, spec] of Object.entries(servers)) {
    if (only && name !== only) continue;
    if (!spec?.command) {
      console.log(`  SKIP  ${name.padEnd(10)} ${spec?.type ?? "remote"} ${spec?.url ?? spec?.serverUrl ?? ""} — needs its host app running`);
      continue;
    }
    const result = await handshake(spec);
    // A stdio entry whose args carry a URL is the mcp-remote bridge a stdio-only
    // client gets. Refused there means the host app is down, not a bad install.
    const bridged = (spec.args ?? []).find((arg) => /^https?:\/\//.test(String(arg)));
    if (!result.ok && bridged && /ECONNREFUSED|ECONNRESET|fetch failed/i.test(result.err ?? "")) {
      console.log(`  SKIP  ${name.padEnd(10)} bridged ${bridged} — needs its host app running`);
      continue;
    }
    probed += 1;
    if (result.ok) {
      const tools = result.tools === undefined ? "" : ` tools=${result.tools}`;
      console.log(`  PASS  ${name.padEnd(10)} ${JSON.stringify(result.info)}${tools}`);
    } else {
      failures += 1;
      console.log(`  FAIL  ${name.padEnd(10)} ${result.why}`);
      const tail = (result.err ?? "").replace(/\s+/g, " ").trim().slice(-400);
      if (tail) console.log(`        stderr: ${tail}`);
    }
  }
}

console.log(`\n${probed - failures}/${probed} stdio server(s) completed an MCP handshake.`);
process.exit(failures ? 1 : 0);
