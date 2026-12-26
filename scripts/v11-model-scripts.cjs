#!/usr/bin/env node
/** Build v1.1 channel model scriptId bindings + imported legacy custom call scripts from the old v0.20 config. */
const crypto = require("node:crypto");
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 8);
const CAP = new Set(["image", "video", "text", "audio"]);

function wrapLegacyScript(source, id, name, capability, origin) {
    // Old v0.20 call scripts were top-level async functions ending with a top-level return. v1.1 executes a `main(context)`
    // function, so wrap the unchanged old body and map its legacy context names to v1.1 utils. No secret is embedded.
    const wrapped = [
        `/** Imported read-only from v0.20 desktop model config (${origin}; capability=${capability}). */`,
        `/** The original protocol implementation is preserved; v1.1 context compatibility shim added by Infinite Canvas Desktop migration. */`,
        `async function main(context) {`,
        `    const { prompt, images, videos, audios, messages, tools, taskId, model, baseUrl, apiKey, systemPrompt, reasoningEffort, signal, utils } = context;`,
        `    const params = context.options || {};`,
        `    const request = utils.request;`,
        `    const sleep = utils.sleep;`,
        `    const poll = utils.poll;`,
        source,
        `}`,
    ].join("\n");
    return { id, name, capability, source: wrapped };
}

function chooseScriptId(channel, model, customId) {
    const name = String(model.name || ""); const cap = model.capability;
    if (model.script) {
        // Agnes Video 2.5 Flash's old protocol is already provided as a maintained v1.1 builtin (agnes-video).
        if (channel.name === "agnes" && name === "agnes-video-2.5-flash" && cap === "video") return { scriptId: "agnes-video", reason: "v1.1 builtin agnes-video (equivalent to legacy custom Agnes video protocol)" };
        return { scriptId: customId, reason: "imported legacy custom script wrapped for v1.1 context" };
    }
    if (cap === "image") {
        if (/gemini|nano[-_ ]?banana/i.test(name)) return { scriptId: "gemini-image", reason: "v1.1 builtin Gemini image protocol" };
        if (/grok.*image/i.test(name)) return { scriptId: "grok-image", reason: "v1.1 builtin Grok image protocol" };
        return { scriptId: "openai-image", reason: "OpenAI-compatible Images API (v1.1 builtin openai-image)" };
    }
    if (cap === "text") {
        if (/deepseek/i.test(name) || /deepseek/i.test(channel.baseUrl || "")) return { scriptId: "openai-chat-text", reason: "DeepSeek/OpenAI-compatible Chat Completions (v1.1 builtin openai-chat-text)" };
        if (channel.name === "agnes" || /agnes-ai\.com/i.test(channel.baseUrl || "")) return { scriptId: "agnes-text", reason: "v1.1 builtin agnes-text (POST /v1/chat/completions)" };
        if (/gemini|nano[-_ ]?banana/i.test(name)) return { scriptId: "gemini-text", reason: "v1.1 builtin Gemini text" };
        if (/claude|anthropic/i.test(name)) return { scriptId: "anthropic-text", reason: "v1.1 builtin Anthropic text" };
        return { scriptId: "openai-text", reason: "v1.1 builtin openai-text (Responses)" };
    }
    if (cap === "video") {
        if (/grok.*video/i.test(name)) return { scriptId: "grok-video-generations", reason: "v1.1 builtin Grok video" };
        return { scriptId: "openai-video", reason: "fallback v1.1 builtin openai-video" };
    }
    if (cap === "audio") return { scriptId: "openai-chat-audio", reason: "v1.1 builtin openai-chat-audio" };
    return { scriptId: undefined, reason: "unsupported capability" };
}

function buildChannelBindings(oldConfig) {
    const channels = []; const customScripts = []; const customByHash = new Map(); const modelsReport = [];
    for (let i = 0; i < (oldConfig.channels || []).length; i++) {
        const ch = oldConfig.channels[i]; if (!ch) continue;
        const id = ch.id || `legacy-channel-${i}`; const models = [];
        for (const m of ch.models || []) {
            if (!m || !m.name || !CAP.has(m.capability)) continue;
            let customId;
            if (typeof m.script === "string" && m.script.trim()) {
                const h = hash(m.script);
                if (!customByHash.has(h)) {
                    const sid = `legacy-${h}`; const script = wrapLegacyScript(m.script, sid, `旧版 ${ch.name || "渠道"} / ${m.name}（${m.capability}）`, m.capability, `${ch.name}/${m.name}`);
                    customByHash.set(h, sid); customScripts.push(script);
                }
                customId = customByHash.get(h);
            }
            const chosen = chooseScriptId(ch, m, customId); const model = { name: m.name, capability: m.capability }; if (chosen.scriptId) model.scriptId = chosen.scriptId;
            models.push(model); modelsReport.push({ channelId: id, channelName: ch.name || "", model: m.name, capability: m.capability, scriptId: chosen.scriptId || null, customScriptImported: Boolean(customId && chosen.scriptId === customId), reason: chosen.reason });
        }
        channels.push({ id, name: ch.name || `渠道 ${i + 1}`, baseUrl: ch.baseUrl || "", groups: [{ id, name: "默认分组", apiKey: typeof ch.apiKey === "string" ? ch.apiKey : "", models }] });
    }
    return { channels, customScripts, modelsReport };
}
module.exports = { buildChannelBindings, wrapLegacyScript };
