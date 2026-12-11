import {afterEach, describe, expect, it, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {createCodexMockTestFixture, createTestModel} from "../acp-test-utils";
import {AgentMode, MODE_CONFIG_ID} from "../../AgentMode";
import {readGatewayConfigFromEnv} from "../../CodexEnvConfig";
import {
    MODEL_CONFIG_ID,
    REASONING_EFFORT_CONFIG_ID,
} from "../../ModelConfigOption";
import type {Model, ReasoningEffortOption, Turn} from "../../app-server/v2";
import {LEGACY_SET_SESSION_MODEL_METHOD} from "../../AcpExtensions";
import {ModelId} from "../../ModelId";
import {
    COLLABORATION_MODE_CONFIG_ID,
    PLAN_COLLABORATION_MODE,
} from "../../CollaborationModeConfig";

const lowEffort: ReasoningEffortOption = {reasoningEffort: "low", description: "Fast"};
const mediumEffort: ReasoningEffortOption = {reasoningEffort: "medium", description: "Balanced"};
const highEffort: ReasoningEffortOption = {reasoningEffort: "high", description: "Thorough"};

function buildModels(): {fast: Model; slow: Model} {
    const fast = createTestModel({
        id: "fast-model",
        displayName: "Fast model",
        description: "Frontier",
        supportedReasoningEfforts: [lowEffort, mediumEffort, highEffort],
        defaultReasoningEffort: "medium",
        additionalSpeedTiers: ["fast"],
    });
    const slow = createTestModel({
        id: "slow-model",
        displayName: "Slow model",
        description: "Strong",
        supportedReasoningEfforts: [lowEffort, mediumEffort],
        defaultReasoningEffort: "low",
        isDefault: false,
    });
    return {fast, slow};
}

async function createSession(
    currentModelId: string,
    availableModels: Array<Model>,
    clientCapabilities?: acp.ClientCapabilities,
    additionalDirectories: string[] = [],
) {
    const fixture = createCodexMockTestFixture();
    const codexAcpAgent = fixture.getCodexAcpAgent();
    const codexAcpClient = fixture.getCodexAcpClient();

    vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, requiresOpenaiAuth: false});
    vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
        sessionId: "session-id",
        currentModelId,
        models: availableModels,
        collaborationMode: "default",
        additionalDirectories,
    });

    if (clientCapabilities) {
        await codexAcpAgent.initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities});
    }

    const response = await codexAcpAgent.newSession({
        cwd: "/test/cwd",
        mcpServers: [],
        _meta: {additionalRoots: additionalDirectories},
    });
    return {fixture, codexAcpAgent, codexAcpClient, response};
}

