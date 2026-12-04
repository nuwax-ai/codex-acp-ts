/**
 * Environment-driven auto-configuration for the Nuwax Codex bridge.
 *
 * Reads custom env vars (CODEX_BASE_URL, CODEX_API_PROTOCOL, CODEX_WIRE_API, CODEX_BRIDGE,
 * CODEX_MODEL, CODEX_LOG_DIR) and translates them into Codex gateway config or
 * system env overrides. Every variable also accepts a NUWAX_-prefixed alias
 * (NUWAX_BASE_URL, ...) with the resolution rules of {@link resolveEnvAlias};
 * the CODEX_* spellings stay supported forever. All custom logic lives here
 * to keep merge conflicts with upstream codex-acp to a minimum.
 */
import {CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR} from "./CodexAuthMethod";
import {logger} from "./Logger";

// ---------------------------------------------------------------------------
// Public env var names
// ---------------------------------------------------------------------------

export const CODEX_BASE_URL_ENV_VAR = "CODEX_BASE_URL";
export const CODEX_API_PROTOCOL_ENV_VAR = "CODEX_API_PROTOCOL";
export const CODEX_WIRE_API_ENV_VAR = "CODEX_WIRE_API";
export const CODEX_BRIDGE_ENV_VAR = "CODEX_BRIDGE";
export const CODEX_MODEL_ENV_VAR = "CODEX_MODEL";
export const CODEX_LOG_DIR_ENV_VAR = "CODEX_LOG_DIR";
export const CODEX_PROVIDER_ID_ENV_VAR = "CODEX_PROVIDER_ID";
export const CODEX_PROVIDER_NAME_ENV_VAR = "CODEX_PROVIDER_NAME";
export const CODEX_DISABLE_THINKING_ENV_VAR = "CODEX_DISABLE_THINKING";
export const CODEX_MODEL_REASONING_EFFORT_ENV_VAR = "CODEX_MODEL_REASONING_EFFORT";
export const NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR = "NUWAX_MAX_OUTPUT_TOKENS";

// NUWAX_-prefixed aliases: the preferred spellings for the gateway variables
// above (CODEX_* stays supported). Mirrors the Rust binary's env_alias rules.
export const NUWAX_BASE_URL_ENV_VAR = "NUWAX_BASE_URL";
export const NUWAX_API_PROTOCOL_ENV_VAR = "NUWAX_API_PROTOCOL";
export const NUWAX_WIRE_API_ENV_VAR = "NUWAX_WIRE_API";
export const NUWAX_BRIDGE_ENV_VAR = "NUWAX_BRIDGE";
export const NUWAX_API_KEY_ENV_VAR = "NUWAX_API_KEY";
export const NUWAX_MODEL_ENV_VAR = "NUWAX_MODEL";
export const NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR = "NUWAX_MODEL_CONTEXT_WINDOW";
export const NUWAX_PROVIDER_ID_ENV_VAR = "NUWAX_PROVIDER_ID";
export const NUWAX_PROVIDER_NAME_ENV_VAR = "NUWAX_PROVIDER_NAME";
export const NUWAX_DISABLE_THINKING_ENV_VAR = "NUWAX_DISABLE_THINKING";
export const NUWAX_MODEL_REASONING_EFFORT_ENV_VAR = "NUWAX_MODEL_REASONING_EFFORT";

/**
 * The effort tiers the gateway's model actually takes, comma-separated.
 *
 * Read but not consumed: the engine enforces it, so it must reach the
 * app-server child. It has no `CODEX_*` spelling on purpose — there is no
 * legacy name to stay compatible with — so `NUWAX_` is the only one, unlike
 * every alias pair above.
 */
export const NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR = "NUWAX_REASONING_EFFORT_LEVELS";

/**
 * How an explicit "turn thinking off" request is spelled on the Chat wire, by
 * exact model id, as a JSON object:
 *
 *   NUWAX_THINKING_OFF='{"qwen4-35b-a3b":"chat_template_kwargs"}'
 *
 * Passed through to the provider config as `thinking_off`; the engine looks it
 * up per request. Only the chat wire through the rig bridge applies it, and
 * the engine refuses any other combination at config load. No `CODEX_*`
 * spelling: there is no legacy name.
 */
