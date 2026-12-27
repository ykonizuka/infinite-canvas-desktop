import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CheckCircle2, CircleAlert, FolderPen, HardDrive, LoaderCircle, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import { formatStorageBytes } from "@workbench/lib/local-storage-utils";

type StorageStatus = { state?: string; stage?: string; message?: string; fromRoot?: string; toRoot?: string; completedAt?: string; failedAt?: string };
type StorageState = { available?: boolean; currentRoot?: string; plannedBytes?: number; plannedFiles?: number; status?: StorageStatus | null; error?: { message?: string } };
type StorageBridge = {
    getState: () => Promise<StorageState>;
    chooseLocation: () => Promise<{ ok: boolean; canceled?: boolean; target?: string; error?: { message?: string } }>;
    relocateTo: (target: string) => Promise<{ ok: boolean; pending?: boolean; error?: { message?: string } }>;
    dismissStatus: () => Promise<{ ok: boolean }>;
};

function storageBridge(): StorageBridge | undefined {
    return (window as unknown as { __infiniteDesktopStorage?: StorageBridge }).__infiniteDesktopStorage;
}

/** Desktop-only card: shown in the official v1.1 Local Storage settings page; hidden without the Electron preload bridge. */
export function LocalStorageRelocationCard() {
    const [bridge, setBridge] = useState<StorageBridge | null>(null);
    const [state, setState] = useState<StorageState | null>(null);
    const [target, setTarget] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [starting, setStarting] = useState(false);

    useEffect(() => {
        const b = storageBridge(); if (!b) return;
        setBridge(b); let cancelled = false;
        void b.getState().then((next) => { if (!cancelled) setState(next); }).catch(() => { if (!cancelled) setError("暂时无法读取存储位置信息，请重新打开设置后重试。"); });
        return () => { cancelled = true; };
    }, []);

    if (!bridge) return null;
    const currentRoot = state?.currentRoot || "";
    const status = state?.status || null;
    const choose = async () => {
        if (busy || starting) return; setBusy(true); setError("");
        try {
            const result = await bridge.chooseLocation();
            if (!result.ok) setError(result.error?.message || "无法选择新的存储位置，请重试。");
            else if (!result.canceled && result.target) setTarget(result.target);
        } catch { setError("无法打开目录选择窗口，请重试。"); } finally { setBusy(false); }
    };
    const confirm = async () => {
        if (!target || busy || starting) return; setBusy(true); setError("");
        try {
            const result = await bridge.relocateTo(target);
            if (!result.ok) { setError(result.error?.message || "无法开始迁移，请检查目标位置后重试。"); setTarget(null); return; }
            setTarget(null); setStarting(true);
        } catch { setError("无法开始迁移，请稍后重试。"); } finally { setBusy(false); }
    };
    const dismiss = async () => { try { await bridge.dismissStatus(); setState((prev) => prev ? { ...prev, status: null } : prev); } catch { /* best effort */ } };

    return <>
        <section data-desktop-storage-card aria-label="本地存储位置" className="rounded-xl border border-(--storage-line) p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                    <h3 className="m-0 flex items-center gap-2 text-sm font-semibold"><HardDrive aria-hidden className="size-4" />存储位置 <span className="rounded border border-(--storage-line) px-1.5 py-0.5 text-[10px] font-normal text-(--storage-secondary)">桌面版</span></h3>
                    <p className="mt-2 mb-0 text-xs leading-5 text-(--storage-secondary)">全部本地数据保存在下面的应用根目录中。更改位置时，请选择一个独立文件夹；迁移会在退出后完整复制并校验，成功后原位置保留作备份，确认新位置正常后可自行删除旧备份。</p>
                </div>
                <Button type="button" className="shrink-0" disabled={busy || starting} aria-busy={busy} onClick={() => void choose()}><FolderPen aria-hidden className="size-4" />更改存储位置…</Button>
            </div>
            <dl className="mt-4 mb-0 grid gap-2 text-sm">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1"><dt className="shrink-0 text-xs text-(--storage-secondary)">当前位置</dt><dd className="m-0 min-w-0 break-all font-mono text-xs" data-desktop-storage-current>{currentRoot || "正在读取…"}</dd></div>
                <div className="flex flex-wrap items-baseline gap-x-2"><dt className="shrink-0 text-xs text-(--storage-secondary)">可迁移数据</dt><dd className="m-0 text-xs tabular-nums" data-desktop-storage-bytes>{state ? `${formatStorageBytes(state.plannedBytes || 0)} · ${state.plannedFiles || 0} 个文件` : "正在统计…"}</dd></div>
                {target ? <div className="flex flex-wrap items-baseline gap-x-2"><dt className="shrink-0 text-xs text-(--storage-secondary)">新位置</dt><dd className="m-0 min-w-0 break-all font-mono text-xs" data-desktop-storage-target>{target}</dd></div> : null}
            </dl>
            {error ? <div role="alert" data-desktop-storage-error className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs leading-5 text-red-500"><CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" /><span className="min-w-0 break-words">{error}</span></div> : null}
            {starting ? <div role="status" data-desktop-storage-starting className="mt-3 flex items-center gap-2 rounded-lg border border-(--storage-line) px-3 py-2 text-xs"><LoaderCircle aria-hidden className="size-4 animate-spin" />正在准备迁移并重启应用，请稍候…</div> : null}
            {status?.state === "failed" ? <div role="alert" data-desktop-storage-status="failed" className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs leading-5 text-red-500"><CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" /><span className="min-w-0 flex-1 break-words">{status.message || "上次存储位置迁移失败，原位置数据未改动。"}</span><button type="button" aria-label="关闭迁移错误提示" className="shrink-0 opacity-70 hover:opacity-100" onClick={() => void dismiss()}><X aria-hidden className="size-4" /></button></div> : null}
            {status?.state === "success" ? <div role="status" data-desktop-storage-status="success" className="mt-3 flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-xs leading-5 text-emerald-500"><CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" /><span className="min-w-0 flex-1 break-words">{status.message || "存储位置迁移成功。"} 旧位置备份仍保留，可确认无误后自行删除。</span><button type="button" aria-label="关闭迁移成功提示" className="shrink-0 opacity-70 hover:opacity-100" onClick={() => void dismiss()}><X aria-hidden className="size-4" /></button></div> : null}
            <p className="mt-3 mb-0 flex items-start gap-1.5 text-[11px] leading-4 text-(--storage-secondary)"><ShieldCheck aria-hidden className="mt-0.5 size-3.5 shrink-0" />运行时不会直接移动正在使用的文件：应用退出后由独立助手复制并执行 SHA-256 校验，再切换位置；失败会自动保留并重新打开旧位置。缓存、日志、锁文件和临时会话会重新生成，不纳入备份。</p>
        </section>
        {target ? <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4" role="dialog" aria-modal="true" aria-label="确认迁移本地存储位置" data-desktop-storage-confirm>
            <div className="w-full max-w-lg rounded-xl border border-(--storage-line) bg-(--background, #17191f) p-5 shadow-2xl">
                <h3 className="m-0 text-base font-semibold">确认更改本地存储位置？</h3>
                <p className="mt-3 mb-0 break-words text-sm leading-6">将把当前全部本地数据迁移到新位置并自动重启；迁移成功后原位置数据保留作备份，确认新位置正常后可自行删除旧备份。</p>
                <div className="mt-3 rounded-lg border border-(--storage-line) px-3 py-2 text-xs"><div className="text-(--storage-secondary)">新位置</div><div className="mt-1 break-all font-mono" data-desktop-storage-confirm-target>{target}</div></div>
                <div className="mt-4 flex justify-end gap-2"><Button type="button" variant="ghost" disabled={busy} onClick={() => { setTarget(null); setError(""); }}>取消</Button><Button type="button" disabled={busy} aria-busy={busy} onClick={() => void confirm()}>{busy ? <LoaderCircle aria-hidden className="size-4 animate-spin" /> : <FolderPen aria-hidden className="size-4" />}确认迁移并重启</Button></div>
            </div>
        </div> : null}
    </>;
}
