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
            // `false` stands alone: the engine's off decision reads it on every
            // wire whether or not tiers are declared, so no tier list is needed.
            '{"reasoning_can_disable":false}',
            '{"reasoning_can_disable":false,"thinking_off":{}}',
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

// (2026-12-06 review) parity with the engine's merge_effort_intent: both sides
// resolve the same mixed inputs to the same intent.
describe("NUWAX_THINKING_CONFIG × legacy merge parity with the engine", () => {
    it.each([
        // [json, legacy, expected intent]
        ['{"default_effort":"vendor_default"}', {effort: "high"}, {default_effort: "high"}],
        ['{"default_effort":"low"}', {effort: "high"}, "conflict"],
        ['{"default_effort":"high"}', {effort: "high"}, {default_effort: "high"}],
        ['{"force_off":true}', {disableThinking: false}, {force_off: true, default_effort: "none"}],
        ['{}', {disableThinking: true}, {default_effort: "none", force_off: true}],
        ['{}', {effort: "low", disableThinking: false}, {default_effort: "low", force_off: false}],
        ['{"force_off":true}', {effort: "high"}, "conflict"],
        // (2026-12-14) The switch is a second source of the same pin, with the
        // engine's merge table: an explicit `false` in the object disagrees with
        // it, and a positive default or a deployment that cannot be turned off
        // against it is a conflict. Both sources are named.
        ['{"force_off":false}', {disableThinking: true}, "conflict"],
        ['{"default_effort":"high"}', {disableThinking: true}, "conflict"],
        ['{"reasoning_can_disable":false,"reasoning_effort_levels":["low"]}', {disableThinking: true}, "conflict"],
        ['{}', {effort: "high", disableThinking: true}, "conflict"],
        ['{}', {effort: "none", disableThinking: true}, {default_effort: "none", force_off: true}],
    ])("%s + %j → %j", (json, legacy, expected) => {
        const config = parseThinkingConfig(json);
        if (expected === "conflict") {
            expect(() => mergeThinkingSources(config, legacy)).toThrow(/conflicts with/);
            return;
        }
        expect(mergeThinkingSources(config, legacy).intent).toEqual(expected);
    });

    it("names the switch and the object when they disagree", () => {
        expect(() => mergeThinkingSources(parseThinkingConfig('{"force_off":false}'), {disableThinking: true}))
            .toThrow(/NUWAX_DISABLE_THINKING conflicts with NUWAX_THINKING_CONFIG\.force_off = false/);
        expect(() => mergeThinkingSources(parseThinkingConfig('{"default_effort":"high"}'), {disableThinking: true}))
            .toThrow(/NUWAX_DISABLE_THINKING conflicts with NUWAX_THINKING_CONFIG\.default_effort = `high`/);
        expect(() => mergeThinkingSources(parseThinkingConfig('{"reasoning_can_disable":false,"reasoning_effort_levels":["low"]}'), {disableThinking: true}))
            .toThrow(/NUWAX_DISABLE_THINKING conflicts with NUWAX_THINKING_CONFIG\.reasoning_can_disable = false/);
        // A pin that comes from the switch alone names the switch, not the object's force_off.
        expect(() => mergeThinkingSources(undefined, {effort: "high", disableThinking: true}))
            .toThrow(/NUWAX_MODEL_REASONING_EFFORT = `high` conflicts with NUWAX_DISABLE_THINKING: the session is pinned to off/);
    });
});

// The same cases the engine's `thinking_merge_cases` test loads (`codex-rs/utils/cli/tests/
// thinking_merge_cases.json`). Both copies must stay identical.
import casesJson from "./fixtures/thinking-merge-cases.json";
type Case = {
    note?: string; json: string;
    legacy: {effort?: string; disableThinking?: boolean; effortLevels?: string[]; thinkingOff?: Record<string, "chat_template_kwargs" | "none">};
    intent?: {default_effort?: string; force_off?: boolean};
    provider?: Record<string, unknown>; conflict?: boolean;
};
const cases = casesJson as Case[];
describe("NUWAX_THINKING_CONFIG merge: shared fixture (engine parity)", () => {
    it.each(cases.map((row) => [row.note ?? row.json, row] as const))("%s", (_note, row) => {
        const legacy = {
            effort: row.legacy.effort, disableThinking: row.legacy.disableThinking,
            effortLevels: row.legacy.effortLevels, thinkingOff: row.legacy.thinkingOff,
        };
        if (row.conflict) {
            expect(() => mergeThinkingSources(parseThinkingConfig(row.json), legacy)).toThrow(/conflicts with|disagree/);
            return;
        }
        const merged = mergeThinkingSources(parseThinkingConfig(row.json), legacy);
        expect(merged.intent).toEqual(row.intent);
        if (row.provider) expect(merged.provider).toEqual(row.provider);
    });
});

describe("NUWAX_THINKING_CONFIG: an empty thinking_off map is a deliberate clear (engine parity)", () => {
    it("accepts {} and does not treat it as a mechanism", () => {
        expect(parseThinkingConfig('{"thinking_off":{}}').thinking_off).toEqual({});
        expect(() => parseThinkingConfig('{"reasoning_can_disable":false,"reasoning_effort_levels":["low"],"thinking_off":{}}')).not.toThrow();
    });
    it("carries the empty map into the provider fields so the gateway clears the lower layer", () => {
        const merged = mergeThinkingSources(parseThinkingConfig('{"thinking_off":{}}'), {});
        expect(merged.provider.thinking_off).toEqual({});
    });
});

describe("NUWAX_THINKING_CONFIG: thinking_inline (engine parity)", () => {
    it("parses, carries into the provider fields, and gates to the rig Chat wire", () => {
        expect(parseThinkingConfig('{"thinking_inline":true}').thinking_inline).toBe(true);
        expect(providerFieldsOf(parseThinkingConfig('{"thinking_inline":true}'))).toEqual({thinking_inline: true});
        expect(() => parseThinkingConfig('{"thinking_inline":"yes"}')).toThrow(/\.thinking_inline: expected a boolean/);
        expect(() => checkThinkingFieldsAgainstWire({thinking_inline: true}, "anthropic", undefined, "NUWAX_THINKING_CONFIG"))
            .toThrow(/thinking_inline applies to the chat wire only/);
        expect(() => checkThinkingFieldsAgainstWire({thinking_inline: true}, "chat", "genai", "NUWAX_THINKING_CONFIG"))
            .toThrow(/thinking_inline is implemented by the rig bridge only/);
        expect(() => checkThinkingFieldsAgainstWire({thinking_inline: true}, "chat", "rig", "NUWAX_THINKING_CONFIG")).not.toThrow();
    });
});
