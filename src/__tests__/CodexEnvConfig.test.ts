import {afterEach, describe, expect, it} from "vitest";
import {CODEX_API_KEY_ENV_VAR} from "../CodexAuthMethod";
import {getEnvThinkingConfig} from "../thinkingConfig";
import {
    childProcessEnv,
    CODEX_API_PROTOCOL_ENV_VAR,
    CODEX_BASE_URL_ENV_VAR,
    CODEX_BRIDGE_ENV_VAR,
    CODEX_MODEL_REASONING_EFFORT_ENV_VAR,
    CODEX_WIRE_API_ENV_VAR,
    getEnvContextWindow,
    getEnvMaxOutputTokens,
    getEnvModel,
    getEnvProviderId,
    getEnvReasoningEffort,
    getEnvReasoningEffortLevels,
    getEnvThinkingOff,
    isThinkingDisabled,
    NUWAX_API_PROTOCOL_ENV_VAR,
    NUWAX_BASE_URL_ENV_VAR,
    NUWAX_BRIDGE_ENV_VAR,
    NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR,
    NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR,
    NUWAX_MODEL_ENV_VAR,
    NUWAX_DISABLE_THINKING_ENV_VAR,
    NUWAX_MODEL_REASONING_EFFORT_ENV_VAR,
    NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR,
    NUWAX_THINKING_OFF_ENV_VAR,
    NUWAX_THINKING_OFF_STYLE_ENV_VAR,
    NUWAX_WIRE_API_ENV_VAR,
    readGatewayConfigFromEnv,
    resolveEnvAlias,
} from "../CodexEnvConfig";

const ENV_VARS = [
    CODEX_BASE_URL_ENV_VAR,
    CODEX_BRIDGE_ENV_VAR,
    CODEX_API_PROTOCOL_ENV_VAR,
    CODEX_WIRE_API_ENV_VAR,
    CODEX_API_KEY_ENV_VAR,
    "OPENAI_API_KEY",
    NUWAX_BASE_URL_ENV_VAR,
    NUWAX_BRIDGE_ENV_VAR,
    NUWAX_API_PROTOCOL_ENV_VAR,
    NUWAX_WIRE_API_ENV_VAR,
    "NUWAX_API_KEY",
    "NUWAX_PROVIDER_ID",
    "NUWAX_PROVIDER_NAME",
    "NUWAX_DISABLE_THINKING",
    "CODEX_DISABLE_THINKING",
    "NUWAX_MODEL_REASONING_EFFORT",
    "CODEX_MODEL_REASONING_EFFORT",
    "NUWAX_REASONING_EFFORT_LEVELS",
    "NUWAX_THINKING_OFF",
    "NUWAX_THINKING_OFF_STYLE",
    "NUWAX_THINKING_CONFIG",
    NUWAX_MODEL_ENV_VAR,
    NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR,
    NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR,
    "CODEX_MODEL",
    "CODEX_PROVIDER_ID",
];

