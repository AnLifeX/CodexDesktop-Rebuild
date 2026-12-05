#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  ZH_CN_FORCED_OVERRIDES,
  ZH_CN_TRANSLATIONS,
  catalogAssetReader,
  locateTargets,
  patchCatalogSource,
} = require("./patch-zh-cn-catalog");
const { collectAssetDescriptors, extractCatalogMessages } = require("./audit-zh-cn-catalog");

let currentDescriptors;
function descriptorsFor(assetsDir) {
  return currentDescriptors ??= collectAssetDescriptors(assetsDir).descriptors;
}

test("adds missing messages, preserves upstream translations, and applies explicit corrections", () => {
  const fixture = [
    'import{n as e}from"./runtime.js";',
    "var t,n,r,decoy;",
    "e((()=>{",
    "t=`备用`,n=`团队`,",
    'decoy={"voice.existing":`不要修改`},',
    'r={"voice.existing":`上游翻译`,"voice.override":`旧翻译`}',
    "}))();",
    "export{r as default,t as greeting,n as kKSGje};",
  ].join("");
  const translations = new Map([
    ["voice.existing", "新翻译"],
    ["voice.override", "纠正翻译"],
    ["voice.added", "新增翻译"],
  ]);
  const overrides = new Map([["voice.override", "纠正翻译"]]);
  const first = patchCatalogSource(fixture, translations, overrides);

  assert.equal(first.replacements.length, 2);
  assert.match(first.code, /decoy=\{"voice\.existing":`不要修改`\}/);
  assert.match(first.code, /"voice\.existing":`上游翻译`/);
  assert.match(first.code, /"voice\.override":`纠正翻译`/);
  assert.match(first.code, /"voice\.added":`新增翻译`/);

  const second = patchCatalogSource(first.code, translations, overrides);
  assert.equal(second.code, first.code);
  assert.equal(second.replacements.length, 0);
});

test("fails closed when the default catalog export is missing", () => {
  assert.throws(
    () =>
      patchCatalogSource(
        "var a={};export{a as other};",
        new Map(),
      ),
    /Expected one zh-CN default export binding/,
  );
});

test("localizes Worktrees navigation and page heading while preserving page translations", () => {
  const source = 'var c;c={"settings.nav.worktrees.v2":`Worktrees`,"settings.section.worktrees.v2":`Worktrees`,"settings.worktrees.row.title":`工作树`};export{c as default}';
  const first = patchCatalogSource(source);
  const catalog = extractCatalogMessages(first.code);
  for (const id of ["settings.nav.worktrees.v2", "settings.section.worktrees.v2", "settings.worktrees.row.title"]) {
    assert.equal(catalog.get(id), "工作树");
  }
  assert.equal(catalog.get("codex.commandMenuTitle.newProject"), "新建项目…");
  assert.equal(patchCatalogSource(first.code).replacements.length, 0);
});

test("localizes device storage and cleanup with counts and irreversible deletion warnings", () => {
  const source = 'var c;c={"settings.section.storage":`存储空间`};export{c as default}';
  const first = patchCatalogSource(source);
  const catalog = extractCatalogMessages(first.code);
  assert.equal(catalog.get("settings.section.storage"), "存储空间");
  assert.equal(catalog.get("settings.storage.thisDevice"), "此设备");
  assert.equal(catalog.get("settings.storage.category.worktrees"), "工作树");
  assert.equal(catalog.get("settings.storage.cleanup.review"), "查看");
  for (const [id, parameters] of [
    ["settings.storage.measuredTotal", ["size"]],
    ["settings.storage.cleanup.days", ["days"]],
    ["settings.storage.cleanup.selection", ["count", "subagents"]],
    ["settings.storage.cleanup.result", ["deleted", "skipped", "failed"]],
  ]) {
    for (const parameter of parameters) assert.ok(catalog.get(id).includes(`{${parameter}}`), `${id}: ${parameter}`);
  }
  const confirmation = catalog.get("settings.storage.cleanup.confirmBody");
  assert.ok(confirmation.includes("{count, plural, one {# 个聊天} other {# 个聊天}}"));
  assert.ok(confirmation.includes("永久删除") && confirmation.includes("子代理") && confirmation.includes("无法撤销"));
  assert.ok(catalog.get("settings.storage.cleanup.warningWithSize").includes("无法恢复"));
  assert.ok(catalog.get("settings.storage.cleanup.recheckError").includes("未删除任何内容"));
  assert.equal(patchCatalogSource(first.code).replacements.length, 0);
});

