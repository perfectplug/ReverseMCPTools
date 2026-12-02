import path from "node:path";
import fsp from "node:fs/promises";
import type {
  InstallContext,
  Recipe,
  RecipeInstallResult,
} from "../core/types.js";
import { exists, ensureDir, copyFile, readText } from "../core/fs-utils.js";
import {
  downloadFile,
  extractArchive,
  githubReleaseAsset,
} from "../core/download.js";
import { managedEnv, managedLayout } from "../core/layout.js";
import {
  ensurePythonVenv,
  executableHome,
  requireDependencyPath,
  venvPythonPath,
  writeManagedLauncher,
} from "../core/managed-packages.js";

const PLUGIN_REPO = "LaurieWired/GhidraMCP";
const PLUGIN_TAG = "2.0";
const GHIDRA_REPO = "NationalSecurityAgency/ghidra";
const GHIDRA_VERSION = "12.1.4";
const GHIDRA_MINOR = "12.1";
const GHIDRA_TAG = "Ghidra_12.1.4_build";
const GHIDRA_ASSET_RE = /ghidra_12\.1\.4_PUBLIC_.*\.zip$/i;
const GHIDRA_SHA256 =
  "ddac49f903da9d5bac833e5cc79395098b9c33cfd3279be5f31bd00387d2d4db";
/** The folder the managed Ghidra extracts to, under `<tools>/ghidra/`.
 * Exported so other recipes (jshook) resolve the same install and cannot
 * drift to a stale version literal on the next Ghidra bump. */
export const GHIDRA_FOLDER = `ghidra_${GHIDRA_VERSION}_PUBLIC`;
const PORT = 8080;
const SERVER_URL = `http://127.0.0.1:${PORT}/`;

/**
 * GhidraMCP 2.0 ships a packaged `ghidra_mcp` Python server (a prebuilt wheel),
 * not a 1.x single-file bridge. These three files live inside the release zip:
 *   - `ghidra_<ghidra>_PUBLIC_<date>_GhidraMCP.zip` — the Ghidra GUI extension
 *   - `ghidra_mcp-<ver>-py3-none-any.whl`           — the MCP server wheel
 *   - `ghidra_mcp-<ver>.tar.gz`                     — the sdist (unused)
 * The extension and the wheel are version-locked to the Ghidra release above.
 */
const EXTENSION_ZIP_RE = /GhidraMCP\.zip$/i;
const SERVER_WHEEL_RE = /ghidra_mcp-.*-py3-none-any\.whl$/i;
/** Marks which GhidraMCP extension zips this recipe places into Ghidra. */
const PLACED_EXTENSION_RE = /GhidraMCP.*\.zip$/i;
/** Modules the `ghidra_mcp` server imports at startup; an environment that
 * cannot import them is rebuilt rather than trusted. */
const SERVER_IMPORTS = ["ghidra_mcp", "mcp.server.fastmcp", "requests"];
/** `python -m ghidra_mcp` in GUI mode, talking to the plugin on `SERVER_URL`.
 * The default MCP transport is stdio, which is what every client here spawns. */
const SERVER_ARGS = ["-m", "ghidra_mcp", "--ghidra-server", SERVER_URL];

async function ghidraVersionAt(root: string): Promise<string | undefined> {
  const propFile = path.join(root, "Ghidra", "application.properties");
  if (!(await exists(propFile))) return undefined;
  const match = (await readText(propFile)).match(
    /application\.version=([\d.]+)/,
  );
  return match?.[1];
}

async function findGhidraRootUnder(
  dir: string,
): Promise<string | undefined> {
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    const full = path.join(dir, name);
    const version = await ghidraVersionAt(full);
    if (version?.startsWith(`${GHIDRA_MINOR}.`)) return full;
  }
  return undefined;
}

