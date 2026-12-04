import { describe, expect, it, vi } from "vitest";
import type { ConfigReadResponse, Model, ReasoningEffortOption, ThreadSettings } from "../../app-server/v2";
import { AgentMode } from "../../AgentMode";
import { ModelId } from "../../ModelId";
import { DEFAULT_EFFORT, hasExplicitEffort, isDefaultEffort } from "../../ReasoningEffortDefault";
import { createCodexCollaborationMode } from "../../CollaborationModeConfig";

const lowHighMax: ReasoningEffortOption[] = [
    {reasoningEffort: "low", description: "Light reasoning"},
    {reasoningEffort: "high", description: "Enhanced reasoning"},
    {reasoningEffort: "max", description: "Deep reasoning"},
];

function glmModel(): Model {
    return {
        id: "glm-5.3-flash",
        model: "glm-5.3-flash",
        upgrade: null,
        upgradeInfo: null,
        availabilityNux: null,
        modelSpecialty: null,
        multiAgentVersion: null,
        availableAccessPrograms: null,
        displayName: "GLM-5.3-Flash",
        description: "Always-thinking gateway model with no medium tier.",
        hidden: false,
        supportedReasoningEfforts: lowHighMax,
        // The engine fills this placeholder for every catalog model.
        defaultReasoningEffort: "none",
        supportsPersonality: false,
        additionalSpeedTiers: [],
        serviceTiers: [],
        defaultServiceTier: null,
        isDefault: true,
        inputModalities: ["text", "image"],
    };
}

describe("Fork: the no-explicit-tier sentinel", () => {
    it("is distinct from a real tier and from absence", () => {
        expect(isDefaultEffort(null)).toBe(true);
        expect(isDefaultEffort(undefined)).toBe(true);
        expect(isDefaultEffort(DEFAULT_EFFORT)).toBe(true);
        expect(isDefaultEffort("low")).toBe(false);
        expect(hasExplicitEffort("none")).toBe(true);
        expect(hasExplicitEffort(DEFAULT_EFFORT)).toBe(false);
    });

    it("round-trips through a ModelId", () => {
        const id = ModelId.withDefaultEffort("glm-5.3-flash");
        expect(id.toString()).toBe("glm-5.3-flash[default]");
        expect(id.hasDefaultEffort).toBe(true);
        const parsed = ModelId.fromString("glm-5.3-flash[default]");
        expect(parsed.model).toBe("glm-5.3-flash");
        expect(parsed.effort).toBe(DEFAULT_EFFORT);
    });

    it("accepts a bare model id as the sentinel", () => {
        // Clients (and the model-sync path) send bare ids; the bracket-less
        // form used to throw, which silently disabled model switching.
        const parsed = ModelId.fromString("glm-5.3-flash");
        expect(parsed.model).toBe("glm-5.3-flash");
        expect(parsed.effort).toBe(DEFAULT_EFFORT);
    });

    it("reaches the engine as null in the collaboration mode", () => {
        // The resume and mode-switch path writes the thread settings from the
        // identity string: the sentinel must not be forwarded as a tier.
        const mode = createCodexCollaborationMode("default", "glm-5.3-flash[default]");
        expect(mode.settings.model).toBe("glm-5.3-flash");
        expect(mode.settings.reasoning_effort).toBeNull();
    });

    it("forwards an explicit tier in the collaboration mode unchanged", () => {
        const mode = createCodexCollaborationMode("plan", "glm-5.3-flash[high]");
        expect(mode.settings.reasoning_effort).toBe("high");
    });
});

describe("Fork: createModelId never invents a tier", () => {
    it("uses the sentinel for a catalog model with no explicit effort", async () => {
        const { createCodexMockTestFixture } = await import("../acp-test-utils");
        const fixture = createCodexMockTestFixture();
        const result = fixture.getCodexAcpClient().createModelId([glmModel()], "glm-5.3-flash", null);
        expect(result.toString()).toBe("glm-5.3-flash[default]");
    });

    it("keeps an explicit tier the engine reported", async () => {
        const { createCodexMockTestFixture } = await import("../acp-test-utils");
        const fixture = createCodexMockTestFixture();
        const result = fixture.getCodexAcpClient().createModelId([glmModel()], "glm-5.3-flash", "max");
        expect(result.toString()).toBe("glm-5.3-flash[max]");
    });

    it("passes the sentinel through instead of substituting the none placeholder", async () => {
        const { createCodexMockTestFixture } = await import("../acp-test-utils");
        const fixture = createCodexMockTestFixture();
        const result = fixture.getCodexAcpClient().createModelId([glmModel()], "glm-5.3-flash", DEFAULT_EFFORT);
        expect(result.toString()).toBe("glm-5.3-flash[default]");
    });
});

