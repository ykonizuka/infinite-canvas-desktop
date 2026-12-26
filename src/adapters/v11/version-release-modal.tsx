import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Download, RefreshCw, X } from "lucide-react";

type DesktopUpdateBridge = {
    getState: () => Promise<{ currentVersion?: string; appVersion?: string }>;
    check: () => Promise<{ ok: boolean; currentVersion?: string; latestVersion?: string | null; hasUpdate?: boolean; releaseNotes?: string; error?: { code?: string; message?: string } }>;
    apply: () => Promise<{ ok: boolean; restartRequired?: boolean; error?: { code?: string; message?: string }; status?: UpdateStatus }>;
    status: () => Promise<UpdateStatus>;
    restart: () => Promise<{ ok: boolean }>;
};
type UpdateStatus = { state?: string; stage?: string; message?: string; bytesReceived?: number; bytesTotal?: number | null; messageDetail?: string; error?: { code?: string; message?: string } };
declare global { interface Window { __infiniteDesktopUpdate?: DesktopUpdateBridge } }

type Props = { className?: string; style?: CSSProperties };
const stageLabels: Record<string, string> = { metadata: "解析发布版本", queued: "排队中", downloading: "下载源码", extracting: "解压校验源码", building: "重建 v1.1 本地运行时", validating: "校验候选内核", migrating: "迁移本地数据", smoking: "候选桌面验收", activating: "切换内核版本" };

/**
 * Desktop update entry for the official v1.1 UI. It replaces only the version-popover content; canvas navigation/list UI
 * stays upstream. In the Electron shell the preload exposes the narrow update bridge; standalone CLI/browser mode shows
 * a read-only version panel (no raw.githubusercontent fetch is attempted).
 */
