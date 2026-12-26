import { useCallback, useMemo, useState } from "react";
import { App } from "antd";
import { useTranslation } from "react-i18next";
import { APP_VERSION } from "@/constant/env";
import type { ReleaseInfo } from "@/lib/release";

type UpdateCheckResult = {
    ok: boolean;
    currentVersion: string;
    appVersion: string;
    latestVersion: string | null;
    hasUpdate: boolean;
    releaseName?: string;
    releaseNotes: string;
    releaseUrl: string;
    publishedAt: string;
    checkedAt: string;
    error?: { code: string; message: string; httpStatus?: number };
};
type DesktopBridgeWithUpdate = {
    bootstrap?: { coreVersion?: string };
    updateCheck?: () => Promise<UpdateCheckResult>;
};

function compareVersions(latest: string, current: string): boolean {
    const parse = (value: string) => {
        const match = String(value || "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
        return match ? match.slice(1).map(Number) : null;
    };
    const a = parse(latest);
    const b = parse(current);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
}

function releaseFromResult(result: UpdateCheckResult, local: ReleaseInfo[]): ReleaseInfo[] {
    if (!result.ok || !result.latestVersion) return local;
    const lines = result.releaseNotes.split(/\r?\n/).map((line) => line.replace(/^[\s>*#-]+/, "").trim()).filter(Boolean).slice(0, 12);
    const latest: ReleaseInfo = {
        version: result.latestVersion,
        date: (result.publishedAt || "").slice(0, 10),
        items: (lines.length ? lines : [result.releaseName || "新内核版本已发布"]).map((content) => ({ type: "更新", content: content.slice(0, 320) })),
    };
    return [latest, ...local.filter((item) => item.version.replace(/^v/, "") !== result.latestVersion!.replace(/^v/, ""))];
}

/** Desktop build injection: real update check runs in Electron main via GitHub Releases API and returns a structured result. */
export function useVersionCheck() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const localReleases = useMemo<ReleaseInfo[]>(() => __APP_RELEASES__ || [], []);
    const bridge = (window as unknown as { __desktopBridge?: DesktopBridgeWithUpdate }).__desktopBridge;
    const currentCore = bridge?.bootstrap?.coreVersion || APP_VERSION;
    const [open, setOpen] = useState(false);
    const [latestVersion, setLatestVersion] = useState(currentCore);
    const [releases, setReleases] = useState<ReleaseInfo[]>(localReleases);
    const [checking, setChecking] = useState(false);
    const [hasNewVersion, setHasNewVersion] = useState(false);

    const checkLatestRelease = useCallback(
        async (showMessage = false): Promise<boolean> => {
            setChecking(true);
            try {
                if (!bridge?.updateCheck) throw { code: "BRIDGE_UNAVAILABLE", message: "桌面更新接口不可用" };
                const result = await bridge.updateCheck();
                if (!result.ok || !result.latestVersion) {
                    setHasNewVersion(false);
                    setReleases(localReleases);
                    if (showMessage) message.error(`检查更新失败：${result.error?.message || "未知错误"}`);
                    return false;
                }
                setLatestVersion(result.latestVersion);
                setReleases(releaseFromResult(result, localReleases));
                setHasNewVersion(Boolean(result.hasUpdate));
                if (showMessage) {
                    if (result.hasUpdate) message.success(`发现新内核版本 ${result.latestVersion}（当前 ${result.currentVersion}）`);
                    else message.info(`已是最新内核版本 ${result.currentVersion}`);
                }
                return true;
            } catch (error) {
                const reason = (error as { message?: string })?.message || "未知错误";
                setHasNewVersion(false);
                setReleases(localReleases);
                if (showMessage) message.error(`检查更新失败：${reason}`);
                return false;
            } finally {
                setChecking(false);
            }
        },
        [bridge, checking, localReleases, message],
    );
    const openReleaseModal = useCallback(() => {
        setOpen(true);
        void checkLatestRelease(false);
    }, [checkLatestRelease]);
    return { open, setOpen, openReleaseModal, latestVersion, releases, checking, hasNewVersion, checkLatestRelease, offlineNote: t("version.checkFailed") };
}