test("translation specs cover current voice settings and shortcut messages", () => {
  const assetsDir = path.join(
    __dirname,
    "..",
    "src",
    "win",
    "_asar",
    "webview",
    "assets",
  );
  const required = new Map();
  for (const { id: messageId, defaultMessage } of descriptorsFor(assetsDir)) {
    if (messageId.startsWith("codex.command.realtimeVoice") ||
        messageId.startsWith("codex.commandDescription.realtimeVoice") ||
        messageId.startsWith("settings.general.realtimeVoice") ||
        messageId === "settings.general.microphoneInput.description" || messageId === "settings.voice.general") {
      required.set(messageId, defaultMessage);
    }
  }

  // Voice commands and picker messages can move into independent chunks.
  for (const id of [
    "codex.command.realtimeVoice.endCall",
    "settings.general.realtimeVoice.choose",
    "settings.general.realtimeVoiceHotkey.label",
    "settings.general.realtimeVoiceScreenContext.label",
    "settings.voice.general",
  ]) assert.ok(required.has(id), `missing current voice message: ${id}`);
  for (const [messageId, defaultMessage] of required) {
    assert.ok(
      ZH_CN_TRANSLATIONS.has(messageId),
      `missing zh-CN translation: ${messageId} (${defaultMessage})`,
    );
  }
});

test("translation specs cover fork-from-older-turn action labels", () => {
  const assetsDir = path.join(
    __dirname,
    "..",
    "src",
    "win",
    "_asar",
    "webview",
    "assets",
  );
  const required = new Map();
  for (const { id, defaultMessage } of descriptorsFor(assetsDir)) {
    if (/^localConversation\.forkFromOlderTurnDialog\.(?:local\.(?:label|workspaceLabel)|worktree\.label)$/.test(id)) required.set(id, defaultMessage);
  }

  assert.equal(required.size, 3, "expected all current fork action labels");
  for (const [messageId, defaultMessage] of required) {
    assert.ok(
      ZH_CN_TRANSLATIONS.has(messageId),
      `missing zh-CN translation: ${messageId} (${defaultMessage})`,
    );
  }
  assert.equal(
    ZH_CN_TRANSLATIONS.get(
      "localConversation.forkFromOlderTurnDialog.local.workspaceLabel",
    ),
    "使用此工作区",
  );
  assert.equal(
    ZH_CN_TRANSLATIONS.get(
      "localConversation.forkFromOlderTurnDialog.worktree.label",
    ),
    "使用新工作树",
  );
});

test("translation specs cover the queued-message side-chat action", () => {
  const assetsDir = path.join(
    __dirname,
    "..",
    "src",
    "win",
    "_asar",
    "webview",
    "assets",
  );
  const descriptors = [];
  for (const { id, defaultMessage } of descriptorsFor(assetsDir)) {
    if (id === "composer.queuedMessage.openInSideChat") descriptors.push([null, id, defaultMessage]);
  }

  // Upstream can bundle the same descriptor into several chunks.
  assert.ok(descriptors.length >= 1, "expected the queued side-chat action");
  assert.ok(descriptors.every(([, , message]) => message === "Open in side chat"));
  assert.equal(
    ZH_CN_TRANSLATIONS.get(descriptors[0][1]),
    "在侧边聊天中打开",
  );
});

test("translation specs cover the confirmed visible UI gaps", () => {
  const expected = new Map([
    ["inbox.automations.createWithCodex", "使用 Codex 创建"],
    ["projectSetup.createLocalProject.sourceFoldersLabel", "源文件夹"],
  ]);
  const assetsDir = path.join(
    __dirname,
    "..",
    "src",
    "win",
    "_asar",
    "webview",
    "assets",
  );
  const currentIds = new Set();
  for (const { id } of descriptorsFor(assetsDir)) {
    if (expected.has(id)) currentIds.add(id);
  }

  assert.deepEqual([...currentIds].sort(), [...expected.keys()].sort());
  for (const [messageId, translation] of expected) {
    assert.equal(ZH_CN_TRANSLATIONS.get(messageId), translation);
  }
});