describe("Fork: Vendor default on the next turn", () => {
    it("atomically clears a saved effort and preserves the thread custom instructions", async () => {
        const {createCodexMockTestFixture} = await import("../acp-test-utils");
        const fixture = createCodexMockTestFixture();
        const engine = fixture.getCodexAppServerClient();
        vi.spyOn(engine, "getThreadSettings").mockReturnValue({
            collaborationMode: {
                mode: "plan",
                settings: {model: "old-model", reasoning_effort: "none", developer_instructions: "Custom plan instructions"},
            },
        } as ThreadSettings);
        const runTurn = vi.spyOn(engine, "runTurn").mockResolvedValue({turn: {id: "t", status: "completed"}} as never);
        await fixture.getCodexAcpClient().sendPrompt(
            {sessionId: "thread", prompt: [{type: "text", text: "hello"}]},
            AgentMode.DEFAULT_AGENT_MODE, ModelId.withDefaultEffort("glm-5.3-flash"), undefined, false, "/test/cwd", [],
        );
        expect(runTurn.mock.calls[0]?.[0]).toMatchObject({
            effort: null,
            collaborationMode: {
                mode: "plan",
                settings: {model: "glm-5.3-flash", reasoning_effort: null, developer_instructions: "Custom plan instructions"},
            },
        });
    });

    it("uses an explicit clear intent when the engine has not sent a settings snapshot", async () => {
        const {createCodexMockTestFixture} = await import("../acp-test-utils");
        const fixture = createCodexMockTestFixture();
        const engine = fixture.getCodexAppServerClient();
        const runTurn = vi.spyOn(engine, "runTurn").mockResolvedValue({turn: {id: "t", status: "completed"}} as never);
        await fixture.getCodexAcpClient().sendPrompt(
            {sessionId: "thread", prompt: [{type: "text", text: "hello"}]},
            AgentMode.DEFAULT_AGENT_MODE, ModelId.withDefaultEffort("glm-5.3-flash"), undefined, false, "/test/cwd", [],
            undefined, undefined, undefined, "default",
        );
        expect(runTurn.mock.calls[0]?.[0].collaborationMode).toMatchObject({
            mode: "default", settings: {model: "glm-5.3-flash", reasoning_effort: null},
        });
    });
});

describe("Fork: disk provider thinking_off", () => {
    it("detects the declaration in raw layers of an old engine without using disabled layers", async () => {
        const {createCodexMockTestFixture} = await import("../acp-test-utils");
        const fixture = createCodexMockTestFixture();
        const engine = fixture.getCodexAppServerClient();
        const provider = {wire_api: "chat", name: "Disk route"};
        vi.spyOn(engine, "initialize").mockResolvedValue({
            userAgent: "nuwax-harness/0.18.84", codexHome: "/test/home", platformFamily: "unix", platformOs: "linux",
        });
        const read = vi.spyOn(engine, "configRead").mockResolvedValue({
            config: {model_providers: {"disk-route": provider}},
            layers: [
                {disabledReason: "untrusted", config: {model_providers: {"disk-route": {thinking_off: {"other-model": "chat_template_kwargs"}}}}},
                {disabledReason: null, config: {model_providers: {"disk-route": {...provider, thinking_off: {"qwen4-35b-a3b": "chat_template_kwargs"}}}}},
            ],
            origins: {},
        } as unknown as ConfigReadResponse);
        const client = fixture.getCodexAcpClient();
        await client.initialize({});
        const models = await client.readDiskThinkingOff("disk-route", "/test/project");
        expect(read).toHaveBeenCalledWith({cwd: "/test/project", includeLayers: true});
        expect(models).toEqual(new Set(["qwen4-35b-a3b"]));
        expect(() => client.assertThinkingOffSupported("disk-route", ModelId.create("qwen4-35b-a3b", "none"), models))
            .toThrow(/requires Nuwax Harness 0\.18\.85/);
        expect(() => client.assertThinkingOffSupported("disk-route", ModelId.create("other-model", "none"), models)).not.toThrow();
    });
});
