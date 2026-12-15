/**
 * `NUWAX_THINKING_CONFIG`: one JSON object describing the current deployment's
 * thinking behaviour — the default effort, the allowed tiers, whether thinking
 * can be turned off, and how an off or a positive tier is spelled on the wire.
 *
 * Fork (nuwax-codex, 2026-12-06, `my-docs/thinking-json-config-plan-2026-12-06.md`).
 * The adapter's reader mirrors the engine's (`codex-rs/model-provider-info/src/
 * thinking_config.rs`): same fields, same words, same cross-field rules, and
 * errors that name the variable and the field path. The engine still runs the
 * provider-layer validation on what reaches it; this side refuses what it can
 * see so a bad object fails at `initialize`, not at the first request.
 *
 * Nothing here infers from endpoints or model names: every wire fact is the
 * operator's statement about this deployment.
 */

/**
 * The effort variable's name, spelled here rather than imported: this module
 * and `CodexEnvConfig` import each other, and a value read across a circular
 * import during module evaluation arrives as `undefined` (that is exactly how
 * `NUWAX_THINKING_CONFIG` once escaped the engine-child strip list).
 */
const NUWAX_MODEL_REASONING_EFFORT_ENV_VAR = "NUWAX_MODEL_REASONING_EFFORT";

/** The legacy thinking switch's name, spelled here for the same reason. */
const NUWAX_DISABLE_THINKING_ENV_VAR = "NUWAX_DISABLE_THINKING";

export const NUWAX_THINKING_CONFIG_ENV_VAR = "NUWAX_THINKING_CONFIG";

/** Positive tiers plus the two intent words. Mirrors the engine's `EFFORT_WORDS`. */
export const EFFORT_WORDS = [
    "vendor_default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
] as const;

/** The engine's `codex_client::ThinkingOff` vocabulary. */
export type ThinkingOffMechanism = "chat_template_kwargs" | "none";
/** The engine's `codex_client::ThinkingEffortStyle` vocabulary. */
export type ThinkingEffortStyle = "adaptive" | "output_config";

export interface ThinkingConfig {
    /** Effort a session uses when the user has not chosen one; `vendor_default` clears the explicit tier. */
    default_effort?: string;
    /** Pins the session to the off intent; the user may not pick another tier while set. */
    force_off?: boolean;
    /** Tiers a request may name on the rig Chat / Anthropic wires. Validates; never picks. */
    reasoning_effort_levels?: string[];
    /** Whether thinking may be turned off on this deployment. */
    reasoning_can_disable?: boolean;
    /** Per exact model id, how an off is spelled on the Chat wire. */
    thinking_off?: Record<string, ThinkingOffMechanism>;
    /** How a positive tier is spelled on the Anthropic wire. */
    thinking_effort_style?: ThinkingEffortStyle;
    /** Overrides the engine's automatic inline-`<think>` handling (a template
     * that prefills the bare opening tag, so the content starts inside the
     * thinking): `true` forces the split, `false` turns every automatic
     * split (prefilled or explicit tag) and the learning off. Unset, the
     * engine learns from the deployment's own streams — the first response
     * with a provider + model + thinking setting passes through, later ones
     * split the thinking from the answer. */
    thinking_inline?: boolean;
}

/** The provider fields the object carries (everything but the two intent fields). */
export type ThinkingProviderFields = Omit<ThinkingConfig, "default_effort" | "force_off">;

const FIELDS = new Set([
    "default_effort", "force_off", "reasoning_effort_levels", "reasoning_can_disable", "thinking_off", "thinking_effort_style", "thinking_inline",
]);
const THINKING_OFF_MECHANISMS = new Set(["chat_template_kwargs", "none"]);
const THINKING_EFFORT_STYLES = new Set(["adaptive", "output_config"]);

