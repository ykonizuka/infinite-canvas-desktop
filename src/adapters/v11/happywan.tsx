import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

/** 阿里云 HappyWan 异步视频脚本（DashScope 风格 submit + tasks poll；仅纯文本，不发送未经确认的参考素材字段）。 */
export const happywanScripts: CallScript[] = [
    {
        id: "happywan-video",
        name: "阿里云 HappyWan 视频（异步）",
        description: "POST /api/v1/services/aigc/video-generation/video-synthesis，随后 GET /api/v1/tasks/{task_id}。仅纯文本生成；不支持参考图/视频/音频。",
        capability: "video",
        logo: "/icons/happywan.svg",
        source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, taskId, options, baseUrl, apiKey, utils } = params;
// 服务地址兼容：仅域名、带 /api/v1、或完整 synthesis 地址；也保留额外部署子路径。
const rawBase = String(baseUrl || "").trim().replace(/\/+$/, "");
let apiRoot;
try {
    const parsed = new URL(rawBase);
    if (!/^https?:$/.test(parsed.protocol)) throw new Error("protocol");
    let prefix = parsed.pathname.replace(/\/+$/, "");
    prefix = prefix.replace(/\/services\/aigc\/video-generation\/video-synthesis$/i, "").replace(/\/tasks(?:\/.*)?$/i, "").replace(/\/api\/v\d+$/i, "");
    apiRoot = parsed.origin + prefix + "/api/v1";
} catch {
    throw new Error("HappyWan 渠道服务地址无效，请填写 https://cn-beijing.maas.qianwenaiapi.com、.../api/v1 或完整 video-synthesis 地址。");
}
const authorization = { Authorization: "Bearer " + String(apiKey || "") };
if (taskId) {
    const response = await utils.request({
        method: "get",
        url: apiRoot + "/tasks/" + encodeURIComponent(String(taskId)),
        headers: authorization,
    });
    const rootPayload = response && typeof response === "object" ? response : {};
    const output = rootPayload.output || (rootPayload.data && rootPayload.data.output) || rootPayload;
    const status = String(output.task_status || output.status || "").trim().toUpperCase();
    if (status === "PENDING" || status === "RUNNING") return { status: "pending" };
    if (status === "SUCCEEDED") {
        const result = output.result && typeof output.result === "object" ? output.result : {};
        const url = output.video_url || output.url || result.video_url || result.url;
        if (!url) return { status: "failed", message: "HappyWan 任务已完成但未返回视频地址；output 字段：" + Object.keys(output).join(", ") };
        return { status: "completed", result: { url: String(url) }, videoId: String(taskId) };
    }
    if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN") {
        const detail = output.message || output.error_message || output.error || output.code || "";
        const text = typeof detail === "string" ? detail : JSON.stringify(detail);
        return { status: "failed", message: "HappyWan 任务状态 " + status + (text ? "：" + text.slice(0, 300) : "") };
    }
    throw new Error("HappyWan 任务状态无法识别：" + (status || "(空)") + "；output 字段：" + Object.keys(output).join(", "));
}
if ((images && images.length) || (videos && videos.length) || (audios && audios.length)) {
    throw new Error("HappyWan 异步视频脚本当前仅支持纯文本生成，不支持参考图片、参考视频或参考音频。");
}
const settings = options || {};
const resolution = settings.resolution ? String(settings.resolution).trim().toUpperCase() : "1080P";
const ratio = typeof settings.ratio === "string" && settings.ratio.trim() ? settings.ratio.trim() : "adaptive";
const secondsNumber = Number(settings.seconds);
const duration = Number.isFinite(secondsNumber) && secondsNumber > 0 ? secondsNumber : 5;
const audio = typeof settings.generateAudio === "boolean" ? settings.generateAudio : true;
const body = {
    model: String(model || "happywan"),
    input: { prompt: String(prompt || "") },
    parameters: {
        reference_task_type: "auto",
        resolution,
        ratio,
        duration,
        audio,
    },
};
const created = await utils.request({
    method: "post",
    url: apiRoot + "/services/aigc/video-generation/video-synthesis",
    headers: {
        ...authorization,
        "Content-Type": "application/json",
        "X-DashScope-Async": "enable",
    },
    data: body,
});
const createdRoot = created && typeof created === "object" ? created : {};
const createdOutput = createdRoot.output || (createdRoot.data && createdRoot.data.output) || createdRoot;
const id = createdOutput.task_id || createdRoot.task_id;
if (!id) throw new Error("HappyWan 创建任务未返回 output.task_id；响应字段：" + Object.keys(createdRoot).join(", "));
return { id: String(id) };`),
    },
];
