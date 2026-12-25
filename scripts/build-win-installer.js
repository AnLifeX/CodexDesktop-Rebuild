#!/usr/bin/env node
/**
 * Build the Windows Squirrel installer with a short temp path.
 *
 * electron-winstaller stages files under os.tmpdir(). The upstream Codex
 * resources include long native-module paths, so the default user temp
 * directory can exceed Windows' legacy 260-character limit while packing the
 * NuGet package. Use a short root-level temp directory for this make step.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  assertWindowsMsixVersion,
  findCachedWindowsMsix,
  getPreparedWindowsMsixVersion,
  resolvePrimaryExecutableNameFromManifest,
} = require("./windows-app-entry");
const { normalizeEscapedResourcePaths } = require("./windows-resource-paths");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const INITIAL_TMPDIR = os.tmpdir();
const SKY_JS_DEPENDENCY_CACHE = path.join(
  "cua_node",
  "bin",
  "node_modules",
  "@oai",
  "sky",
  "dist",
  "js-dependency-cache",
);
const SKY_COMPACT_DEPENDENCY_DIRECTORY = "compact";
const SKY_CACHE_IMPORT = /(["'])([^"']*js-dependency-cache[/\\][^"']+)\1/g;
const SKY_RELATIVE_SPECIFIER = /(["'])(\.\.?[/\\][^"']+)\1/g;

function run(command, args, options = {}) {
  execFileSync(command, args, {
    cwd: PROJECT_ROOT,
    stdio: "inherit",
    ...options,
  });
}

function copyRecursive(src, dest, options = {}) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (options.skipNames?.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyRecursive(srcPath, destPath, options);
    else if (!entry.isSymbolicLink()) fs.copyFileSync(srcPath, destPath);
  }
}

function clearDirectoryContents(dir) {
  for (const entry of fs.readdirSync(dir)) {
    const entryPath = path.join(dir, entry);
    const stat = fs.lstatSync(entryPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(entryPath);
    } else {
      fs.rmSync(entryPath, { recursive: true, force: true });
    }
  }
}

function listJavaScriptFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listJavaScriptFiles(entryPath));
    else if ([".cjs", ".js", ".mjs"].includes(path.extname(entry.name))) files.push(entryPath);
  }
  return files;
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function toImportPath(fromFile, toFile) {
  const relative = path.relative(path.dirname(fromFile), toFile).split(path.sep).join("/");
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function compactSkyJsDependencyCache(resourcesDir) {
  const dependencyCache = path.join(resourcesDir, SKY_JS_DEPENDENCY_CACHE);
  const skyDist = path.dirname(dependencyCache);
  if (!fs.existsSync(skyDist)) return { status: "absent", imports: 0, dependencies: 0 };

  const imports = [];
  for (const file of listJavaScriptFiles(skyDist)) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(SKY_CACHE_IMPORT)) {
      const specifier = match[2];
      const target = path.resolve(path.dirname(file), specifier);
      imports.push({ file, source, specifier, target });
    }
  }
  if (imports.length === 0) {
    if (!fs.existsSync(dependencyCache)) return { status: "absent", imports: 0, dependencies: 0 };
    fs.rmSync(dependencyCache, { recursive: true, force: true });
    return { status: "unused", imports: 0, dependencies: 0 };
  }
  if (!fs.existsSync(dependencyCache)) {
    throw new Error("@oai/sky imports its missing js-dependency-cache");
  }

  const compactDirectory = path.join(dependencyCache, SKY_COMPACT_DEPENDENCY_DIRECTORY);
  if (imports.every(({ target }) => isInside(compactDirectory, target))) {
    if (imports.some(({ target }) => !fs.existsSync(target))) {
      throw new Error("@oai/sky compact js-dependency-cache is incomplete");
    }
    return { status: "already", imports: imports.length, dependencies: new Set(imports.map(({ target }) => target)).size };
  }
  if (imports.some(({ target }) => isInside(compactDirectory, target))) {
    throw new Error("@oai/sky mixes compact and upstream js-dependency-cache imports");
  }

  const targets = [...new Set(imports.map(({ target }) => target))].sort();
  for (const target of targets) {
    if (!isInside(dependencyCache, target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`@oai/sky cache import is invalid: ${target}`);
    }
    const source = fs.readFileSync(target, "utf8");
    const nestedTarget = [...source.matchAll(SKY_RELATIVE_SPECIFIER)]
      .map((match) => path.resolve(path.dirname(target), match[2]))
      .find((candidate) => isInside(dependencyCache, candidate));
    SKY_RELATIVE_SPECIFIER.lastIndex = 0;
    if (nestedTarget) {
      throw new Error(`@oai/sky cached dependency needs recursive compaction: ${target}`);
    }
  }

  const compactFiles = new Map(
    targets.map((target, index) => [
      target,
      path.join(compactDirectory, `d${index}${path.extname(target) || ".js"}`),
    ]),
  );
  const rewritten = new Map();
  for (const { file, source } of imports) {
    if (rewritten.has(file)) continue;
    rewritten.set(
      file,
      source.replace(SKY_CACHE_IMPORT, (match, quote, specifier) => {
        const target = path.resolve(path.dirname(file), specifier);
        const compactFile = compactFiles.get(target);
        if (!compactFile) throw new Error(`@oai/sky cache import changed while compacting: ${specifier}`);
        return `${quote}${toImportPath(file, compactFile)}${quote}`;
      }),
    );
  }

  const contents = new Map(targets.map((target) => [target, fs.readFileSync(target)]));
  fs.rmSync(dependencyCache, { recursive: true, force: true });
  fs.mkdirSync(compactDirectory, { recursive: true });
  for (const [target, compactFile] of compactFiles) fs.writeFileSync(compactFile, contents.get(target));
  for (const [file, source] of rewritten) fs.writeFileSync(file, source, "utf8");
  return { status: "compacted", imports: imports.length, dependencies: targets.length };
}

function resetShortWorkspace(root) {
  const shortWorkspace = process.env.CODEX_REBUILD_SHORT_WORKSPACE || path.join(root, "w");
  const marker = path.join(shortWorkspace, ".codex-rebuild-short-workspace");
  if (fs.existsSync(shortWorkspace)) {
    if (!fs.existsSync(marker)) {
      throw new Error(
        `${shortWorkspace} already exists and was not created by this script. ` +
          "Set CODEX_REBUILD_SHORT_WORKSPACE to a different short path.",
      );
    }
    clearDirectoryContents(shortWorkspace);
  }

  fs.mkdirSync(shortWorkspace, { recursive: true });
  fs.writeFileSync(marker, "CodexDesktop-Rebuild Windows installer staging\n", "utf-8");
  return shortWorkspace;
}

function resetMarkedDirectory(dir, markerName) {
  const marker = path.join(dir, markerName);
  if (fs.existsSync(dir)) {
    if (!fs.existsSync(marker)) {
      throw new Error(`${dir} already exists and was not created by this script.`);
    }
    clearDirectoryContents(dir);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(marker, "CodexDesktop-Rebuild Windows installer output\n", "utf-8");
}

function computeAsarHeaderHash(asarPath) {
  const crypto = require("crypto");
  const buf = fs.readFileSync(asarPath);
  const headerSize = buf.readUInt32LE(12);
  const header = buf.slice(16, 16 + headerSize);
  return crypto.createHash("sha256").update(header).digest("hex");
}

function patchExeHash(exePath, oldHash, newHash) {
  const buf = fs.readFileSync(exePath);
  const oldBuf = Buffer.from(oldHash, "ascii");
  const idx = buf.indexOf(oldBuf);
  if (idx < 0) {
    console.log(`   [!] old ASAR integrity hash not found in ${path.basename(exePath)}`);
    return false;
  }

  Buffer.from(newHash, "ascii").copy(buf, idx);
  fs.writeFileSync(exePath, buf);
  console.log(`   [integrity] ${path.basename(exePath)} hash patched at offset ${idx}`);
  return true;
}

// 26.1201+ loads the renderer from a sibling webview.asar (root: webview/) in
// preference to app.asar/webview. Replace the upstream copy with the patched
// renderer, otherwise every webview patch is silently shadowed.
function applyPatchedWebviewAsar(resourcesDir, exePath, sourceWinDir) {
  const destWebviewAsar = path.join(resourcesDir, "webview.asar");
  const splitMarker = fs.existsSync(path.join(sourceWinDir, ".webview-asar-split"));
  if (!fs.existsSync(destWebviewAsar)) {
    if (splitMarker) throw new Error("src/win expects a split webview.asar but the upstream app has none");
    return false;
  }
  const sourceWebview = path.join(sourceWinDir, "_asar", "webview");
  if (!fs.existsSync(sourceWebview)) {
    throw new Error("Upstream ships webview.asar but the patched _asar/webview is missing; re-run sync-upstream");
  }

  const oldHash = computeAsarHeaderHash(destWebviewAsar);
  const stage = path.join(sourceWinDir, ".webview-asar-stage");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage);
  fs.renameSync(sourceWebview, path.join(stage, "webview"));
  try {
    const asarCli = path.join(PROJECT_ROOT, "node_modules", "@electron", "asar", "bin", "asar.mjs");
    run(process.execPath, [asarCli, "pack", stage, destWebviewAsar]);
  } finally {
    fs.renameSync(path.join(stage, "webview"), sourceWebview);
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const newHash = computeAsarHeaderHash(destWebviewAsar);
  if (oldHash !== newHash && !patchExeHash(exePath, oldHash, newHash)) {
    throw new Error(`webview.asar integrity hash not found in ${path.basename(exePath)}`);
  }
  console.log("   [ok] patched upstream webview.asar");
  return true;
}

function stageUpstreamApp(shortWorkspace) {
  const cacheDirs = [INITIAL_TMPDIR, os.tmpdir()].map((dir) => path.join(dir, "codex-sync"));
  const expectedVersion = getPreparedWindowsMsixVersion(cacheDirs);
  const msixPath = process.env.CODEX_REBUILD_WIN_MSIX
    ? assertWindowsMsixVersion(process.env.CODEX_REBUILD_WIN_MSIX, expectedVersion)
    : findCachedWindowsMsix(cacheDirs, expectedVersion);
  if (!fs.existsSync(msixPath)) {
    throw new Error(
      "Windows MSIX cache not found. Run `node scripts/sync-upstream.js --force --skip-mac` first.",
    );
  }

  const extractDir = path.join(shortWorkspace, "msix");
  fs.mkdirSync(extractDir, { recursive: true });
  console.log(`-- extracting upstream MSIX: ${path.basename(msixPath)}`);
  run("tar", ["-xf", msixPath, "-C", extractDir]);

  const manifestPath = path.join(extractDir, "AppxManifest.xml");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`AppxManifest.xml was not found in extracted MSIX: ${extractDir}`);
  }
  const primaryExe = resolvePrimaryExecutableNameFromManifest(fs.readFileSync(manifestPath, "utf-8"));
  const appDirectory = path.join(extractDir, "app");
  const exePath = path.join(appDirectory, primaryExe);
  const chromeDll = path.join(appDirectory, "chrome.dll");
  const resourcesDir = path.join(appDirectory, "resources");
  if (!fs.existsSync(exePath) || !fs.existsSync(chromeDll) || !fs.existsSync(resourcesDir)) {
    throw new Error(`Incomplete Windows app extracted from MSIX: ${appDirectory}`);
  }
  const licensePath = path.join(appDirectory, "LICENSE");
  if (!fs.existsSync(licensePath)) {
    fs.writeFileSync(
      licensePath,
      "Codex Desktop App installer package.\nSee upstream OpenAI Codex and bundled dependency licenses.\n",
      "utf-8",
    );
  }

  console.log(`   [entry] Appx primary executable: ${primaryExe}`);
  return { appDirectory, primaryExe };
}

function applyPatchedResources(appDirectory, primaryExe) {
  const resourcesDir = path.join(appDirectory, "resources");
  const sourceWinDir = path.join(PROJECT_ROOT, "src", "win");
  const sourceAsar = path.join(sourceWinDir, "app.asar");
  const sourceUnpacked = path.join(sourceWinDir, "app.asar.unpacked");
  const destAsar = path.join(resourcesDir, "app.asar");
  const destUnpacked = path.join(resourcesDir, "app.asar.unpacked");
  const exePath = path.join(appDirectory, primaryExe);

  if (!fs.existsSync(sourceAsar) || !fs.existsSync(sourceUnpacked)) {
    throw new Error("Patched Windows app.asar/app.asar.unpacked not found.");
  }

  const oldHash = computeAsarHeaderHash(destAsar);
  fs.copyFileSync(sourceAsar, destAsar);
  fs.rmSync(destUnpacked, { recursive: true, force: true });
  copyRecursive(sourceUnpacked, destUnpacked);

  const sourceCuaNode = path.join(sourceWinDir, "cua_node");
  const destinationCuaNode = path.join(resourcesDir, "cua_node");
  if (!fs.existsSync(sourceCuaNode)) {
    throw new Error(`Patched Windows CUA runtime is missing: ${sourceCuaNode}`);
  }
  fs.rmSync(destinationCuaNode, { recursive: true, force: true });
  copyRecursive(sourceCuaNode, destinationCuaNode);

  for (const fileName of ["codex.exe", "rg.exe"]) {
    const sourceFile = path.join(sourceWinDir, fileName);
    if (fs.existsSync(sourceFile)) {
      fs.copyFileSync(sourceFile, path.join(resourcesDir, fileName));
    }
  }

  const normalizedPaths = normalizeEscapedResourcePaths(resourcesDir);
  if (normalizedPaths.total > 0) {
    console.log(
      `-- decoded ${normalizedPaths.total} escaped resource names ` +
        `(${normalizedPaths.directories} directories, ${normalizedPaths.files} files)`,
    );
  }

  const compactedSkyCache = compactSkyJsDependencyCache(resourcesDir);
  if (compactedSkyCache.status === "compacted") {
    console.log(
      `-- compacted @oai/sky dependency cache: ${compactedSkyCache.dependencies} file(s), ` +
        `${compactedSkyCache.imports} import(s)`,
    );
  }

  const newHash = computeAsarHeaderHash(destAsar);
  if (oldHash !== newHash) patchExeHash(exePath, oldHash, newHash);
  applyPatchedWebviewAsar(resourcesDir, exePath, sourceWinDir);

  console.log("   [ok] patched upstream app resources and CUA runtime");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripExternalAssemblyManifestDependencies(appDirectory, exeName) {
  const manifestAssemblyNames = fs
    .readdirSync(appDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".manifest"))
    .map((entry) => entry.name.slice(0, -".manifest".length));
  if (manifestAssemblyNames.length === 0) return;

  const ResEdit = require("resedit");
  const exePath = path.join(appDirectory, exeName);
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(exe);
  let changed = false;

  for (const entry of resources.entries.filter((resource) => resource.type === 24)) {
    let manifest = Buffer.from(entry.bin).toString("utf-8");
    const original = manifest;

    for (const assemblyName of manifestAssemblyNames) {
      const quotedName = escapeRegExp(assemblyName);
      const dependencyPattern = new RegExp(
        `<dependency><dependentAssembly><assemblyIdentity\\s+type="win32"\\s+name="${quotedName}"\\s+version="${quotedName}"\\s+language="\\*"\\s*/></dependentAssembly></dependency>`,
        "g",
      );
      manifest = manifest.replace(dependencyPattern, "");
    }

    if (manifest !== original) {
      entry.bin = Buffer.from(manifest, "utf-8");
      changed = true;
    }
  }

  if (!changed) return;
  resources.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log(`   [ok] stripped root-stub-breaking manifest dependency from ${exeName}`);
}

function stripRootExecutableManifestDependencies(appDirectory) {
  for (const entry of fs.readdirSync(appDirectory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".exe")) {
      stripExternalAssemblyManifestDependencies(appDirectory, entry.name);
    }
  }
}

function createLegacyExecutableAlias(appDirectory, primaryExe, legacyExe = "Codex.exe") {
  if (primaryExe.toLowerCase() === legacyExe.toLowerCase()) return false;
  const primaryPath = path.join(appDirectory, primaryExe);
  if (!fs.existsSync(primaryPath)) {
    throw new Error(`Primary executable ${primaryPath} was not found; cannot create legacy alias.`);
  }
  fs.copyFileSync(primaryPath, path.join(appDirectory, legacyExe));
  console.log(`   [ok] legacy ${legacyExe} compatibility alias -> ${primaryExe}`);
  return true;
}

function isCoveredByDefaultNuspec(entryName, exeName) {
  const lower = entryName.toLowerCase();
  if (lower === "locales" || lower === "resources") return true;
  if (lower === exeName.toLowerCase()) return true;
  if (lower === "squirrel.exe" || lower === "license" || lower === "icudtl.dat") return true;
  if (lower === "vk_swiftshader_icd.json") return true;
  if (lower.endsWith(".bin") || lower.endsWith(".dll") || lower.endsWith(".pak")) return true;
  if (lower.endsWith(".exe.config") || lower.endsWith(".exe.sig")) return true;
  return false;
}

function collectAdditionalFiles(appDirectory, exeName) {
  const additionalFiles = [];
  for (const entry of fs.readdirSync(appDirectory, { withFileTypes: true })) {
    if (isCoveredByDefaultNuspec(entry.name, exeName)) continue;

    if (entry.isDirectory()) {
      additionalFiles.push({
        src: `${entry.name}\\**`,
        target: `lib\\net45\\${entry.name}`,
      });
    } else if (!entry.isSymbolicLink()) {
      additionalFiles.push({
        src: entry.name,
        target: "lib\\net45",
      });
    }
  }

  return additionalFiles;
}

function buildRecoveryUpdater(appDirectory) {
  const windows = process.env.WINDIR || "C:\\Windows";
  const compiler = [
    path.join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windows, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find(fs.existsSync);
  if (!compiler) throw new Error(".NET Framework C# compiler was not found");

  const output = path.join(appDirectory, "CodexUpdater.exe");
  const version = recoveryUpdaterVersion(
    JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf-8")).version,
  );
  const versionSource = path.join(os.tmpdir(), `CodexUpdaterVersion-${process.pid}.cs`);
  fs.writeFileSync(
    versionSource,
    `[assembly: System.Reflection.AssemblyInformationalVersion(${JSON.stringify(version.informational)})]\n` +
      `[assembly: System.Reflection.AssemblyFileVersion(${JSON.stringify(version.file)})]\n`,
    "utf-8",
  );
  try {
    run(compiler, [
      "/nologo",
      "/target:winexe",
      `/win32icon:${path.join(PROJECT_ROOT, "resources", "electron.ico")}`,
      `/out:${output}`,
      path.join(PROJECT_ROOT, "scripts", "CodexUpdater.cs"),
      path.join(PROJECT_ROOT, "scripts", "WindowsInstall.cs"),
      versionSource,
    ]);
  } finally {
    fs.rmSync(versionSource, { force: true });
  }
  fs.mkdirSync(path.join(PROJECT_ROOT, "out"), { recursive: true });
  fs.copyFileSync(output, path.join(PROJECT_ROOT, "out", "CodexUpdater.exe"));
  console.log(`   [ok] built CodexUpdater.exe recovery updater ${version.informational}`);
}

// "26.1209.41427-r2" -> informational "26.1209.41427-r2", numeric file version "26.1209.41427.2".
// Win32 file version fields are 16-bit but upstream build numbers are not (26.1215.71434), so an
// oversized build saturates there; the informational version always keeps the exact release.
function recoveryUpdaterVersion(releaseVersion) {
  const match = String(releaseVersion || "").match(/^(\d+)\.(\d+)\.(\d+)(?:-r(\d+))?$/);
  if (!match || [match[1], match[2], match[4]].some((part) => part != null && Number(part) > 65535)) {
    throw new Error(`Recovery updater needs an X.Y.Z or X.Y.Z-rN release version, got: ${releaseVersion}`);
  }
  return {
    informational: match[0],
    file: [match[1], match[2], Math.min(Number(match[3]), 65535), match[4] || "0"].join("."),
  };
}

function markSquirrelAware(appDirectory, exeName) {
  const exePath = path.join(appDirectory, exeName);
  if (!fs.existsSync(exePath)) {
    throw new Error(`Packaged executable ${exePath} was not found; cannot mark it Squirrel-aware.`);
  }

  const ResEdit = require("resedit");
  const executable = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(executable);
  let versions = ResEdit.Resource.VersionInfo.fromEntries(resources.entries);

  if (versions.length === 0) {
    const version = ResEdit.Resource.VersionInfo.createEmpty();
    version.lang = 1033;
    versions = [version];
  }

  for (const version of versions) {
    const languages = version.getAllLanguagesForStringValues();
    const targets = languages.length > 0
      ? languages
      : [{ lang: typeof version.lang === "number" ? version.lang : 1033, codepage: 1200 }];
    for (const language of targets) {
      version.setStringValue(language, "SquirrelAwareVersion", "1");
    }
    version.outputToResourceEntries(resources.entries);
  }

  resources.outputResource(executable);
  fs.writeFileSync(exePath, Buffer.from(executable.generate()));
  console.log(`   [ok] marked ${exeName} as Squirrel-aware`);
}

function buildSetupWrapper(outputDirectory, workspace, version) {
  const lines = fs.readFileSync(path.join(outputDirectory, "RELEASES"), "utf8").trim().split(/\r?\n/);
  const full = lines.filter(line => /^[a-f0-9]{40} Codex-\S+-full\.nupkg \d+$/i.test(line) && line.split(" ")[1] === `Codex-${version}-full.nupkg`);
  if (full.length !== 1) throw new Error("Setup requires exactly one full package");
  const [, name, size] = full[0].split(" ");
  const packagePath = path.join(outputDirectory, name);
  if (path.basename(name) !== name || fs.statSync(packagePath).size !== Number(size)) throw new Error("Setup full package is invalid");
  const manifest = path.join(workspace, "setup-RELEASES");
  fs.writeFileSync(manifest, full[0] + "\n");
  const compiler = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const setup = path.join(workspace, "CodexSetup.exe");
  run(compiler, ["/nologo", "/target:winexe", "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
    `/win32icon:${path.join(PROJECT_ROOT, "resources", "electron.ico")}`, `/out:${setup}`,
    `/resource:${manifest},CodexReleases`, `/resource:${path.join(PROJECT_ROOT, "node_modules", "electron-winstaller", "vendor", "Squirrel.exe")},SquirrelUpdate`,
    path.join(PROJECT_ROOT, "scripts", "CodexSetup.cs"), path.join(PROJECT_ROOT, "scripts", "WindowsInstall.cs")]);
  const offset = fs.statSync(setup).size;
  const input = fs.openSync(packagePath, "r"), output = fs.openSync(setup, "a");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let count;
    while ((count = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) fs.writeSync(output, buffer, 0, count);
    const footer = Buffer.alloc(24);
    footer.write("CDXSETUP"); footer.writeBigInt64LE(BigInt(offset), 8); footer.writeBigInt64LE(BigInt(size), 16);
    fs.writeSync(output, footer);
  } finally { fs.closeSync(input); fs.closeSync(output); }
  fs.copyFileSync(setup, path.join(outputDirectory, "CodexSetup.exe"));
  console.log("   [ok] Setup preserves installed versions and uses Programs\\Codex for fresh installs");
}

function resolveSquirrelReleaseOptions(env) {
  const raw = env.CODEX_REBUILD_NO_DELTA;
  if (raw !== undefined && raw !== "" && raw !== "1") {
    throw new Error("CODEX_REBUILD_NO_DELTA expected 1 when set");
  }
  const noDelta = raw === "1";
  return {
    noDelta,
    remoteReleases: noDelta ? undefined : env.CODEX_REBUILD_REMOTE_RELEASES || undefined,
  };
}

function getPatchedAppVersion() {
  const packageJsonPath = path.join(PROJECT_ROOT, "src", "win", "_asar", "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
  return packageJson.codexRebuildPackageVersion || packageJson.version;
}

async function main() {
  const rootPackageJson = path.join(PROJECT_ROOT, "package.json");
  const originalRootPackageJson = fs.readFileSync(rootPackageJson, "utf-8");
  try {
    run(process.execPath, [path.join(__dirname, "prepare-src.js"), "--platform", "win"]);
  } catch (error) {
    fs.writeFileSync(rootPackageJson, originalRootPackageJson, "utf-8");
    throw error;
  }

  const root = path.parse(PROJECT_ROOT).root;
  const shortTemp = process.env.CODEX_REBUILD_SQUIRREL_TEMP || path.join(root, "t");
  const shortWorkspace = resetShortWorkspace(root);
  fs.writeFileSync(rootPackageJson, originalRootPackageJson, "utf-8");
  const shortInstallerOut =
    process.env.CODEX_REBUILD_SQUIRREL_OUT || path.join(root, "o");
  fs.mkdirSync(shortTemp, { recursive: true });
  resetMarkedDirectory(shortInstallerOut, ".codex-rebuild-squirrel-output");

  process.env.TEMP = shortTemp;
  process.env.TMP = shortTemp;
  process.env.TMPDIR = shortTemp;

  const { createWindowsInstaller } = require("electron-winstaller");

  const { appDirectory, primaryExe } = stageUpstreamApp(shortWorkspace);
  applyPatchedResources(appDirectory, primaryExe);
  stripRootExecutableManifestDependencies(appDirectory);
  createLegacyExecutableAlias(appDirectory, primaryExe);
  markSquirrelAware(appDirectory, primaryExe);
  buildRecoveryUpdater(appDirectory);
  const additionalFiles = collectAdditionalFiles(appDirectory, primaryExe);
  console.log(`-- additional root runtime entries: ${additionalFiles.length}`);
  const installerVersion = process.env.CODEX_REBUILD_INSTALLER_VERSION || getPatchedAppVersion();
  console.log(`-- installer version: ${installerVersion}`);
  const squirrelReleaseOptions = resolveSquirrelReleaseOptions(process.env);

  await createWindowsInstaller({
    appDirectory,
    outputDirectory: shortInstallerOut,
    name: "Codex",
    title: "Codex",
    authors: "OpenAI, Cometix Space",
    owners: "OpenAI, Cometix Space",
    description: "Codex Desktop App",
    version: installerVersion,
    exe: primaryExe,
    additionalFiles,
    setupExe: "CodexSetup.exe",
    noMsi: true,
    skipUpdateIcon: true,
    setupIcon: path.join(PROJECT_ROOT, "resources", "electron.ico"),
    iconUrl: "https://raw.githubusercontent.com/anlifex/CodexDesktop-Rebuild/master/resources/electron.ico",
    noDelta: squirrelReleaseOptions.noDelta,
    remoteReleases: squirrelReleaseOptions.remoteReleases,
  });

  buildSetupWrapper(shortInstallerOut, shortWorkspace, installerVersion);

  const projectSquirrelDir = path.join(PROJECT_ROOT, "out", "make", "squirrel.windows", "x64");
  fs.rmSync(projectSquirrelDir, { recursive: true, force: true });
  copyRecursive(shortInstallerOut, projectSquirrelDir, {
    skipNames: new Set([".codex-rebuild-squirrel-output"]),
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