test("translation specs cover the model picker and import screenshot gaps", () => {
  const expected = new Map([
    ["settings.nav.archived-chats", "归档聊天"],
    ["codex.profileFooter.hidePet", "隐藏虚拟宠物"],
    ["codex.profileFooter.showPet", "显示虚拟宠物"],
    ["composer.mode.local.reasoning.max.label", "最高"],
    ["composer.mode.local.reasoning.ultra.label", "超强"],
    ["composer.modelPicker.modelList.open.ariaLabel", "选择模型"],
    ["composer.modelPicker.modelList.heading", "选择模型"],
    [
      "composer.modelChangeDuringConversationWarning.v2.toast",
      "在会话中途切换模型会降低性能。为获得最佳体验，请开始新会话，或切换回 {previousModel}。",
    ],
    ["composer.modelPicker.default.label", "默认"],
    ["composer.modelPicker.default.description", "推荐模型组合"],
    ["serviceTier.ultrafast.description", "为时延敏感型任务提供最快响应"],
    ["settings.import.autosync.paused", "同步已暂停。你的内容选择已保存"],
    ["settings.import.autosync.content", "要同步的内容"],
    ["settings.import.autosync.afterImport", "首次导入后可用"],
    ["settings.import.autosync.customize", "自定义"],
  ]);

  for (const [messageId, translation] of expected) {
    assert.equal(ZH_CN_TRANSLATIONS.get(messageId), translation);
  }

  const fixture =
    'var c;c={"composer.mode.local.reasoning.max.label":`Max`,' +
    '"composer.mode.local.reasoning.ultra.label":`Ultra`};export{c as default};';
  const first = patchCatalogSource(fixture);
  const catalog = extractCatalogMessages(first.code);
  for (const [messageId, translation] of expected) {
    assert.equal(catalog.get(messageId), translation);
  }
  assert.equal(patchCatalogSource(first.code).replacements.length, 0);
});

test("plan mode uses 计划 while subscription plans keep 套餐", () => {
  const expected = new Map([
    ["composer.placeholder.plan", "描述你的任务以生成计划…"],
    ["composerTips.planMode.action", "创建计划"],
    ["implementPlanRequest.editedPlanError", "无法使用已编辑的计划，请重试"],
    ["localConversation.planSummary.closeSidePanel", "关闭计划侧边栏"],
    ["localConversation.planSummary.download", "下载计划"],
    ["localConversation.planSummary.openInSidePanel", "在侧边栏中打开计划"],
    ["localConversation.planSummary.title", "计划"],
    [
      "settings.general.experimentalFeatures.requestUserInput.description",
      "允许 Codex 在计划模式之外提问。更改仅适用于新对话串",
    ],
  ]);
  for (const [id, translation] of expected) {
    assert.equal(ZH_CN_TRANSLATIONS.get(id), translation, id);
    assert.equal(ZH_CN_FORCED_OVERRIDES.get(id), translation, id);
  }
  assert.equal(ZH_CN_FORCED_OVERRIDES.has("settings.usage.plan.title"), false);
});

test("legacy sidebar delete translations do not override upstream wording", () => {
  assert.equal(ZH_CN_TRANSLATIONS.get("sidebarElectron.deleteThread"), "删除聊天");
  assert.equal(
    ZH_CN_TRANSLATIONS.get("sidebarElectron.deleteThreadConfirmAction"),
    "确认",
  );
  assert.equal(
    ZH_CN_TRANSLATIONS.get("sidebarElectron.deleteThreadError"),
    "删除聊天失败",
  );
  assert.equal(ZH_CN_FORCED_OVERRIDES.has("sidebarElectron.deleteThread"), false);
  assert.equal(
    ZH_CN_FORCED_OVERRIDES.has("sidebarElectron.deleteThreadConfirmAction"),
    false,
  );
  assert.equal(
    ZH_CN_FORCED_OVERRIDES.has("sidebarElectron.deleteThreadError"),
    false,
  );
});

