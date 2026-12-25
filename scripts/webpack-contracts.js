// Read only explicit webpack module exports and imports; never infer from names.
function webpackModules(ast) {
  const modules = [];
  for (const statement of ast.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const item of declaration.declarations) {
      if (item.id.name !== "__webpack_modules__" || item.init?.type !== "ObjectExpression") continue;
      for (const property of item.init.properties) {
        const fn = property.value;
        if (fn?.type !== "FunctionExpression" || fn.params.length !== 3 ||
            fn.params.some((param) => param.type !== "Identifier")) continue;
        const [, exports, require] = fn.params;
        const identifiers = [];
        const functions = [];
        const exported = new Map();
        const imports = new Map();
        for (const statement of fn.body.body) {
          if (statement.type === "VariableDeclaration") {
            for (const binding of statement.declarations) {
              if (binding.id.type === "Identifier" && binding.init?.type === "CallExpression" &&
                  binding.init.callee.name === require.name && binding.init.arguments.length === 1 &&
                  typeof binding.init.arguments[0].value === "string") {
                imports.set(binding.id.name, binding.init.arguments[0].value);
              }
            }
          }
          const call = statement.type === "ExpressionStatement" ? statement.expression : null;
          if (call?.type !== "CallExpression" || call.callee.type !== "MemberExpression" || call.callee.computed ||
              call.callee.object.name !== require.name || call.callee.property.name !== "d" ||
              ![2, 3].includes(call.arguments.length) || call.arguments[0].name !== exports.name ||
              call.arguments[1].type !== "ObjectExpression") continue;
          for (const entry of call.arguments[1].properties) {
            if (entry.value?.type === "ArrowFunctionExpression" && entry.value.params.length === 0 &&
                entry.value.body.type === "Identifier") {
              identifiers.push(entry.value.body);
              exported.set(entry.key.name ?? entry.key.value, entry.value.body);
            }
          }
          if (call.arguments[2]?.type === "ObjectExpression") {
            for (const entry of call.arguments[2].properties) {
              if (entry.value?.type === "FunctionExpression" || entry.value?.type === "ArrowFunctionExpression") {
                functions.push(entry.value);
                exported.set(entry.key.name ?? entry.key.value, entry.value);
              }
            }
          }
        }
        modules.push({ id: property.key.name ?? property.key.value, fn, identifiers, functions, exported, imports });
      }
    }
  }
  return modules;
}

function importedCallIdentity(modules, fn, callee) {
  if (callee?.type === "SequenceExpression" && callee.expressions.length === 2 &&
      callee.expressions[0].value === 0) callee = callee.expressions[1];
  if (callee?.type !== "MemberExpression" || callee.computed || callee.object.type !== "Identifier") return null;
  const owner = modules.find((module) => module.fn.start < fn.start && module.fn.end > fn.end);
  const imported = owner?.imports.get(callee.object.name);
  return imported ? `${imported}:${callee.property.name}` : null;
}

// Resolve `helper.x(...)` to the function that the imported module exports as `x`,
// provided that module lives in the same bundle.
function importedCallFunction(modules, fn, callee) {
  const identity = importedCallIdentity(modules, fn, callee);
  if (!identity) return null;
  const separator = identity.lastIndexOf(":");
  const owners = modules.filter((module) => module.id === identity.slice(0, separator));
  if (owners.length !== 1) return null;
  const target = owners[0].exported.get(identity.slice(separator + 1));
  if (target?.type !== "Identifier") return target ?? null;
  const declarations = owners[0].fn.body.body.filter(
    (statement) => statement.type === "FunctionDeclaration" && statement.id.name === target.name,
  );
  return declarations.length === 1 ? declarations[0] : null;
}

module.exports = { webpackModules, importedCallIdentity, importedCallFunction };