describe("Session config options", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("exposes mode, model, reasoning_effort and fast-mode in the new session response", async () => {
        const {fast, slow} = buildModels();
        const {response} = await createSession("fast-model[medium]", [fast, slow]);

        const ids = response.configOptions?.map(o => o.id);
        expect(ids).toEqual([MODE_CONFIG_ID, COLLABORATION_MODE_CONFIG_ID, MODEL_CONFIG_ID, REASONING_EFFORT_CONFIG_ID, "fast-mode"]);

        const modelOption = response.configOptions?.find(o => o.id === MODEL_CONFIG_ID);
        expect(modelOption).toMatchObject({
            category: "model",
            currentValue: "fast-model",
            type: "select",
            options: [
                {value: "fast-model", name: "Fast model", description: "Frontier"},
                {value: "slow-model", name: "Slow model", description: "Strong"},
            ],
        });
        expect(modelOption?._meta).toBeUndefined();

        const effortOption = response.configOptions?.find(o => o.id === REASONING_EFFORT_CONFIG_ID);
        expect(effortOption).toMatchObject({
            category: "thought_level",
            currentValue: "medium",
            type: "select",
            options: [
                {value: "low", name: "Low"},
                {value: "medium", name: "Medium"},
                {value: "high", name: "High"},
            ],
        });
        expect(effortOption?._meta).toBeUndefined();

        const modeOption = response.configOptions?.find(o => o.id === MODE_CONFIG_ID);
        expect(modeOption).toMatchObject({
            category: "mode",
            currentValue: AgentMode.DEFAULT_AGENT_MODE.id,
            type: "select",
            options: [
                {
                    value: "read-only",
                    name: "Read-only",
                    description: "Requires approval to edit files and access the internet.",
                },
                {
                    value: "workspace-write",
                    name: "Workspace access",
                    description: "Edit workspace files, run commands, and access the network; ask before writing outside the workspace.",
                },
                {
                    value: "agent",
                    name: "Auto review",
                    description: "Only ask for actions detected as potentially unsafe",
                },
                {
                    value: "agent-full-access",
                    name: "Full access",
                    description: "Unrestricted access to the internet and any file on your computer",
                },
            ],
        });
        expect((modeOption as any).options.map((o: any) => o.value)).toEqual(
            AgentMode.all().map(m => m.id)
        );
        expect(response.modes?.availableModes.map(mode => mode.id)).toEqual([
            "read-only", "workspace-write", "agent", "agent-full-access",
        ]);
    });

    it("shows the current uncataloged model as its own selectable option", async () => {
        const {fast, slow} = buildModels();
        const {codexAcpAgent, response} = await createSession("custom-model[high]", [fast, slow]);

        const ids = response.configOptions?.map(o => o.id);
        expect(ids).toEqual([MODE_CONFIG_ID, COLLABORATION_MODE_CONFIG_ID, MODEL_CONFIG_ID]);

        const modelOption = response.configOptions?.find(o => o.id === MODEL_CONFIG_ID);
        expect(modelOption).toMatchObject({
            category: "model",
            currentValue: "custom-model",
            type: "select",
            options: [
                {value: "custom-model", name: "custom-model", description: null},
                {value: "fast-model", name: "Fast model", description: "Frontier"},
                {value: "slow-model", name: "Slow model", description: "Strong"},
            ],
        });
        expect(response.configOptions?.some(o => o.id === REASONING_EFFORT_CONFIG_ID)).toBe(false);

        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "custom-model",
        });

        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("custom-model[high]");
    });

    it("advertises the default model and its effort as recommended values after negotiation", async () => {
        const {fast, slow} = buildModels();
        const {response} = await createSession("slow-model[medium]", [fast, slow], {
            _meta: {jetbrains: {air: {version: 1, capabilities: ["recommendedValue"]}}},
        });

        expect(response.configOptions?.find(option => option.id === MODEL_CONFIG_ID)).toMatchObject({
            currentValue: "slow-model",
            _meta: {jetbrains: {air: {version: 1, recommendedValue: "fast-model"}}},
        });
        expect(response.configOptions?.find(option => option.id === REASONING_EFFORT_CONFIG_ID)).toMatchObject({
            currentValue: "medium",
            _meta: {jetbrains: {air: {version: 1, recommendedValue: "low"}}},
        });
    });

    it("updates the recommended effort when the selected model changes", async () => {
        const {fast, slow} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[medium]", [fast, slow], {
            _meta: {jetbrains: {air: {version: 1, capabilities: ["recommendedValue"]}}},
        });

        const response = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });

        expect(response.configOptions?.find(option => option.id === MODEL_CONFIG_ID)).toMatchObject({
            currentValue: "slow-model",
            _meta: {jetbrains: {air: {recommendedValue: "fast-model"}}},
        });
        expect(response.configOptions?.find(option => option.id === REASONING_EFFORT_CONFIG_ID)).toMatchObject({
            currentValue: "medium",
            _meta: {jetbrains: {air: {recommendedValue: "low"}}},
        });
    });

    it("omits a model recommendation when the catalog has no default", async () => {
        const {fast, slow} = buildModels();
        fast.isDefault = false;
        const {response} = await createSession("slow-model[medium]", [fast, slow], {
            _meta: {jetbrains: {air: {version: 1, capabilities: ["recommendedValue"]}}},
        });

        expect(response.configOptions?.find(option => option.id === MODEL_CONFIG_ID)?._meta).toBeUndefined();
        expect(response.configOptions?.find(option => option.id === REASONING_EFFORT_CONFIG_ID)).toHaveProperty(
            "_meta.jetbrains.air.recommendedValue",
            "low",
        );
    });

    it("keeps the legacy models list as combined model/effort entries", async () => {
        const {fast, slow} = buildModels();
        const {response} = await createSession("fast-model[medium]", [fast, slow]);

        expect(response.models?.availableModels.map(m => m.modelId)).toEqual([
            "fast-model[low]",
            "fast-model[medium]",
            "fast-model[high]",
            "slow-model[low]",
            "slow-model[medium]",
        ]);
        expect(response.models?.currentModelId).toBe("fast-model[medium]");
    });

    it("changes the agent mode via setSessionConfigOption", async () => {
        const {fast} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[medium]", [fast]);

        const result = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODE_CONFIG_ID,
            value: AgentMode.Agent.id,
        });

        expect(codexAcpAgent.getSessionState("session-id").agentMode).toBe(AgentMode.Agent);
        const modeOption = result.configOptions?.find(o => o.id === MODE_CONFIG_ID);
        expect((modeOption as any).currentValue).toBe(AgentMode.Agent.id);
    });

    it.each([
        {selection: "INITIAL_AGENT_MODE", initialMode: "read-only", modeId: "read-only"},
        {selection: "session/set_mode", initialMode: "agent", modeId: "read-only"},
        {selection: "session/set_mode", initialMode: "workspace-write", modeId: "read-only"},
        {selection: "session/set_mode", initialMode: "agent-full-access", modeId: "read-only"},
        {selection: "session/set_config_option", initialMode: "agent", modeId: "read-only"},
        {selection: "session/set_config_option", initialMode: "workspace-write", modeId: "read-only"},
        {selection: "session/set_config_option", initialMode: "agent-full-access", modeId: "read-only"},
        {selection: "INITIAL_AGENT_MODE", initialMode: "workspace-write", modeId: "workspace-write"},
        {selection: "session/set_mode", initialMode: "read-only", modeId: "workspace-write"},
        {selection: "session/set_config_option", initialMode: "read-only", modeId: "workspace-write"},
    ])("applies $modeId permissions after $selection from $initialMode", async ({selection, initialMode, modeId}) => {
        vi.stubEnv("INITIAL_AGENT_MODE", initialMode);
        const {fast} = buildModels();
        const {fixture, codexAcpAgent, response} = await createSession("fast-model[medium]", [fast], {
            fs: {readTextFile: false, writeTextFile: false},
            terminal: false,
        }, ["/test/extra"]);
        expect(response.modes?.currentModeId).toBe(initialMode);

        if (selection === "session/set_mode") {
            await codexAcpAgent.setSessionMode({sessionId: response.sessionId, modeId});
        } else if (selection === "session/set_config_option") {
            const result = await codexAcpAgent.setSessionConfigOption({
                sessionId: response.sessionId,
                configId: "mode",
                value: modeId,
            });
            expect(result.configOptions.find(option => option.id === "mode")?.currentValue).toBe(modeId);
        }

        const appServer = fixture.getCodexAppServerClient();
        vi.spyOn(appServer, "listSkills").mockResolvedValue({data: []});
        const turn: Turn = {
            id: "turn-id", rootTurnId: null, items: [], itemsView: "notLoaded", status: "inProgress", error: null,
            startedAt: null, completedAt: null, durationMs: null,
        };
        const turnStart = vi.spyOn(appServer, "turnStart").mockResolvedValue({turn});
        vi.spyOn(appServer, "awaitTurnCompleted").mockResolvedValue({
            threadId: response.sessionId,
            turn: {...turn, status: "completed"},
        });

        await codexAcpAgent.prompt({
            sessionId: response.sessionId,
            prompt: [{type: "text", text: "Create summary.md containing PINEAPPLE."}],
        });

        // Assert the actual outgoing policy, independently of the preset object.
        // Additional session roots are writable only in the workspace-write preset.
        const policies = turnStart.mock.calls.map(([{approvalPolicy, approvalsReviewer, sandboxPolicy}]) => ({
            approvalPolicy, approvalsReviewer, sandboxPolicy,
        }));
        await expect(JSON.stringify(policies, null, 2) + "\n").toMatchFileSnapshot(`data/${modeId}-mode-policy.json`);
    });

    it("changes collaboration mode without starting a model turn", async () => {
        const {fast} = buildModels();
        const {codexAcpAgent, codexAcpClient} = await createSession("fast-model[medium]", [fast]);
        const update = vi.spyOn((codexAcpClient as any).codexClient, "threadSettingsUpdate").mockResolvedValue(undefined);

        const result = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: COLLABORATION_MODE_CONFIG_ID,
            value: PLAN_COLLABORATION_MODE,
        });

        expect(update).toHaveBeenCalledWith(expect.objectContaining({
            threadId: "session-id",
            collaborationMode: expect.objectContaining({mode: "plan"}),
        }));
        expect(codexAcpAgent.getSessionState("session-id").collaborationMode).toBe("plan");
        expect(result.configOptions?.find(o => o.id === COLLABORATION_MODE_CONFIG_ID)).toMatchObject({currentValue: "plan"});
    });

    it("toggles collaboration mode with /plan without starting a model turn", async () => {
        const {fast} = buildModels();
        const {fixture, codexAcpAgent, codexAcpClient} = await createSession("fast-model[medium]", [fast]);
        const update = vi.spyOn((codexAcpClient as any).codexClient, "threadSettingsUpdate").mockResolvedValue(undefined);
        const turnStart = vi.spyOn(fixture.getCodexAppServerClient(), "turnStart");

        const enabledResponse = await codexAcpAgent.prompt({
            sessionId: "session-id",
            prompt: [{type: "text", text: "/plan"}],
        });

        expect(enabledResponse.stopReason).toBe("end_turn");
        expect(turnStart).not.toHaveBeenCalled();
        expect(update).toHaveBeenCalledWith(expect.objectContaining({
            threadId: "session-id",
            collaborationMode: expect.objectContaining({mode: "plan"}),
        }));
        expect(codexAcpAgent.getSessionState("session-id").collaborationMode).toBe("plan");

        const disabledResponse = await codexAcpAgent.prompt({
            sessionId: "session-id",
            prompt: [{type: "text", text: "/plan"}],
        });

        expect(disabledResponse.stopReason).toBe("end_turn");
        expect(turnStart).not.toHaveBeenCalled();
        expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
            threadId: "session-id",
            collaborationMode: expect.objectContaining({mode: "default"}),
        }));
        expect(codexAcpAgent.getSessionState("session-id").collaborationMode).toBe("default");
        expect(fixture.getAcpConnectionEvents([])).toContainEqual(expect.objectContaining({
            method: "sessionUpdate",
            args: [expect.objectContaining({
                update: expect.objectContaining({
                    sessionUpdate: "config_option_update",
                    configOptions: expect.arrayContaining([
                        expect.objectContaining({id: COLLABORATION_MODE_CONFIG_ID, currentValue: "plan"}),
                    ]),
                }),
            })],
        }));
        expect(fixture.getAcpConnectionEvents([])).toContainEqual(expect.objectContaining({
            method: "sessionUpdate",
            args: [expect.objectContaining({
                update: expect.objectContaining({
                    sessionUpdate: "config_option_update",
                    configOptions: expect.arrayContaining([
                        expect.objectContaining({id: COLLABORATION_MODE_CONFIG_ID, currentValue: "default"}),
                    ]),
                }),
            })],
        }));
    });

    it("changes the model and keeps the current reasoning effort when supported", async () => {
        const {fast, slow} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[medium]", [fast, slow]);

        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });

        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("slow-model[medium]");
    });

    it("falls back to the new model's default effort when the current effort is unsupported", async () => {
        const {fast, slow} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[high]", [fast, slow]);

        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });

        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("slow-model[low]");
    });

    it("changes only the reasoning effort", async () => {
        const {fast} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[medium]", [fast]);

        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: REASONING_EFFORT_CONFIG_ID,
            value: "high",
        });

        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("fast-model[high]");
    });

    it("keeps an explicit off intent across a model switch when the route declares a mechanism", async () => {
        const {fast, slow} = buildModels();
        vi.stubEnv("NUWAX_DISABLE_THINKING", "true");
        vi.stubEnv("NUWAX_BASE_URL", "https://example.test/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_THINKING_OFF", '{"slow-model":"chat_template_kwargs"}');
        const {codexAcpAgent} = await createSession("fast-model[none]", [fast, slow]);

        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });

        // Without the mechanism this became `slow-model[low]` (thinking silently
        // re-enabled); the declared switch keeps the off intent expressible.
        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("slow-model[none]");
    });

    it("carries an explicit off across a model switch when nothing refuses it (review round 3)", async () => {
        // The tier list is the menu, not the wire: switching onto a model whose
        // menu lists no `none` keeps the session's off (the wire can send
        // `thinking: disabled`); only `reasoning_can_disable = false` refuses.
        const {fast, slow} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[none]", [fast, slow]);
        vi.stubEnv("NUWAX_DISABLE_THINKING", "true");

        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });

        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("slow-model[none]");
    });

    it("accepts an explicit none effort on a route with a declared mechanism only", async () => {
        const {fast} = buildModels();
        vi.stubEnv("NUWAX_DISABLE_THINKING", "true");
        vi.stubEnv("NUWAX_BASE_URL", "https://example.test/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_THINKING_OFF", '{"fast-model":"chat_template_kwargs"}');
        const {codexAcpAgent, codexAcpClient} = await createSession("fast-model[medium]", [fast]);
        vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([fast]);

        await codexAcpAgent.unstable_setSessionModel({
            sessionId: "session-id",
            modelId: "fast-model[none]",
        });
        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("fast-model[none]");
    });

    it("retains an explicit Off across a model switch on the rig Chat wire without inferring any mechanism", async () => {
        // Plan §2.0 (2026-12-05): no inference — the provider carries only what
        // the operator declared. The off intent still survives a model switch
        // (the engine resolves the encoding per request), and the option list
        // offers Off on a Chat route that is not known to refuse it.
        vi.stubEnv("NUWAX_BASE_URL", "https://m10092.nuwax.com/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_MODEL", "qwen4-35b-a3b");
        vi.stubEnv("NUWAX_DISABLE_THINKING", "1");
        const qwen3 = createTestModel({
            id: "qwen3.8-27b", supportedReasoningEfforts: [{reasoningEffort: "none", description: "Off"}],
        });
        const qwen4 = createTestModel({id: "qwen4-35b-a3b", supportedReasoningEfforts: [highEffort], defaultReasoningEffort: "high"});
        const {codexAcpAgent, codexAcpClient} = await createSession("qwen4-35b-a3b[none]", [qwen3, qwen4]);
        const gatewayId = codexAcpClient.getModelProvider();
        expect(gatewayId).not.toBeNull();
        const overrides = codexAcpClient.getModelProviderOverrides(gatewayId);
        expect(JSON.stringify(overrides)).not.toContain("thinking_off");
        for (const model of [qwen4, qwen3, qwen4]) {
            const response = await codexAcpAgent.setSessionConfigOption({sessionId: "session-id", configId: MODEL_CONFIG_ID, value: model.id});
            expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe(`${model.id}[none]`);
            // The option list shows the session's Off; offering Off as a
            // *choice* needs a declared mechanism (see the option-list rule).
            expect(response.configOptions?.find(option => option.id === REASONING_EFFORT_CONFIG_ID)).toMatchObject({currentValue: "none"});
        }
        vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([qwen3, qwen4]);
        await codexAcpAgent.unstable_setSessionModel({sessionId: "session-id", modelId: "qwen4-35b-a3b[none]"});
    });

    it("accepts an Off at selection time on a Chat route that declares no refusal, and leaves the encoding to the engine", async () => {
        // Plan §2.0: without `reasoning_can_disable = false` the adapter does not
        // second-guess the route; the engine resolves mechanism / verified `none`
        // / vendor default and reports a fallback if that is what happened.
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_DISABLE_THINKING", "1");
        const glm = createTestModel({id: "GLM-5.3-Flash", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
        const {codexAcpAgent} = await createSession("GLM-5.3-Flash[high]", [glm]);
        const response = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "none",
        });
        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("GLM-5.3-Flash[none]");
        expect(response.configOptions?.find(option => option.id === REASONING_EFFORT_CONFIG_ID)).toMatchObject({currentValue: "none"});
    });

    it("dispatches an explicit off prompt on a thinking_off route whatever version the engine reports", async () => {
        // Fork (2026-12-04): the adapter and the engine ship together and the
        // adapter pins the engine, so there is no engine-version gate. It used
        // to reject every source build, which reports the workspace version
        // `0.0.0` (only the release CI stamps the tag).
        vi.stubEnv("NUWAX_BASE_URL", "https://example.test/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_MODEL", "qwen4-35b-a3b");
        const qwen4 = createTestModel({id: "qwen4-35b-a3b", supportedReasoningEfforts: [highEffort], defaultReasoningEffort: "high"});
        const fixture = createCodexMockTestFixture();
        const codexAcpAgent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        vi.spyOn(codexAcpClient.appServerClient, "initialize").mockResolvedValue({
            userAgent: "@nuwax-ai/nuwax-harness-acp-ts/0.0.0 (Mac OS 27.2.1; arm64)",
            codexHome: "/test/home", platformFamily: "unix", platformOs: "macos",
        });
        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "session-id",
            currentModelId: "qwen4-35b-a3b[none]",
            models: [qwen4],
            collaborationMode: "default",
            additionalDirectories: [],
        });
        await codexAcpAgent.newSession({cwd: "/test/cwd", mcpServers: [], _meta: {additionalRoots: []}});
        const sendPrompt = vi.spyOn(codexAcpClient, "sendPrompt").mockResolvedValue(null);

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "hi"}]});

        expect(sendPrompt).toHaveBeenCalledTimes(1);
        expect(sendPrompt.mock.calls[0]?.[2]).toMatchObject({model: "qwen4-35b-a3b", effort: "none"});
    });

    it("accepts an explicit off through the legacy entry on a non-refusing route (review round 3)", async () => {
        // No gateway, no declared mechanism: the route does not REFUSE, so the
        // legacy entry stores the off and the engine decides the encoding (a
        // vendor-default fallback with a notice when nothing is declared).
        // The legacy DISABLE_THINKING switch is now merged into the
        // environment's intent and pins the session, so it cannot be refused.
        const {fast} = buildModels();
        const {codexAcpAgent, codexAcpClient} = await createSession("fast-model[medium]", [fast]);
        vi.stubEnv("NUWAX_DISABLE_THINKING", "true");
        vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([fast]);

        await codexAcpAgent.unstable_setSessionModel({
            sessionId: "session-id",
            modelId: "fast-model[none]",
        });
        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("fast-model[none]");
    });

    it("refreshes the cached model list when unstable_setSessionModel picks a freshly fetched model", async () => {
        const fixture = createCodexMockTestFixture();
        const codexAcpAgent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const {fast} = buildModels();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "session-id",
            currentModelId: "fast-model[medium]",
            models: [fast],
            collaborationMode: "default",
            additionalDirectories: [],
        });
        await codexAcpAgent.newSession({cwd: "/test/cwd", mcpServers: []});

        const extraModel = createTestModel({
            id: "extra-model",
            displayName: "Extra model",
            description: "Added after session start",
            supportedReasoningEfforts: [mediumEffort],
            defaultReasoningEffort: "medium",
        });
        vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([fast, extraModel]);

        await codexAcpAgent.unstable_setSessionModel({
            sessionId: "session-id",
            modelId: "extra-model[medium]",
        });

        const sessionState = codexAcpAgent.getSessionState("session-id");
        expect(sessionState.availableModels.map(m => m.id)).toEqual(["fast-model", "extra-model"]);
    });

    it("changes the model through the legacy session/set_model extMethod", async () => {
        const {fast, slow} = buildModels();
        const {codexAcpAgent, codexAcpClient} = await createSession("fast-model[medium]", [fast]);
        vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([fast, slow]);

        const response = await codexAcpAgent.extMethod(LEGACY_SET_SESSION_MODEL_METHOD, {
            sessionId: "session-id",
            modelId: "slow-model[medium]",
        });

        expect(response).toEqual({});
        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("slow-model[medium]");
    });

    it("rejects unknown model, effort, and mode values", async () => {
        const {fast} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[medium]", [fast]);

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "unknown-model",
        })).rejects.toThrow();

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: REASONING_EFFORT_CONFIG_ID,
            value: "wishful",
        })).rejects.toThrow();

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODE_CONFIG_ID,
            value: "no-such-mode",
        })).rejects.toThrow();
    });
});

