/**
 * Desktop M1a build injection: online prompt-source refresh is an explicit opt-in feature (not enabled by default).
 * The official automatic scheduler would fetch enabled remote sources at mount time, violating the offline baseline.
 * Manual refresh actions remain available in the official pages; this only disables background scheduling.
 */
export function usePromptSourceScheduler(): void {
    // Intentionally empty in the desktop build until explicit online-source opt-in is implemented (M3/M4).
}