function fail(path: string, detail: string): never {
    throw new Error(`Invalid ${NUWAX_THINKING_CONFIG_ENV_VAR}${path}: ${detail}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses and validates the object. Throws with the variable name and the
 * field path on any problem: unknown field, `null`, wrong type, empty tier
 * list, blank model id, illegal word, or a cross-field conflict.
 */
export function parseThinkingConfig(raw: string): ThinkingConfig {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        fail("", `expected a JSON object: ${(error as Error).message}`);
    }
    if (!isRecord(parsed)) {
        fail("", "expected a JSON object");
    }
    for (const key of Object.keys(parsed)) {
        if (!FIELDS.has(key)) {
            fail("", `unknown field \`${key}\`; expected one of ${[...FIELDS].join(", ")}`);
        }
        if (parsed[key] === null) {
            fail(`.${key}`, "null is not a value; omit the field");
        }
    }
    const config: ThinkingConfig = {};
    if (parsed['default_effort'] !== undefined) {
        if (typeof parsed['default_effort'] !== "string") fail(".default_effort", "expected a string");
        const word = parsed['default_effort'] as string;
        if (word.trim() !== word || !EFFORT_WORDS.includes(word as never)) {
            fail(".default_effort", `expected one of ${EFFORT_WORDS.join("/")}`);
        }
        config.default_effort = word;
    }
    if (parsed['force_off'] !== undefined) {
        if (typeof parsed['force_off'] !== "boolean") fail(".force_off", "expected a boolean");
        config.force_off = parsed['force_off'];
    }
    if (parsed['reasoning_effort_levels'] !== undefined) {
        const levels = parsed['reasoning_effort_levels'];
        if (!Array.isArray(levels) || levels.some(level => typeof level !== "string")) {
            fail(".reasoning_effort_levels", "expected an array of strings");
        }
        if (levels.length === 0) {
            fail(".reasoning_effort_levels", "must list at least one tier; omit the field to leave the wire permissive");
        }
        levels.forEach((level, index) => {
            if (level.trim() !== level || level === "") {
                fail(`.reasoning_effort_levels[${index}]`, "tiers must be non-empty and have no surrounding whitespace");
            }
            if (level === "none" || level === "off") {
                fail(`.reasoning_effort_levels[${index}]`, `\`${level}\` is not an effort tier: it says whether thinking can be turned off; use \`reasoning_can_disable\` or \`default_effort\``);
            }
        });
        config.reasoning_effort_levels = [...levels] as string[];
    }
    if (parsed['reasoning_can_disable'] !== undefined) {
        if (typeof parsed['reasoning_can_disable'] !== "boolean") fail(".reasoning_can_disable", "expected a boolean");
        config.reasoning_can_disable = parsed['reasoning_can_disable'];
    }
    if (parsed['thinking_off'] !== undefined) {
        const styles = parsed['thinking_off'];
        if (!isRecord(styles)) fail(".thinking_off", "expected an object mapping model ids to mechanisms");
        const entries = Object.entries(styles);
        // `{}` is a deliberate "no off mechanism on this deployment" (it clears a map a
        // lower layer declared); the engine accepts it too.
        const out: Record<string, ThinkingOffMechanism> = {};
        for (const [model, mechanism] of entries) {
            if (model.trim() === "" || model !== model.trim()) {
                fail(`.thinking_off[${JSON.stringify(model)}]`, "model ids must be non-empty and have no surrounding whitespace");
            }
            if (typeof mechanism !== "string" || !THINKING_OFF_MECHANISMS.has(mechanism)) {
                fail(`.thinking_off[${JSON.stringify(model)}]`, "expected `chat_template_kwargs` or `none`");
            }
            out[model] = mechanism as ThinkingOffMechanism;
        }
        config.thinking_off = out;
    }
    if (parsed['thinking_inline'] !== undefined) {
        if (typeof parsed['thinking_inline'] !== "boolean") fail(".thinking_inline", "expected a boolean");
        config.thinking_inline = parsed['thinking_inline'];
    }
    if (parsed['thinking_effort_style'] !== undefined) {
        const style = parsed['thinking_effort_style'];
        if (typeof style !== "string" || !THINKING_EFFORT_STYLES.has(style)) {
            fail(".thinking_effort_style", "expected `adaptive` or `output_config`");
        }
        config.thinking_effort_style = style as ThinkingEffortStyle;
    }
    // Cross-field rules (same as the engine).
    if (config.reasoning_can_disable === false) {
        if (config.force_off) fail(".force_off", "conflicts with reasoning_can_disable = false: the deployment cannot be turned off");
        if (config.default_effort === "none") fail(".default_effort", "conflicts with reasoning_can_disable = false: the deployment cannot be turned off");
        if (config.thinking_off && Object.keys(config.thinking_off).length > 0) {
            fail(".thinking_off", "conflicts with reasoning_can_disable = false: a mechanism to turn thinking off on a deployment that cannot be turned off");
        }
        // (an empty `thinking_off: {}` names no mechanism and does not conflict)
        if (config.reasoning_effort_levels === undefined) {
            fail(".reasoning_can_disable", "false needs reasoning_effort_levels: the gate that consults it runs only when tiers are declared");
        }
    }
    const levelsForDefault = config.reasoning_effort_levels ?? undefined;
    if (config.default_effort && config.default_effort !== "none" && config.default_effort !== "vendor_default"
        && levelsForDefault && !levelsForDefault.includes(config.default_effort)) {
        fail(".default_effort", `\`${config.default_effort}\` is not in reasoning_effort_levels (${levelsForDefault.join("/")})`);
    }
    if (config.force_off && config.default_effort && config.default_effort !== "none" && config.default_effort !== "vendor_default") {
        fail(".default_effort", "conflicts with force_off = true: the session is pinned to off");
    }
    return config;
}

