#!/usr/bin/env node
const { listJavaScriptFiles } = require("./patch-util");
/**
 * Keep local history visible across auth/provider changes.
 *
 * Upstream can classify a local thread from an older host as remote/foreign.
 * Normalize unknown host ids back to the current local host while preserving
 * explicitly enabled remote hosts/projects.
 */
const fs = require("fs");
const path = require("path");
const { relPath, SRC_DIR } = require("./patch-util");

const LOCAL_HOST_MARKER = "/* CodexRebuildLocalSessionHost */";
const ROOT_HOST_MARKER = "/* CodexRebuildWorkspaceRootHost */";

const LOCAL_HOST_PATTERN =
  /let ([A-Za-z_$][\w$]*)=(?=(?:null==)?([A-Za-z_$][\w$]*)\.hostId)(?:\2\.hostId==null|null==\2\.hostId)\|\|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?|\(0,[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\))\(\2\.hostId\)\?([A-Za-z_$][\w$]*):\2\.hostId,([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)(\??)\.threadProjectAssignments\?\.\[\2\.conversationId\]/g;
const ROOT_HOST_PATTERN =
  /let ([A-Za-z_$][\w$]*)=(?=(?:null==)?([A-Za-z_$][\w$]*)\.hostId)(?:\2\.hostId==null|null==\2\.hostId)\|\|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?|\(0,[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\))\(\2\.hostId\)\?([A-Za-z_$][\w$]*):\2\.hostId,([A-Za-z_$][\w$]*)=\2\.cwd;if\(!\5\|\|\1!==\4&&!([A-Za-z_$][\w$]*)\.has\(\1\)\)continue;/g;
const CURRENT_ROOT_HOST_PATTERN =
  /let ([A-Za-z_$][\w$]*)=(?=(?:null==)?([A-Za-z_$][\w$]*)\.hostId)(?:\2\.hostId==null|null==\2\.hostId)\|\|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?|\(0,[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\))\(\2\.hostId\)\?([A-Za-z_$][\w$]*):\2\.hostId([^;]*);(if\([^;]+\)continue;)let ([A-Za-z_$][\w$]*)=\2\.cwd;if\(!\7\|\|\1!==\4&&!([A-Za-z_$][\w$]*)\.has\(\1\)\)continue;/g;
// 26.1215 moved the normalization into a helper: function w(e,t){return null==e||h.qP(e)?t:e}
const HELPER_LOCAL_HOST_PATTERN =
  /let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\.hostId,([A-Za-z_$][\w$]*)\),([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)(\??)\.threadProjectAssignments\?\.\[\3\.conversationId\]/g;
const HELPER_ROOT_HOST_PATTERN =
  /let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\.hostId,([A-Za-z_$][\w$]*)\)([^;]*);((?:if\([^;]+\)continue;)?)let ([A-Za-z_$][\w$]*)=\3\.cwd;if\(!\7\|\|\1!==\4&&!([A-Za-z_$][\w$]*)\.has\(\1\)\)continue;/g;
const ROOT_PATTERNS = [ROOT_HOST_PATTERN, CURRENT_ROOT_HOST_PATTERN, HELPER_ROOT_HOST_PATTERN];