function withEnv(overrides: Record<string, string>, run: () => void): void {
    const saved: Record<string, string | undefined> = {};
    for (const name of ENV_VARS) {
        saved[name] = process.env[name];
        const value = overrides[name];
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
    try {
        run();
    } finally {
        for (const name of ENV_VARS) {
            const value = saved[name];
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        }
    }
}

describe("readGatewayConfigFromEnv", () => {
    afterEach(() => {
        for (const name of ENV_VARS) {
            delete process.env[name];
        }
    });

    it("returns null without CODEX_BASE_URL", () => {
        withEnv({}, () => {
            expect(readGatewayConfigFromEnv()).toBeNull();
        });
    });

    it("defaults to the OpenAI family with the chat wire when both are unset", () => {
        withEnv({[CODEX_BASE_URL_ENV_VAR]: "https://api.example.com"}, () => {
            expect(readGatewayConfigFromEnv()?.config.wire_api).toBe("chat");
            expect(readGatewayConfigFromEnv()?.apiType).toBe("openai");
            expect(readGatewayConfigFromEnv()?.config).not.toHaveProperty("experimental_bridge");
        });
    });

    it.each([
        ["rig", "openai", "responses"],
        ["rig", "openai", "chat"],
        ["rig", "anthropic", "responses"],
        ["native", "openai", "responses"],
    ])("selects bridge %s for %s/%s", (bridge, protocol, wire) => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_BRIDGE_ENV_VAR]: ` ${bridge} `,
            [CODEX_API_PROTOCOL_ENV_VAR]: protocol,
            [CODEX_WIRE_API_ENV_VAR]: wire,
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.experimental_bridge).toBe(bridge);
        });
    });

    it.each(["rig", "native"])("rejects orphan bridge %s without a gateway", bridge => {
        withEnv({[CODEX_BRIDGE_ENV_VAR]: bridge}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/is required for the environment gateway/);
        });
    });

    it.each([
        ["native", "openai", "chat"],
        ["native", "anthropic", "responses"],
        // Removed with the legacy genai bridge (2026-12-15); refused like any
        // unknown value, naming the variable.
        ["genai", "openai", "chat"],
        ["invalid-secret-bridge", "openai", "responses"],
    ])("rejects unsupported bridge/protocol %s/%s/%s without exposing credentials", (bridge, protocol, wire) => {
        const sensitiveUrl = "https://user:password@gateway.example/private-token";
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: sensitiveUrl,
            [CODEX_BRIDGE_ENV_VAR]: bridge,
            [CODEX_API_PROTOCOL_ENV_VAR]: protocol,
            [CODEX_WIRE_API_ENV_VAR]: wire,
            [CODEX_API_KEY_ENV_VAR]: "secret-api-key",
        }, () => {
            let error: unknown;
            try { readGatewayConfigFromEnv(); } catch (caught) { error = caught; }
            expect(error).toBeInstanceOf(Error);
            const message = (error as Error).message;
            expect(message).toContain("CODEX_BRIDGE");
            expect(message).not.toContain(sensitiveUrl);
            expect(message).not.toContain("secret-api-key");
                    });
    });

    it("treats NUWAX_BRIDGE as the alias of CODEX_BRIDGE (semantics change: it used to be deliberately ignored)", () => {
        // NUWAX_BRIDGE alone selects the bridge; the adapter consumes it into
        // the gateway entry and strips it from the child env, so the engine's
        // own NUWAX_* group never sees an orphan.
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            NUWAX_BRIDGE: "native",
            [CODEX_WIRE_API_ENV_VAR]: "responses",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.experimental_bridge).toBe("native");
        });
        // Same value through both spellings is idempotent.
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_BRIDGE_ENV_VAR]: "rig",
            NUWAX_BRIDGE: "rig",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.experimental_bridge).toBe("rig");
        });
        // Differing values fail fast naming both spellings.
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_BRIDGE_ENV_VAR]: "rig",
            NUWAX_BRIDGE: "native",
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/NUWAX_BRIDGE.*CODEX_BRIDGE.*both set but differ/s);
        });
    });

    it("selects the chat wire within the OpenAI family", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_WIRE_API_ENV_VAR]: "chat",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.wire_api).toBe("chat");
        });
    });

    it("selects the Anthropic protocol family via CODEX_API_PROTOCOL", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_API_PROTOCOL_ENV_VAR]: "anthropic",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.wire_api).toBe("anthropic");
        });
    });

    it("ignores the OpenAI wire setting when the Anthropic family is selected", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_API_PROTOCOL_ENV_VAR]: "anthropic",
            [CODEX_WIRE_API_ENV_VAR]: "chat",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.wire_api).toBe("anthropic");
        });
    });

    it("fails fast on an unknown protocol family", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_API_PROTOCOL_ENV_VAR]: "antrophic",
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/CODEX_API_PROTOCOL/);
        });
    });

    it("fails fast on an unknown wire value instead of silently switching protocols", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_WIRE_API_ENV_VAR]: "anthrpic",
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/CODEX_WIRE_API/);
        });
    });

    it("rejects the anthropic wire value on the wire var; it belongs to the protocol var", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_WIRE_API_ENV_VAR]: "anthropic",
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/CODEX_API_PROTOCOL/);
        });
    });

    it("carries NUWAX_MAX_OUTPUT_TOKENS into the gateway provider entry", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR]: "4096",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.max_output_tokens).toBe(4096);
            expect(getEnvMaxOutputTokens()).toBe(4096);
        });
    });

    it("omits max_output_tokens when the cap variable is unset", () => {
        withEnv({[CODEX_BASE_URL_ENV_VAR]: "https://api.example.com"}, () => {
            expect(readGatewayConfigFromEnv()?.config).not.toHaveProperty("max_output_tokens");
            expect(getEnvMaxOutputTokens()).toBeUndefined();
        });
    });

    it.each(["abc", "0", "-5", "4.5", "4096 tokens"])(
        "fails fast on an invalid NUWAX_MAX_OUTPUT_TOKENS value %s",
        value => {
            withEnv({
                [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
                [NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR]: value,
            }, () => {
                expect(() => readGatewayConfigFromEnv()).toThrow(/NUWAX_MAX_OUTPUT_TOKENS/);
            });
        },
    );

    it("passes the API key through as the bearer token", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_API_KEY_ENV_VAR]: "sk-test",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.experimental_bearer_token).toBe("sk-test");
        });
    });
});