/** The object from the environment, or undefined when unset. Blank counts as unset. */
export function getEnvThinkingConfig(): ThinkingConfig | undefined {
    const raw = process.env[NUWAX_THINKING_CONFIG_ENV_VAR];
    if (raw === undefined || raw.trim() === "") return undefined;
    return parseThinkingConfig(raw);
}

/** Whether the object carries any provider field. */
export function hasProviderFields(config: ThinkingConfig): boolean {
    return config.reasoning_effort_levels !== undefined
        || config.reasoning_can_disable !== undefined
        || config.thinking_off !== undefined
        || config.thinking_effort_style !== undefined
        || config.thinking_inline !== undefined;
}

/** The provider fields as a plain object for the gateway definition. */
export function providerFieldsOf(config: ThinkingConfig): Partial<ThinkingProviderFields> {
    const out: Partial<ThinkingProviderFields> = {};
    if (config.reasoning_effort_levels !== undefined) out.reasoning_effort_levels = [...config.reasoning_effort_levels];
    if (config.reasoning_can_disable !== undefined) out.reasoning_can_disable = config.reasoning_can_disable;
    if (config.thinking_off !== undefined) out.thinking_off = {...config.thinking_off};
    if (config.thinking_effort_style !== undefined) out.thinking_effort_style = config.thinking_effort_style;
    if (config.thinking_inline !== undefined) out.thinking_inline = config.thinking_inline;
    return out;
}

/** Wire guards for the provider fields, with the engine's wording. */
export function checkThinkingFieldsAgainstWire(
    config: ThinkingProviderFields,
    wireApi: string,
    bridge: string | undefined,
    source: string,
): void {
    const name = (field: string) => (source === "NUWAX_THINKING_CONFIG" ? `${source}.${field}` : source);
    if (config.thinking_off && Object.keys(config.thinking_off).length > 0) {
        if (wireApi !== "chat") {
            throw new Error(`${name("thinking_off")} applies to the chat wire only; this gateway uses "${wireApi}".`);
        }
        if (bridge === "genai" || bridge === "native") {
            throw new Error(`${name("thinking_off")} is implemented by the rig bridge only; unset NUWAX_BRIDGE or set it to "rig".`);
        }
    }
    if (config.thinking_inline === true) {
        if (wireApi !== "chat") {
            throw new Error(`${name("thinking_inline")} applies to the chat wire only; this gateway uses "${wireApi}".`);
        }
        if (bridge === "genai" || bridge === "native") {
            throw new Error(`${name("thinking_inline")} is implemented by the rig bridge only; unset NUWAX_BRIDGE or set it to "rig".`);
        }
    }
    if (config.thinking_effort_style !== undefined) {
        if (wireApi !== "anthropic") {
            throw new Error(`${name("thinking_effort_style")} applies to the anthropic wire only; this gateway uses "${wireApi}".`);
        }
        if (bridge === "genai" || bridge === "native") {
            throw new Error(`${name("thinking_effort_style")} is implemented by the rig bridge only; unset NUWAX_BRIDGE or set it to "rig".`);
        }
    }
}

/**
 * Merges the single-purpose variables with the object, field by field.
 * Same value twice is one setting; two different values throw naming both.
 * Returns the provider fields and the intent fields after the merge.
 */