export const NUWAX_THINKING_OFF_ENV_VAR = "NUWAX_THINKING_OFF";

/**
 * Cache root for the `@nuwax-ai/nuwax-harness` native bundle.
 *
 * The adapter and the npm launcher both default to `~/.nuwax-harness-cache`.
 * Deployments whose runtime HOME differs from the install HOME (for example,
 * an image built as root but run with HOME=/home/user) set this to the
 * directory both sides should share. The value must be absolute; blank counts
 * as unset. It has no `CODEX_*` spelling: the cache is a fork-only concept
 * with no legacy name to stay compatible with.
 */
export const NUWAX_HARNESS_CACHE_DIR_ENV_VAR = "NUWAX_HARNESS_CACHE_DIR";

/**
 * One NUWAX_-prefixed / CODEX_-prefixed alias pair, resolved with the same
 * rules as the Rust binary's `utils/home-dir/src/env_alias.rs`:
 *
 * - only `NUWAX_*` set → it wins;
 * - only `CODEX_*` set → it wins (permanent compatibility);
 * - both set to the same value → fine (idempotent migration);
 * - both set with differing values → throws naming both variables: a
 *   split-brain configuration must not be silently resolved.
 *
 * Blank values count as unset. The returned `name` is the variable that
 * provided the value, so validation errors name what the user actually set.
 */
export interface ResolvedEnvVar {
    value: string | undefined;
    name: string;
}

export function resolveEnvAlias(nuwaxName: string, codexName: string): ResolvedEnvVar {
    return resolveEnvAliasFrom(process.env, nuwaxName, codexName);
}

/** Env-parameterized core for callers that take an injected environment
 * (e.g. `recoveryLimitsFromEnv`); same resolution rules. */