describe("NUWAX_* aliases for the ACP gateway variables", () => {
    afterEach(() => {
        for (const name of ENV_VARS) {
            delete process.env[name];
        }
    });

    it("activates the gateway from NUWAX_* spellings alone", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [NUWAX_API_PROTOCOL_ENV_VAR]: "anthropic",
            "NUWAX_API_KEY": "sk-nuwax",
            [NUWAX_MODEL_ENV_VAR]: "GLM-5.3-Flash",
        }, () => {
            const config = readGatewayConfigFromEnv();
            expect(config?.config.wire_api).toBe("anthropic");
            expect(config?.config.experimental_bearer_token).toBe("sk-nuwax");
            expect(config?.config.name).toBe("GLM-5.3-Flash");
            expect(getEnvModel()).toBe("GLM-5.3-Flash");
        });
    });

    it("keeps CODEX_* working when NUWAX_* is unset", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_WIRE_API_ENV_VAR]: "chat",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.wire_api).toBe("chat");
        });
    });

    it("treats both spellings with the same value as idempotent", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.base_url).toBe("https://api.example.com");
        });
    });

    it("fails fast naming both spellings when they differ", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://a.example.com",
            [CODEX_BASE_URL_ENV_VAR]: "https://b.example.com",
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(
                /NUWAX_BASE_URL="https:\/\/a.example.com" and CODEX_BASE_URL="https:\/\/b.example.com" are both set but differ/,
            );
        });
    });

    it("blank NUWAX_* does not shadow a CODEX_* value", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "   ",
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.base_url).toBe("https://api.example.com");
        });
    });

    it("names the variable the user actually set in validation errors", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [NUWAX_API_PROTOCOL_ENV_VAR]: "antrophic",
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/Invalid NUWAX_API_PROTOCOL/);
        });
    });

    it("aliases the model context window, provider id and thinking switch", () => {
        withEnv({
            [NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR]: "1000000",
            "NUWAX_PROVIDER_ID": "glm",
            "NUWAX_DISABLE_THINKING": "true",
        }, () => {
            expect(getEnvContextWindow()).toBe(1000000);
            expect(getEnvProviderId()).toBe("glm");
            expect(isThinkingDisabled()).toBe(true);
        });
    });

    // (2026-12-14) The same two word lists as the engine's `parse_disable_thinking`.
    it("reads the thinking switch words on both spellings, blank counting as unset", () => {
        for (const word of ["1", "true", "yes", "on", "TRUE", " Yes "]) {
            withEnv({"NUWAX_DISABLE_THINKING": word}, () => expect(isThinkingDisabled()).toBe(true));
        }
        for (const word of ["0", "false", "no", "off", "FALSE", " Off "]) {
            withEnv({"CODEX_DISABLE_THINKING": word}, () => expect(isThinkingDisabled()).toBe(false));
        }
        withEnv({"NUWAX_DISABLE_THINKING": "   "}, () => expect(isThinkingDisabled()).toBe(false));
    });

    it("refuses a misspelled thinking switch naming the variable that was set", () => {
        withEnv({"NUWAX_DISABLE_THINKING": "treu"}, () => {
            expect(() => isThinkingDisabled()).toThrow(
                'Invalid NUWAX_DISABLE_THINKING value "treu"; expected true/1/yes/on or false/0/no/off',
            );
        });
        withEnv({"CODEX_DISABLE_THINKING": "enabled"}, () => {
            expect(() => isThinkingDisabled()).toThrow('Invalid CODEX_DISABLE_THINKING value "enabled"');
        });
    });

    it("strips the consumed NUWAX_* aliases from the app-server child env", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [NUWAX_WIRE_API_ENV_VAR]: "chat",
            "NUWAX_API_KEY": "sk-nuwax",
            NUWAX_BRIDGE: "rig",
            [NUWAX_API_PROTOCOL_ENV_VAR]: "openai",
            [NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR]: "4096",
            [NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR]: "1000000",
        }, () => {
            const child = childProcessEnv();
            // Consumed by the adapter into the gateway entry: never forwarded.
            expect(child[NUWAX_BASE_URL_ENV_VAR]).toBeUndefined();
            expect(child[NUWAX_WIRE_API_ENV_VAR]).toBeUndefined();
            expect(child["NUWAX_API_KEY"]).toBeUndefined();
            expect(child[NUWAX_BRIDGE_ENV_VAR]).toBeUndefined();
            expect(child[NUWAX_API_PROTOCOL_ENV_VAR]).toBeUndefined();
            expect(child[NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR]).toBeUndefined();
            // Not consumed as gateway config: forwarded so the engine's own
            // NUWAX_MODEL_CONTEXT_WINDOW seed applies the same value.
            expect(child[NUWAX_MODEL_CONTEXT_WINDOW_ENV_VAR]).toBe("1000000");
        });
    });

    it("reads the effort the operator asked for through either alias", () => {
        withEnv({[NUWAX_MODEL_REASONING_EFFORT_ENV_VAR]: "high"}, () => {
            expect(getEnvReasoningEffort()).toBe("high");
        });
        withEnv({[CODEX_MODEL_REASONING_EFFORT_ENV_VAR]: "low"}, () => {
            expect(getEnvReasoningEffort()).toBe("low");
        });
        withEnv({}, () => {
            expect(getEnvReasoningEffort()).toBeUndefined();
        });
    });

    it("shape-parses the declared tiers without judging which words are tiers", () => {
        withEnv({[NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR]: " Low , high ,low,"}, () => {
            expect(getEnvReasoningEffortLevels()).toEqual(["low", "high"]);
        });
        withEnv({}, () => {
            expect(getEnvReasoningEffortLevels()).toBeUndefined();
        });
        // An unspellable word is left for the engine to refuse; this layer only
        // reads the shape, so it must not invent a second vocabulary.
        withEnv({[NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR]: "low,hih"}, () => {
            expect(getEnvReasoningEffortLevels()).toEqual(["low", "hih"]);
        });
    });

    it("refuses a set-but-empty tier list rather than reading it as no tiers", () => {
        for (const value of ["", "   ", ",", " , ,"]) {
            withEnv({[NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR]: value}, () => {
                expect(() => getEnvReasoningEffortLevels()).toThrow(/NUWAX_REASONING_EFFORT_LEVELS/);
            });
        }
    });

    it("folds a blank effort away, as every alias pair here does", () => {
        // A blank alias must not shadow the other spelling, so it counts as
        // unset rather than as a value the gateway would refuse.
        withEnv({[NUWAX_MODEL_REASONING_EFFORT_ENV_VAR]: "   "}, () => {
            expect(getEnvReasoningEffort()).toBeUndefined();
        });
        withEnv({
            [NUWAX_MODEL_REASONING_EFFORT_ENV_VAR]: "  ",
            [CODEX_MODEL_REASONING_EFFORT_ENV_VAR]: "high",
        }, () => {
            expect(getEnvReasoningEffort()).toBe("high");
        });
    });

    it("carries the declared tiers into the gateway provider and strips the variable from the child (2026-12-06)", () => {
        // The env gateway's provider is built here; the engine has no provider
        // to attach a forwarded NUWAX_REASONING_EFFORT_LEVELS to. The tiers
        // reach the provider definition, and the child sees no orphan.
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [NUWAX_WIRE_API_ENV_VAR]: "chat",
            [NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR]: "low,high,max",
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.reasoning_effort_levels).toEqual(["low", "high", "max"]);
            const child = childProcessEnv();
            expect(child).not.toHaveProperty(NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR);
        });
    });

    it("resolveEnvAlias prefers NUWAX and reports the winning name", () => {
        withEnv({[NUWAX_WIRE_API_ENV_VAR]: "chat"}, () => {
            expect(resolveEnvAlias(NUWAX_WIRE_API_ENV_VAR, CODEX_WIRE_API_ENV_VAR)).toEqual({
                value: "chat",
                name: NUWAX_WIRE_API_ENV_VAR,
            });
        });
        withEnv({[CODEX_WIRE_API_ENV_VAR]: "chat"}, () => {
            expect(resolveEnvAlias(NUWAX_WIRE_API_ENV_VAR, CODEX_WIRE_API_ENV_VAR)).toEqual({
                value: "chat",
                name: CODEX_WIRE_API_ENV_VAR,
            });
        });
    });
});