export function mergeThinkingSources(
    config: ThinkingConfig | undefined,
    legacy: {
        effortLevels?: string[] | undefined;
        thinkingOff?: Record<string, ThinkingOffMechanism> | undefined;
        effort?: string | undefined;
        disableThinking?: boolean | undefined;
    },
): {
    provider: Partial<ThinkingProviderFields>;
    intent: {default_effort?: string; force_off?: boolean};
} {
    const provider: Partial<ThinkingProviderFields> = {};
    const intent: {default_effort?: string; force_off?: boolean} = {};
    const cfg = config ?? {};
    const sameLevels = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));

    if (cfg.reasoning_effort_levels && legacy.effortLevels && !sameLevels(cfg.reasoning_effort_levels, legacy.effortLevels)) {
        throw new Error(
            `NUWAX_REASONING_EFFORT_LEVELS (${legacy.effortLevels.join(",")}) and ${NUWAX_THINKING_CONFIG_ENV_VAR}.reasoning_effort_levels `
            + `(${cfg.reasoning_effort_levels.join(",")}) disagree; unset one of them`,
        );
    }
    const levels = cfg.reasoning_effort_levels ?? legacy.effortLevels;
    if (levels !== undefined) provider.reasoning_effort_levels = levels;

    if (cfg.thinking_off && legacy.thinkingOff) {
        const a = JSON.stringify(Object.entries(cfg.thinking_off).sort());
        const b = JSON.stringify(Object.entries(legacy.thinkingOff).sort());
        if (a !== b) {
            throw new Error(
                `NUWAX_THINKING_OFF_STYLE (${JSON.stringify(legacy.thinkingOff)}) and ${NUWAX_THINKING_CONFIG_ENV_VAR}.thinking_off `
                + `(${JSON.stringify(cfg.thinking_off)}) disagree; unset one of them`,
            );
        }
    }
    const thinkingOff = cfg.thinking_off ?? legacy.thinkingOff;
    if (thinkingOff !== undefined) provider.thinking_off = thinkingOff;

    if (cfg.reasoning_can_disable !== undefined) provider.reasoning_can_disable = cfg.reasoning_can_disable;
    if (cfg.thinking_effort_style !== undefined) provider.thinking_effort_style = cfg.thinking_effort_style;
    if (cfg.thinking_inline !== undefined) provider.thinking_inline = cfg.thinking_inline;

    // (2026-12-14) One merge table with the engine's `merge_effort_intent`
    // (`codex-rs/utils/cli/src/config_override.rs`); the rows live in
    // `src/__tests__/fixtures/thinking-merge-cases.json` and its engine twin,
    // which must stay identical. A pin — `force_off` from the object, or the
    // legacy disable switch — wins over any effort, and a positive tier from
    // another source against it is a conflict naming both.
    const disable = legacy.disableThinking === true;
    // The object said `false` in so many words and the switch says on: two
    // explicit statements that disagree.
    if (cfg.force_off === false && disable) {
        throw new Error(
            `${NUWAX_DISABLE_THINKING_ENV_VAR} conflicts with ${NUWAX_THINKING_CONFIG_ENV_VAR}.force_off = false: `
            + "the switch pins the whole run to off while the object says this deployment does not pin it; unset one of them",
        );
    }
    const legacyEffort = legacy.effort ? legacy.effort.toLowerCase() : undefined;
    const fromJson = cfg.force_off === true;
    if (fromJson || disable) {
        // Which source pins decides which one a conflict names.
        const pin = fromJson ? `${NUWAX_THINKING_CONFIG_ENV_VAR}.force_off = true` : NUWAX_DISABLE_THINKING_ENV_VAR;
        if (legacyEffort !== undefined && legacyEffort !== "none") {
            throw new Error(
                `${NUWAX_MODEL_REASONING_EFFORT_ENV_VAR} = \`${legacy.effort}\` conflicts with ${pin}: `
                + "the session is pinned to off; unset one of them",
            );
        }
        // The object's own contradictions with `force_off = true` are refused
        // by its parser; against the switch they meet here.
        if (cfg.default_effort && cfg.default_effort !== "none" && cfg.default_effort !== "vendor_default") {
            throw new Error(
                `${pin} conflicts with ${NUWAX_THINKING_CONFIG_ENV_VAR}.default_effort = \`${cfg.default_effort}\`: `
                + "the session is pinned to off; unset one of them",
            );
        }
        if (cfg.reasoning_can_disable === false) {
            throw new Error(
                `${pin} conflicts with ${NUWAX_THINKING_CONFIG_ENV_VAR}.reasoning_can_disable = false: `
                + "the deployment cannot be turned off; unset one of them",
            );
        }
        return {provider, intent: {default_effort: "none", force_off: true}};
    }
    if (cfg.default_effort && cfg.default_effort !== "vendor_default"
        && legacyEffort !== undefined && legacyEffort !== cfg.default_effort) {
        throw new Error(
            `${NUWAX_MODEL_REASONING_EFFORT_ENV_VAR} = \`${legacy.effort}\` conflicts with ${NUWAX_THINKING_CONFIG_ENV_VAR}.default_effort = \`${cfg.default_effort}\`; unset one of them`,
        );
    }
    // (2026-12-06 review, parity with the engine's `merge_effort_intent`)
    // Not pinned: the object's explicit value is the deployment's statement;
    // absent, the legacy switch speaks for itself.
    const forceOff = cfg.force_off ?? legacy.disableThinking;
    if (forceOff !== undefined) intent.force_off = forceOff;
    // `default_effort`: `vendor_default` means "this deployment states no
    // default", so an explicit legacy effort still stands — the engine keeps it
    // too. A named default replaces it; equal values are one setting.
    const defaultEffort = cfg.default_effort === "vendor_default"
        ? legacyEffort
        : (cfg.default_effort ?? legacyEffort);
    if (defaultEffort !== undefined && defaultEffort !== "vendor_default") intent.default_effort = defaultEffort;
    return {provider, intent};
}