export function resolveEnvAliasFrom(
    env: NodeJS.ProcessEnv,
    nuwaxName: string,
    codexName: string,
): ResolvedEnvVar {
    // `|| undefined` folds blank values away so "   " counts as unset instead
    // of shadowing or conflicting with the other spelling.
    const nuwax = env[nuwaxName]?.trim() || undefined;
    const codex = env[codexName]?.trim() || undefined;
    if (nuwax !== undefined && codex !== undefined) {
        if (nuwax === codex) {
            return {value: nuwax, name: nuwaxName};
        }
        throw new Error(
            `${nuwaxName}="${nuwax}" and ${codexName}="${codex}" are both set but differ; ` +
                `set only one (NUWAX_* is the preferred spelling).`,
        );
    }
    return nuwax !== undefined
        ? {value: nuwax, name: nuwaxName}
        : {value: codex, name: codexName};
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** API protocol family the gateway speaks. */
export type EnvApiProtocol = "openai" | "anthropic";

/**
 * Codex wire-protocol variant within the OpenAI protocol family. The Anthropic
 * family is selected via `CODEX_API_PROTOCOL` and maps to the `"anthropic"`
 * wire on the gateway config.
 */
export type EnvWireApi = "responses" | "chat";

/** Wire value written into the gateway (codex `wire_api`) config field. */
export type GatewayWireApi = EnvWireApi | "anthropic";

/** Transport selected for the environment-owned gateway; omitted preserves Codex's default. */
export type EnvBridge = "rig" | "native" | "genai";

/** Well-known provider id used by the auto-configured gateway. */
export const CUSTOM_GATEWAY_ID = "custom-gateway";

/** Shape of the gateway config stored in CodexAcpClient. */
export interface EnvGatewayConfig {
    modelProvider: string;
    /** Protocol family the env selected; `_meta.wire_api` narrows the OpenAI family. */
    apiType: EnvApiProtocol;
    config: {
        name: string;
        base_url: string;
        http_headers: Record<string, string>;
        wire_api: GatewayWireApi;
        experimental_bridge?: EnvBridge;
        experimental_bearer_token?: string;
        max_output_tokens?: number;
        /** Per-model Chat off mechanism; see `getEnvThinkingOff`. */
        thinking_off?: Record<string, ThinkingOffMechanism>;
    };
}

// ---------------------------------------------------------------------------
// Gateway auto-config from env
// ---------------------------------------------------------------------------

/**
 * If `CODEX_BASE_URL` is set, build a gateway config from environment
 * variables. Returns `null` when no env-driven gateway is requested (so
 * the ACP `authenticate` / `providers/set` flow remains the authority).
 */
export function readGatewayConfigFromEnv(): EnvGatewayConfig | null {
    const baseUrl = resolveEnvAlias(NUWAX_BASE_URL_ENV_VAR, CODEX_BASE_URL_ENV_VAR);
    const bridge = parseEnvBridge(resolveEnvAlias(NUWAX_BRIDGE_ENV_VAR, CODEX_BRIDGE_ENV_VAR));
    if (!baseUrl.value) {
        if (bridge !== undefined) {
            throw new Error(`${NUWAX_BASE_URL_ENV_VAR}/${CODEX_BASE_URL_ENV_VAR} is required for the environment gateway when a bridge (${NUWAX_BRIDGE_ENV_VAR}/${CODEX_BRIDGE_ENV_VAR}) is set.`);
        }
        return null;
    }

    const apiProtocolRaw = resolveEnvAlias(NUWAX_API_PROTOCOL_ENV_VAR, CODEX_API_PROTOCOL_ENV_VAR);
    const apiProtocol = parseEnvApiProtocol(apiProtocolRaw);
    const wireRaw = resolveEnvAlias(NUWAX_WIRE_API_ENV_VAR, CODEX_WIRE_API_ENV_VAR);
    const openAiWire = parseEnvWireApi(wireRaw, apiProtocolRaw.value !== undefined, bridge);
    if (apiProtocol === "anthropic" && wireRaw.value !== undefined) {
        logger.log(
            `${wireRaw.name}="${wireRaw.value}" is ignored because ${apiProtocolRaw.name || CODEX_API_PROTOCOL_ENV_VAR}=anthropic selects the Anthropic protocol family`,
        );
    }
    const wireApi: GatewayWireApi = apiProtocol === "anthropic" ? "anthropic" : openAiWire;
    if (bridge === "native" && wireApi !== "responses") {
        throw new Error(`${CODEX_BRIDGE_ENV_VAR}/NUWAX_BRIDGE=native requires the OpenAI Responses protocol (api protocol "openai", wire "responses").`);
    }
    if (bridge === "genai" && wireApi === "responses") {
        throw new Error(`${CODEX_BRIDGE_ENV_VAR}/NUWAX_BRIDGE=genai requires the chat or anthropic protocol; responses is unsupported.`);
    }

    const providerName =
        resolveEnvAlias(NUWAX_PROVIDER_NAME_ENV_VAR, CODEX_PROVIDER_NAME_ENV_VAR).value
        || resolveEnvAlias(NUWAX_MODEL_ENV_VAR, CODEX_MODEL_ENV_VAR).value
        || "Custom Gateway";

    const headers: Record<string, string> = {"X-Client-Feature-ID": "codex"};

    const apiKey = readAnyApiKey();
    const maxOutputTokens = getEnvMaxOutputTokens();
    let thinkingOff = getEnvThinkingOff();
    if (thinkingOff !== undefined) {
        // The engine enforces the same rule at config load; failing here names
        // the variable instead of surfacing it from the child process.
        if (wireApi !== "chat") {
            throw new Error(
                `${NUWAX_THINKING_OFF_ENV_VAR} applies to the chat wire only; this gateway uses "${wireApi}".`,
            );
        }
        if (bridge === "genai" || bridge === "native") {
            throw new Error(
                `${NUWAX_THINKING_OFF_ENV_VAR} is implemented by the rig bridge only; `
                + `unset ${NUWAX_BRIDGE_ENV_VAR} or set it to "rig".`,
            );
        }
        // The field is read by the engine, so a binary older than the release
        // that introduced it ignores the key instead of failing. The packaged
        // engine is pinned per release; a path override is not, so say so.
        const customBinary = resolveEnvAlias("NUWAX_PATH", "CODEX_PATH").value;
        if (customBinary) {
            logger.log(
                `${NUWAX_THINKING_OFF_ENV_VAR} is set while a custom engine path is in use `
                + `(${customBinary}); an engine older than 0.18.85 ignores \`thinking_off\` silently.`,
            );
        }
    } else if (wireApi === "chat" && (bridge === undefined || bridge === "rig")) {
        // No explicit declaration: derive the family's known mechanism, so the
        // platform's existing "disable thinking" flag is enough for a Qwen4
        // route. Only the chat wire through the rig bridge applies the map, and
        // the derivation is scoped to that pair here.
        const derived = autoThinkingOff(getEnvModel());
        if (derived !== undefined) {
            thinkingOff = derived;
            logger.log(
                `Derived thinking_off for the chat wire: ${JSON.stringify(derived)} `
                + `(explicit ${NUWAX_THINKING_OFF_ENV_VAR} overrides it).`,
            );
        }
    }

    logger.log("Auto-configured gateway from env", {
        baseUrlConfigured: true,
        apiType: apiProtocol,
        apiProtocol,
        wireApi,
        providerName,
        hasApiKey: !!apiKey,
        // Fork (2026-12-03) 诊断：确认引擎输出上限有没有从环境变量转进 provider。
        // null 表示没收到（引擎会退回"窗口一半"）。
        maxOutputTokens: maxOutputTokens ?? null,
        thinkingOff: thinkingOff ?? null,
    });

    return {
        modelProvider: getEnvProviderId(),
        apiType: apiProtocol,
        config: {
            name: providerName,
            base_url: baseUrl.value!,
            http_headers: headers,
            wire_api: wireApi,
            ...(bridge === undefined ? {} : {experimental_bridge: bridge}),
            ...(apiKey ? {experimental_bearer_token: apiKey} : {}),
            ...(maxOutputTokens === undefined ? {} : {max_output_tokens: maxOutputTokens}),
            ...(thinkingOff === undefined ? {} : {thinking_off: thinkingOff}),
        },
    };
}

// ---------------------------------------------------------------------------
// Model override
// ---------------------------------------------------------------------------

/**
 * If `CODEX_MODEL` (alias `NUWAX_MODEL`) is set in env, returns it. Used to
 * override codex's default model selection when using a custom gateway.
 */
export function getEnvModel(): string | undefined {
    return resolveEnvAlias(NUWAX_MODEL_ENV_VAR, CODEX_MODEL_ENV_VAR).value || undefined;
}

/**
 * If `CODEX_MODEL_CONTEXT_WINDOW` (alias `NUWAX_MODEL_CONTEXT_WINDOW`) is set,
 * returns it parsed as a number. Used to inform codex of a custom model's
 * context window size.
 */
export function getEnvContextWindow(): number | undefined {
    const raw = resolveEnvAlias(NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR, "CODEX_MODEL_CONTEXT_WINDOW").value;
    if (!raw) return undefined;
    const n = parseInt(raw, 10);
    return isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Parses `NUWAX_MAX_OUTPUT_TOKENS` — the per-generation output cap, named after
 * the harness CLI group so one value serves both entries. Invalid values fail
 * fast: a cap that silently never applies is only noticed on the invoice.
 */
export function getEnvMaxOutputTokens(): number | undefined {
    const raw = process.env[NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR]?.trim();
    if (raw === undefined || raw === "") return undefined;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid ${NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR}="${raw}"; expected a positive integer.`);
    }
    return n;
}

export type ThinkingOffMechanism = "chat_template_kwargs";

/**
 * Parses `NUWAX_THINKING_OFF` into the per-model mechanism map the provider
 * config carries. Invalid values fail fast, naming the variable, the model and
 * the one mechanism implemented today — a switch that silently never applies
 * is only noticed by packet capture.
 */
export function getEnvThinkingOff(): Record<string, ThinkingOffMechanism> | undefined {
    const raw = process.env[NUWAX_THINKING_OFF_ENV_VAR]?.trim();
    if (raw === undefined || raw === "") return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(
            `Invalid ${NUWAX_THINKING_OFF_ENV_VAR}="${raw}"; expected a JSON object such as `
            + `{"<model>":"chat_template_kwargs"}.`,
        );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(
            `Invalid ${NUWAX_THINKING_OFF_ENV_VAR}="${raw}"; expected a JSON object mapping model ids `
            + `to "chat_template_kwargs".`,
        );
    }
    const mechanisms: Record<string, ThinkingOffMechanism> = {};
    for (const [model, mechanism] of Object.entries(parsed)) {
        if (model.trim() === "") {
            throw new Error(`Invalid ${NUWAX_THINKING_OFF_ENV_VAR}: empty model id.`);
        }
        if (mechanism !== "chat_template_kwargs") {
            throw new Error(
                `Invalid ${NUWAX_THINKING_OFF_ENV_VAR} for model \`${model}\`: expected `
                + `"chat_template_kwargs", got ${JSON.stringify(mechanism)}.`,
            );
        }
        mechanisms[model] = mechanism;
    }
    if (Object.keys(mechanisms).length === 0) {
        throw new Error(
            `Invalid ${NUWAX_THINKING_OFF_ENV_VAR}="${raw}"; expected at least one model.`,
        );
    }
    return mechanisms;
}