describe("NUWAX_THINKING_OFF_STYLE", () => {
    const chatGateway = {
        [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
        [CODEX_WIRE_API_ENV_VAR]: "chat",
    };
    const mapping = {"qwen4-35b-a3b": "chat_template_kwargs"};

    it("carries the per-model mechanism into the gateway provider entry (new spelling)", () => {
        withEnv({...chatGateway, [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: JSON.stringify(mapping)}, () => {
            expect(readGatewayConfigFromEnv()?.config.thinking_off).toEqual(mapping);
            expect(getEnvThinkingOff()).toEqual(mapping);
        });
    });

    it("accepts the deprecated spelling as an alias", () => {
        withEnv({...chatGateway, [NUWAX_THINKING_OFF_ENV_VAR]: JSON.stringify(mapping)}, () => {
            expect(readGatewayConfigFromEnv()?.config.thinking_off).toEqual(mapping);
        });
    });

    it("accepts both spellings when they carry the same map (whitespace aside)", () => {
        withEnv({
            ...chatGateway,
            [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: '{"qwen4-35b-a3b":"chat_template_kwargs"}',
            [NUWAX_THINKING_OFF_ENV_VAR]: '{ "qwen4-35b-a3b" : "chat_template_kwargs" }',
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.thinking_off).toEqual(mapping);
        });
    });

    it("names both variables when the spellings disagree", () => {
        withEnv({
            ...chatGateway,
            [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: '{"qwen4-35b-a3b":"chat_template_kwargs"}',
            [NUWAX_THINKING_OFF_ENV_VAR]: '{"qwen3.8-27b":"chat_template_kwargs"}',
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/NUWAX_THINKING_OFF_STYLE.*NUWAX_THINKING_OFF|NUWAX_THINKING_OFF.*NUWAX_THINKING_OFF_STYLE/);
        });
    });

    it("omits the field when neither variable is set, with no inference for any model", () => {
        for (const model of ["qwen4-35b-a3b", "mimo-v2.6-flash", undefined]) {
            withEnv(model === undefined ? chatGateway : {...chatGateway, [NUWAX_MODEL_ENV_VAR]: model}, () => {
                expect(readGatewayConfigFromEnv()?.config).not.toHaveProperty("thinking_off");
            });
        }
    });

    it("names the offending spelling on a parse error", () => {
        withEnv({...chatGateway, [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: "not json"}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/Invalid NUWAX_THINKING_OFF_STYLE/);
        });
        withEnv({...chatGateway, [NUWAX_THINKING_OFF_ENV_VAR]: "not json"}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/Invalid NUWAX_THINKING_OFF/);
        });
    });

    it("accepts the OpenAI spelling `none` as a declared mechanism (2026-12-05)", () => {
        withEnv({...chatGateway, [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: '{"qwen3.8-27b":"none"}'}, () => {
            expect(readGatewayConfigFromEnv()?.config.thinking_off).toEqual({"qwen3.8-27b": "none"});
        });
    });

    it.each([
        ['"chat_template_kwargs"', /expected a JSON object/],
        ['{"qwen4-35b-a3b":"enable_thinking"}', /expected "chat_template_kwargs" or "none"/],
        ['{"qwen3.8-27b":"off"}', /expected "chat_template_kwargs" or "none"/],
        ['{"":"chat_template_kwargs"}', /model ids must be nonempty/],
        ['{" qwen4":"chat_template_kwargs"}', /surrounding whitespace/],
    ])("fails fast on %s", (raw, pattern) => {
        withEnv({...chatGateway, [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: raw}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(pattern);
        });
    });

    it("refuses a wire the engine would not apply it on", () => {
        withEnv({
            [CODEX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [CODEX_WIRE_API_ENV_VAR]: "responses",
            [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: JSON.stringify(mapping),
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/chat wire only/);
        });
    });

    it("refuses the removed genai bridge value, naming the variable", () => {
        withEnv({
            ...chatGateway,
            [CODEX_BRIDGE_ENV_VAR]: "genai",
            [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: JSON.stringify(mapping),
        }, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/Invalid CODEX_BRIDGE; expected "rig" or "native"/);
        });
    });

    it("strips both spellings from the engine child environment", () => {
        withEnv({
            ...chatGateway,
            [NUWAX_THINKING_OFF_STYLE_ENV_VAR]: JSON.stringify(mapping),
            [NUWAX_THINKING_OFF_ENV_VAR]: JSON.stringify(mapping),
        }, () => {
            const child = childProcessEnv();
            expect(child).not.toHaveProperty(NUWAX_THINKING_OFF_STYLE_ENV_VAR);
            expect(child).not.toHaveProperty(NUWAX_THINKING_OFF_ENV_VAR);
        });
    });

    it("rejects a nonempty map without a gateway", () => {
        withEnv({[NUWAX_THINKING_OFF_STYLE_ENV_VAR]: JSON.stringify(mapping)}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/require NUWAX_BASE_URL or CODEX_BASE_URL/);
        });
    });
});

