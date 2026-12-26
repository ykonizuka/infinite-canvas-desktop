import type { CanvasNodeContentProps } from "@infinite-canvas/plugin-sdk";

/**
 * Read-only compatibility presentation for canvas nodes saved by v0.20 as type:"config".
 * v1.1 removed this node type; keeping the node and showing its prompt/parameters preserves old projects without
 * pretending the legacy generation controls are still executable.
 */
export function LegacyConfigContent({ ctx }: CanvasNodeContentProps) {
    const node = ctx.node as unknown as { title?: string; metadata?: Record<string, unknown> };
    const meta = node.metadata || {};
    const text = (key: string) => (typeof meta[key] === "string" ? (meta[key] as string) : "");
    const mode = text("generationMode") || "配置";
    const model = text("model").split("::").pop() || "";
    const prompt = text("prompt") || text("composerContent") || text("content") || "";
    const summary = Object.entries(meta)
        .filter(([key, value]) => !["prompt", "composerContent", "content", "model", "generationMode", "status", "errorDetails", "metadata"].includes(key) && value !== "" && value !== undefined && value !== null)
        .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join(" · ");
    const detail = text("errorDetails");
    return (
        <div className="flex h-full w-full flex-col overflow-hidden rounded-[18px] border border-dashed p-3 text-left text-[11px] leading-4" style={{ borderColor: "var(--canvas-node-stroke, #3f3f46)", color: "var(--canvas-node-text, #d4d4d8)" }}>
            <div className="mb-1 flex shrink-0 items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide opacity-70">
                <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-600 dark:text-amber-300">旧版配置 · 只读</span>
                <span>{mode}</span>
            </div>
            {node.title ? <div className="mb-1 shrink-0 truncate text-xs font-semibold">{node.title}</div> : null}
            {model ? <div className="mb-1 shrink-0 truncate opacity-70">模型：{model}</div> : null}
            {prompt ? <div className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words rounded bg-black/5 p-1.5 opacity-85 dark:bg-white/5">{prompt.slice(0, 1200)}</div> : <div className="opacity-50">（旧版生成配置，无提示词正文）</div>}
            {summary ? <div className="mt-1 shrink-0 truncate text-[10px] opacity-60" title={summary}>{summary}</div> : null}
            {detail ? <div className="mt-1 shrink-0 truncate text-[10px] text-red-500" title={detail}>{detail}</div> : null}
        </div>
    );
}