/** Resolve only the copy owned by the shared managed root. */
async function resolveGhidraRoot(ctx: InstallContext): Promise<string> {
  const layout = managedLayout(ctx.toolsDir);
  const managedDir = path.join(layout.tools, "ghidra");
  const expected = path.join(managedDir, GHIDRA_FOLDER);
  const completionMarker = path.join(managedDir, ".remcp-complete");

  const expectedVersion = await ghidraVersionAt(expected);
  if (
    expectedVersion?.startsWith(`${GHIDRA_MINOR}.`) &&
    (await exists(completionMarker))
  ) {
    return expected;
  }
  if (await exists(completionMarker)) {
    const cached = await findGhidraRootUnder(managedDir);
    if (cached) return cached;
  }

  ctx.logger.detail(
    `Managed Ghidra ${GHIDRA_VERSION} is missing; downloading the pinned release.`,
  );
  const asset = await ctx.logger.task(`Resolve Ghidra ${GHIDRA_VERSION}`, () =>
    githubReleaseAsset(GHIDRA_REPO, GHIDRA_ASSET_RE, GHIDRA_TAG),
  );
  const archive = path.join(layout.downloads, "ghidra", asset.name);
  await ctx.logger.task(`Download Ghidra (${asset.tag})`, () =>
    downloadFile(asset.url, archive, {
      sha256: asset.sha256 ?? GHIDRA_SHA256,
    }),
  );
  await fsp.rm(completionMarker, { force: true });
  await ctx.logger.task("Extract Ghidra", () =>
    extractArchive(archive, managedDir),
  );
  if (await ghidraVersionAt(expected)) {
    await fsp.writeFile(completionMarker, `${GHIDRA_VERSION}\n`, "utf8");
    return expected;
  }
  const found = await findGhidraRootUnder(managedDir);
  if (found) {
    await fsp.writeFile(completionMarker, `${GHIDRA_VERSION}\n`, "utf8");
    return found;
  }
  throw new Error(
    `Extracted Ghidra but could not find an install root under ${managedDir}`,
  );
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fsp
    .readdir(dir, { withFileTypes: true })
    .catch(() => [] as import("node:fs").Dirent[]);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else out.push(full);
  }
  return out;
}

function launcherPath(ctx: InstallContext): string {
  const layout = managedLayout(ctx.toolsDir);
  return path.join(
    layout.tools,
    "ghidra",
    ctx.platform === "win32" ? "ghidra-managed.cmd" : "ghidra-managed",
  );
}