/**
 * The Chat off mechanism a model family is known to take, derived without any
 * operator configuration.
 *
 * Qwen4 is the motivating case: its template dropped the `reasoning_effort`
 * vocabulary, and a vLLM deployment validates the field twice — the request
 * schema accepts `none` and rejects `off`, the template the reverse — so no
 * effort word works. `chat_template_kwargs.enable_thinking = false` is the
 * template switch that does.
 *
 * Scoped to `qwen4*` on purpose. Qwen3.x still takes
 * `reasoning_effort: "none"`, so deriving for it would change a working route;
 * an explicit `NUWAX_THINKING_OFF` always wins.
 */
export function autoThinkingOff(model: string | null | undefined): Record<string, ThinkingOffMechanism> | undefined {
    if (!model) return undefined;
    // The engine keys the map by the exact model id sent on the wire, so the
    // key keeps any `vendor/` prefix; the family check reads the last segment.
    const name = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
    return /^qwen4/i.test(name) ? {[model]: "chat_template_kwargs"} : undefined;
}

/**
 * The Chat off mechanism this route declares for `model`, or undefined when it
 * declares none — in which case an explicit off request keeps the pre-existing
 * behavior (`reasoning_effort: "none"`).
 */
export function thinkingOffForModel(model: string | null | undefined): ThinkingOffMechanism | undefined {
    if (!model) return undefined;
    return getEnvThinkingOff()?.[model];
}