export function VersionReleaseModal({ className, style }: Props) {
    const bridge = typeof window !== "undefined" ? window.__infiniteDesktopUpdate : undefined;
    const [open, setOpen] = useState(false);
    const [current, setCurrent] = useState("v1.1.0");
    const [appVersion, setAppVersion] = useState("");
    const [checking, setChecking] = useState(false);
    const [checked, setChecked] = useState(false);
    const [result, setResult] = useState<{ ok: boolean; latestVersion?: string | null; hasUpdate?: boolean; releaseNotes?: string; error?: { message?: string } } | null>(null);
    const [applying, setApplying] = useState(false);
    const [progress, setProgress] = useState<UpdateStatus | null>(null);
    const [applyOutcome, setApplyOutcome] = useState<"ok" | "failed" | null>(null);
    const [applyMessage, setApplyMessage] = useState("");
    const poll = useRef<ReturnType<typeof setInterval> | null>(null);

    const refreshState = useCallback(async () => {
        if (!bridge) return;
        try { const s = await bridge.getState(); if (s.currentVersion) setCurrent(s.currentVersion); if (s.appVersion) setAppVersion(s.appVersion); } catch { /* bridge unavailable */ }
    }, [bridge]);
    useEffect(() => { if (!bridge) return; void refreshState(); }, [bridge, refreshState]);
    useEffect(() => () => { if (poll.current) clearInterval(poll.current); }, []);

    const openPanel = () => { setOpen(true); void refreshState(); };
    const check = async () => {
        if (!bridge) return;
        setChecking(true); setChecked(false); setResult(null); setApplyOutcome(null); setApplyMessage("");
        try { const r = await bridge.check(); setResult(r); setChecked(true); if (r.currentVersion) setCurrent(r.currentVersion); }
        catch (e) { setResult({ ok: false, error: { message: String((e as Error)?.message || e).slice(0, 200) } }); setChecked(true); }
        finally { setChecking(false); }
    };
    const apply = async () => {
        if (!bridge) return;
        setApplying(true); setApplyOutcome(null); setApplyMessage(""); setProgress(null);
        if (poll.current) clearInterval(poll.current);
        poll.current = setInterval(() => { void bridge.status().then(setProgress).catch(() => undefined); }, 800);
        try {
            const r = await bridge.apply();
            const s = r.status || (await bridge.status().catch(() => null));
            if (s) setProgress(s);
            if (r.ok && s?.state === "done") { setApplyOutcome("ok"); setApplyMessage("内核已下载、重建并通过候选验证，已切换到新版本。请重启应用以生效。"); }
            else { setApplyOutcome("failed"); setApplyMessage((s?.message || r.error?.message || "更新失败，当前内核保持不变").slice(0, 360)); }
        } catch (e) { setApplyOutcome("failed"); setApplyMessage(String((e as Error)?.message || e).slice(0, 360)); }
        finally { setApplying(false); if (poll.current) { clearInterval(poll.current); poll.current = null; } }
    };
    const restart = async () => { if (bridge) await bridge.restart().catch(() => undefined); };

    const latest = result?.latestVersion || "—";
    const label = bridge ? `内核 ${current}` : `v1.1.0`;
    const bytes = progress?.bytesReceived ? `已接收 ${(progress.bytesReceived / 1048576).toFixed(2)} MiB${progress.bytesTotal ? ` / ${(progress.bytesTotal / 1048576).toFixed(2)} MiB` : ""}` : "";
    return (
        <>
            <button type="button" title="内核更新" aria-label="内核更新" data-desktop-v11-update-trigger onClick={openPanel} style={style}
                className={className || "shrink-0 cursor-pointer text-xs font-medium text-stone-500 transition hover:text-stone-950 dark:text-stone-400 dark:hover:text-white"}>{label}</button>
            {open ? (
                <div className="fixed inset-0 z-[1200] grid place-items-center bg-black/50 p-2" role="dialog" aria-modal="true" aria-label="内核更新" onMouseDown={(e) => { if (e.target === e.currentTarget && !applying) setOpen(false); }}>
                    <div data-desktop-v11-update-panel className="relative flex max-h-[min(88vh,680px)] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-stone-200 bg-white p-5 text-stone-900 shadow-2xl dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100">
                        <button type="button" aria-label="关闭" onClick={() => { if (!applying) setOpen(false); }} className="absolute right-3 top-3 grid size-8 cursor-pointer place-items-center rounded text-stone-500 transition hover:bg-stone-100 dark:hover:bg-stone-800"><X className="size-4" /></button>
                        <h2 className="mb-1 text-base font-semibold">内核更新</h2>
                        <p className="mb-4 text-xs leading-5 text-stone-500 dark:text-stone-400">由桌面更新器下载并重建官方内核，旧内核与旧数据在失败时会保留。应用外壳版本：{appVersion || "—"}</p>
                        <div className="mb-4 grid grid-cols-2 gap-3">
                            <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-700"><div className="text-xs text-stone-500 dark:text-stone-400">当前内核</div><div className="mt-1 text-base font-semibold">{current}</div></div>
                            <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-700"><div className="text-xs text-stone-500 dark:text-stone-400">最新内核</div><div className="mt-1 text-base font-semibold">{checked ? latest : "—"}</div></div>
                        </div>
                        {!bridge ? (
                            <div className="rounded-lg border border-stone-200 p-3 text-sm leading-6 text-stone-600 dark:border-stone-700 dark:text-stone-300">当前为独立本地页面模式。内核更新入口仅在 Infinite Canvas 桌面应用内可用。</div>
                        ) : (
                            <div className="space-y-3">
                                <div className="flex flex-wrap items-center gap-2">
                                    <button type="button" data-desktop-v11-update-check disabled={checking || applying} onClick={() => void check()} className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-stone-300 px-3 text-sm font-medium transition hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-stone-600 dark:hover:bg-stone-800">
                                        <RefreshCw className={`size-4 ${checking ? "animate-spin" : ""}`} />{checking ? "检查中..." : "检查更新"}
                                    </button>
                                    {checked && result?.ok && result.hasUpdate ? (
                                        <button type="button" data-desktop-v11-update-apply disabled={applying} onClick={() => void apply()} className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg bg-stone-900 px-3 text-sm font-medium text-white transition hover:bg-stone-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-stone-300">
                                            <Download className="size-4" />{applying ? "下载并重建中..." : "下载并重建内核"}
                                        </button>
                                    ) : null}
                                    {applyOutcome === "ok" ? <button type="button" data-desktop-v11-update-restart onClick={() => void restart()} className="inline-flex h-9 cursor-pointer items-center rounded-lg bg-emerald-600 px-3 text-sm font-medium text-white hover:bg-emerald-700">立即重启</button> : null}
                                </div>
                                {checked && result?.ok && !result.hasUpdate ? <div data-desktop-v11-update-result="latest" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">当前已是最新内核（{current}）。</div> : null}
                                {checked && result?.ok && result.hasUpdate ? <div data-desktop-v11-update-result="available" className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-200">发现新内核版本 {result.latestVersion}（当前 {current}）。{result.releaseNotes ? <div className="mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap text-xs leading-5 opacity-80">{result.releaseNotes.slice(0, 1200)}</div> : null}</div> : null}
                                {checked && result && !result.ok ? <div data-desktop-v11-update-result="check-failed" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200">检查更新失败：{result.error?.message || "请稍后重试"}</div> : null}
                                {applying || progress ? (
                                    <div data-desktop-v11-update-progress className="rounded-lg border border-stone-200 p-3 text-xs leading-5 text-stone-600 dark:border-stone-700 dark:text-stone-300">
                                        <div>阶段：{progress?.stage ? (stageLabels[progress.stage] || progress.stage) : "准备中"}{progress?.state === "failed" ? "（失败）" : progress?.state === "done" ? "（完成）" : ""}</div>
                                        {bytes ? <div>{bytes}</div> : null}
                                        {progress?.message ? <div className="mt-1 break-words opacity-80">{progress.message.slice(0, 360)}</div> : null}
                                    </div>
                                ) : null}
                                {applyOutcome ? <div data-desktop-v11-update-result={applyOutcome} className={applyOutcome === "ok" ? "rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"}>{applyOutcome === "ok" ? `更新成功：${applyMessage}` : `更新失败，当前内核保持不变：${applyMessage}`}</div> : null}
                            </div>
                        )}
                    </div>
                </div>
            ) : null}
        </>
    );
}
