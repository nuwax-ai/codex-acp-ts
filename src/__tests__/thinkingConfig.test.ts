import {describe, expect, it} from "vitest";
import {
    checkThinkingFieldsAgainstWire,
    getEnvThinkingConfig,
    mergeThinkingSources,
    NUWAX_THINKING_CONFIG_ENV_VAR,
    parseThinkingConfig,
    providerFieldsOf,
} from "../thinkingConfig";

const withEnv = (raw: string | undefined, run: () => void) => {
    const saved = process.env[NUWAX_THINKING_CONFIG_ENV_VAR];
    if (raw === undefined) delete process.env[NUWAX_THINKING_CONFIG_ENV_VAR];
    else process.env[NUWAX_THINKING_CONFIG_ENV_VAR] = raw;
    try {
        run();
    } finally {
        if (saved === undefined) delete process.env[NUWAX_THINKING_CONFIG_ENV_VAR];
        else process.env[NUWAX_THINKING_CONFIG_ENV_VAR] = saved;
    }
};

// Mirrors the engine's `thinking_config_tests.rs` case for case.
describe("NUWAX_THINKING_CONFIG (plan 2026-12-06)", () => {
    it("accepts an empty object as an empty configuration", () => {
        expect(parseThinkingConfig("{}")).toEqual({});
        expect(providerFieldsOf(parseThinkingConfig("{}"))).toEqual({});
    });

    it("parses both documented examples", () => {
        expect(parseThinkingConfig('{"default_effort":"none","thinking_off":{"qwen4-35b-a3b":"chat_template_kwargs"}}')).toEqual({
            default_effort: "none",
            thinking_off: {"qwen4-35b-a3b": "chat_template_kwargs"},
        });
        expect(parseThinkingConfig('{"default_effort":"high","thinking_effort_style":"adaptive"}')).toEqual({
            default_effort: "high",
            thinking_effort_style: "adaptive",
        });
    });

    it.each([
        ["not json", "", "expected a JSON object"],
        ["[]", "", "expected a JSON object"],
        ['{"defalt_effort":"none"}', "", "unknown field `defalt_effort`"],
        ['{"default_effort":null}', ".default_effort", "null is not a value"],
        ['{"default_effort":"off"}', ".default_effort", "expected one of"],
        ['{"force_off":"yes"}', "", "expected a boolean"],
        ['{"reasoning_effort_levels":[]}', ".reasoning_effort_levels", "at least one tier"],
        ['{"reasoning_effort_levels":["low","none"]}', ".reasoning_effort_levels[1]", "not an effort tier"],
        ['{"reasoning_effort_levels":[" low"]}', ".reasoning_effort_levels[0]", "surrounding whitespace"],
        ['{"thinking_off":{}}', ".thinking_off", "at least one model"],
        ['{"thinking_off":{" m":"none"}}', '.thinking_off[" m"]', "surrounding whitespace"],
        ['{"thinking_off":{"m":"off"}}', '.thinking_off["m"]', "expected `chat_template_kwargs` or `none`"],
        ['{"thinking_effort_style":"budget"}', ".thinking_effort_style", "expected `adaptive` or `output_config`"],
    ])("refuses %s naming the variable and path", (raw, path, detail) => {
        expect(() => parseThinkingConfig(raw)).toThrow(
            expect.objectContaining({message: expect.stringContaining(NUWAX_THINKING_CONFIG_ENV_VAR)}),
        );
        try {
            parseThinkingConfig(raw);
        } catch (error) {
            const message = (error as Error).message;
            expect(message).toContain(path);
            expect(message).toContain(detail);
        }
    });

    it.each([
        ['{"reasoning_can_disable":false,"reasoning_effort_levels":["low"],"force_off":true}', ".force_off", "cannot be turned off"],
        ['{"reasoning_can_disable":false,"reasoning_effort_levels":["low"],"default_effort":"none"}', ".default_effort", "cannot be turned off"],
        ['{"reasoning_can_disable":false,"reasoning_effort_levels":["low"],"thinking_off":{"m":"none"}}', ".thinking_off", "cannot be turned off"],
        ['{"reasoning_can_disable":false}', ".reasoning_can_disable", "needs reasoning_effort_levels"],
        ['{"default_effort":"high","reasoning_effort_levels":["low"]}', ".default_effort", "not in reasoning_effort_levels"],
        ['{"force_off":true,"default_effort":"high"}', ".default_effort", "pinned to off"],
    ])("refuses the cross-field conflict in %s", (raw, path, detail) => {
        try {
            parseThinkingConfig(raw);
            throw new Error("expected a refusal");
        } catch (error) {
            const message = (error as Error).message;
            expect(message).toContain(NUWAX_THINKING_CONFIG_ENV_VAR);
            expect(message).toContain(path);
            expect(message).toContain(detail);
        }
    });

    it("accepts the consistent combinations", () => {
        for (const raw of [
            '{"force_off":true,"default_effort":"none"}',
            '{"force_off":true,"default_effort":"vendor_default"}',
            '{"force_off":true}',
            '{"reasoning_can_disable":false,"reasoning_effort_levels":["low","high"]}',
            '{"default_effort":"none","reasoning_effort_levels":["low"]}',
        ]) {
            expect(() => parseThinkingConfig(raw)).not.toThrow();
        }
    });

    it("reads the object from the environment, blank counting as unset", () => {
        withEnv(undefined, () => expect(getEnvThinkingConfig()).toBeUndefined());
        withEnv("   ", () => expect(getEnvThinkingConfig()).toBeUndefined());
        withEnv('{"default_effort":"low"}', () => expect(getEnvThinkingConfig()).toEqual({default_effort: "low"}));
    });

    it("guards the provider fields against the wire with the engine's wording", () => {
        expect(() => checkThinkingFieldsAgainstWire({thinking_off: {m: "none"}}, "anthropic", undefined, NUWAX_THINKING_CONFIG_ENV_VAR))
            .toThrow(/NUWAX_THINKING_CONFIG\.thinking_off applies to the chat wire only/);
        expect(() => checkThinkingFieldsAgainstWire({thinking_effort_style: "adaptive"}, "chat", undefined, NUWAX_THINKING_CONFIG_ENV_VAR))
            .toThrow(/NUWAX_THINKING_CONFIG\.thinking_effort_style applies to the anthropic wire only/);
        expect(() => checkThinkingFieldsAgainstWire({thinking_effort_style: "adaptive"}, "anthropic", "rig", NUWAX_THINKING_CONFIG_ENV_VAR))
            .not.toThrow();
    });

    it("merges with the single-purpose variables per field", () => {
        // Same tiers in both spellings: one setting.
        const same = mergeThinkingSources({reasoning_effort_levels: ["low", "high"]}, {effortLevels: ["low", "high"]});
        expect(same.provider.reasoning_effort_levels).toEqual(["low", "high"]);
        // Different: both named.
        expect(() => mergeThinkingSources({reasoning_effort_levels: ["low"]}, {effortLevels: ["low", "high"]}))
            .toThrow(/NUWAX_REASONING_EFFORT_LEVELS .* NUWAX_THINKING_CONFIG\.reasoning_effort_levels/);
        // Different off maps.
        expect(() => mergeThinkingSources({thinking_off: {m: "none"}}, {thinkingOff: {m: "chat_template_kwargs"}}))
            .toThrow(/NUWAX_THINKING_OFF_STYLE .* NUWAX_THINKING_CONFIG\.thinking_off/);
        // force_off beats a positive legacy effort; the conflict names both.
        expect(() => mergeThinkingSources({force_off: true}, {effort: "high"})).toThrow(/force_off = true/);
        // The legacy intent alone flows through.
        const legacy = mergeThinkingSources(undefined, {effort: "high", disableThinking: false});
        expect(legacy.intent).toEqual({default_effort: "high", force_off: false});
        const disabled = mergeThinkingSources(undefined, {disableThinking: true});
        expect(disabled.intent).toEqual({default_effort: "none", force_off: true});
    });
});