/**
 * The environment for the app-server child: everything except the NUWAX_*
 * variables this adapter consumed into the gateway entry. The engine's own
 * `NUWAX_*` startup-group reader fails fast on orphans (e.g. a lone
 * NUWAX_BASE_URL or NUWAX_BRIDGE), so every consumed alias is stripped —
 * the same consume-and-strip pattern NUWAX_MAX_OUTPUT_TOKENS established.
 */
export function childProcessEnv(): NodeJS.ProcessEnv {
    const env = {...process.env};
    for (const name of CONSUMED_NUWAX_ENV_VARS) {
        delete env[name];
    }
    return env;
}

/** NUWAX_* aliases consumed into the gateway config; never forwarded raw. */
const CONSUMED_NUWAX_ENV_VARS: readonly string[] = [
    NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR,
    NUWAX_BASE_URL_ENV_VAR,
    NUWAX_API_PROTOCOL_ENV_VAR,
    NUWAX_WIRE_API_ENV_VAR,
    NUWAX_API_KEY_ENV_VAR,
    NUWAX_BRIDGE_ENV_VAR,
    NUWAX_THINKING_OFF_ENV_VAR,
];

/** Returns the custom provider id from env, or the default "custom-gateway". */
export function getEnvProviderId(): string {
    return (
        resolveEnvAlias(NUWAX_PROVIDER_ID_ENV_VAR, CODEX_PROVIDER_ID_ENV_VAR).value
        || CUSTOM_GATEWAY_ID
    );
}

/** Returns true when CODEX_DISABLE_THINKING (alias NUWAX_DISABLE_THINKING) is truthy. */
export function isThinkingDisabled(): boolean {
    const raw = resolveEnvAlias(NUWAX_DISABLE_THINKING_ENV_VAR, CODEX_DISABLE_THINKING_ENV_VAR)
        .value
        ?.toLowerCase();
    return raw === "true" || raw === "1" || raw === "yes" || raw === "on";
}

/**
 * The reasoning effort the operator asked for, or undefined when unset.
 *
 * The value is returned unjudged: the engine owns the effort vocabulary and
 * refuses a tier the gateway's model does not take before a request is sent.
 * Copying that vocabulary here would be a second list to keep in step, which
 * is exactly what the engine's own reader avoids.
 */
