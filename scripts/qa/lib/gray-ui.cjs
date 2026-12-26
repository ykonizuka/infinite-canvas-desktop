"use strict";

/**
 * UI action helpers for the v1.1 workbench. Selectors are role/text first;
 * a few opaque-but-stable v1.1 test hooks (aria-label/title) are used where
 * the UI exposes them. No helper here ever reads or prints an API key field.
 */
const fs = require("node:fs");
const path = require("node:path");
const { waitFor, sleep, redactText } = require("./common.cjs");

function reEscape(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function bodyText(session) {
  try { return await session.page.evaluate(() => document.body.innerText); } catch { return ""; }
}

async function hasVisible(locator) {
  try { return (await locator.count()) > 0 && await locator.first().isVisible(); } catch { return false; }
}

async function createTestProject(session, { timeout = 20000 } = {}) {
  await session.goto("/canvas?mode=new");
  await waitFor(async () => /\/canvas\/[A-Za-z0-9_-]+/.test(new URL(session.page.url()).pathname), { timeout, interval: 250, label: "new canvas route" });
  const projectId = new URL(session.page.url()).pathname.split("/").filter(Boolean).pop();
  const file = path.join(session.root, "data-v11", "projects", `${projectId}.json`);
  await waitFor(() => fs.existsSync(file), { timeout: 15000, interval: 250, label: "new project document persisted" });
  await session.uiWait(700);
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  const value = row.value || {};
  return { projectId, title: value.title || "", initialNodeCount: Array.isArray(value.nodes) ? value.nodes.length : 0, initialConnectionCount: Array.isArray(value.connections) ? value.connections.length : 0, file };
}

async function openCreate(session, tabLabel = "图片创作") {
  await session.goto("/create");
  await waitFor(async () => (await session.page.getByRole("tab").count()) > 0, { timeout: 15000, interval: 250, label: "create page tabs" });
  await selectCreateTab(session, tabLabel);
  await session.uiWait(350);
}

async function selectCreateTab(session, tabLabel) {
  const tab = session.page.getByRole("tab", { name: tabLabel, exact: true });
  await tab.waitFor({ state: "visible", timeout: 10000 });
  await tab.click();
  await session.uiWait(300);
}

function modelPickerButton(session) {
  // v1.1 CreateComposer trigger title: "<model>（<channel> / <group>）".
  return session.page.locator('button[title*=" / "]').filter({ visible: true }).first();
}

async function readModelPicker(session) {
  const trigger = modelPickerButton(session);
  await trigger.waitFor({ state: "visible", timeout: 10000 });
  return { title: await trigger.getAttribute("title"), text: (await trigger.innerText()).trim() };
}

async function chooseModel(session, modelName, preferredHint = null) {
  const current = await readModelPicker(session);
  const already = (current.title || "").trim().startsWith(`${modelName}（`) && (!preferredHint || (current.title || "").includes(preferredHint));
  if (already) return { already: true, selected: current.title, optionsCount: null };
  const trigger = modelPickerButton(session);
  await trigger.click();
  const listbox = session.page.getByRole("listbox", { name: "模型列表" });
  await listbox.waitFor({ state: "visible", timeout: 8000 });
  const options = session.page.getByRole("option");
  const texts = (await options.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  let index = -1;
  for (let pass = 0; pass < 2 && index < 0; pass++) {
    for (let i = 0; i < texts.length; i++) {
      const first = texts[i].split(" ")[0];
      if (first !== modelName) continue;
      if (preferredHint && pass === 0 && !texts[i].includes(preferredHint)) continue;
      index = i;
      break;
    }
  }
  if (index < 0) {
    await session.page.keyboard.press("Escape").catch(() => undefined);
    throw new Error(`MODEL_OPTION_NOT_FOUND: ${modelName}${preferredHint ? ` @ ${preferredHint}` : ""}; options=${texts.slice(0, 20).join(" | ")}`);
  }
  await options.nth(index).click();
  await session.uiWait(300);
  const selected = await readModelPicker(session);
  if (!selected.title || !(selected.title.startsWith(`${modelName}（`) || selected.title.startsWith(`${modelName}(`))) {
    throw new Error(`MODEL_SELECT_VERIFY_FAILED: expected ${modelName}, got ${selected.title}`);
  }
  if (preferredHint && !selected.title.includes(preferredHint)) throw new Error(`MODEL_CHANNEL_VERIFY_FAILED: expected hint ${preferredHint}, got ${selected.title}`);
  return { already: false, selected: selected.title, optionsCount: texts.length, selectedOptionText: texts[index] };
}

async function clickExactButton(session, text, { timeout = 5000 } = {}) {
  const re = new RegExp(`^\\s*${reEscape(text)}\\s*$`);
  const candidates = session.page.getByRole("button", { name: re });
  const visible = candidates.filter({ visible: true });
  await waitFor(async () => (await visible.count()) > 0, { timeout, interval: 180, label: `button ${text}` });
  const target = visible.first();
  await target.click();
  await session.uiWait(140);
  return target;
}

async function openParams(session) {
  const btn = session.page.getByRole("button", { name: "生成参数" }).filter({ visible: true }).first();
  await btn.waitFor({ state: "visible", timeout: 8000 });
  await btn.click();
  await session.uiWait(300);
  return btn;
}

async function closeParams(session) {
  await session.page.keyboard.press("Escape").catch(() => undefined);
  await session.uiWait(220);
}

async function summarizeParamButton(session) {
  const btn = session.page.getByRole("button", { name: "生成参数" }).filter({ visible: true }).first();
  return (await btn.innerText()).replace(/\s+/g, " ").trim();
}

async function readPressed(session, text) {
  const re = new RegExp(`^\\s*${reEscape(text)}\\s*$`);
  return session.page.getByRole("button", { name: re }).filter({ visible: true }).evaluateAll((bs) => bs.map((b) => ({ text: (b.innerText || "").trim(), pressed: b.getAttribute("aria-pressed"), dataState: b.getAttribute("data-state") })));
}

async function setImageParams(session, { qualityLabel = "低", scaleLabel = "1K", ratioLabel = "1:1", countLabel = "1 张" } = {}) {
  await openParams(session);
  await clickExactButton(session, qualityLabel);
  const qualityState = await readPressed(session, qualityLabel);
  await clickExactButton(session, scaleLabel);
  const scaleState = await readPressed(session, scaleLabel);
  await clickExactButton(session, ratioLabel);
  const ratioState = await readPressed(session, ratioLabel);
  await clickExactButton(session, countLabel);
  const countState = await readPressed(session, countLabel);
  // Transparent background must remain off. If its switch/checkbox is exposed, record state; do not trigger it.
  const transparent = await session.page.evaluate(() => {
    const labels = [...document.querySelectorAll("label,button,[role='switch']")];
    const hit = labels.find((el) => el.offsetParent !== null && /透明背景/.test(el.textContent || ""));
    if (!hit) return { present: false, checked: null };
    const input = hit.querySelector("input[type='checkbox']") || hit.querySelector("[role='switch']");
    return { present: Boolean(input), checked: input ? (input.type === "checkbox" ? input.checked : input.getAttribute("aria-checked")) : null };
  });
  const summary = await summarizeParamButton(session);
  const inputs = await session.page.locator("input:visible").evaluateAll((els) => els.filter((e) => e.type === "number" || e.type === "text").map((e) => ({ type: e.type, value: e.value })));
  await closeParams(session);
  return { qualityLabel, scaleLabel, ratioLabel, countLabel, qualityState, scaleState, ratioState, countState, transparent, summary, inputs };
}

async function setVideoParams(session, { resolutionLabel = "480p", ratioLabel = "16:9", seconds = 5 } = {}) {
  await openParams(session);
  await clickExactButton(session, resolutionLabel);
  const resolutionState = await readPressed(session, resolutionLabel);
  await clickExactButton(session, ratioLabel);
  const ratioState = await readPressed(session, ratioLabel);
  const slider = session.page.locator('[role="slider"][aria-label="视频秒数"]').filter({ visible: true }).first();
  await slider.waitFor({ state: "visible", timeout: 6000 });
  await slider.focus();
  await session.page.keyboard.press("Home");
  await session.uiWait(160);
  let currentText = await slider.getAttribute("aria-valuetext");
  let current = Number((currentText || "").match(/(\d+)/)?.[1] ?? NaN);
  let steps = 0;
  while (Number.isFinite(current) && current < seconds && steps < 40) {
    await session.page.keyboard.press("ArrowRight");
    await session.uiWait(60);
    currentText = await slider.getAttribute("aria-valuetext");
    current = Number((currentText || "").match(/(\d+)/)?.[1] ?? NaN);
    steps++;
  }
  const inputs = await session.page.locator("input:visible").evaluateAll((els) => els.filter((e) => e.type === "number" || e.type === "text").map((e) => ({ type: e.type, value: e.value })));
  const summary = await summarizeParamButton(session);
  await closeParams(session);
  return { resolutionLabel, ratioLabel, requestedSeconds: seconds, sliderValueText: currentText, sliderValue: current, stepsFromMin: steps, resolutionState, ratioState, inputs, summary };
}

async function fillPrompt(session, prompt) {
  const editor = session.page.locator('[contenteditable="true"]').filter({ visible: true }).first();
  await editor.waitFor({ state: "visible", timeout: 10000 });
  await editor.click();
  try {
    await editor.fill(prompt);
  } catch {
    await session.page.keyboard.press("Control+A");
    await session.page.keyboard.insertText(prompt);
  }
  await session.uiWait(250);
  const text = await editor.innerText();
  if (!text.includes(prompt)) throw new Error("PROMPT_INPUT_NOT_CONFIRMED");
  return { chars: prompt.length };
}

async function clickGenerate(session) {
  const btn = session.page.getByRole("button", { name: "生成", exact: true }).filter({ visible: true }).last();
  await btn.waitFor({ state: "visible", timeout: 8000 });
  const enabled = await btn.isEnabled();
  if (!enabled) throw new Error("GENERATE_BUTTON_DISABLED");
  await btn.click();
  return { clicked: true, at: new Date().toISOString() };
}

async function setCreatePreference(session, patch) {
  return session.page.evaluate((patchObj) => {
    const key = "infinite-canvas-v1:ai_config_store";
    const raw = localStorage.getItem(key);
    if (!raw) return { ok: false, reason: "PREF_STORE_MISSING" };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { ok: false, reason: "PREF_STORE_UNPARSEABLE" }; }
    const cfg = parsed?.state?.config;
    if (!cfg) return { ok: false, reason: "PREF_CONFIG_MISSING" };
    const before = {};
    for (const k of Object.keys(patchObj)) before[k] = cfg[k];
    Object.assign(cfg, patchObj);
    const after = {};
    for (const k of Object.keys(patchObj)) after[k] = cfg[k];
    localStorage.setItem(key, JSON.stringify(parsed));
    return { ok: true, before, after };
  }, patch);
}

async function readCreatePreferences(session) {
  return session.page.evaluate(() => {
    const key = "infinite-canvas-v1:ai_config_store";
    try {
      const cfg = JSON.parse(localStorage.getItem(key) || "{}")?.state?.config || {};
      return { videoGenerateAudio: cfg.videoGenerateAudio ?? null, videoWatermark: cfg.videoWatermark ?? null, videoMode: cfg.videoMode ?? null, imageModel: cfg.imageModel ?? null, videoModel: cfg.videoModel ?? null };
    } catch { return { error: "pref-read-failed" }; }
  });
}

/**
 * The v1.1 create page has no audio/watermark controls in its video params panel.
 * To request silent/no-watermark at the API level, patch the isolated profile's
 * persisted AI preferences at document-start on subsequent navigations. This is
 * a client preference change in the disposable QA profile only; no upstream call.
 */
async function applyCreatePreferences(session, patch) {
  await session.goto("/canvas");
  await session.uiWait(350);
  await session.page.addInitScript(({ key, patchObj }) => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const cfg = parsed?.state?.config;
      if (!cfg) return;
      Object.assign(cfg, patchObj);
      localStorage.setItem(key, JSON.stringify(parsed));
    } catch { /* ignore malformed preference store */ }
  }, { key: "infinite-canvas-v1:ai_config_store", patchObj: patch });
  await session.page.reload({ waitUntil: "domcontentloaded" });
  await session.uiWait(900);
  return readCreatePreferences(session);
}

