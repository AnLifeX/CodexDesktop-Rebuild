#!/usr/bin/env node
const { listJavaScriptFiles } = require("./patch-util");
/**
 * Add a sidebar hover delete button that delegates to the native
 * `delete-thread` menu item. The official dialog and deletion flow stay the
 * single source of truth.
 */
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const { relPath, SRC_DIR } = require("./patch-util");

const MARKER = "id:`thread-delete-action`";
const TRASH_PATH_PREFIX = "M10.6299 1.33496";

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (node.type) visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (["type", "start", "end"].includes(key)) continue;
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value?.type) walk(value, visit);
  }
}

function parse(source) {
  return acorn.parse(source, { ecmaVersion: 2022, sourceType: "module" });
}

function findOwnedFunctions(source, ast) {
  const functions = [];
  walk(ast, (node) => {
    if (node.type === "FunctionDeclaration") functions.push(node);
  });
  const hover = functions.filter((node) => {
    const body = source.slice(node.start, node.end);
    return (
      body.includes("thread-primary-action") &&
      body.includes("getMenuItems") &&
      body.includes("leadingAction") &&
      body.includes("trailingAction")
    );
  });
  if (hover.length !== 1 || !hover[0].id) {
    throw new Error(`expected one native sidebar action rail, found ${hover.length}`);
  }
  const row = functions.filter((node) => {
    const body = source.slice(node.start, node.end);
    return (
      /(["`])row-actions\1/.test(body) &&
      body.includes("additionalHoverActionCount") &&
      body.includes(`)(${hover[0].id.name},{`)
    );
  });
  if (row.length !== 1) {
    throw new Error(`expected one native sidebar row, found ${row.length}`);
  }
  return { hover: hover[0], row: row[0] };
}

function findTrashIcon(source) {
  let marker = -1;
  while ((marker = source.indexOf(TRASH_PATH_PREFIX, marker + 1)) !== -1) {
    const start = source.lastIndexOf("function ", marker);
    const prefix = source.slice(start, marker);
    const initializer = prefix.match(/^function ([\w$]+)\(\)/)?.[1];
    const component = [...prefix.matchAll(/([\w$]+)=e=>/g)].at(-1)?.[1];
    if (initializer && component) return { initializer, component };
    const svg = prefix.match(/([\w$]+)=`<svg[\s\S]*$/);
    const path = svg && source.slice(marker, source.indexOf("`", marker)).match(/^([^"\r\n]+)"/)?.[1];
    if (initializer && svg && path) return { initializer, path: `M10.6299 1.33496${path.slice(TRASH_PATH_PREFIX.length)}` };
  }
  throw new Error("official trash icon binding changed");
}

function patchHover(source, node, trash) {
  let code = source.slice(node.start, node.end);
  if (code.includes("awaitBeforeOpen")) {
    // 26.1013 adds archiveAriaLabel before awaitBeforeOpen; preserve the props.
    const props = /\{archive:([\w$]+),/;
    if (!props.test(code)) throw new Error("native sidebar action props changed");
    code = code.replace(props, "{archive:$1,deleteAction:CodexDeleteAction,");
    const empty = /if\(([^;]+)\)return null;/;
    if (!empty.test(code)) throw new Error("native sidebar empty-action guard changed");
    code = code.replace(empty, (_match, condition) => `if(${condition}&&CodexDeleteAction==null)return null;`);
    const actions = code.match(/let ([\w$]+);[^;]*?\?\(\1=\[\.\.\.[\w$]+,\.\.\.[\w$]+\]/)?.[1];
    if (!actions) throw new Error("native sidebar action aggregation changed");
    const afterAggregation = new RegExp(`:${actions}=([\\w$]+)\\[(\\d+)\\];let `);
    if (!afterAggregation.test(code)) throw new Error("native sidebar action aggregation end changed");
    const jsx = code.match(/icon:\(0,([\w$]+)\.jsx\)\(/)?.[1];
    const intl = code.match(/([\w$]+)=[\w$]+\(\);if\(/)?.[1];
    if (!jsx || !intl) throw new Error("native sidebar render bindings changed");
    const icon = trash.component
      ? `(0,${jsx}.jsx)(${trash.component},{})`
      : `(0,${jsx}.jsx)(\`svg\`,{viewBox:\`0 0 20 20\`,fill:\`currentColor\`,children:(0,${jsx}.jsx)(\`path\`,{d:\`${trash.path}\`})})`;
    return code.replace(afterAggregation,
      (_match, cache, index) => `:${actions}=${cache}[${index}];${actions}=CodexDeleteAction==null?${actions}:[...${actions},{${MARKER},ariaLabel:${intl}.formatMessage({id:\`sidebarElectron.deleteThread\`,defaultMessage:\`Permanently delete\`}),icon:(${trash.initializer}(),${icon}),onClick:CodexDeleteAction.onSelect}];let `);
  }
  const props = /\{archive:([\w$]+),primaryAction:([\w$]+),getMenuItems:([\w$]+),/;
  const propsMatch = code.match(props);
  if (!propsMatch) throw new Error("native sidebar action props changed");
  code = code.replace(
    props,
    `{archive:$1,deleteAction:CodexDeleteAction,primaryAction:$2,getMenuItems:$3,`,
  );

  const empty = /if\(([^;]+)\)return null;/;
  const emptyMatch = code.match(empty);
  if (!emptyMatch) throw new Error("native sidebar empty-action guard changed");
  code = code.replace(empty, `if(${emptyMatch[1]}&&CodexDeleteAction==null)return null;`);

  const jsx = code.match(/icon:\(0,([\w$]+)\.jsx\)\(/)?.[1];
  const intl = code.match(/([\w$]+)=[\w$]+\(\);if\(/)?.[1];
  if (!jsx || !intl) throw new Error("native sidebar render bindings changed");
  const aggregateMatch = code.match(
    /let ([\w$]+);(?=[^;]*?\[\.\.\.([\w$]+),\.\.\.([\w$]+)\])/,
  );
  if (!aggregateMatch) throw new Error("native sidebar action aggregation changed");
  const [, actions, pinActions, archiveActions] = aggregateMatch;
  const aggregateEnd = code.indexOf(";let ", aggregateMatch.index + aggregateMatch[0].length);
  if (aggregateEnd === -1) throw new Error("native sidebar action aggregation end changed");
  const replacement =
    `let ${actions}=[...${pinActions},...${archiveActions},...CodexDeleteAction==null?[]:[{` +
    `${MARKER},ariaLabel:CodexDeleteAction.message==null?\`Permanently delete\`:` +
    `${intl}.formatMessage(CodexDeleteAction.message),` +
    `buttonClassName:\`text-token-error-foreground hover:text-token-error-foreground\`,` +
    `icon:(${trash.initializer}(),${trash.component
      ? `(0,${jsx}.jsx)(${trash.component},{})`
      : `(0,${jsx}.jsx)(\`svg\`,{viewBox:\`0 0 20 20\`,fill:\`currentColor\`,children:(0,${jsx}.jsx)(\`path\`,{d:\`${trash.path}\`})})`}),` +
    `onClick:CodexDeleteAction.onSelect}]];`;
  return code.slice(0, aggregateMatch.index) + replacement + code.slice(aggregateEnd + 1);
}

function patchWebpackHover(source, node) {
  const code = source.slice(node.start, node.end);
  const props = /\{archive:([\w$]+),/;
  if (!props.test(code)) throw new Error("native sidebar action props changed");
  const aggregates = [];
  const intlBindings = new Set();
  const jsxBindings = new Set();
  walk(node.body, (child) => {
    if (child.type === "AssignmentExpression" && child.operator === "=" &&
        child.left.type === "Identifier" && child.right.type === "ArrayExpression" &&
        child.right.elements.length === 2 && child.right.elements.every((item) =>
          item?.type === "SpreadElement" && item.argument.type === "Identifier")) aggregates.push(child);
    if (child.type === "MemberExpression" && child.object.type === "Identifier") {
      if (child.property.name === "formatMessage") intlBindings.add(child.object.name);
      if (child.property.name === "jsx") jsxBindings.add(child.object.name);
    }
  });
  if (aggregates.length !== 1 || intlBindings.size !== 1 || jsxBindings.size !== 1) {
    throw new Error("native sidebar webpack render bindings changed");
  }
  const aggregate = aggregates[0];
  const statement = node.body.body.find((item) => item.type === "ExpressionStatement" &&
    item.start <= aggregate.start && item.end >= aggregate.end);
  if (!statement) throw new Error("native sidebar action aggregation end changed");
  const actions = aggregate.left.name;
  const intl = [...intlBindings][0];
  const jsx = [...jsxBindings][0];
  const action = `;${actions}=CodexDeleteAction==null?${actions}:[...${actions},{${MARKER},ariaLabel:${intl}.formatMessage({id:\`sidebarElectron.deleteThread\`,defaultMessage:\`Permanently delete\`}),icon:(0,${jsx}.jsx)(\`svg\`,{viewBox:\`0 0 20 20\`,fill:\`none\`,stroke:\`currentColor\`,children:(0,${jsx}.jsx)(\`path\`,{d:\`M7 3h6M3 5h14M5 5l1 12h8l1-12M8 8v6M12 8v6\`})}),onClick:CodexDeleteAction.onSelect}];`;
  const offset = statement.end - node.start;
  let patched = code.slice(0, offset) + action + code.slice(offset);
  patched = patched.replace(props, "{archive:$1,deleteAction:CodexDeleteAction,");
  const empty = /if\(([^;]+)\)return null;/;
  if (!empty.test(patched)) throw new Error("native sidebar empty-action guard changed");
  return patched.replace(empty, (_match, condition) => `if(${condition}&&CodexDeleteAction==null)return null;`);
}

function patchRow(source, node, hoverName) {
  let code = source.slice(node.start, node.end);
  if (code.includes("awaitBeforeOpen") || code.includes("retainArchiveAction")) {
    const menu = code.match(/getMenuItems:([\w$]+)\|\|([\w$]+)(\.disabled===!0)?\?\(\)=>?([\w$]+)\(["`]row-actions["`]\):void 0/);
    let condition;
    let openMenu;
    if (menu) {
      const [, workMode, disabled, disabledProperty, menuFactory] = menu;
      condition = `!${workMode}&&${disabledProperty ? `${disabled}.disabled!==!0` : `!${disabled}`}`;
      openMenu = `${menuFactory}(\`row-actions\`)`;
    } else {
      // 26.1209 hoists the row menu into a stable callback:
      // `tm=()=>f("row-actions")`, `nW=(0,x.K)(tm)`, `getMenuItems:tG?nW:void 0`.
      // 26.1212 drops the `(0,...)` wrapper: `nD=eF.K(tv)`.
      const hoisted = code.match(/getMenuItems:([\w$]+)\?([\w$]+):void 0/);
      const escape = (name) => name.replace(/[$]/g, "\\$");
      const wrapped = hoisted && code.match(new RegExp(`[,;\\s]${escape(hoisted[2])}=(?:\\(0,[\\w$.]+\\)|[\\w$]+\\.[\\w$]+)\\(([\\w$]+)\\)`));
      const factory = wrapped && new RegExp(`[(,;\\s]${escape(wrapped[1])}=\\(\\)=>[\\w$]+\\(["\`]row-actions["\`]\\)`);
      if (!factory?.test(code)) throw new Error("native sidebar menu factory changed");
      condition = hoisted[1];
      openMenu = `${hoisted[2]}()`;
    }
    const hoverCall = new RegExp(`\\)\\(${hoverName.replace(/[$]/g, "\\$")},\\{`);
    if (!hoverCall.test(code)) throw new Error("native sidebar action rail call changed");
    code = code.replace(hoverCall,
      `)(${hoverName},{deleteAction:${condition}?{onSelect:async()=>(await ${openMenu}).find(e=>e.id===\`delete-thread\`)?.onSelect()}:void 0,`);
    const countProp = code.match(/additionalHoverActionCount:([\w$]+)/)?.[1];
    const count = countProp && new RegExp(`\\b${countProp.replace(/[$]/g, "\\$")}=([^,]+),`);
    if (!count?.test(code)) throw new Error("native sidebar hover count binding changed");
    return code.replace(count, (_match, value) => `${countProp}=(${value})+(${condition}?1:0),`);
  }
  const menu = /getMenuItems:([\w$]+)\?\(\)=>?([\w$]+)\(`row-actions`\):void 0/;
  const menuMatch = code.match(menu);
  if (!menuMatch) throw new Error("native sidebar menu factory changed");
  const menuEnabled = menuMatch[1];
  const menuFactory = menuMatch[2];
  const hoverCall = new RegExp(`\\)\\(${hoverName.replace(/[$]/g, "\\$")},\\{`);
  if (!hoverCall.test(code)) throw new Error("native sidebar action rail call changed");
  code = code.replace(
    hoverCall,
    `)(${hoverName},{deleteAction:${menuEnabled}?{message:null,onSelect:async()=>(await ` +
      `${menuFactory}(\`row-actions\`)).find(e=>e.id===\`delete-thread\`)?.onSelect()}:void 0,`,
  );

  const countProp = code.match(/additionalHoverActionCount:([\w$]+)/)?.[1];
  if (!countProp) throw new Error("native sidebar hover count prop changed");
  const count = new RegExp(`(let |[,;])${countProp}=([^,;]+)`);
  const countMatch = code.match(count);
  if (!countMatch) throw new Error("native sidebar hover count binding changed");
  return code.replace(
    count,
    `${countMatch[1]}${countProp}=(${countMatch[2]})+(${menuEnabled}?1:0)`,
  );
}

function migrateRenderTimeMenuLookup(source) {
  const menuMatch = source.match(
    /getMenuItems:([\w$]+)\?\(\)=>?([\w$]+)\(`row-actions`\):void 0/,
  );
  if (!menuMatch) throw new Error("native sidebar menu factory changed");
  const [, menuEnabled, menuFactory] = menuMatch;
  const action =
    `deleteAction:${menuFactory}(\`row-actions\`).find(e=>e.id===\`delete-thread\`),`;
  const count =
    `+(${menuFactory}(\`row-actions\`).some(e=>e.id===\`delete-thread\`)?1:0)`;
  if (source.split(action).length !== 2 || source.split(count).length !== 2) {
    throw new Error("legacy sidebar render-time menu lookup is malformed");
  }
  return source
    .replace(
      action,
      `deleteAction:${menuEnabled}?{message:null,onSelect:async()=>(await ${menuFactory}(\`row-actions\`)).find(e=>e.id===\`delete-thread\`)?.onSelect()}:void 0,`,
    )
    .replace(count, `+(${menuEnabled}?1:0)`);
}

function patchSidebarSource(source) {
  const markerCount = source.split(MARKER).length - 1;
  if (markerCount === 1) {
    const legacy = /deleteAction:[\w$]+\(`row-actions`\)\.find\(e=>e\.id===`delete-thread`\),/.test(source);
    let code = legacy ? migrateRenderTimeMenuLookup(source) : source;
    const { row } = findOwnedFunctions(code, parse(code));
    const rowBody = code.slice(row.start, row.end).replace(
      /onSelect:\(\)=>([\w$]+)\(`row-actions`\)\.find\(e=>e\.id===`delete-thread`\)\?\.onSelect\(\)/,
      "onSelect:async()=>(await $1(`row-actions`)).find(e=>e.id===`delete-thread`)?.onSelect()",
    );
    code = code.slice(0, row.start) + rowBody + code.slice(row.end);
    const { hover } = findOwnedFunctions(code, parse(code));
    const body = code.slice(hover.start, hover.end);
    const binding = body.match(/([\w$]+)=([\w$]+)\(\);if\(/);
    const bad = binding && (body.includes(`ariaLabel:${binding[2]}.formatMessage(`)
      ? `ariaLabel:${binding[2]}.formatMessage(`
      : body.includes(`:${binding[2]}.formatMessage(CodexDeleteAction.message)`)
        ? `:${binding[2]}.formatMessage(CodexDeleteAction.message)` : null);
    if (bad) {
      code = code.slice(0, hover.start) + body.replace(
        bad, bad.replace(`${binding[2]}.formatMessage`, `${binding[1]}.formatMessage`),
      ) + code.slice(hover.end);
    }
    return { status: code === source ? "already" : "patched", code };
  }
  if (markerCount !== 0) throw new Error(`sidebar delete marker count is ${markerCount}`);
  // Current webpack rows receive their native menu factory from another module.
  if (!/id:(["`])delete-thread\1/.test(source) && !source.includes("__webpack_modules__")) {
    throw new Error("native delete-thread menu item is missing");
  }

  const { hover, row } = findOwnedFunctions(source, parse(source));
  const modern = (hover.body.body[0]?.declarations ?? []).filter((item) => item.init == null).length > 1;
  const trash = modern ? null : findTrashIcon(source);
  const replacements = [
    { start: hover.start, end: hover.end, code: modern ? patchWebpackHover(source, hover) : patchHover(source, hover, trash) },
    { start: row.start, end: row.end, code: patchRow(source, row, hover.id.name) },
  ].sort((a, b) => b.start - a.start);
  let code = source;
  for (const replacement of replacements) {
    code = code.slice(0, replacement.start) + replacement.code + code.slice(replacement.end);
  }
  if (code.split(MARKER).length - 1 !== 1) {
    throw new Error("sidebar delete postcondition failed");
  }
  return { status: "patched", code };
}

function findTarget(platform) {
  const directory = path.join(SRC_DIR, platform, "_asar", "webview", "assets");
  if (!fs.existsSync(directory)) throw new Error(`missing sidebar assets for ${platform}`);
  const candidates = listJavaScriptFiles(directory).filter((name) => name.endsWith(".js")).flatMap((name) => {
    const file = path.join(directory, name);
    const source = fs.readFileSync(file, "utf8");
    return source.includes("thread-primary-action") &&
      (/id:(["`])delete-thread\1/.test(source) ||
        (source.includes("__webpack_modules__") && source.includes('"row-actions"') && source.includes('"context-menu"')))
      ? [{ file, source }]
      : [];
  });
  if (candidates.length !== 1) {
    throw new Error(`expected one native sidebar bundle for ${platform}, found ${candidates.length}`);
  }
  return candidates[0];
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const requested = args.find((arg) => ["mac-arm64", "mac-x64", "win"].includes(arg));
  const platforms = requested
    ? [requested]
    : ["mac-arm64", "mac-x64", "win"].filter((platform) =>
        fs.existsSync(path.join(SRC_DIR, platform, "_asar")),
      );
  if (platforms.length === 0) throw new Error("sidebar-delete expected at least one platform");
  for (const platform of platforms) {
    const target = findTarget(platform);
    const result = patchSidebarSource(target.source);
    if (!isCheck && result.code !== target.source) fs.writeFileSync(target.file, result.code, "utf8");
    console.log(`  [${platform}] ${isCheck ? "check" : result.status}: ${relPath(target.file)}`);
  }
}

if (require.main === module) main();

module.exports = { patchSidebarSource };
