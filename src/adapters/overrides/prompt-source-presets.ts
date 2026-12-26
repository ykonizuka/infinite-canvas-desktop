import { nanoid } from "nanoid";

/**
 * Desktop M1a build injection: built-in remote prompt-source presets are disabled.
 * Online sources are an explicit opt-in feature; before that feature is implemented the desktop ships an empty local
 * library (or a future license-cleared local snapshot) and never requests raw.githubusercontent.com automatically.
 */
export type PromptSource = {
    id: string;
    name: string;
    url: string;
    homepage: string;
    enabled: boolean;
    builtIn: boolean;
};

export const PROMPT_REGISTRY_HOMEPAGE = "https://github.com/yukkcat/image-prompts";

export function createPromptSource(source?: Partial<PromptSource>): PromptSource {
    return {
        id: source?.id?.trim() || nanoid(),
        name: source?.name?.trim() || "",
        url: source?.url?.trim() || "",
        homepage: source?.homepage?.trim() || "",
        enabled: source?.enabled ?? true,
        builtIn: source?.builtIn ?? false,
    };
}

export const DEFAULT_PROMPT_SOURCES: PromptSource[] = [];
