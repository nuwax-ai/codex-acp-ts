import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
    createCodexMockTestFixture,
    createTestModel,
    createTestSessionState,
    deferred,
    mockPromptTurn,
    type CodexMockTestFixture,
} from "../acp-test-utils";
import { OPENAI_PROVIDER_ID } from "../../CodexAcpClient";
import { GatewayListingError } from "../../GatewayModelDiscovery";
import { MODEL_CONFIG_ID } from "../../ModelConfigOption";
import type { Model } from "../../app-server/v2";
import type { ModelProviderModelsListParams, ModelProviderModelsListResponse } from "../../app-server/v2";

const GATEWAY = {
    providerId: OPENAI_PROVIDER_ID,
    apiType: "openai",
    baseUrl: "https://gateway.example/v1/",
    headers: { Authorization: "Bearer secret" },
} as const;
const POLICY = "policy-1";
let listMock: ReturnType<
    typeof vi.fn<(params: ModelProviderModelsListParams) => Promise<ModelProviderModelsListResponse>>
>;

const highEffort = {
    reasoningEffort: "high",
    description: "Thorough",
} as const;

function codexModels(): Model[] {
    return [
        createTestModel({
            id: "gpt-5.5",
            isDefault: true,
            supportedReasoningEfforts: [highEffort],
            defaultReasoningEffort: "high",
        }),
        createTestModel({ id: "gpt-5.4", isDefault: false }),
        createTestModel({ id: "mini", model: "gpt-5.4-mini", isDefault: false }),
        createTestModel({ id: "gpt-5.3-codex", isDefault: false }),
    ];
}

function listing(ids: string[]): ModelProviderModelsListResponse {
    return { models: ids, policyContext: POLICY };
}

function createFixture(
    models: Model[] = codexModels(),
    restartCodexClient?: Parameters<typeof createCodexMockTestFixture>[0],
): CodexMockTestFixture {
    const fixture = createCodexMockTestFixture(restartCodexClient);
    const appServer = fixture.getCodexAppServerClient();
    vi.spyOn(appServer, "listModels").mockResolvedValue({
        data: models,
        nextCursor: null,
    });
    vi.spyOn(appServer, "modelProviderModelsContext").mockResolvedValue({
        policyContext: POLICY,
    });
    vi.spyOn(appServer, "modelProviderModelsList").mockImplementation(async (params) => listMock(params));
    vi.spyOn(fixture.getCodexAcpClient(), "readAuthRequirement").mockResolvedValue({ required: false, account: null });
    vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockResolvedValue({
        account: null,
        requiresOpenaiAuth: false,
    });
    return fixture;
}

async function openSession(fixture: CodexMockTestFixture, threadModel: string) {
    vi.spyOn(fixture.getCodexAppServerClient(), "threadStart").mockResolvedValue({
        thread: { id: "thread-id" },
        model: threadModel,
        modelProvider: "custom-gateway",
        reasoningEffort: "high",
        serviceTier: null,
    } as never);
    return await fixture.getCodexAcpAgent().newSession({ cwd: "/workspace", mcpServers: [] });
}

function modelOptionValues(response: Awaited<ReturnType<typeof openSession>>): string[] {
    const option = response.configOptions?.find((o) => o.id === MODEL_CONFIG_ID);
    return (option as { options: Array<{ value: string }> }).options.map((o) => o.value);
}