export const ghidraRecipe: Recipe = {
  id: "ghidra",
  name: "Ghidra MCP",
  description:
    "Managed Ghidra 12.1.4 + isolated GhidraMCP 2.0 Python server (LaurieWired/GhidraMCP).",
  hostApp: "Ghidra",
  platforms: ["win32", "darwin", "linux"],
  dependencies: ["jdk21", "uv", "python"],
  approxDownloadMb: 560,

  async install(ctx: InstallContext): Promise<RecipeInstallResult> {
    const layout = managedLayout(ctx.toolsDir);
    const serverDir = path.join(layout.servers, "ghidra-mcp");
    const venvDir = path.join(layout.envs, "ghidra-mcp");
    const managedPython = venvPythonPath(venvDir, ctx.platform);
    const plannedLauncher = launcherPath(ctx);
    const baseServerEnv: Record<string, string> = {
      ...managedEnv(ctx.toolsDir),
      PYTHONNOUSERSITE: "1",
      PYTHONUTF8: "1",
    };

    if (ctx.dryRun) {
      ctx.logger.detail(
        `(dry-run) would install Ghidra ${GHIDRA_VERSION} under ${path.join(layout.tools, "ghidra")}, place the GhidraMCP ${PLUGIN_TAG} extension, install the bundled ghidra_mcp wheel into ${venvDir}, and generate ${plannedLauncher}.`,
      );
      return {
        servers: {
          ghidra: {
            command: managedPython,
            args: SERVER_ARGS,
            env: baseServerEnv,
          },
        },
        placedFiles: [managedPython, plannedLauncher],
      };
    }

    const javaPath = requireDependencyPath(ctx, "jdk21");
    const pythonPath = requireDependencyPath(ctx, "python");
    const uvPath = requireDependencyPath(ctx, "uv");
    const javaHome = executableHome(javaPath);
    const ghidraRoot = await resolveGhidraRoot(ctx);
    const serverEnv: Record<string, string> = {
      ...baseServerEnv,
      JAVA_HOME: javaHome,
      GHIDRA_HOME: ghidraRoot,
      GHIDRA_INSTALL_DIR: ghidraRoot,
    };
    const launcherEnv: Record<string, string> = {
      ...serverEnv,
      PATH: [
        path.join(javaHome, "bin"),
        process.env.PATH ?? "",
      ]
        .filter(Boolean)
        .join(path.delimiter),
    };

    const extensionsDir = path.join(ghidraRoot, "Ghidra", "Extensions");
    await ensureDir(extensionsDir);
    await ensureDir(serverDir);
    const serverCompletion = path.join(serverDir, ".remcp-complete");
    const wheelMarker = path.join(serverDir, ".remcp-wheel");

    const existingExtension = (await fsp.readdir(extensionsDir).catch(() => []))
      .find((name) => PLACED_EXTENSION_RE.test(name));
    let extensionDest = existingExtension
      ? path.join(extensionsDir, existingExtension)
      : "";
    let wheelPath = await readText(wheelMarker)
      .then((value) => value.trim())
      .catch(() => "");

    if (
      !extensionDest ||
      !wheelPath ||
      !(await exists(wheelPath)) ||
      !(await exists(serverCompletion))
    ) {
      const asset = await ctx.logger.task("Resolve GhidraMCP release", () =>
        githubReleaseAsset(PLUGIN_REPO, PLACED_EXTENSION_RE, PLUGIN_TAG),
      );
      const download = path.join(
        layout.downloads,
        "ghidra-mcp",
        asset.name,
      );
      await ctx.logger.task(`Download GhidraMCP (${asset.tag})`, () =>
        downloadFile(asset.url, download, { sha256: asset.sha256 }),
      );
      const extractDir = path.join(serverDir, `source-${asset.tag}`);
      await fsp.rm(extractDir, { recursive: true, force: true });
      await ctx.logger.task("Extract GhidraMCP release", () =>
        extractArchive(download, extractDir),
      );

      const files = await walkFiles(extractDir);
      const extensionZip = files.find((file) =>
        EXTENSION_ZIP_RE.test(path.basename(file)),
      );
      if (!extensionZip) {
        throw new Error(
          `GhidraMCP ${asset.tag} contained no Ghidra extension zip (…GhidraMCP.zip).`,
        );
      }
      const wheel = files.find((file) =>
        SERVER_WHEEL_RE.test(path.basename(file)),
      );
      if (!wheel) {
        throw new Error(
          `GhidraMCP ${asset.tag} contained no ghidra_mcp …-py3-none-any.whl server wheel.`,
        );
      }

      extensionDest = path.join(
        extensionsDir,
        path.basename(extensionZip),
      );
      await copyFile(extensionZip, extensionDest);
      wheelPath = wheel;
      await fsp.writeFile(wheelMarker, `${wheel}\n`, "utf8");
      await fsp.writeFile(
        serverCompletion,
        `${PLUGIN_REPO}@${asset.tag}\n`,
        "utf8",
      );
    }

    const venvPython = await ctx.logger.task(
      "Prepare isolated GhidraMCP 2.0 environment",
      () =>
        ensurePythonVenv(ctx, {
          uvPath,
          pythonPath,
          venvDir,
          packages: [wheelPath],
          imports: SERVER_IMPORTS,
          env: serverEnv,
        }),
    );

    const ghidraExecutable = path.join(
      ghidraRoot,
      ctx.platform === "win32" ? "ghidraRun.bat" : "ghidraRun",
    );
    if (!(await exists(ghidraExecutable))) {
      throw new Error(`Managed Ghidra launcher is missing: ${ghidraExecutable}`);
    }
    const generatedLauncher = await writeManagedLauncher(ctx, {
      launcherPath: plannedLauncher,
      executable: ghidraExecutable,
      env: launcherEnv,
    });

    return {
      servers: {
        ghidra: {
          command: venvPython,
          args: SERVER_ARGS,
          env: serverEnv,
        },
      },
      placedFiles: [
        extensionDest,
        venvPython,
        generatedLauncher,
      ],
      notes: [
        `Managed Ghidra ${await ghidraVersionAt(ghidraRoot)}: ${ghidraRoot}`,
        `Launch Ghidra through ${generatedLauncher} so it always uses the managed JDK.`,
      ],
    };
  },

  postInstallNotes: [
    "Launch Ghidra with the generated ghidra-managed launcher.",
    "Install the GhidraMCP extension in File -> Install Extensions, restart Ghidra, then enable the GhidraMCP plugin (Ghidra will prompt after restart).",
    "Ghidra must stay open with a program loaded. The plugin listens on http://127.0.0.1:8080/.",
    "Ghidra and GhidraMCP are version-locked to the managed 12.1.4-compatible release.",
  ],

  async verify(ctx: InstallContext): Promise<boolean> {
    const layout = managedLayout(ctx.toolsDir);
    const ghidraRoot = await findGhidraRootUnder(
      path.join(layout.tools, "ghidra"),
    );
    if (!ghidraRoot) return false;
    const extensions = await fsp
      .readdir(path.join(ghidraRoot, "Ghidra", "Extensions"))
      .catch(() => [] as string[]);
    return (
      extensions.some((name) => PLACED_EXTENSION_RE.test(name)) &&
      (await exists(
        path.join(layout.tools, "ghidra", ".remcp-complete"),
      )) &&
      (await exists(
        path.join(layout.servers, "ghidra-mcp", ".remcp-complete"),
      )) &&
      (await exists(
        venvPythonPath(
          path.join(layout.envs, "ghidra-mcp"),
          ctx.platform,
        ),
      )) &&
      (await exists(
        path.join(layout.envs, "ghidra-mcp", ".remcp-complete"),
      )) &&
      (await exists(launcherPath(ctx)))
    );
  },
};