// Fork (2026-12-06, thinking-json-config-plan §5): three regressions to
// reproduce before NUWAX_THINKING_CONFIG lands.
describe("thinking config regressions (plan 2026-12-06)", () => {
    const chatGateway = {
        [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
        [NUWAX_WIRE_API_ENV_VAR]: "chat",
    };

    it("does not forward the single-purpose thinking variables to the engine child as orphans", () => {
        // The env gateway's provider is built in the adapter; the engine has
        // no provider to attach these to, so forwarding them raw is either an
        // error or a silently ignored second default.
        withEnv({
            ...chatGateway,
            [NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR]: "low,high,max",
            [NUWAX_MODEL_REASONING_EFFORT_ENV_VAR]: "high",
            [NUWAX_DISABLE_THINKING_ENV_VAR]: "1",
            [CODEX_MODEL_REASONING_EFFORT_ENV_VAR]: "high",
            "CODEX_DISABLE_THINKING": "1",
        }, () => {
            const child = childProcessEnv();
            expect(child).not.toHaveProperty(NUWAX_REASONING_EFFORT_LEVELS_ENV_VAR);
            expect(child).not.toHaveProperty(NUWAX_MODEL_REASONING_EFFORT_ENV_VAR);
            expect(child).not.toHaveProperty(CODEX_MODEL_REASONING_EFFORT_ENV_VAR);
            expect(child).not.toHaveProperty(NUWAX_DISABLE_THINKING_ENV_VAR);
            expect(child).not.toHaveProperty("CODEX_DISABLE_THINKING");
        });
    });

});

// ---- codex review 2026-12-06: no environment gateway --------------------------------
describe("NUWAX_THINKING_CONFIG without an environment gateway (codex review 2026-12-06)", () => {
    it("a malformed object still fails at startup", () => {
        withEnv({"NUWAX_THINKING_CONFIG": '{"thinking_off":{"m":"off"}}'}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/Invalid NUWAX_THINKING_CONFIG\.thinking_off\["m"\]/);
        });
    });

    it("provider fields are refused by name, pointing at the disk provider", () => {
        withEnv({"NUWAX_THINKING_CONFIG": '{"reasoning_effort_levels":["low"]}'}, () => {
            expect(() => readGatewayConfigFromEnv()).toThrow(/NUWAX_THINKING_CONFIG names provider fields \(reasoning_effort_levels\) but no environment gateway/);
        });
    });

    it("an intent-only object is consumed (not dropped) and needs no gateway", () => {
        withEnv({"NUWAX_THINKING_CONFIG": '{"default_effort":"none"}'}, () => {
            const gateway = readGatewayConfigFromEnv();
            // The env gateway is absent; the intent rides the session through the client.
            expect(gateway).toBeNull();
            expect(getEnvThinkingConfig()).toEqual({default_effort: "none"});
            const child = childProcessEnv();
            expect(Object.keys(child).filter(key => key.includes("THINKING"))).toEqual([]);
            expect(child).not.toHaveProperty("NUWAX_THINKING_CONFIG");
        });
    });
});

describe("NUWAX_THINKING_CONFIG: thinking_inline reaches the gateway provider (engine parity)", () => {
    it("is carried into the env gateway's provider definition", () => {
        withEnv({
            [NUWAX_BASE_URL_ENV_VAR]: "https://api.example.com",
            [NUWAX_WIRE_API_ENV_VAR]: "chat",
            "NUWAX_THINKING_CONFIG": '{"thinking_inline":true}',
        }, () => {
            expect(readGatewayConfigFromEnv()?.config.thinking_inline).toBe(true);
        });
    });
});
