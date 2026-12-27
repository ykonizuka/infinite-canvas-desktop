#!/usr/bin/env node
/** Reproducible 0.5.0-beta.1 (M4) desktop patches for the official v1.1.0 workbench/server source. */
const fs = require("node:fs");
const path = require("node:path");

function applyM4Patches(sourceRoot, overrideDir, replaceOnce) {
    const wb = path.join(sourceRoot, "packages", "workbench", "src");
    const layout = path.join(wb, "components", "layout");
    // Desktop-only storage relocation card inside the official Local Storage settings page (hidden without preload bridge).
    fs.copyFileSync(path.join(overrideDir, "local-storage-relocation-card.tsx"), path.join(layout, "local-storage-relocation-card.tsx"));
    const localStoragePage = path.join(layout, "config-local-storage.tsx");
    replaceOnce(localStoragePage, 'import "./config-local-storage.css";\n', 'import "./config-local-storage.css";\nimport { LocalStorageRelocationCard } from "./local-storage-relocation-card";\n', "M4 local-storage card import");
    replaceOnce(localStoragePage,
        '        <div className="storage-overview settings-network generation-workspace-controls space-y-4" aria-busy={loading}>\n            {error &&',
        '        <div className="storage-overview settings-network generation-workspace-controls space-y-4" aria-busy={loading}>\n            <LocalStorageRelocationCard />\n            {error &&',
        "M4 local-storage card insertion");

    // Built-in HappyWan async video script + automatic capability/script detection + icon.
    fs.copyFileSync(path.join(overrideDir, "happywan.tsx"), path.join(sourceRoot, "packages", "model-runtime", "src", "call-scripts", "happywan.ts"));
    const iconDir = path.join(sourceRoot, "packages", "workbench", "public", "icons"); fs.mkdirSync(iconDir, { recursive: true });
    fs.copyFileSync(path.join(overrideDir, "happywan.svg"), path.join(iconDir, "happywan.svg"));
    const builtin = path.join(sourceRoot, "packages", "model-runtime", "src", "call-scripts", "builtin.ts");
    replaceOnce(builtin, 'import { agnesScripts } from "./agnes.js";\n', 'import { agnesScripts } from "./agnes.js";\nimport { happywanScripts } from "./happywan.js";\n', "M4 happywan import");
    replaceOnce(builtin, '    ...agnesScripts,\n', '    ...agnesScripts,\n    ...happywanScripts,\n', "M4 happywan registration");
    const modelUtils = path.join(wb, "lib", "model-utils.ts");
    replaceOnce(modelUtils, 'const VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "hailuo", "seedance", "vidu", "runway", "luma", "pixverse", "gemini-omni", "即梦", "可灵", "海螺"];', 'const VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "hailuo", "seedance", "vidu", "runway", "luma", "pixverse", "gemini-omni", "happywan", "即梦", "可灵", "海螺"];', "M4 happywan capability guess");
    replaceOnce(modelUtils, '    if (capability === "video" && /grok.*video/i.test(name)) return "grok-video-generations";\n', '    if (capability === "video" && /grok.*video/i.test(name)) return "grok-video-generations";\n    if (capability === "video" && /happywan/i.test(name)) return "happywan-video";\n', "M4 happywan default script");

    // HappyWan channel template (fills name/baseUrl and presets model happywan → happywan-video; user supplies their own key).
    const sponsors = path.join(wb, "constant", "channel-sponsors.ts");
    replaceOnce(sponsors, 'export type ChannelSponsor = {\n', 'import type { ChannelModel } from "@infinite-canvas/shared/channels";\n\nexport type ChannelSponsor = {\n', "M4 sponsor model type import");
    replaceOnce(sponsors, '    logo: string;\n};', '    logo: string;\n    models?: ChannelModel[];\n};', "M4 sponsor preset models field");
    replaceOnce(sponsors, 'export const channelSponsors: ChannelSponsor[] = [\n', 'export const channelSponsors: ChannelSponsor[] = [\n    { id: "aliyun-happywan", name: "阿里云 HappyWan", description: "HappyWan 异步视频 · 自定义渠道模板", baseUrl: "https://cn-beijing.maas.qianwenaiapi.com/api/v1", website: "https://www.aliyun.com/product/bailian", logo: "/icons/happywan.svg", models: [{ name: "happywan", capability: "video", scriptId: "happywan-video" }] },\n', "M4 happywan sponsor entry");
    const channelsConfig = path.join(layout, "config-channels.tsx");
    replaceOnce(channelsConfig,
        '    const applySponsor = (sponsor: ChannelSponsor) => {\n        if (!selectedChannel) return;\n        const current = useConfigStore.getState().config.channels.find((channel) => channel.id === selectedChannel.id) ?? selectedChannel;\n        updateChannel({ ...current, name: sponsor.name, baseUrl: sponsor.baseUrl });\n        toast.success(`当前已切换到「${sponsor.name}」赞助商渠道`, { ...workbenchMessageOptions.success, id: "channel-sponsor" });\n    };',
        '    const applySponsor = (sponsor: ChannelSponsor) => {\n        if (!selectedChannel) return;\n        const current = useConfigStore.getState().config.channels.find((channel) => channel.id === selectedChannel.id) ?? selectedChannel;\n        const preset = sponsor.models ?? [];\n        let groups = current.groups;\n        if (preset.length) {\n            const first = current.groups[0] ?? createModelGroup({ name: "默认分组" });\n            const merged = [...first.models, ...preset.filter((model) => !first.models.some((item) => item.name === model.name))];\n            groups = current.groups.length ? current.groups.map((group, index) => index === 0 ? { ...first, models: normalizeChannelModels(merged) } : group) : [createModelGroup({ name: "默认分组", models: merged })];\n        }\n        updateChannel({ ...current, name: sponsor.name, baseUrl: sponsor.baseUrl, groups });\n        if (groups[0]) useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: current.id, groupId: groups[0].id } });\n        toast.success(preset.length ? `已套用「${sponsor.name}」模板，请填写 API Key；可在模型列表查看或更换调用脚本。` : `当前已切换到「${sponsor.name}」赞助商渠道`, { ...workbenchMessageOptions.success, id: "channel-sponsor" });\n    };',
        "M4 sponsor template apply");
    replaceOnce(channelsConfig,
        '                        {selectedChannel ? <FadeContent key={`${selectedChannel.id}:${groupId ?? ""}`} y={5} duration={0.18} className="h-full min-h-0">',
        '                        {selectedChannel ? <FadeContent key={`${selectedChannel.id}:${newChannel ? "new" : (groupId ?? "")}`} y={5} duration={0.18} className="h-full min-h-0">',
        "M4 keep new-channel panel mounted while API key draft creates default group");

    // New-channel manual model entry (works without pulling models) + API key draft preserved before adding.
    const editor = path.join(layout, "channel-editor-panel.tsx");
    replaceOnce(editor,
        '    const addModels = (names: string[]) => {\n        const current = useConfigStore.getState().config.channels.find((item) => item.id === channel.id)!;\n        onChange({ ...current, groups: current.groups.map((item) => item.id === groupId ? { ...item, models: [...item.models, ...names.filter((name) => !item.models.some((model) => model.name === name)).map(detectChannelModel)] } : item) });\n        setSearch("");\n    };\n    const addManual = () => {\n        if (!manual) return;\n        addModels([manual]);\n        setManual("");\n    };',
        '    const addModels = (names: string[]) => {\n        const current = useConfigStore.getState().config.channels.find((item) => item.id === channel.id)!;\n        const target = current.groups.find((item) => item.id === groupId);\n        if (!target) return;\n        const keyPatch = keyDraft !== undefined ? { apiKey: keyDraft, hasApiKey: Boolean(keyDraft) } : {};\n        onChange({ ...current, groups: current.groups.map((item) => item.id === groupId ? { ...item, ...keyPatch, models: [...item.models, ...names.map((name) => name.trim()).filter((name) => name && !item.models.some((model) => model.name === name)).map(detectChannelModel)] } : item) });\n        if (keyDraft !== undefined) setKeyDraft(undefined);\n        setSearch("");\n    };\n    const addManual = () => {\n        const name = manual.trim();\n        if (!name) return;\n        addModels([name]);\n        setManual("");\n    };\n    const addNewChannelModels = () => {\n        const name = manual.trim();\n        if (!name) return;\n        const current = useConfigStore.getState().config.channels.find((item) => item.id === channel.id);\n        if (!current) return;\n        const existing = current.groups.find((item) => item.id === groupId) ?? current.groups[0];\n        const target = existing ?? createModelGroup({ name: "默认分组" });\n        const keyPatch = keyDraft !== undefined ? { apiKey: keyDraft, hasApiKey: Boolean(keyDraft) } : {};\n        const additions = [name].filter((item) => !target.models.some((model) => model.name === item)).map(detectChannelModel);\n        const nextGroup = { ...target, ...keyPatch, models: [...target.models, ...additions] };\n        const groups = existing ? current.groups.map((item) => item.id === target.id ? nextGroup : item) : [...current.groups, nextGroup];\n        onChange({ ...current, groups });\n        setKeyDraft(undefined);\n        setManual("");\n        setSearch("");\n        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: current.id, groupId: nextGroup.id } });\n    };',
        "M4 channel manual model add with key draft flush");
    replaceOnce(editor,
        '                        <div className="flex flex-wrap items-end gap-3">\n                            {keyField}\n                            {formatControl}\n                            {fetchControl}\n                        </div>\n                        {sponsors}',
        '                        <div className="flex flex-wrap items-end gap-3">\n                            {keyField}\n                            {formatControl}\n                            {fetchControl}\n                        </div>\n                        <div className="rounded-lg border border-dashed border-(--channel-line) p-3" data-desktop-channel-manual>\n                            <div className="text-xs font-semibold">手动添加模型</div>\n                            <p className="mt-1 mb-2 text-xs leading-5 text-(--channel-secondary)">有些服务商不提供模型列表拉取，或新模型尚未加入列表。可直接输入任意模型名称（例如阿里云 HappyWan 的「happywan」），添加后可继续编辑用途并选择调用脚本；无需依赖拉取成功。</p>\n                            <div className="flex flex-wrap items-center gap-2">\n                                <SettingsInput className="settings-network-field min-w-0 flex-1" aria-label="手动输入新渠道模型名称" value={manual} onChange={(event) => setManual(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) addNewChannelModels(); }} placeholder="输入模型名称，例如 happywan" />\n                                <SettingsButton type="button" className="shrink-0" variant="ghost" disabled={!manual.trim()} onClick={addNewChannelModels}><Plus aria-hidden className="size-4" />增加模型</SettingsButton>\n                            </div>\n                        </div>\n                        {sponsors}',
        "M4 new-channel manual model UI");
    // Root location module is copied by the desktop TypeScript build itself; only UI/runtime patches live here.
}
module.exports = { applyM4Patches };
