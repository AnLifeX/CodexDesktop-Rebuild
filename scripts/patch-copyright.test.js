#!/usr/bin/env node
const assert = require("node:assert/strict");
const test = require("node:test");
const {
  OLD_COPYRIGHT_HTML,
  NEW_COPYRIGHT_HTML,
  patchCopyrightSource,
} = require("./patch-copyright");

test("patches the Webpack escaped About copyright", () => {
  const source = 'const html=`<div class="copyright">\\xa9 OpenAI</div>`;';
  const result = patchCopyrightSource(source);
  assert.ok(result.code.includes(NEW_COPYRIGHT_HTML));
  assert.equal(patchCopyrightSource(result.code).status, "already");
});

test("patches the newer inline About-window copyright exactly once", () => {
  const source = `const html=\`<section>${OLD_COPYRIGHT_HTML}</section>\`;`;
  const first = patchCopyrightSource(source);
  assert.equal(first.status, "patched");
  assert.equal(first.patches.length, 1);
  assert.ok(first.code.includes(NEW_COPYRIGHT_HTML));
  assert.equal(patchCopyrightSource(first.code).status, "already");
});

test("keeps the legacy copyright property target", () => {
  const source = "app.setAboutPanelOptions({copyright:`© OpenAI`})";
  const result = patchCopyrightSource(source);
  assert.equal(result.status, "patched");
  assert.match(result.code, /copyright:`© OpenAI · Rebuilt by AnLifeX`/);
});

test("patches the 26.1212 hoisted copyright binding", () => {
  const source = 'let a="\xa9 OpenAI",b=`<div class="credits">${a}</div>`;panel({copyright:a});';
  const first = patchCopyrightSource(source);
  assert.equal(first.status, "patched");
  assert.equal(first.patches.length, 1);
  assert.match(first.code, /let a="© OpenAI · Rebuilt by AnLifeX"/);
  assert.equal(patchCopyrightSource(first.code).status, "already");
  assert.throws(() => patchCopyrightSource('let a="\xa9 OpenAI";panel({title:a});'), /found 0/);
});

test("fails closed for missing or ambiguous copyright targets", () => {
  assert.throws(() => patchCopyrightSource("const unrelated='OpenAI'"), /exactly 1.*found 0/i);
  assert.throws(
    () => patchCopyrightSource(`const a=\`${OLD_COPYRIGHT_HTML}\`,b=\`${OLD_COPYRIGHT_HTML}\``),
    /exactly 1.*found 2/i,
  );
});