async function openSettings(session) {
  if (!new URL(session.page.url()).pathname.startsWith("/canvas")) await session.goto("/canvas");
  await waitFor(async () => (await bodyText(session)).includes("画布库"), { timeout: 12000, interval: 250, label: "canvas library" }).catch(() => null);
  const settingsBtn = session.page.getByRole("button", { name: "配置", exact: true }).filter({ visible: true }).first();
  await settingsBtn.waitFor({ state: "visible", timeout: 8000 });
  await settingsBtn.click();
  const dialog = session.page.getByRole("dialog").filter({ visible: true }).first();
  await waitFor(async () => (await dialog.count()) > 0 && (await dialog.innerText()).includes("设置"), { timeout: 8000, interval: 200, label: "settings dialog" });
  return dialog;
}

async function closeSettings(session) {
  await session.page.keyboard.press("Escape").catch(() => undefined);
  await session.uiWait(250);
  if (await hasVisible(session.page.getByRole("dialog").filter({ hasText: "设置" }))) {
    const close = session.page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).filter({ visible: true }).first();
    if (await close.count()) await close.click().catch(() => undefined);
  }
  await session.uiWait(200);
}

/** Read-only: open channels in settings and collect model -> call script as shown by the UI. */
async function collectChannelScripts(session) {
  await session.goto("/canvas");
  await session.uiWait(800);
  const dialog = await openSettings(session);
  const channelsTab = dialog.getByRole("tab", { name: "渠道", exact: true });
  if (await channelsTab.count()) await channelsTab.click();
  else { const b = dialog.getByRole("button", { name: "渠道", exact: true }).first(); if (await b.count()) await b.click(); }
  await session.uiWait(500);
  const navSel = '[role="dialog"] button[title][aria-current]';
  const readNav = async () => session.page.locator(navSel).evaluateAll((bs) => bs.map((b, i) => ({
    index: i, title: b.title || "",
    isChannel: Boolean(b.nextElementSibling && b.nextElementSibling.querySelector('button[aria-label^="删除渠道 "]')),
    isGroup: Boolean(b.nextElementSibling && b.nextElementSibling.querySelector('button[aria-label^="删除分组 "]')),
  })));
  const channels = [];
  let nav = await readNav();
  const channelNav = nav.filter((n) => n.isChannel);
  for (const ch of channelNav) {
    nav = await readNav();
    const chNow = nav.filter((n) => n.isChannel).find((n) => n.title === ch.title) || nav.find((n) => n.index === ch.index);
    if (!chNow) continue;
    await session.page.locator(navSel).nth(chNow.index).click();
    await session.uiWait(350);
    nav = await readNav();
    const groups = nav.filter((n) => n.isGroup);
    const groupResults = [];
    const targets = groups.length ? groups : [{ title: "", index: null }];
    for (const grp of targets) {
      if (grp.index !== null) {
        nav = await readNav();
        const grpNow = nav.filter((n) => n.isGroup).find((n) => n.title === grp.title) || nav.find((n) => n.index === grp.index);
        if (!grpNow) continue;
        await session.page.locator(navSel).nth(grpNow.index).click();
        await session.uiWait(250);
      }
      const triggers = session.page.locator('[role="dialog"] button[aria-label$="选择调用方式"]').filter({ visible: true });
      const models = await triggers.evaluateAll((bs) => bs.map((b) => ({
        model: String(b.getAttribute("aria-label") || "").replace(/\s*选择调用方式$/, ""),
        script: b.getAttribute("title") || "",
        shownText: (b.innerText || "").replace(/\s+/g, " ").trim(),
      })));
      const paramsVisible = (await dialog.innerText()).includes("API Key");
      groupResults.push({ group: grp.title, models, apiKeyFieldVisible: paramsVisible });
    }
    channels.push({ name: ch.title, groups: groupResults });
  }
  await closeSettings(session);
  return channels;
}

async function collectModelOptions(session, tabLabel) {
  await openCreate(session, tabLabel);
  const trigger = modelPickerButton(session);
  await trigger.click();
  const listbox = session.page.getByRole("listbox", { name: "模型列表" });
  await listbox.waitFor({ state: "visible", timeout: 8000 });
  const texts = (await session.page.getByRole("option").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  await session.page.keyboard.press("Escape");
  await session.uiWait(180);
  return texts;
}

module.exports = {
  bodyText,
  hasVisible,
  createTestProject,
  openCreate,
  selectCreateTab,
  readModelPicker,
  chooseModel,
  openParams,
  closeParams,
  summarizeParamButton,
  setImageParams,
  setVideoParams,
  fillPrompt,
  clickGenerate,
  setCreatePreference,
  applyCreatePreferences,
  readCreatePreferences,
  openSettings,
  closeSettings,
  collectChannelScripts,
  collectModelOptions,
};
