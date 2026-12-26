/**
 * Desktop M1a build injection: analytics is disabled in both code and runtime config.
 * The official analytics module injects third-party scripts only when IDs are configured; the desktop baseline
 * removes those loaders entirely so no configuration accident can cause external requests.
 */
export function initAnalytics(): void {
    // intentionally disabled in the desktop build
}

export function trackPageview(_path: string): void {
    // intentionally disabled in the desktop build
}