describe("explicit Off across wires (plan §2.0)", () => {
    const lowEffort2 = {reasoningEffort: "low", description: "Fast"};
    const highEffort2 = {reasoningEffort: "high", description: "Thorough"};

    it("non-Chat wire: an explicit Off is selectable (the wire sends thinking:disabled); the tier list is only the menu (review round 3)", async () => {
        vi.stubEnv("NUWAX_API_PROTOCOL", "anthropic");
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/anthropic");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"default_effort":"low","reasoning_effort_levels":["low","high"]}');
        try {
            const glm = createTestModel({id: "GLM-5.3-Flash", supportedReasoningEfforts: [lowEffort2, highEffort2], defaultReasoningEffort: "high"});
            const {codexAcpAgent} = await createSession("GLM-5.3-Flash[low]", [glm]);
            await codexAcpAgent.setSessionConfigOption({
                sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "none",
            });
            expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("GLM-5.3-Flash[none]");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("a pinned session on an Anthropic model whose menu lists only low/high is NOT refused (review round 3)", async () => {
        vi.stubEnv("NUWAX_API_PROTOCOL", "anthropic");
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/anthropic");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"force_off":true,"reasoning_effort_levels":["low","high"]}');
        try {
            const glm = createTestModel({id: "GLM-5.3-Flash", supportedReasoningEfforts: [lowEffort2, highEffort2], defaultReasoningEffort: "high"});
            const {codexAcpAgent} = await createSession("GLM-5.3-Flash[none]", [glm]);
            // Selecting the model again under the pin must not throw "always thinks".
            await codexAcpAgent.setSessionConfigOption({sessionId: "session-id", configId: MODEL_CONFIG_ID, value: "GLM-5.3-Flash"});
            expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("GLM-5.3-Flash[none]");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("reasoning_can_disable=false refuses an Off on the Anthropic wire too (review round 3)", async () => {
        vi.stubEnv("NUWAX_API_PROTOCOL", "anthropic");
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/anthropic");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"reasoning_can_disable":false,"reasoning_effort_levels":["low","high"]}');
        try {
            const glm = createTestModel({id: "GLM-5.3-Flash", supportedReasoningEfforts: [lowEffort2, highEffort2], defaultReasoningEffort: "high"});
            const {codexAcpAgent} = await createSession("GLM-5.3-Flash[high]", [glm]);
            await expect(codexAcpAgent.setSessionConfigOption({
                sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "none",
            })).rejects.toThrow(/reasoning_can_disable = false/);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("non-Chat wire: switching onto a model without `none` falls to that model's default tier (baseline behaviour)", async () => {
        // Baseline: `routeCanTurnOff` was mechanism-only, so on the Anthropic
        // wire the switch fell through to findSupportedEffort ?? default. The
        // "always thinks" refusal belongs to the session/model apply path
        // (applyModelAndEffort), not to the switch itself.
        vi.stubEnv("NUWAX_API_PROTOCOL", "anthropic");
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/anthropic");
        vi.stubEnv("NUWAX_DISABLE_THINKING", "1");
        const glm = createTestModel({id: "GLM-5.3-Flash", supportedReasoningEfforts: [lowEffort2, highEffort2], defaultReasoningEffort: "high"});
        const other = createTestModel({id: "Other-Model", supportedReasoningEfforts: [lowEffort2, highEffort2], defaultReasoningEffort: "low"});
        const {codexAcpAgent} = await createSession("Other-Model[low]", [glm, other]);
        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id", configId: MODEL_CONFIG_ID, value: "GLM-5.3-Flash",
        });
        // the current tier (`low`) is supported by the target model, so it is kept
        expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("GLM-5.3-Flash[low]");
    });

});

describe("force_off pins the session (plan 2026-12-06)", () => {
    it("refuses a host's explicit tier by name and keeps the off", async () => {
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"force_off":true,"reasoning_effort_levels":["low","high"]}');
        try {
            const m = createTestModel({id: "m", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
            const {codexAcpAgent} = await createSession("m[none]", [m]);
            await expect(codexAcpAgent.setSessionConfigOption({
                sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "high",
            })).rejects.toThrow(/force_off = true/);
            expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("m[none]");
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

// ---- codex review 2026-12-06: force_off must hold at every entry -----------------------

describe("force_off holds at every entry (codex review 2026-12-06)", () => {
    const forceOffEnv = {
        "NUWAX_BASE_URL": "https://gw.example/v1",
        "NUWAX_WIRE_API": "chat",
        "NUWAX_THINKING_CONFIG": '{"force_off":true,"reasoning_effort_levels":["low","high"]}',
    };

    it("the legacy session/set_model entry cannot turn thinking back on", async () => {
        Object.entries(forceOffEnv).forEach(([k, v]) => vi.stubEnv(k, v));
        try {
            const m = createTestModel({id: "m", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
            const {codexAcpAgent, codexAcpClient} = await createSession("m[none]", [m]);
            vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([m]);
            await expect(codexAcpAgent.unstable_setSessionModel({sessionId: "session-id", modelId: "m[high]"}))
                .rejects.toThrow(/force_off = true/);
            expect(codexAcpAgent.getSessionState("session-id").currentModelId).toBe("m[none]");
            // The config-option entry refuses too.
            await expect(codexAcpAgent.setSessionConfigOption({
                sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "high",
            })).rejects.toThrow(/force_off = true/);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("the turn's effort resolves to off even if the stored state was changed by another path", async () => {
        Object.entries(forceOffEnv).forEach(([k, v]) => vi.stubEnv(k, v));
        try {
            const m = createTestModel({id: "m", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
            const {codexAcpAgent} = await createSession("m[none]", [m]);
            // Simulate a stale/foreign write to the session state.
            codexAcpAgent.getSessionState("session-id").currentModelId = "m[high]";
            const resolved = (codexAcpAgent as unknown as {effectiveTurnEffort: (s: unknown) => {effort: string}}).effectiveTurnEffort(codexAcpAgent.getSessionState("session-id"));
            expect(resolved.effort).toBe("none");
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe("force_off: the sentinel stays selectable (review round 2)", () => {
    it("a pinned session may clear the explicit tier (vendor default) but not pick a positive one", async () => {
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"force_off":true,"reasoning_effort_levels":["low","high"]}');
        try {
            const m = createTestModel({id: "m", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
            const {codexAcpAgent} = await createSession("m[none]", [m]);
            await expect(codexAcpAgent.setSessionConfigOption({
                sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "default",
            })).resolves.toBeDefined();
            // Still pinned: the turn resolves to off, and a positive tier is refused.
            const resolved = (codexAcpAgent as unknown as {effectiveTurnEffort: (s: unknown) => {effort: string}}).effectiveTurnEffort(codexAcpAgent.getSessionState("session-id"));
            expect(resolved.effort).toBe("none");
            await expect(codexAcpAgent.setSessionConfigOption({
                sessionId: "session-id", configId: REASONING_EFFORT_CONFIG_ID, value: "high",
            })).rejects.toThrow(/force_off = true/);
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe("model switch keeps the vendor-default sentinel (codex review round 3)", () => {
    it("a session that never chose a tier stays on the sentinel after switching to a low-only model", async () => {
        const {fast, slow} = buildModels();
        const {codexAcpAgent} = await createSession("fast-model[default]", [fast, slow]);
        const state = codexAcpAgent.getSessionState("session-id");
        expect(state.clearReasoningEffort).toBeFalsy();
        await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id", configId: MODEL_CONFIG_ID, value: "slow-model",
        });
        const after = codexAcpAgent.getSessionState("session-id");
        expect(after.currentModelId).toBe("slow-model[default]");
        expect(after.clearReasoningEffort).toBe(true);
        // An explicit tier the target does not take still falls to the target's default.
        const other = createTestModel({id: "high-only", supportedReasoningEfforts: [highEffort], defaultReasoningEffort: "high"});
        const second = await createSession("fast-model[medium]", [fast, other]);
        await second.codexAcpAgent.setSessionConfigOption({sessionId: "session-id", configId: MODEL_CONFIG_ID, value: "high-only"});
        expect(second.codexAcpAgent.getSessionState("session-id").currentModelId).toBe("high-only[high]");
    });
});

describe("pin × explicit refusal = configuration conflict (codex review round 4)", () => {
    const env = {
        "NUWAX_BASE_URL": "https://gw.example/v1",
        "NUWAX_WIRE_API": "chat",
        // The intent (force_off) and the provider's refusal come from different places.
        "NUWAX_THINKING_CONFIG": '{"force_off":true,"reasoning_effort_levels":["low","high"],"reasoning_can_disable":false}',
    };

    it("the JSON itself refuses the contradiction at startup", () => {
        Object.entries(env).forEach(([k, v]) => vi.stubEnv(k, v));
        try {
            expect(() => readGatewayConfigFromEnv()).toThrow(/conflicts with reasoning_can_disable = false/);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("a pinned session on a Refused route refuses the turn instead of sending its stored tier", async () => {
        // Build the contradiction the way a real deployment can: the pin from
        // the environment, the refusal from a provider definition.
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"force_off":true,"reasoning_effort_levels":["low","high"]}');
        try {
            const m = createTestModel({id: "m", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
            const {codexAcpAgent, codexAcpClient} = await createSession("m[high]", [m]);
            const pid = codexAcpClient.getModelProvider();
            // The provider definition says the opposite of the pin (as config.toml could).
            const overrides = codexAcpClient.getModelProviderOverrides(pid) as {model_providers: Record<string, Record<string, unknown>>};
            overrides.model_providers[pid!]!["reasoning_can_disable"] = false;
            (codexAcpClient as unknown as {config: {model_providers: Record<string, Record<string, unknown>>}}).config = overrides;
            const server = codexAcpAgent as unknown as {effectiveTurnEffort: (s: unknown) => {effort: string}};
            expect(() => server.effectiveTurnEffort(codexAcpAgent.getSessionState("session-id"))).toThrow(/contradict/);
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe("a config write drops what existing sessions cached (codex review round 5)", () => {
    it("re-reads the provider view before the next turn, so a conflict that refused before the write still refuses", async () => {
        vi.stubEnv("NUWAX_BASE_URL", "https://gw.example/v1");
        vi.stubEnv("NUWAX_WIRE_API", "chat");
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"force_off":true,"reasoning_effort_levels":["low","high"]}');
        try {
            const m = createTestModel({id: "m", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"});
            const {codexAcpAgent, codexAcpClient} = await createSession("m[high]", [m]);
            const pid = codexAcpClient.getModelProvider();
            const overrides = codexAcpClient.getModelProviderOverrides(pid) as {model_providers: Record<string, Record<string, unknown>>};
            overrides.model_providers[pid!]!["reasoning_can_disable"] = false;
            (codexAcpClient as unknown as {config: unknown}).config = overrides;
            const server = codexAcpAgent as unknown as {effectiveTurnEffort: (s: unknown) => {effort: string}};
            const state = codexAcpAgent.getSessionState("session-id");
            expect(() => server.effectiveTurnEffort(state)).toThrow(/contradict/);
            // A write drops the client's cached view; the session's must follow.
            codexAcpClient.invalidateProviderConfigCache();
            expect(() => server.effectiveTurnEffort(state)).toThrow(/contradict/);
            expect(codexAcpClient.providerConfigGenerationNow()).toBeGreaterThan(state.providerViewGeneration ?? 0);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("a write WITHOUT reloadUserConfig still invalidates (a new session must read the disk fresh)", async () => {
        const fixture = createCodexMockTestFixture();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        let canDisable = true;
        appServer.configRead = (async () => ({
            config: {model_providers: {"disk-gw": {name: "d", base_url: "https://d.example/v1", wire_api: "chat", reasoning_can_disable: canDisable}}},
        })) as never;
        (appServer as unknown as {sendRequest: () => Promise<unknown>}).sendRequest = async () => ({});
        expect((await client.effectiveProviderConfig("disk-gw", "/w"))?.["reasoning_can_disable"]).toBe(true);
        canDisable = false;
        await appServer.configBatchWrite({edits: [], reloadUserConfig: false});
        expect((await client.effectiveProviderConfig("disk-gw", "/w"))?.["reasoning_can_disable"]).toBe(false);
    });
});