// Only accept helpers that map a missing or local host id to the primary host.
function isHostHelper(source, name) {
  const helper = name.replace(/\$/g, "\\$");
  return new RegExp(
    String.raw`function ${helper}\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return null==\1\|\|[^?;{}]+\(\1\)\?\2:\1\}`,
  ).test(source);
}

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function patchProjectGroupSource(source) {
  const legacyRootMatches = [...source.matchAll(ROOT_HOST_PATTERN)];
  const currentRootMatches = [...source.matchAll(CURRENT_ROOT_HOST_PATTERN)];
  const helperRootMatches = [...source.matchAll(HELPER_ROOT_HOST_PATTERN)].filter((match) =>
    isHostHelper(source, match[2]),
  );
  const rootMatches = [...legacyRootMatches, ...currentRootMatches, ...helperRootMatches];
  const helperLocalMatches = [...source.matchAll(HELPER_LOCAL_HOST_PATTERN)].filter((match) =>
    isHostHelper(source, match[2]),
  );
  const localMatches = [...source.matchAll(LOCAL_HOST_PATTERN), ...helperLocalMatches].filter(
    (local) => !rootMatches.some(
      (root) => local.index >= root.index && local.index < root.index + root[0].length,
    ),
  );
  const localAlready = countOccurrences(source, LOCAL_HOST_MARKER);
  const rootAlready = countOccurrences(source, ROOT_HOST_MARKER);
  if (localMatches.length + localAlready !== 1) {
    throw new Error(
      `local session host normalization expected exactly 1 target, found ${localMatches.length + localAlready}`,
    );
  }
  if (rootMatches.length + rootAlready !== 1) {
    throw new Error(
      `workspace root host normalization expected exactly 1 target, found ${rootMatches.length + rootAlready}`,
    );
  }

  let code = source;
  if (legacyRootMatches.length === 1) {
    code = code.replace(ROOT_HOST_PATTERN, (_match, host, thread, isLocal, primary, cwd, remoteHosts) =>
      `let ${host}=${thread}.hostId==null||${isLocal}(${thread}.hostId)||!${remoteHosts}.has(${thread}.hostId)${ROOT_HOST_MARKER}?${primary}:${thread}.hostId,${cwd}=${thread}.cwd;if(!${cwd}||${host}!==${primary}&&!${remoteHosts}.has(${host}))continue;`,
    );
  }
  if (currentRootMatches.length === 1) {
    code = code.replace(
      CURRENT_ROOT_HOST_PATTERN,
      (_match, host, thread, isLocal, primary, declarations, intervening, cwd, remoteHosts) =>
        `let ${host}=${thread}.hostId==null||${isLocal}(${thread}.hostId)||!${remoteHosts}.has(${thread}.hostId)${ROOT_HOST_MARKER}?${primary}:${thread}.hostId${declarations};${intervening}let ${cwd}=${thread}.cwd;if(!${cwd}||${host}!==${primary}&&!${remoteHosts}.has(${host}))continue;`,
    );
  }
  if (helperRootMatches.length === 1) {
    const [match, host, helper, thread, primary, declarations, intervening, cwd, remoteHosts] =
      helperRootMatches[0];
    code = code.replace(
      match,
      () =>
        `let ${host}=!${remoteHosts}.has(${thread}.hostId)${ROOT_HOST_MARKER}?${primary}:${helper}(${thread}.hostId,${primary})${declarations};${intervening}let ${cwd}=${thread}.cwd;if(!${cwd}||${host}!==${primary}&&!${remoteHosts}.has(${host}))continue;`,
    );
  }
  if (localMatches.length === 1 && helperLocalMatches.includes(localMatches[0])) {
    const [match, host, helper, thread, primary, assignment, options, optional] = localMatches[0];
    code = code.replace(
      match,
      () =>
        `let ${host}=!(${options}?.enabledRemoteHostIds?.has(${thread}.hostId)||${options}?.remoteProjects?.some(t=>t.hostId===${thread}.hostId))${LOCAL_HOST_MARKER}?${primary}:${helper}(${thread}.hostId,${primary}),${assignment}=${options}${optional}.threadProjectAssignments?.[${thread}.conversationId]`,
    );
  } else if (localMatches.length === 1) {
    code = code.replace(LOCAL_HOST_PATTERN, (_match, host, thread, isLocal, primary, assignment, options, optional) =>
      `let ${host}=${thread}.hostId==null||${isLocal}(${thread}.hostId)||!(${options}?.enabledRemoteHostIds?.has(${thread}.hostId)||${options}?.remoteProjects?.some(t=>t.hostId===${thread}.hostId))${LOCAL_HOST_MARKER}?${primary}:${thread}.hostId,${assignment}=${options}${optional}.threadProjectAssignments?.[${thread}.conversationId]`,
    );
  }
  return {
    code,
    status: localMatches.length + rootMatches.length > 0 ? "patched" : "already",
    counts: {
      local: localMatches.length + localAlready,
      root: rootMatches.length + rootAlready,
    },
  };
}

function locatePlatformCandidates(platform) {
  const assetsDir = path.join(SRC_DIR, platform, "_asar", "webview", "assets");
  if (!fs.existsSync(assetsDir)) return [];
  const candidates = [];
  for (const fileName of listJavaScriptFiles(assetsDir)) {
    if (!fileName.endsWith(".js")) continue;
    const filePath = path.join(assetsDir, fileName);
    const source = fs.readFileSync(filePath, "utf8");
    if (
      source.includes("threadProjectAssignments") &&
      (source.includes("enabledRemoteHostIds") || source.includes(LOCAL_HOST_MARKER)) &&
      (ROOT_PATTERNS.some((pattern) => {
        pattern.lastIndex = 0;
        return pattern.test(source);
      }) ||
        source.includes(ROOT_HOST_MARKER))
    ) {
      candidates.push({ platform, path: filePath, source });
    }
    for (const pattern of ROOT_PATTERNS) pattern.lastIndex = 0;
  }
  return candidates;
}

function planPlatforms(platforms) {
  const plans = [];
  for (const platform of platforms) {
    const candidates = locatePlatformCandidates(platform);
    if (candidates.length !== 1) {
      throw new Error(
        `local session visibility expected exactly 1 structural bundle for ${platform}, found ${candidates.length}`,
      );
    }
    const candidate = candidates[0];
    plans.push({ ...candidate, result: patchProjectGroupSource(candidate.source) });
  }
  return plans;
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const selected = args.find((arg) => ["mac-arm64", "mac-x64", "win"].includes(arg));
  const platforms = selected
    ? [selected]
    : ["mac-arm64", "mac-x64", "win"].filter((platform) =>
        fs.existsSync(path.join(SRC_DIR, platform, "_asar", "webview", "assets")),
      );
  const plans = planPlatforms(platforms);
  for (const plan of plans) {
    if (!isCheck && plan.result.code !== plan.source) {
      fs.writeFileSync(plan.path, plan.result.code, "utf8");
    }
    console.log(
      `  [${isCheck ? "check" : plan.result.status}] ${relPath(plan.path)}: local session visibility`,
    );
  }
  console.log(`  [done] project group bundles: ${plans.length}`);
}

if (require.main === module) main();

module.exports = {
  LOCAL_HOST_MARKER,
  ROOT_HOST_MARKER,
  patchProjectGroupSource,
  locatePlatformCandidates,
  planPlatforms,
};