test("conditional notices preserve consequences, dynamic values, and rich-text actions", () => {
  const expected = new Map([
    ["feedback.dialog.uploadUnconfirmedMessage", /再次发送可能会产生重复记录/],
    ["safetyBuffering.retryDialogHistoryDescription", /文件更改或其他已执行的操作都会保留/],
    ["composer.computerUseAppApproval.disclosure", /控制截图是否用于训练/],
    ["plugins.incentive.hostIdentityMismatch", /不领取奖励直接安装/],
    ["codex.writingBlock.confirmClosePendingEdits", /待处理的编辑/],
    ["codex.writingBlock.library.syncError", /<retry>重试<\/retry>/],
    ["libraryNext.delete.fileDescription", /<bold>\{fileName\}<\/bold>.*30 天后永久删除/],
    ["libraryNext.delete.folderDescription", /\{name\}.*所有文件和子文件夹.*永久删除/],
    ["libraryNext.delete.filesTitle", /\{count, plural, one \{删除文件？\} other \{删除这些文件？\}\}/],
    ["plugins.incentive.workspaceCreditsAdded", /\{credits, plural, one \{# 点额度\} other \{# 点额度\}\}/],
    ["sidebarElectron.usageAlert.windowResetDateTime", /\{date\}.*\{time\}/],
    ["browser.auth.error.accountDeactivated", /<helpLink>帮助中心<\/helpLink>/],
    ["shareDialog.thread.copiedToast.publicResponseDescription", /任何拥有此链接的人/],
    ["realtimeVoice.reasoningNotice.useLight", /轻度推理/],
  ]);
  for (const [id, pattern] of expected) {
    assert.match(ZH_CN_TRANSLATIONS.get(id) ?? "", pattern, id);
  }
  for (const suffix of ["category", "summary", "recommendedStep", "handoff.category", "handoff.recommendedStep"]) {
    const id = `localConversation.guidedDiagnostics.${suffix}`;
    const translation = ZH_CN_TRANSLATIONS.get(id) ?? "";
    assert.match(translation, /\{category, select,/);
    for (const branch of ["network", "auth", "permissions", "workspace_setup", "sandbox_approval", "quota_rate_limit", "platform_incident", "unknown", "other"]) {
      assert.ok(translation.includes(`${branch} {`), `${id}: missing ${branch}`);
    }
  }
});

test("translation specs cover the confirmed keyboard shortcut rows", () => {
  const expected = new Map([
    ["codex.command.git.createBranch", "创建分支"],
    ["codex.commandDescription.git.createBranch", "打开分支创建选项"],
    ["codex.command.git.createDraftPullRequest", "创建草稿 PR"],
    [
      "codex.commandDescription.git.createDraftPullRequest",
      "打开草稿 PR 创建选项",
    ],
    ["codex.command.git.createPullRequest", "创建 PR"],
    ["codex.commandDescription.git.createPullRequest", "打开 PR 创建选项"],
    ["codex.command.git.mergePullRequest", "合并 PR"],
    ["codex.commandDescription.git.mergePullRequest", "打开 PR 合并选项"],
    ["codex.command.git.openPullRequest", "在 GitHub 上打开 PR"],
    [
      "codex.commandDescription.git.openPullRequest",
      "打开与当前聊天关联的 PR",
    ],
    ["codex.command.redoAppAction", "重做上一步操作"],
    [
      "codex.commandDescription.redoAppAction",
      "重做最近撤销的应用操作",
    ],
    ["codex.command.settings", "设置"],
    ["codex.commandDescription.settings", "打开 {appName} 设置"],
    ["codex.command.undoAppAction", "撤销上一步操作"],
    ["codex.commandDescription.undoAppAction", "撤销最近一次应用操作"],
    ["codex.command.composer.openProjectPicker", "打开项目选择器"],
    [
      "codex.commandDescription.composer.openProjectPicker",
      "打开当前输入框的项目选择器",
    ],
    ["codex.command.composer.startDictation", "开始听写"],
    [
      "codex.commandDescription.composer.startDictation",
      "在当前输入框中开始听写",
    ],
    ["codex.command.globalDictationHold", "听写快捷键"],
    ["codex.commandDescription.globalDictationHold", "按住开始听写，松开结束。双击可免按听写，再按一下结束。"],
    ["codex.command.globalDictationSingleTap", "单击听写"],
    ["codex.commandDescription.globalDictationSingleTap", "单击开始或停止听写"],
    ["codex.command.composer.startVoiceMode", "切换语音模式"],
    [
      "codex.commandDescription.composer.startVoiceMode",
      "开始或停止语音聊天",
    ],
    ["codex.command.composer.submit", "发送消息"],
    [
      "codex.commandDescription.composer.submit",
      "发送当前输入框中的消息",
    ],
    ["codex.command.composer.toggleFastMode", "切换快速模式"],
    [
      "codex.commandDescription.composer.toggleFastMode",
      "在当前输入框中开启或关闭快速模式",
    ],
    ["codex.command.composer.togglePlanMode", "切换规划模式"],
    [
      "codex.commandDescription.composer.togglePlanMode",
      "在当前输入框中开启或关闭规划模式",
    ],
    ["codex.command.composer.toggleWorktreeMode", "切换本地/工作树"],
    [
      "codex.commandDescription.composer.toggleWorktreeMode",
      "将当前输入框切换到本地模式或新工作树",
    ],
    ["codex.command.copyConversationMarkdown", "复制为 Markdown"],
    [
      "codex.commandDescription.copyConversationMarkdown",
      "将当前聊天复制为 Markdown",
    ],
    ["codex.command.searchChats", "切换聊天…"],
    ["codex.commandDescription.searchChats", "搜索并切换到聊天"],
  ]);
  const assetsDir = path.join(
    __dirname,
    "..",
    "src",
    "win",
    "_asar",
    "webview",
    "assets",
  );
  const currentIds = new Set();
  for (const { id } of descriptorsFor(assetsDir)) {
    if (expected.has(id)) currentIds.add(id);
  }

  const dictationVariants = [
    ["codex.command.composer.startDictation", "codex.commandDescription.composer.startDictation"],
    ["codex.command.globalDictationHold", "codex.commandDescription.globalDictationHold",
      "codex.command.globalDictationSingleTap", "codex.commandDescription.globalDictationSingleTap"],
  ];
  const dictationIds = new Set(dictationVariants.flat());
  assert.deepEqual(
    [...expected.keys()].filter(id => !dictationIds.has(id) && !currentIds.has(id)),
    [],
    "current shortcut rows must retain their translations",
  );
  assert.ok(dictationVariants.some(ids => ids.every(id => currentIds.has(id))),
    "expected a complete composer or global dictation command group");
  for (const [messageId, translation] of expected) {
    assert.equal(ZH_CN_TRANSLATIONS.get(messageId), translation);
  }
});

test("remaining application messages cover settings, library, usage, and tool cards", () => {
  const expected = new Map([
    ["settings.automations.destination.newChatEachRun", "每次运行新建聊天"],
    ["settings.import.syncCategory.hooks", "钩子（Hooks）"],
    ["settings.chatGpt.security.password.advancedProtectionDescription", "启用高级账户安全保护期间，密码登录不可用"],
    ["libraryNext.items.relativeActivity", "{opened, select, true {{time}前打开} other {{time}前修改}}"],
    ["settings.usage.subscriptionSharing.apps.limitLabel", "{app} 的每周限额：{limit, number, percent}"],
    ["chatgpt.automation.nextRun", "下次运行：{nextRunAt, date, ::MMMd} {nextRunAt, time, short}"],
    ["widgets.hermes.elicitation.toolApproval.title", "{agentName} 需要你的许可才能继续"],
    ["widgets.audioPlayer.skipForward", "前进 {seconds} 秒"],
    ["review.fileSource.copyRepoRelativePathButton", "复制相对于仓库的路径"],
  ]);
  for (const [id, translation] of expected) {
    assert.equal(ZH_CN_TRANSLATIONS.get(id), translation, id);
  }
  for (const [id, argument, branches] of [
    ["consumerUsage.series.recordedSource", "key", ["automation", "realtime_voice", "vscode", "unknown", "other"]],
    ["consumerUsage.series.turnTrigger", "trigger", ["automation_heartbeat_scheduled", "send_user_message_async_question", "persistent_mode", "unknown", "other"]],
  ]) {
    const translation = ZH_CN_TRANSLATIONS.get(id) ?? "";
    assert.ok(translation.startsWith(`{${argument}, select,`), id);
    for (const branch of branches) assert.ok(translation.includes(`${branch} {`), `${id}: ${branch}`);
    assert.ok(translation.includes("other {{key}}"), `${id}: preserve unknown values`);
  }
});

test("patches the extracted Windows zh-CN catalog in memory", () => {
  const targets = locateTargets("win");
  assert.equal(targets.length, 1);
  const source = fs.readFileSync(targets[0].path, "utf8");
  const options = { readAsset: catalogAssetReader(targets[0].path) };
  const localized = patchCatalogSource(source, undefined, undefined, options).code;
  const before = extractCatalogMessages(source, undefined, options);
  const after = extractCatalogMessages(localized, undefined, options);
  for (const [messageId, translation] of ZH_CN_TRANSLATIONS) {
    const expected = before.has(messageId)
      ? (ZH_CN_FORCED_OVERRIDES.get(messageId) ?? before.get(messageId))
      : translation;
    assert.equal(
      after.get(messageId),
      expected,
      `catalog has an unexpected localized message: ${messageId}`,
    );
  }
});

test("standard patch pipeline applies catalog messages before menu patches", () => {
  const patchAll = fs.readFileSync(path.join(__dirname, "patch-all.js"), "utf8");
  assert.match(patchAll, /"patch-zh-cn-catalog\.js"/);
  assert.ok(
    patchAll.indexOf('"patch-i18n.js"') <
      patchAll.indexOf('"patch-zh-cn-catalog.js"'),
  );
  assert.ok(
    patchAll.indexOf('"patch-zh-cn-catalog.js"') <
      patchAll.indexOf('"patch-native-menu-i18n.js"'),
  );
});

function webpackFixture(messages, id = "locale") {
  return 'export const __webpack_modules__={' + id + '(e){e.exports=JSON.parse(' + JSON.stringify(JSON.stringify(messages)) + ')}};';
}

test("patches webpack JSON catalogs and audits the same messages without changing other modules", () => {
  const source = webpackFixture({ existing: "保留", override: "旧值" }).replace("}};", '} ,decoy(e){e.exports="untouched"}};');
  const translations = new Map([["existing", "不要覆盖"], ["override", "纠正"], ["added", "引号\"反斜线\\换行\n"]]);
  const first = patchCatalogSource(source, translations, new Map([["override", "纠正"]]));
  assert.equal(first.replacements.length, 2);
  assert.ok(first.code.includes('decoy(e){e.exports="untouched"}'));
  assert.deepEqual([...extractCatalogMessages(first.code)], [["existing", "保留"], ["override", "纠正"], ["added", translations.get("added")]]);
  assert.equal(patchCatalogSource(first.code, translations).code, first.code);
  assert.throws(() => patchCatalogSource('export const __webpack_modules__={a(e){e.exports=JSON.parse(' + JSON.stringify('{"x":"a","x":"b"}') + ')}};'), /duplicate/);
});

test("follows the zh-CN chunk and module binding and rejects ambiguous locales", () => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "zh-binding-"));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  const asyncDir = path.join(assets, "async");
  fs.mkdirSync(asyncDir, { recursive: true });
  try {
    const loader = 'var locales={"../locales/zh-CN.json":function(){return r.e(123).then(r.t.bind(r,"locale",19))}};';
    fs.writeFileSync(path.join(asyncDir, "loader.js"), loader);
    const target = path.join(asyncDir, "123.hash.js");
    fs.writeFileSync(target, webpackFixture({ title: "简体中文" }));
    fs.writeFileSync(path.join(asyncDir, "456.hash.js"), webpackFixture({ title: "繁體中文" }));
    assert.deepEqual(locateTargets("win", root), [{ platform: "win", path: target }]);
    fs.writeFileSync(path.join(asyncDir, "duplicate-loader.js"), loader);
    assert.throws(() => locateTargets("win", root), /Expected one zh-CN locale binding, found 2/);
    fs.unlinkSync(path.join(asyncDir, "duplicate-loader.js"));
    fs.writeFileSync(target, webpackFixture({ title: "错误模块" }, "other"));
    assert.throws(() => locateTargets("win", root), /Expected one webpack catalog export, found 0/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("patches 26.1120 gzip catalogs through the zh-CN loader without touching shared keys", () => {
  const zlib = require("node:zlib");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "zh-gzip-"));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  const asyncDir = path.join(assets, "async");
  const localesDir = path.join(assets, "locales");
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.mkdirSync(localesDir, { recursive: true });
  try {
    const keysFile = path.join(localesDir, "keys.k1.json.codex-gzip");
    fs.writeFileSync(keysFile, zlib.gzipSync(JSON.stringify(["existing", "override"])));
    fs.writeFileSync(path.join(localesDir, "zh-CN.keys.k1.v1.json.codex-gzip"), zlib.gzipSync(JSON.stringify(["保留", "旧值"])));
    const keysBefore = fs.readFileSync(keysFile);
    fs.writeFileSync(
      path.join(asyncDir, "loader.js"),
      'var locales={"../locales/zh-CN.json":function(){return i.e(547807).then(i.bind(i,"F4or"))}};',
    );
    const target = path.join(asyncDir, "547807.hash.js");
    fs.writeFileSync(
      target,
      'export const __rspack_esm_ids=[547807];export const __webpack_modules__={F4or(e,o,s){s.a(e,async function(e,a){try{async function t(e){return(await fetch(s.p+e)).json()}s.r(o);let[e,c]=await Promise.all([t("assets/locales/keys.k1.json.codex-gzip"),t("assets/locales/zh-CN.keys.k1.v1.json.codex-gzip")]);o.default=Object.fromEntries(e.map((e,o)=>[e,c[o]])),a()}catch(e){a(e)}},1)}};',
    );
    assert.deepEqual(locateTargets("win", root), [{ platform: "win", path: target }]);
    const options = { readAsset: catalogAssetReader(target) };
    const translations = new Map([["existing", "不要覆盖"], ["override", "纠正"], ["added", "新增\"引号"]]);
    const source = fs.readFileSync(target, "utf8");
    const first = patchCatalogSource(source, translations, new Map([["override", "纠正"]]), options);
    assert.deepEqual(first.replacements.map(({ messageId, status }) => [messageId, status]), [["override", "updated"], ["added", "added"]]);
    assert.match(first.code, /o\.default=Object\.assign\(Object\.fromEntries\(e\.map\(\(e,o\)=>\[e,c\[o\]\]\)\),JSON\.parse\(/);
    assert.deepEqual(
      [...extractCatalogMessages(first.code, undefined, options)],
      [["existing", "保留"], ["override", "纠正"], ["added", "新增\"引号"]],
    );
    const second = patchCatalogSource(first.code, translations, new Map([["override", "纠正"]]), options);
    assert.equal(second.code, first.code);
    assert.equal(second.replacements.length, 0);
    assert.deepEqual(fs.readFileSync(keysFile), keysBefore);
    assert.throws(() => patchCatalogSource(source, translations), /requires an asset reader/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("locates 26.1201 gzip zh-CN catalogs bound through an arrow require", () => {
  const zlib = require("node:zlib");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "zh-gzip-arrow-"));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  const asyncDir = path.join(assets, "async");
  const localesDir = path.join(assets, "locales");
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.mkdirSync(localesDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(localesDir, "keys.k1.json.codex-gzip"), zlib.gzipSync(JSON.stringify(["existing"])));
    fs.writeFileSync(path.join(localesDir, "zh-CN.keys.k1.v1.json.codex-gzip"), zlib.gzipSync(JSON.stringify(["保留"])));
    fs.writeFileSync(
      path.join(asyncDir, "loader.js"),
      'var locales={"../locales/zh-CN.json":function(){return i.e(547807).then(()=>i("F4or"))}};',
    );
    const target = path.join(asyncDir, "547807.hash.js");
    fs.writeFileSync(
      target,
      'export const __rspack_esm_ids=[547807];export const __webpack_modules__={F4or(e,o,s){s.a(e,async function(e,a){try{async function t(e){return(await fetch(s.p+e)).json()}s.r(o);let[e,c]=await Promise.all([t("assets/locales/keys.k1.json.codex-gzip"),t("assets/locales/zh-CN.keys.k1.v1.json.codex-gzip")]);o.default=Object.fromEntries(e.map((e,o)=>[e,c[o]])),a()}catch(e){a(e)}},1)}};',
    );
    assert.deepEqual(locateTargets("win", root), [{ platform: "win", path: target }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