export function getEnvReasoningEffort(): string | undefined {
    // `resolveEnvAlias` trims and folds a blank value away, so "   " counts as
    // unset rather than shadowing the other spelling — the convention every
    // alias pair here follows. The value itself is returned unjudged: the
    // engine owns the effort vocabulary and refuses a tier the gateway's model
    // does not take before a request is sent. Copying that vocabulary here
    // would be a second list to keep in step, which is exactly what the
    // engine's own reader avoids.
    return resolveEnvAlias(
        NUWAX_MODEL_REASONING_EFFORT_ENV_VAR,
        CODEX_MODEL_REASONING_EFFORT_ENV_VAR,
    ).value;
}

/**
 * The effort tiers the gateway's model actually takes, in the order the
 * operator listed them, or undefined when unset.
 *
 * Shape only, for the same reason: trimmed, lower-cased, blanks and repeats
 * dropped. A word that is not a tier is left for the engine to refuse, naming
 * the variable and the words it does take. A value that is set but names no
 * tier is fatal here — it would otherwise read as "takes no tier", which
 * refuses every effort.
 */
export function getEnvReasoningEffortLevels(): string[] | undefined {
    const raw = process.env[NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR];
    if (raw === undefined) {
        return undefined;
    }
    const levels: string[] = [];
    for (const token of raw.split(",")) {
        const level = token.trim().toLowerCase();
        if (level !== "" && !levels.includes(level)) {
            levels.push(level);
        }
    }
    if (levels.length === 0) {
        throw new Error(
            `Invalid ${NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR}="${raw}"; expected a comma-separated list of effort tiers, such as low,high,max.`,
        );
    }
    return levels;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Try `NUWAX_API_KEY`, then `CODEX_API_KEY`, then fall back to
 * `OPENAI_API_KEY`. Returns `undefined` when none is set (callers decide
 * whether this is fatal).
 */
function readAnyApiKey(): string | undefined {
    for (const envVar of [NUWAX_API_KEY_ENV_VAR, CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR]) {
        const value = process.env[envVar]?.trim();
        if (value) {
            return value;
        }
    }
    return undefined;
}

/**
 * Parses the api protocol variable. Unset defaults to the OpenAI protocol
 * family. An unknown value is fatal so a typo cannot silently select the
 * wrong family; the error names the variable that was actually set.
 */
function parseEnvApiProtocol(raw: ResolvedEnvVar): EnvApiProtocol {
    if (raw.value === undefined) {
        return "openai";
    }
    if (raw.value === "openai" || raw.value === "anthropic") {
        return raw.value;
    }
    throw new Error(
        `Invalid ${raw.name}; expected "openai" or "anthropic".`,
    );
}

/**
 * Parses the wire-protocol variable, the wire variant within the OpenAI
 * protocol family. Unset defaults to "chat": most gateways this fork targets
 * (domestic vendors) implement Chat Completions more completely than Responses,
 * and a client that only knows the "openai" protocol expects chat. Set
 * `chat`/`responses` explicitly to override; an unknown value (including
 * "anthropic") is fatal — select the Anthropic family with the api protocol
 * variable.
 */
function parseEnvWireApi(
    raw: ResolvedEnvVar,
    apiProtocolSet: boolean,
    bridge: EnvBridge | undefined,
): EnvWireApi {
    if (raw.value === undefined) {
        // `native` speaks Responses only, so an unset wire follows the bridge;
        // every other path defaults to chat.
        return bridge === "native" ? "responses" : "chat";
    }
    if (raw.value === "responses" || raw.value === "chat") {
        return raw.value;
    }
    throw new Error(
        `Invalid ${raw.name}; expected "responses" or "chat" within the OpenAI family` +
            (apiProtocolSet ? "" : `, or set ${CODEX_API_PROTOCOL_ENV_VAR}/NUWAX_API_PROTOCOL=anthropic for the Anthropic protocol`),
    );
}

/** Either spelling owns this gateway; the NUWAX alias is consumed and stripped before the engine sees it. */
function parseEnvBridge(raw: ResolvedEnvVar): EnvBridge | undefined {
    if (raw.value === undefined) return undefined;
    if (raw.value === "rig" || raw.value === "native" || raw.value === "genai") return raw.value;
    throw new Error(`Invalid ${raw.name}; expected "rig", "native", or "genai".`);
}