describe("Gateway model discovery (providers/set)", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        listMock = vi.fn(async () => listing(codexModels().map((model) => model.id)));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("lists through Harness with the candidate headers, never Node fetch", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4"]));
        const fixture = createFixture();
        const appServer = fixture.getCodexAppServerClient();

        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        expect(appServer.modelProviderModelsContext).toHaveBeenCalledTimes(2);
        expect(appServer.modelProviderModelsList).toHaveBeenCalledWith({
            baseUrl: GATEWAY.baseUrl,
            headers: {
                "X-Client-Feature-ID": "codex",
                Authorization: "Bearer secret",
                Accept: "application/json",
            },
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("narrows the models to the listed ones, ignoring case and date suffixes, with one default", async () => {
        listMock.mockResolvedValue(listing(["GPT-5.4-2026-03-05", "gpt-5.4-mini-20260305", "unknown-model"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const models = await fixture.getCodexAcpClient().fetchAvailableModels();

        expect(models.map((m) => [m.id, m.isDefault])).toEqual([
            ["gpt-5.4", true],
            ["mini", false],
        ]);
        await expect(JSON.stringify(models, null, 2)).toMatchFileSnapshot("data/gateway-model-discovery-narrowed.json");
    });

    it("reports the narrowed models in a new session", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4", "gpt-5.4-mini"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const response = await openSession(fixture, "gpt-5.4");

        expect(modelOptionValues(response)).toEqual(["gpt-5.4", "mini"]);
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[high]");
    });

    it("replaces a thread model the gateway does not list with the narrowed default, also on turn/start", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4", "gpt-5.4-mini"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const response = await openSession(fixture, "gpt-5.5");
        expect(response.configOptions?.find((o) => o.id === MODEL_CONFIG_ID)?.currentValue).toBe("gpt-5.4");
        expect(modelOptionValues(response)).toEqual(["gpt-5.4", "mini"]);
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");

        const turnStart = mockPromptTurn(fixture, response.sessionId);
        await fixture.getCodexAcpAgent().prompt({
            sessionId: response.sessionId,
            prompt: [{ type: "text", text: "hi" }],
        });
        expect(turnStart).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5.4", effort: "medium" }));
    });

    it("keeps a thread model that the gateway lists but Codex does not know", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4", "gpt-6.1-sol"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const response = await openSession(fixture, "gpt-6.1-sol");

        expect(response.configOptions?.find((o) => o.id === MODEL_CONFIG_ID)?.currentValue).toBe("gpt-6.1-sol");
        expect(modelOptionValues(response)).toEqual(["gpt-6.1-sol", "gpt-5.4"]);
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-6.1-sol[high]");
    });

    it.each([
        ["a transport failure", new GatewayListingError("Model listing GET /v1/models returned 503: unavailable")],
        ["a malformed body", new GatewayListingError("Model listing GET /v1/models returned a malformed body")],
        ["a policy denial", new GatewayListingError("Model listing GET /v1/models failed: destination denied")],
    ])("fails providers/set and keeps the current routing after %s", async (_name, error) => {
        listMock.mockRejectedValue(error);
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        await expect(agent.setProvider(GATEWAY)).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining(error.message),
        });

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).not.toBe(GATEWAY.baseUrl);
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("fails providers/set without the value of an invalid header", async () => {
        const fixture = createFixture();

        const error = await fixture
            .getCodexAcpAgent()
            .setProvider({
                ...GATEWAY,
                headers: { Authorization: "Bearer secret\nx" },
            })
            .then(
                () => null,
                (e: acp.RequestError) => e,
            );

        expect(error?.code).toBe(-32603);
        expect(error?.message).toContain('Model listing GET /v1/models failed: the header "Authorization" is invalid');
        expect(error?.message).not.toContain("secret");
        expect(listMock).not.toHaveBeenCalled();
    });

    it("fails providers/set without the credentials of a base URL that carries them", async () => {
        const fixture = createFixture();

        const error = await fixture
            .getCodexAcpAgent()
            .setProvider({
                ...GATEWAY,
                baseUrl: "https://user:pw@gateway.example/v1",
            })
            .then(
                () => null,
                (e: acp.RequestError) => e,
            );

        expect(error?.code).toBe(-32603);
        expect(error?.message).toContain(
            "Model listing GET /v1/models failed: the base URL is invalid or carries credentials",
        );
        expect(error?.message).not.toContain("user:pw");
        expect(listMock).not.toHaveBeenCalled();
    });

    it("drops a listing that a providers/disable overtook", async () => {
        const listed = deferred<ModelProviderModelsListResponse>();
        listMock.mockReturnValue(listed.promise);
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        const set = agent.setProvider(GATEWAY);
        await agent.disableProvider({ providerId: OPENAI_PROVIDER_ID });
        listed.resolve(listing(["gpt-5.4"]));
        await set;

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe("https://api.openai.com/v1");
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("drops a listing that a newer providers/set overtook", async () => {
        const firstListed = deferred<ModelProviderModelsListResponse>();
        listMock.mockReturnValueOnce(firstListed.promise).mockResolvedValueOnce(listing(["gpt-5.3-codex"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        const first = agent.setProvider(GATEWAY);
        await agent.setProvider({
            ...GATEWAY,
            baseUrl: "https://other.example/v1",
        });
        firstListed.resolve(listing(["gpt-5.4"]));
        await first;

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map((m) => m.id)).toEqual(["gpt-5.3-codex"]);
    });

    it("does not let a stale catalog refresh replace a newly applied gateway", async () => {
        listMock.mockResolvedValueOnce(listing(["gpt-5.4"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        await agent.setProvider(GATEWAY);

        const staleListing = deferred<ModelProviderModelsListResponse>();
        vi.mocked(fixture.getCodexAppServerClient().modelProviderModelsContext).mockResolvedValue({
            policyContext: "policy-2",
        });
        listMock.mockImplementation(async (params) =>
            params.baseUrl === GATEWAY.baseUrl ? staleListing.promise : listing(["gpt-5.3-codex"]),
        );
        const staleRefresh = client.fetchAvailableModels();
        await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
        await agent.setProvider({ ...GATEWAY, baseUrl: "https://other.example/v1" });
        staleListing.resolve(listing(["gpt-5.4"]));
        await staleRefresh;

        expect(agent.listProviders({}).providers[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect((await client.fetchAvailableModels()).map((model) => model.id)).toEqual(["gpt-5.3-codex"]);
    });

    it.each([true, false])("keeps the current gateway if the replacement denies the candidate (old connection lost: %s)", async (connectionLost) => {
        const replacementFixture = createFixture();
        const replacement = replacementFixture.getCodexAcpClient();
        vi.spyOn(replacement, "initialize").mockResolvedValue();
        const resumePrevious = vi.spyOn(replacement, "resumeSession").mockResolvedValue({ models: [] } as never);
        vi.mocked(replacementFixture.getCodexAppServerClient().modelProviderModelsContext)
            .mockResolvedValue({ policyContext: "replacement-policy" });
        const applyCandidate = vi.spyOn(replacement, "setProvider");
        const restart = vi.fn().mockResolvedValue(replacement);
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({ protocolVersion: acp.PROTOCOL_VERSION });
        listMock.mockResolvedValueOnce(listing(["gpt-5.4"]));
        await agent.setProvider(GATEWAY);
        const sessions = (
            agent as unknown as {
                sessions: Map<string, ReturnType<typeof createTestSessionState>>;
            }
        ).sessions;
        sessions.set("thread-1", createTestSessionState({ sessionId: "thread-1" }));
        if (connectionLost) {
            vi.mocked(fixture.getCodexAppServerClient().modelProviderModelsContext).mockRejectedValueOnce(
                new Error("connection is disposed"),
            );
        } else {
            listMock.mockResolvedValueOnce(listing(["gpt-5.3-codex"]));
        }
        listMock.mockRejectedValueOnce(new Error("candidate unavailable"));

        await expect(agent.setProvider({
            ...GATEWAY,
            baseUrl: "https://other.example/v1",
        })).rejects.toThrow(/candidate unavailable/);

        expect(restart).toHaveBeenCalledOnce();
        expect(applyCandidate).not.toHaveBeenCalled();
        expect(resumePrevious).toHaveBeenCalledOnce();
        expect(replacement.listProviders()[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
        expect(agent.listProviders({}).providers[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
    });

    it("applies a providers/set to the app-server that a provider restart starts while it lists the models", async () => {
        const otherListed = deferred<ModelProviderModelsListResponse>();
        listMock.mockImplementation(async (params) =>
            params.baseUrl.startsWith("https://other.example") ? otherListed.promise : listing(["gpt-5.4"]),
        );
        const firstInitialized = deferred<void>();
        const first = createFixture().getCodexAcpClient();
        vi.spyOn(first, "initialize").mockReturnValue(firstInitialized.promise);
        vi.spyOn(first, "resumeSession").mockResolvedValue({ models: [] } as never);
        const second = createFixture().getCodexAcpClient();
        vi.spyOn(second, "initialize").mockResolvedValue();
        vi.spyOn(second, "resumeSession").mockResolvedValue({
            models: [],
        } as never);
        const restart = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({ protocolVersion: acp.PROTOCOL_VERSION });
        const sessions = (
            agent as unknown as {
                sessions: Map<string, ReturnType<typeof createTestSessionState>>;
            }
        ).sessions;
        sessions.set("thread-1", createTestSessionState({ sessionId: "thread-1" }));

        const firstSet = agent.setProvider(GATEWAY);
        await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
        const otherSet = agent.setProvider({
            ...GATEWAY,
            baseUrl: "https://other.example/v1",
        });
        firstInitialized.resolve();
        await firstSet;
        otherListed.resolve(listing(["gpt-5.3-codex"]));
        await otherSet;

        expect(restart).toHaveBeenCalledTimes(2);
        expect(agent.listProviders({}).providers[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect(second.listProviders()[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect((await second.fetchAvailableModels()).map((m) => m.id)).toEqual(["gpt-5.3-codex"]);
    });

    it("narrows the models of an open session after providers/set and widens them after providers/disable", async () => {
        const replacements = [createFixture(), createFixture()].map((replacementFixture) => {
            vi.spyOn(replacementFixture.getCodexAppServerClient(), "threadResume").mockResolvedValue({
                thread: { id: "thread-id" },
                model: "gpt-5.5",
                modelProvider: "custom-gateway",
                reasoningEffort: "high",
                serviceTier: null,
            } as never);
            const client = replacementFixture.getCodexAcpClient();
            vi.spyOn(client, "initialize").mockResolvedValue();
            return client;
        });
        const restart = vi.fn().mockResolvedValueOnce(replacements[0]).mockResolvedValueOnce(replacements[1]);
        listMock.mockResolvedValue(listing(["gpt-5.4", "gpt-5.4-mini"]));
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({ protocolVersion: acp.PROTOCOL_VERSION });
        const response = await openSession(fixture, "gpt-5.5");
        expect(modelOptionValues(response)).toEqual(["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"]);
        const lastModelUpdate = () => {
            const updates = fixture
                .getAcpConnectionEvents([])
                .filter((event) => event.method === "sessionUpdate")
                .map((event) => (event.args[0] as acp.SessionNotification).update)
                .filter((update) => update.sessionUpdate === "config_option_update");
            const option = updates.at(-1)?.configOptions.find((o) => o.id === MODEL_CONFIG_ID);
            return {
                currentValue: option?.currentValue,
                values: (option as { options: Array<{ value: string }> } | undefined)?.options.map((o) => o.value),
            };
        };

        await agent.setProvider(GATEWAY);
        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");
        expect(lastModelUpdate()).toEqual({
            currentValue: "gpt-5.4",
            values: ["gpt-5.4", "mini"],
        });

        await agent.disableProvider({ providerId: OPENAI_PROVIDER_ID });
        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");
        expect(lastModelUpdate()).toEqual({
            currentValue: "gpt-5.4",
            values: ["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"],
        });
    });

    it("treats a Harness redirect error as a failed listing without Node fallback", async () => {
        listMock.mockRejectedValue(
            new GatewayListingError("model listing returned HTTP 307; redirects are not followed"),
        );
        const fixture = createFixture();

        await expect(fixture.getCodexAcpAgent().setProvider(GATEWAY)).rejects.toThrow(/redirect/i);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("passes the base URL and query unchanged for Harness to append /models", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4"]));
        const fixture = createFixture();

        await fixture.getCodexAcpAgent().setProvider({
            ...GATEWAY,
            baseUrl: "https://gateway.example/v1?tenant=t1",
        });

        expect(listMock).toHaveBeenCalledWith(
            expect.objectContaining({
                baseUrl: "https://gateway.example/v1?tenant=t1",
            }),
        );
    });

    it("offers no model when the gateway lists none of the Codex models", async () => {
        listMock.mockResolvedValue(listing([]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual([]);
        const response = await openSession(fixture, "gpt-5.5");
        expect(response.configOptions?.find((o) => o.id === MODEL_CONFIG_ID)).toBeUndefined();
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-5.5[high]");
    });

    it.each([400, 401, 403, 404, 405, 429])(
        "sets a gateway whose Harness listing reports %s and narrows nothing",
        async (status) => {
            listMock.mockResolvedValue({ models: null, policyContext: POLICY });
            const fixture = createFixture();

            await expect(
                fixture.getCodexAcpAgent().setProvider({
                    ...GATEWAY,
                    headers: { ...GATEWAY.headers, "X-Test-Status": String(status) },
                }),
            ).resolves.toEqual({});

            expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
            expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
        },
    );

    it("does not list models when providers/set was not used", async () => {
        const fixture = createFixture();

        const response = await openSession(fixture, "gpt-5.5");

        expect(listMock).not.toHaveBeenCalled();
        expect(modelOptionValues(response)).toEqual(["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"]);
    });

    it("does not list models for the gateway auth method", async () => {
        const fixture = createFixture();

        await fixture.getCodexAcpAgent().authenticate({
            methodId: "gateway",
            _meta: {
                gateway: {
                    baseUrl: "https://gateway.example/v1",
                    headers: { Authorization: "Bearer secret" },
                },
            },
        });

        expect(listMock).not.toHaveBeenCalled();
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("stops narrowing after providers/disable", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.setProvider(GATEWAY);
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map((m) => m.id)).toEqual(["gpt-5.4"]);

        await agent.disableProvider({ providerId: OPENAI_PROVIDER_ID });

        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("reuses the listing only while provider configuration and policy context match", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        await agent.setProvider(GATEWAY);
        await agent.setProvider({ ...GATEWAY, headers: { ...GATEWAY.headers } });
        expect(listMock).toHaveBeenCalledOnce();

        await agent.setProvider({
            ...GATEWAY,
            headers: { Authorization: "Bearer other" },
        });
        expect(listMock).toHaveBeenCalledTimes(2);

        vi.mocked(fixture.getCodexAppServerClient().modelProviderModelsContext).mockResolvedValue({
            policyContext: "policy-2",
        });
        listMock.mockResolvedValue(listing(["gpt-5.3-codex"]));
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map((m) => m.id)).toEqual(["gpt-5.3-codex"]);
        expect(listMock).toHaveBeenCalledTimes(3);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("gives the listing to the app-server that a provider restart starts", async () => {
        listMock.mockResolvedValue(listing(["gpt-5.4"]));
        const replacement = createFixture().getCodexAcpClient();
        vi.spyOn(replacement, "initialize").mockResolvedValue();
        vi.spyOn(replacement, "resumeSession").mockResolvedValue({
            models: [],
        } as never);
        const fixture = createFixture(codexModels(), vi.fn().mockResolvedValue(replacement));
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({ protocolVersion: acp.PROTOCOL_VERSION });
        const sessions = (
            agent as unknown as {
                sessions: Map<string, ReturnType<typeof createTestSessionState>>;
            }
        ).sessions;
        sessions.set("thread-1", createTestSessionState({ sessionId: "thread-1" }));

        await agent.setProvider(GATEWAY);

        expect(listMock).toHaveBeenCalledOnce();
        expect((await replacement.fetchAvailableModels()).map((m) => m.id)).toEqual(["gpt-5.4"]);
    });

    it("fails with an upgrade hint when the engine lacks policy-aware discovery", async () => {
        const fixture = createFixture();
        vi.mocked(fixture.getCodexAppServerClient().modelProviderModelsContext).mockRejectedValue(
            new Error("Method not found"),
        );

        await expect(fixture.getCodexAcpAgent().setProvider(GATEWAY)).rejects.toThrow(/upgrade nuwax-harness/);
        expect(listMock).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(["localhost:8080/v1", "file:///tmp/models", "ws://gateway.example/v1"])(
        "rejects the non-http base URL %s with invalid_params",
        async (baseUrl) => {
            const fixture = createFixture();

            await expect(fixture.getCodexAcpAgent().setProvider({ ...GATEWAY, baseUrl })).rejects.toMatchObject({
                code: -32602,
            });
            expect(listMock).not.toHaveBeenCalled();
        },
    );

    it("keeps the previous gateway when setting another one fails to list", async () => {
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        listMock.mockResolvedValueOnce(listing(["gpt-5.4"]));
        await agent.setProvider(GATEWAY);
        listMock.mockRejectedValueOnce(new GatewayListingError("unavailable"));

        await expect(agent.setProvider({ ...GATEWAY, baseUrl: "https://other.example/v1" })).rejects.toThrow();

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map((m) => m.id)).toEqual(["gpt-5.4"]);
    });
});
