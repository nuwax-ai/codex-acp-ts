import {
    type ApiKeyAuthRequest,
    CODEX_API_KEY_ENV_VAR,
    type CodexAuthRequest,
    GatewayAuthMethod,
    type GatewayAuthRequest,
    isCodexAuthRequest,
    OPENAI_API_KEY_ENV_VAR,
} from "./CodexAuthMethod";
import type {EmbeddedResourceResource} from "@agentclientprotocol/sdk/unstable";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {
    ApprovalHandler,
    CodexAppServerClient,
    ElicitationHandler,
} from "./CodexAppServerClient";
import {type EnvBridge, type ThinkingOffMechanism, getEnvContextWindow, getEnvModel, getEnvReasoningEffort, getEnvReasoningEffortLevels, getEnvThinkingOff, isThinkingDisabled, readGatewayConfigFromEnv, noGatewayThinkingIntent, isThinkingOffMechanism, checkWireBridgeCombination,
} from "./CodexEnvConfig";
import {
    checkThinkingFieldsAgainstWire,
    getEnvThinkingConfig,
    mergeThinkingSources,
    parseThinkingConfig,
    providerFieldsOf,
    type ThinkingEffortStyle,
    type ThinkingConfig,
    type ThinkingProviderFields,
    NUWAX_THINKING_CONFIG_ENV_VAR,
} from "./thinkingConfig";
import type {McpServerStartupWaitOptions, McpStartupResult} from "./mcp/McpStartupTracker";
import type {ReasoningEffortOption} from "./app-server/v2";
import open from "open";
import type {Disposable} from "vscode-jsonrpc";
import type {
    ClientInfo,
    ReasoningEffort,
    ServerNotification
} from "./app-server";
import {FAST_SERVICE_TIER, type TurnServiceTier} from "./FastModeConfig";
import type {JsonValue} from "./app-server/serde_json/JsonValue";
import {ModelId} from "./ModelId";
import {AgentMode} from "./AgentMode";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {logger} from "./Logger";
import {isAccountReadAuthFailureError, isAccountReadUnavailableError} from "./CodexThreadErrors";
import {listedSessionTitle, normalizeSessionTitle} from "./SessionTitle";
import {type AcpMcpServer, type WithAcpMcpServers, normalizeMcpServers, toCodexMcpServerConfig} from "./McpServerConfig";
import type {
    AccountUpdatedNotification,
    GetAccountRateLimitsResponse,
    GetAccountResponse,
    ListMcpServerStatusParams,
    ListMcpServerStatusResponse,
    McpServerOauthLoginCompletedNotification,
    McpServerOauthLoginParams,
    McpServerOauthLoginResponse,
    Model,
    ReviewTarget,
    SkillsListParams,
    SkillsListResponse,
    SandboxPolicy,
    Thread,
    ThreadGoal,
    ThreadGoalStatus,
    ThreadResumeParams,
    ThreadSourceKind,
    ThreadItem,
    ThreadItemEntry,
    Turn,
    TurnCompletedNotification,
    TurnSteerResponse,
    UserInput,
} from "./app-server/v2";
import packageJson from "../package.json";
import type {AuthenticationStatusResponse} from "./AcpExtensions";
import {createCodexCollaborationMode} from "./CollaborationModeConfig";
import {DEFAULT_EFFORT, hasExplicitEffort, isDefaultEffort} from "./ReasoningEffortDefault";
import type {ModeKind} from "./app-server/ModeKind";
import {arePathBasenamesEqual, arePathsEqual, isAbsolutePathLike, isAbsoluteProtocolPath} from "./PathUtils";
import {CodexSubagentSubscriptions} from "./subagents/CodexSubagentSubscriptions";
import {forkSession as runForkSession} from "./SessionFork";
import type {SessionMetadata, SessionMetadataWithThread} from "./SessionMetadata";
import {runAccountLogin} from "./CodexAccountLogin";
import {throwIfRequestCancelled, withRequestCancellation} from "./RequestCancellation";
import {
    isMissingRolloutError,
    isThreadNotMaterializedError,
    isThreadActiveWriterError,
    isThreadNotFoundError,
    isThreadNotLoadedError,
    isUnknownThreadError,
    threadActiveWriterRequestError,
} from "./CodexThreadErrors";
import {airCustomInstructions} from "./AirExtension";
import {changesSystemPrompt, clientPromptText, type SessionInstructions} from "./ClientSystemPrompt";
import {
    GatewayListingError,
    type GatewayModelIds,
    isGatewayDiscoveryConnectionLoss,
    isListedModelId,
    listGatewayModels,
    narrowToListedModels,
    readGatewayPolicyContext,
} from "./GatewayModelDiscovery";
import {findSupportedEffort} from "./ModelConfigOption";
import {disableUnsupportedSkills, withoutUnsupportedSkills} from "./UnsupportedSkills";
export type {SessionMetadata, SessionMetadataWithThread} from "./SessionMetadata";
/** A null turn marks unavailable outcome metadata, not a failed turn. */
export type RecordedSubagentEntry = {item: ThreadItem; completed: boolean; turnId?: string} | {turn: Turn | null};

/**
 * The slice of `thread/resume` the session layer consumes, plus whether Codex
 * actually had a rollout for the thread. See {@link CodexAcpClient.resumeThread}.
 */
type ResumedThread = {
    thread: Thread;
    model: string | null;
    modelProvider: string;
    reasoningEffort: ReasoningEffort | null;
    serviceTier: string | null;
    itemsBackwardsCursor: string | null;
    materialized: boolean;
    /** The mode that the resume response reports. Null when the thread has no rollout yet. */
    collaborationMode: ModeKind | null;
};

/**
 * Well-known provider id for the client-configurable custom LLM gateway.
 * This is the only provider exposed through the ACP `providers/*` methods and
 * the `gateway` auth method; it maps to a Codex `model_providers` entry.
 */
export const CUSTOM_GATEWAY_PROVIDER_ID = "custom-gateway";
export const OPENAI_PROVIDER_ID = "openai";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * The url-mode variant of the ACP `elicitation/create` request params.
 */
export type CreateUrlElicitationRequest = Extract<acp.CreateElicitationRequest, {mode: "url"}>;

/**
 * The fields of a URL elicitation this layer can fill in; the ACP server layer
 * supplies the rest (`mode`, `requestId`) when sending `elicitation/create`.
 */
export type UrlElicitationRequest = Omit<CreateUrlElicitationRequest, "mode" | "requestId">;

/** The answer of {@link CodexAcpClient.readAuthRequirement}. */
export interface AuthRequirement {
    /** Whether the agent needs a login before it opens a session. */
    required: boolean;
    /** The account read that gave the answer, or `null` when the adapter did not read the account. */
    account: GetAccountResponse | null;
}

export interface UrlElicitationRequester {
    elicitUrl(request: UrlElicitationRequest): Promise<acp.CreateElicitationResponse>;
    completeElicitation(): Promise<void>;
}

/**
 * ACP `LlmProtocol` values Codex can route through the custom gateway, mapped to
 * the Codex `wire_api`. The fork's bridge accepts OpenAI Responses, Chat
 * Completions, and Anthropic Messages wires for custom gateways.
 *
 * `openai` defaults to Chat Completions: the gateways this fork targets
 * implement chat more completely than Responses, and clients that only know the
 * `openai` protocol expect it. Responses stays reachable as
 * `apiType: "openai-responses"` or `apiType: "openai"` with
 * `_meta.wire_api: "responses"` (the ACP request has no wire field, so an
 * explicit `wire_api` only survives in `_meta`; unknown top-level keys are
 * stripped by the schema). `openai-chat` remains an accepted synonym.
 */
const SUPPORTED_GATEWAY_PROTOCOLS: Record<acp.LlmProtocol, WireApi> = {
    openai: "chat",
    "openai-chat": "chat",
    "openai-responses": "responses",
    anthropic: "anthropic",
};

/**
 * API for accessing the Codex App Server using ACP requests.
 * Converts ACP requests into corresponding app-server operations.
 */
export class CodexAcpClient {
    private readonly codexClient: CodexAppServerClient;
    private readonly config: JsonObject;
    private readonly modelProvider: string | null;
    private gatewayConfig: GatewayConfig | null;
    /**
     * Where the stored gateway routing came from: the `gateway` auth method
     * (agent-owned authentication) or the ACP `providers/*` API (client-driven
     * routing). `authStatus` reports only the agent-owned one.
     */
    private gatewayConfigSource: GatewayConfigSource | null;
    /** Effective engine config of providers defined only in config.toml, read
     * once per provider by {@link effectiveProviderConfig}. */
    private readonly diskProviderConfigs = new Map<string, JsonObject>();
    private authenticationTail = Promise.resolve();
    private pendingAccountUpdated: Promise<AccountUpdatedNotification> | null = null;
    private readonly sessionNotificationQueues = new Map<string, Promise<void>>();
    private readonly subagents: CodexSubagentSubscriptions;
    private skillExtraRoots: string[] = [];
    private configPath: string | null = null;


    constructor(codexClient: CodexAppServerClient, codexConfig?: JsonObject, modelProvider?: string) {
        this.codexClient = codexClient;
        this.config = codexConfig ?? {};
        codexClient.onConfigReloaded = () => this.invalidateProviderConfigCache();
        this.modelProvider = modelProvider ?? null;
        // Fork customization: seed the gateway from env vars (CODEX_BASE_URL …)
        // when deployment-level routing is configured. Treat it as agent-owned
        // ("authentication") so authStatus reports it and authRequired short-circuits.
        this.gatewayConfig = readGatewayConfigFromEnv();
        this.gatewayConfigSource = this.gatewayConfig != null ? "authentication" : null;
        this.subagents = new CodexSubagentSubscriptions(codexClient);
    }

    get appServerClient(): CodexAppServerClient {
        return this.codexClient;
    }

    /**
     * A client of the same configuration for another app-server: the same config and model provider. The routing
     * that the agent set at runtime (gateway auth, `providers/set`) is copied by {@link adoptRoutingFrom}.
     */
    withAppServer(codexClient: CodexAppServerClient): CodexAcpClient {
        const client = new CodexAcpClient(codexClient, this.config, this.modelProvider ?? undefined);
        client.adoptRoutingFrom(this);
        return client;
    }

    /** Takes the runtime routing of `previous`, the client that this client replaces. */
    adoptRoutingFrom(previous: CodexAcpClient): void {
        this.gatewayConfig = previous.gatewayConfig;
        this.gatewayConfigSource = previous.gatewayConfigSource;
        // The engine-side provider definitions were read from the previous
        // app-server; the replacement may serve a different config. Nothing
        // is carried — they are read again on demand.
        this.invalidateProviderConfigCache();
    }

    private readonly defaultClientInfo: ClientInfo = {
        name: `${packageJson.name}`, title: "Nuwax Harness ACP", version: `${packageJson.version}`
    };

    async initialize(request: Pick<acp.InitializeRequest, "clientInfo">): Promise<void> {
        // ACP can repeat initialize, but a Codex app-server connection handshakes only once.
        if (this.isInitialized) return;
        const response = await this.codexClient.initialize({
            capabilities: {
                experimentalApi: true,
                requestAttestation: false,
            },
            clientInfo: {
                name: request.clientInfo?.name ?? this.defaultClientInfo.name,
                version: request.clientInfo?.version ?? this.defaultClientInfo.version,
                title: request.clientInfo?.title ?? this.defaultClientInfo.title,
            }
        });
        this.configPath = response?.codexHome ?? null;
        this.isInitialized = true;
    }

    private isInitialized = false;

    /** The app-server `initialize` handshake of this client succeeded. */
    get initialized(): boolean {
        return this.isInitialized;
    }

    getHomePath(): string | null {
        return this.configPath;
    }

    authenticate(
        authRequest: acp.AuthenticateRequest,
        urlElicitationRequester?: UrlElicitationRequester,
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (!isCodexAuthRequest(authRequest)) {
            return Promise.reject(RequestError.invalidParams());
        }
        const run = this.authenticationTail.then(() => this.authenticateOnce(authRequest, urlElicitationRequester, signal));
        this.authenticationTail = run.then(() => {}, () => {});
        return withRequestCancellation(run, signal);
    }

    private async authenticateOnce(
        authRequest: CodexAuthRequest,
        urlElicitationRequester?: UrlElicitationRequester,
        signal?: AbortSignal,
    ): Promise<boolean> {
        throwIfRequestCancelled(signal);
        this.gatewayConfig = null;
        this.gatewayConfigSource = null;
        switch (authRequest.methodId) {
            case "api-key":
                return await this.authenticateWithApiKey(authRequest, signal);
            case "chat-gpt":
                return await this.authenticateWithChatGpt(signal);
            case "chat-gpt-device-code":
                return await this.authenticateWithChatGptDeviceCode(urlElicitationRequester, signal);
            case "gateway":
                return this.authenticateWithGateway(authRequest);
        }
    }

    private async authenticateWithApiKey(authRequest: ApiKeyAuthRequest, signal?: AbortSignal): Promise<boolean> {
        const apiKey = authRequest._meta?.["api-key"]?.apiKey ?? this.readApiKeyFromEnv();
        return runAccountLogin(this.codexClient, {type: "apiKey", apiKey}, async () => true, signal);
    }

    private async authenticateWithChatGpt(signal?: AbortSignal): Promise<boolean> {
        if (await this.hasWorkingChatGptLogin()) {
            throwIfRequestCancelled(signal);
            return true;
        }
        return runAccountLogin(this.codexClient, {type: "chatgpt"}, async response => {
            if (response.type !== "chatgpt") return false;
            throwIfRequestCancelled(signal);
            await open(response.authUrl);
            return true;
        }, signal);
    }

    /**
     * Reads with a token refresh whether the agent has a ChatGPT login that a new login does not need to replace.
     *
     * An unavailable read answers `true`: only a ChatGPT login runs the routing discovery that failed, see
     * {@link isAccountReadUnavailableError}, and a new login cannot run without the network either.
     * A read that failed because the login does not work answers `false`, so a new login replaces it, see
     * {@link isAccountReadAuthFailureError}. Another error rejects.
     */
    private async hasWorkingChatGptLogin(): Promise<boolean> {
        try {
            const accountResponse = await this.codexClient.accountRead({refreshToken: true});
            return accountResponse.account?.type === "chatgpt";
        } catch (error) {
            if (isAccountReadUnavailableError(error)) {
                logger.log("Account read unavailable, so the stored ChatGPT login stays", {error: String(error)});
                return true;
            }
            if (isAccountReadAuthFailureError(error)) {
                logger.log("The stored ChatGPT login does not work, so a new login starts", {error: String(error)});
                return false;
            }
            throw error;
        }
    }

    private async authenticateWithChatGptDeviceCode(urlElicitationRequester?: UrlElicitationRequester, signal?: AbortSignal): Promise<boolean> {
        if (await this.hasWorkingChatGptLogin()) {
            throwIfRequestCancelled(signal);
            return true;
        }
        if (!urlElicitationRequester) {
            throw RequestError.invalidRequest(undefined, "Device code authentication requires URL elicitation support");
        }
        try {
            return await runAccountLogin(this.codexClient, {type: "chatgptDeviceCode"}, async response => {
                if (response.type !== "chatgptDeviceCode") return false;
                const answer = await urlElicitationRequester.elicitUrl({
                    url: response.verificationUrl,
                    message: `Sign in to ChatGPT and enter this code: ${response.userCode}`,
                    elicitationId: response.loginId,
                });
                return acp.CreateElicitationResponse.isAccept(answer);
            }, signal);
        } finally {
            await urlElicitationRequester.completeElicitation().catch(() => {});
        }
    }

    private authenticateWithGateway(authRequest: GatewayAuthRequest): boolean {
        if (!authRequest._meta) throw RequestError.invalidRequest();

        const gatewaySettings = authRequest._meta["gateway"];
        if (!gatewaySettings) throw RequestError.invalidRequest();

        // The environment's intent describes the environment's deployment.
        // Authentication to the same address keeps it; authentication to
        // another address is another deployment and inherits nothing.
        // The environment's thinking fields and intent are applied by
        // buildGatewayConfig only when the gateway IS the environment's
        // deployment (same base URL + wire + bridge); another address or wire
        // is another deployment and inherits nothing.
        this.applyGatewayConfig({
            baseUrl: gatewaySettings.baseUrl,
            apiType: GatewayAuthMethod._meta.gateway.protocol,
            headers: gatewaySettings.headers,
            providerName: gatewaySettings.providerName,
        }, "authentication");

        return true;
    }

    private readApiKeyFromEnv(): string {
        for (const envVar of [CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR]) {
            const value = process.env[envVar]?.trim();
            if (value) {
                return value;
            }
        }
        throw RequestError.internalError(
            {envVars: [CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR]},
            `${CODEX_API_KEY_ENV_VAR} or ${OPENAI_API_KEY_ENV_VAR} is not set`
        );
    }


    async getAuthenticationStatus(): Promise<AuthenticationStatusResponse> {
        const modelProvider = await this.getCurrentModelProvider();
        if (modelProvider) {
            return {
                type: "gateway",
                name: modelProvider,
            };
        }
        const account = (await this.getAccount()).account;
        if (account === null) {
            return {
                type: "unauthenticated",
            };
        }
        switch (account.type) {
            case "apiKey":
                return {
                    type: "api-key",
                };
            case "chatgpt":
                return {
                    type: "chat-gpt",
                    email: account.email ?? "",
                };
            case "amazonBedrock":
                return {
                    type: "gateway",
                    name: "amazonBedrock",
                };
            // Google Cloud Vertex AI with externally managed credentials: a
            // built-in provider like Bedrock, reported the same way.
            case "gcp":
                return {
                    type: "gateway",
                    name: "gcp",
                };
        }
    }

    /**
     * The provider that actually serves requests, ACP-configured gateway
     * routing included. Use {@link getAgentConfiguredModelProvider} instead
     * when asking what the agent itself is configured with (`authStatus`).
     */
    async getCurrentModelProvider(): Promise<string | null> {
        const sessionModelProvider = this.getModelProvider();
        if (sessionModelProvider !== null) {
            return sessionModelProvider;
        }
        const settingsModelProvider = await this.codexClient.configRead({includeLayers: false});
        return settingsModelProvider?.config?.model_provider ?? null;
    }

    async logout(): Promise<void> {
        const accountUpdatedPromise = this.awaitNextAccountUpdated();
        accountUpdatedPromise.catch(() => {});
        await this.codexClient.accountLogout();
        await accountUpdatedPromise;
    }

    /** Reads whether the agent needs a login, with the account read that gave the answer. */
    async readAuthRequirement(): Promise<AuthRequirement> {
        if (this.gatewayConfig != null) {
            // The authentication is already in progress:
            // the gateway config is set during the authentication request processing.
            // We assume that custom model providers will handle authentication themselves,
            // so Codex will not need to require it.
            return {required: false, account: null};
        }

        const response = await this.codexClient.accountRead({refreshToken: false});
        return {required: response.requiresOpenaiAuth && !response.account, account: response};
    }

    /**
     * Validates and stores custom gateway routing. Shared by the `gateway` auth
     * method and the ACP `providers/set` method. Throws `invalid_params` for an
     * unsupported protocol or a malformed base URL.
     */
    private applyGatewayConfig(params: GatewayRoutingParams, source: GatewayConfigSource): void {
        const gatewayConfig = buildGatewayConfig(params);
        this.gatewayConfigSource = source;
        this.gatewayConfig = gatewayConfig;
        this.invalidateProviderConfigCache();
    }

    /**
     * `providers/set`: the full configuration for the custom gateway provider, which {@link setProvider}
     * applies. Rejects unknown provider ids and malformed base URLs with `invalid_params`.
     *
     * Lists the models of the gateway, which narrow the models reported to the client;
     * see {@link fetchAvailableModels}. A failed listing fails the call with `internal_error`.
     * The same configuration again reuses the previous listing.
     */
    async prepareProvider(request: acp.SetProviderRequest): Promise<GatewayConfig> {
        if (request.providerId !== OPENAI_PROVIDER_ID) {
            throw RequestError.invalidParams(
                {providerId: request.providerId},
                `Unknown providerId "${request.providerId}"; only "${OPENAI_PROVIDER_ID}" is configurable`,
            );
        }
        const thinking = readGatewayThinking(request._meta);
        const gatewayConfig = buildGatewayConfig({
            apiType: request.apiType,
            baseUrl: request.baseUrl,
            headers: request.headers,
            wireApi: readGatewayWireApi(request._meta),
            bridge: readGatewayBridge(request._meta),
            thinking: thinking.thinking,
            intent: thinking.intent,
        });
        if (!URL.canParse(request.baseUrl) || !["http:", "https:"].includes(new URL(request.baseUrl).protocol)) {
            throw RequestError.invalidParams({baseUrl: request.baseUrl}, "baseUrl must be an http(s) URL");
        }
        try {
            await this.refreshGatewayListing(gatewayConfig);
        } catch (error) {
            if (isGatewayDiscoveryConnectionLoss(error)) {
                return gatewayConfig;
            }
            if (error instanceof GatewayListingError) {
                throw RequestError.internalError(
                    {providerId: request.providerId, apiType: request.apiType, baseUrl: request.baseUrl},
                    `Model discovery for provider "${OPENAI_PROVIDER_ID}" failed: ${error.message}`,
                );
            }
            throw error;
        }
        return gatewayConfig;
    }

    private async refreshGatewayListing(gatewayConfig: GatewayConfig): Promise<void> {
        const policyContext = await readGatewayPolicyContext(this.codexClient);
        if (this.hasProviderRouting(gatewayConfig)
            && this.gatewayConfig?.listingPolicyContext === policyContext) {
            gatewayConfig.listedModels = this.gatewayConfig?.listedModels ?? null;
            gatewayConfig.listingPolicyContext = policyContext;
            return;
        }
        await this.loadGatewayListing(gatewayConfig);
    }

    /** Verify the candidate on the connection that will apply it. */
    async confirmGatewayListing(gatewayConfig: GatewayConfig): Promise<void> {
        const policyContext = await readGatewayPolicyContext(this.codexClient);
        if (gatewayConfig.listingPolicyContext !== policyContext) {
            await this.loadGatewayListing(gatewayConfig);
        }
    }

    private async loadGatewayListing(gatewayConfig: GatewayConfig): Promise<void> {
        const listing = await listGatewayModels(
            this.codexClient,
            gatewayConfig.config.base_url,
            gatewayConfig.config.http_headers,
        );
        gatewayConfig.listedModels = listing.models;
        // Use the policy observed during the actual request.
        gatewayConfig.listingPolicyContext = listing.policyContext;
    }

    /** Whether `providers/set` already applied the provider config of `gatewayConfig`. */
    hasProviderRouting(gatewayConfig: GatewayConfig): boolean {
        return this.gatewayConfigSource === "acpProviders"
            && this.gatewayConfig !== null
            && sameProviderConfig(this.gatewayConfig, gatewayConfig);
    }

    /** `providers/set`: replaces the routing with a configuration from {@link prepareProvider}. */
    setProvider(gatewayConfig: GatewayConfig): void {
        this.gatewayConfigSource = "acpProviders";
        this.gatewayConfig = gatewayConfig;
        this.invalidateProviderConfigCache();
        logger.log("providers/set applied", {
            providerId: OPENAI_PROVIDER_ID,
            apiType: gatewayApiTypeFromConfig(gatewayConfig),
            wireApi: gatewayConfig.config.wire_api,
            baseUrlConfigured: gatewayConfig.config.base_url.length > 0,
            headerNames: Object.keys(gatewayConfig.config.http_headers),
        });
    }

    /**
     * `providers/list`: returns Codex's OpenAI slot. With no ACP override, the
     * slot reports native OpenAI routing; headers are never exposed.
     */
    listProviders(): acp.ProviderInfo[] {
        const gatewayConfig = this.gatewayConfig;
        const current: acp.ProviderCurrentConfig = gatewayConfig
            ? {
                apiType: gatewayApiTypeFromConfig(gatewayConfig),
                baseUrl: gatewayConfig.config.base_url,
                _meta: {wire_api: gatewayConfig.config.wire_api},
            }
            : this.getNativeProviderConfig();
        logger.log("providers/list", {
            providerId: OPENAI_PROVIDER_ID,
            overrideActive: gatewayConfig !== null,
            apiType: current.apiType,
            baseUrlConfigured: current.baseUrl.length > 0,
        });
        return [
            {
                providerId: OPENAI_PROVIDER_ID,
                supported: Object.keys(SUPPORTED_GATEWAY_PROTOCOLS),
                required: false,
                current,
            },
        ];
    }

    private getNativeProviderConfig(): acp.ProviderCurrentConfig {
        const configuredProviderId = this.modelProvider ??
            (typeof this.config["model_provider"] === "string" ? this.config["model_provider"] : null);
        const configuredProviders = this.config["model_providers"];
        if (configuredProviderId && configuredProviders && typeof configuredProviders === "object" && !Array.isArray(configuredProviders)) {
            const configuredProvider = (configuredProviders as Record<string, unknown>)[configuredProviderId];
            if (configuredProvider && typeof configuredProvider === "object" && !Array.isArray(configuredProvider)) {
                const baseUrl = (configuredProvider as Record<string, unknown>)["base_url"];
                if (typeof baseUrl === "string" && baseUrl.length > 0) {
                    return {apiType: "openai", baseUrl};
                }
            }
        }
        return {apiType: "openai", baseUrl: DEFAULT_OPENAI_BASE_URL};
    }

    /**
     * `providers/disable`: disables the custom gateway provider. Disabling an
     * unknown provider id is idempotent success (RFD behavior §7).
     */
    disableProvider(request: acp.DisableProviderRequest): void {
        const overrideWasActive = this.gatewayConfig !== null;
        if (request.providerId === OPENAI_PROVIDER_ID) {
            this.gatewayConfig = null;
            this.gatewayConfigSource = null;
        }
        const current = this.gatewayConfig
            ? {
                apiType: gatewayApiTypeFromConfig(this.gatewayConfig),
                baseUrl: this.gatewayConfig.config.base_url,
            }
            : this.getNativeProviderConfig();
        logger.log("providers/disable applied", {
            providerId: request.providerId,
            knownProvider: request.providerId === OPENAI_PROVIDER_ID,
            overrideWasActive,
            overrideActive: this.gatewayConfig !== null,
            restoredApiType: current.apiType,
            restoredBaseUrlConfigured: current.baseUrl.length > 0,
        });
    }

    async getAccount(): Promise<GetAccountResponse> {
        return this.codexClient.accountRead({refreshToken: false});
    }

    async getRateLimits(): Promise<GetAccountRateLimitsResponse> {
        return this.codexClient.accountRateLimitsRead();
    }

    /**
     * Presentable name of the gateway the agent itself authenticated against
     * (the `gateway` auth method), or `null`. Routing that the client
     * configured through `providers/set` is deliberately not reported here:
     * `authStatus` describes the agent-owned login only.
     */
    getAuthGatewayProviderName(): string | null {
        return this.gatewayConfigSource === "authentication"
            ? this.gatewayConfig?.config.name ?? null
            : null;
    }

    /** Whether this provider id is client-driven routing set through `providers/set`. */
    isClientConfiguredProvider(providerId: string | null): boolean {
        return providerId === CUSTOM_GATEWAY_PROVIDER_ID && this.gatewayConfigSource === "acpProviders";
    }

    /**
     * The model provider the agent itself is configured with (launch option or
     * Codex config), ignoring any ACP-configured gateway routing. The
     * routing-aware counterpart is {@link getCurrentModelProvider}.
     */
    async getAgentConfiguredModelProvider(): Promise<string | null> {
        const provider = this.getModelProvider();
        // Routing set through `providers/set` is the client's, not the agent's:
        // look past it to what the agent itself was started/configured with.
        const agentProvider = this.isClientConfiguredProvider(provider) ? this.modelProvider : provider;
        if (agentProvider !== null) {
            return agentProvider;
        }
        const settingsModelProvider = await this.codexClient.configRead({includeLayers: false});
        return settingsModelProvider?.config?.model_provider ?? null;
    }

    /**
     * `thread/resume`, with a fallback for a thread Codex has not materialized
     * on disk yet.
     *
     * Codex writes a thread's rollout file on its first user message, so
     * `thread/resume` fails with "no rollout found" for a session that was
     * created but never prompted. Such a thread is still live in the
     * app-server -- and still subscribed, since `thread/start` subscribed it --
     * so `thread/read` answers for it and gives back the same state resume
     * would have. A thread id Codex has genuinely never seen fails both calls,
     * and the original resume error is what the caller sees.
     *
     * A thread that another Codex client has loaded fails with a clear ACP
     * error instead of the raw Codex message.
     */
    private async resumeThread(params: ThreadResumeParams): Promise<ResumedThread> {
        // The app-server replays the persisted token usage snapshot right after
        // the resume response — after any handler a previous prompt left
        // registered. Arm a per-load capture so the replayed snapshot survives
        // notification routing and the calling flow can apply it to the session
        // state it installs.
        const captureOwner = this.codexClient.armRestoredTokenUsageCapture(params.threadId);
        try {
            const response = await this.codexClient.threadResume(params);
            this.codexClient.settleRestoredTokenUsageCapture(params.threadId, captureOwner);
            return {
                thread: response.thread,
                model: response.model,
                modelProvider: response.modelProvider,
                reasoningEffort: response.reasoningEffort,
                serviceTier: response.serviceTier,
                itemsBackwardsCursor: response.itemsBackwardsCursor ?? null,
                materialized: true,
                collaborationMode: response.collaborationMode?.mode ?? null,
            };
        } catch (err) {
            if (isThreadActiveWriterError(err)) throw threadActiveWriterRequestError(params.threadId, err);
            if (!isMissingRolloutError(err)) {
                this.codexClient.clearRestoredTokenUsageCapture(params.threadId, captureOwner);
                throw err;
            }
            let response;
            try {
                response = await this.codexClient.threadRead({threadId: params.threadId});
            } catch {
                this.codexClient.clearRestoredTokenUsageCapture(params.threadId, captureOwner);
                throw err;
            }
            // `thread/read` does not replay usage, so nothing will arrive for
            // this capture; drop it instead of leaving it armed.
            this.codexClient.clearRestoredTokenUsageCapture(params.threadId, captureOwner);
            logger.log("Thread has no rollout yet; resumed it from its live app-server state", {
                threadId: params.threadId,
            });
            return {
                thread: response.thread,
                model: response.thread.model,
                modelProvider: response.thread.modelProvider,
                reasoningEffort: response.thread.reasoningEffort,
                serviceTier: this.codexClient.getThreadSettings(params.threadId)?.serviceTier ?? null,
                // An unmaterialized thread has no persisted history to hydrate:
                // `thread/turns/list` rejects it outright ("not materialized
                // yet"), and there is nothing to list either way.
                itemsBackwardsCursor: null,
                materialized: false,
                collaborationMode: null,
            };
        }
    }

    async resumeSession(
        request: WithAcpMcpServers<acp.ResumeSessionRequest>,
        onSubscribed?: () => void,
        previousInstructions?: SessionInstructions,
    ): Promise<SessionMetadata> {
        const instructions = await this.resolveSessionInstructions(request, previousInstructions);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        await this.refreshSkills(request.cwd, additionalDirectories);

        const sessionConfig = await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []);
        const response = await this.resumeThreadWithInstructions({
            excludeTurns: true,
            config: sessionConfig.config,
            model: this.effectiveModel(null),
            cwd: request.cwd,
            modelProvider: await this.getResumeModelProvider(),
            threadId: request.sessionId,
            ...(instructions?.text !== undefined ? {developerInstructions: instructions.developerInstructions} : {}),
        }, request, previousInstructions);
        onSubscribed?.();
        const codexModels = await this.fetchAvailableModels();
        const currentModelId = this.createModelId(codexModels, this.effectiveModel(response.model), response.reasoningEffort).toString();
        return {
            sessionId: request.sessionId,
            currentModelId: currentModelId,
            models: codexModels,
            // Codex sends no thread/settings/updated on a resume. The response holds the mode.
            collaborationMode: response.collaborationMode ?? this.getCollaborationMode(response.thread.id),
            threadStatus: response.thread.status,
            sessionTitle: normalizeSessionTitle(listedSessionTitle(response.thread)),
            modelProvider: response.modelProvider,
            currentServiceTier: response.serviceTier ?? null,
            additionalDirectories,
            skippedMcpServers: sessionConfig.skippedMcpServers,
            ...(instructions ? {instructions} : {}),
        }
    }

    async forkSession(
        request: WithAcpMcpServers<acp.ForkSessionRequest>,
        releaseFailedFork: (threadId: string) => Promise<void> = threadId => this.closeSession(threadId),
        forkCreated: (threadId: string) => void = () => {},
        previousInstructions?: SessionInstructions,
    ): Promise<SessionMetadata> {
        const instructions = await this.resolveSessionInstructions(request, previousInstructions);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        return await runForkSession(request, additionalDirectories, {
            codexClient: this.codexClient,
            refreshSkills: (cwd, directories) => this.refreshSkills(cwd, directories),
            createSessionConfig: (cwd, directories, mcpServers) =>
                this.createSessionConfig(cwd, directories, mcpServers),
            getResumeModelProvider: () => this.getResumeModelProvider(),
            fetchAvailableModels: () => this.fetchAvailableModels(),
            createCurrentModelId: (models, model, reasoningEffort) =>
                this.createModelId(models, model, reasoningEffort).toString(),
            getCollaborationMode: sessionId => this.getCollaborationMode(sessionId),
            releaseFailedFork,
            forkCreated,
        }, instructions);
    }

    async loadSession(
        request: WithAcpMcpServers<acp.LoadSessionRequest>,
        onSubscribed?: () => void,
        previousInstructions?: SessionInstructions,
    ): Promise<SessionMetadataWithThread> {
        const instructions = await this.resolveSessionInstructions(request, previousInstructions);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        await this.refreshSkills(request.cwd, additionalDirectories);

        const sessionConfig = await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []);
        const response = await this.resumeThreadWithInstructions({
            excludeTurns: true,
            config: sessionConfig.config,
            model: this.effectiveModel(null),
            cwd: request.cwd,
            modelProvider: await this.getResumeModelProvider(),
            threadId: request.sessionId,
            ...(instructions?.text !== undefined ? {developerInstructions: instructions.developerInstructions} : {}),
        }, request, previousInstructions);
        onSubscribed?.();
        // Resume cursors bound durable history; later turns arrive through live events.
        // A null paginated cursor means there was no durable history at resume time.
        let thread: Thread = {...response.thread, turns: []};
        let history: AsyncIterable<ThreadItemEntry[]> = noItems();
        if (response.materialized && response.thread.historyMode === "paginated") {
            if (response.itemsBackwardsCursor !== null) {
                history = this.codexClient.threadItemEntryPages(
                    response.thread.id,
                    {lastItemCursor: response.itemsBackwardsCursor},
                );
            }
        } else if (response.materialized) {
            // A legacy store reads the whole history in one request.
            const legacy = (await this.codexClient.threadReadWithHistory(response.thread.id)).thread;
            thread = {...legacy, turns: []};
            history = oneItemPage(legacy.turns.flatMap(turn => turn.items.map(item => ({
                turnId: turn.id,
                item,
                startedAtMs: null,
                completedAtMs: null,
            }))));
        }
        const codexModels = await this.fetchAvailableModels();
        const currentModelId = this.createModelId(codexModels, this.effectiveModel(response.model), response.reasoningEffort).toString();
        return {
            sessionId: request.sessionId,
            currentModelId: currentModelId,
            models: codexModels,
            // Codex sends no thread/settings/updated on a resume. The response holds the mode.
            collaborationMode: response.collaborationMode ?? this.getCollaborationMode(response.thread.id),
            modelProvider: response.modelProvider,
            currentServiceTier: response.serviceTier ?? null,
            thread,
            history,
            additionalDirectories,
            skippedMcpServers: sessionConfig.skippedMcpServers,
            ...(instructions ? {instructions} : {}),
        };
    }

    /**
     * The items of the turn at `index` of a session, oldest first, in pages.
     * Returns null when the session has fewer turns.
     */
    async readSessionTurnItems(sessionId: string, index: number): Promise<AsyncIterable<ThreadItem[]> | null> {
        const metadata = await this.codexClient.threadRead({threadId: sessionId});
        if (metadata.thread.historyMode === "legacy") {
            const legacy = await this.codexClient.threadRead({threadId: sessionId, includeTurns: true});
            const turn = legacy.thread.turns[index];
            return turn ? oneItemPage(turn.items) : null;
        }
        let first = 0;
        const pages = this.codexClient.threadTurnPages({
            threadId: sessionId,
            limit: 50,
            sortDirection: "asc",
            itemsView: "notLoaded",
        });
        for await (const page of pages) {
            const turn = page[index - first];
            if (turn) return this.codexClient.threadItemPages(sessionId, {turnId: turn.id});
            first += page.length;
        }
        return null;
    }

    /** Lazy history reads let the caller restore verified live delivery before reading snapshots. */
    async readSubagentHistory(threadId: string): Promise<{thread: Thread; items: AsyncIterable<RecordedSubagentEntry[]>}> {
        const {thread} = await this.codexClient.threadRead({threadId});
        if (thread.id !== threadId) throw new Error("Subagent history metadata names a different thread");
        return {
            thread,
            items: thread.historyMode === "legacy"
                ? legacySubagentItems(this.codexClient, threadId)
                : paginatedSubagentItems(this.codexClient, threadId),
        };
    }

    restoreSubagentSubscription(rootSessionId: string, parentThreadId: string, thread: Thread): Promise<Thread | null> {
        return this.subagents.restoreChild(rootSessionId, parentThreadId, thread);
    }

    isSubagentThread(threadId: string): boolean { return this.subagents.isChildThread(threadId); }

    subagentThreadIds(rootSessionId: string): string[] { return this.subagents.childThreadIds(rootSessionId); }

    readSubagentThread(threadId: string): Promise<Thread | null> { return this.subagents.readChildThread(threadId); }

    async newSession(request: WithAcpMcpServers<acp.NewSessionRequest>): Promise<SessionMetadata> {
        const instructions = await this.resolveSessionInstructions(request, undefined, true);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        const developerInstructions = instructions?.developerInstructions;
        await this.refreshSkills(request.cwd, additionalDirectories);

        const sessionConfig = await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []);
        const response = await this.codexClient.threadStart({
            config: sessionConfig.config,
            model: this.effectiveModel(null),
            modelProvider: this.getModelProvider(),
            cwd: request.cwd,
            ...(developerInstructions !== undefined && {developerInstructions}),
        });

        const codexModels = await this.fetchAvailableModels();
        if (codexModels.length === 0 && !this.isNarrowedByGateway()) {
            throw new Error("nuwax-harness did not return any models");
        }
        const currentModelId = this.createModelId(codexModels, this.effectiveModel(response.model), response.reasoningEffort).toString();
        return {
            sessionId: response.thread.id,
            currentModelId: currentModelId,
            models: codexModels,
            collaborationMode: this.getCollaborationMode(response.thread.id),
            modelProvider: response.modelProvider,
            currentServiceTier: response.serviceTier ?? null,
            additionalDirectories,
            skippedMcpServers: sessionConfig.skippedMcpServers,
            ...(instructions ? {instructions} : {}),
        };
    }

    private async resolveSessionInstructions(
        request: {cwd: string; systemPrompt?: unknown; _meta?: unknown},
        previous?: SessionInstructions,
        creating = false,
    ): Promise<SessionInstructions | undefined> {
        const text = clientPromptText(request);
        if (text === undefined) {
            if (!creating) return previous;
            const airInstructions = airCustomInstructions(request._meta);
            return airInstructions === undefined ? undefined : {airInstructions, developerInstructions: airInstructions};
        }
        if (!changesSystemPrompt(request, previous)) return previous;
        // AIR already replaces configured developer instructions. Append to that same baseline.
        const airInstructions = airCustomInstructions(request._meta) ?? previous?.airInstructions;
        const baseline = airInstructions ?? this.config["developer_instructions"]
            ?? (await this.codexClient.configRead({cwd: request.cwd, includeLayers: false}))?.config?.developer_instructions
            ?? "";
        if (typeof baseline !== "string") {
            throw acp.RequestError.invalidParams(undefined, "Configured developer instructions must be text");
        }
        return {
            text,
            ...(airInstructions !== undefined ? {airInstructions} : {}),
            developerInstructions: [baseline, text].filter(part => part.length > 0).join("\n\n"),
        };
    }

    private async resumeThreadWithInstructions(
        params: ThreadResumeParams,
        request: {sessionId: string; systemPrompt?: unknown; _meta?: unknown},
        previous?: SessionInstructions,
    ): Promise<ResumedThread> {
        if (!changesSystemPrompt(request, previous)) return this.resumeThread(params);
        const {thread} = await this.codexClient.threadRead({threadId: request.sessionId});
        if (thread.status.type === "notLoaded") return this.resumeThread(params);
        if (thread.status.type !== "idle" || thread.path === null) {
            throw acp.RequestError.invalidParams(
                undefined,
                "Changing systemPrompt requires an idle, persisted session; finish the turn or create a new session",
            );
        }
        const terminals = await this.codexClient.threadBackgroundTerminalsList({threadId: request.sessionId, limit: 1});
        if (terminals.data.length > 0) {
            throw RequestError.invalidParams(undefined, "Cannot change systemPrompt while background terminals are running");
        }
        // A start response contains a planned rollout path even before the file exists.
        try {
            await this.codexClient.threadTurnsList({threadId: request.sessionId, limit: 1, itemsView: "notLoaded"});
        } catch (error) {
            if (!isMissingRolloutError(error) && !isThreadNotMaterializedError(error)) throw error;
            throw RequestError.invalidParams(undefined, "Changing systemPrompt requires a persisted session; create a new session instead");
        }
        // Subscribed threads ignore resume overrides. Idle, detached threads can be rebuilt.
        // Retained developer messages are replaced at the next compaction.
        let unloaded = false;
        let detached = false;
        let resumed = false;
        const release = this.codexClient.onClientTransportEvent(event => {
            if (event.eventType === "notification" && event.method === "thread/status/changed"
                && event.params.threadId === request.sessionId && event.params.status.type === "notLoaded") {
                unloaded = true;
            }
        });
        try {
            await this.codexClient.threadUnsubscribe({threadId: request.sessionId});
            detached = true;
            const response = await this.resumeThread(params);
            resumed = true;
            if (!unloaded) {
                throw RequestError.invalidParams(
                    undefined,
                    "nuwax-harness kept the existing thread loaded; systemPrompt could not be changed. Retry when idle",
                );
            }
            return response;
        } catch (error) {
            if (detached && !resumed) {
                await this.resumeThread({threadId: request.sessionId, excludeTurns: true}).catch(restoreError => {
                    logger.error(`Failed to restore session ${request.sessionId} after an instruction update`, restoreError);
                });
            }
            throw error;
        } finally {
            release();
        }
    }

    async closeSession(sessionId: string): Promise<void> {
        const children = this.subagents.verifiedChildThreadIds(sessionId);
        // Unsubscribe only detaches. Codex can keep the runtime and its processes alive until a later unload.
        for (const threadId of [...children, sessionId]) {
            await this.stopBackgroundTerminals(threadId);
        }
        await this.codexClient.threadUnsubscribe({threadId: sessionId});
        this.codexClient.clearThreadHandlers(sessionId);
        this.subagents.clear(sessionId);
    }

    private async stopBackgroundTerminals(threadId: string): Promise<void> {
        try {
            // Read all pages before removing processes so cleanup cannot disturb pagination.
            const terminals = [];
            for await (const page of this.codexClient.backgroundTerminalPages(threadId)) terminals.push(...page);
            for (const terminal of terminals) {
                const result = await this.codexClient.threadBackgroundTerminalsTerminate({threadId, processId: terminal.processId});
                if (!result.terminated) {
                    // False can mean either "already gone" or a failed stop. Verify which before closing.
                    for await (const page of this.codexClient.backgroundTerminalPages(threadId)) {
                        if (page.some(current => current.processId === terminal.processId)) {
                            throw new Error(`nuwax-harness could not stop background terminal ${terminal.processId}`);
                        }
                    }
                }
            }
        } catch (error) {
            // An already-unloaded runtime has no processes left to stop.
            if (!isThreadNotFoundError(error) && !isThreadNotLoadedError(error)) throw error;
        }
    }

    /**
     * Drops a session's notification handler without unsubscribing on the
     * app-server: for a baseline tracker registered before `thread/resume`
     * (to catch a Codex-initiated turn that starts before setup finishes)
     * whose resume/load never actually subscribed the connection, so there
     * is nothing to unsubscribe there.
     */
    discardSessionSubscription(sessionId: string): void {
        this.codexClient.clearThreadHandlers(sessionId);
        this.subagents.clear(sessionId);
    }

    async deleteSession(sessionId: string): Promise<void> {
        try {
            await this.codexClient.threadArchive({threadId: sessionId});
        } catch (err) {
            // Deleting a session is idempotent: an id Codex has no persisted
            // thread for has nothing left to archive. That covers a session
            // that was created but never prompted (Codex materializes the
            // rollout on the first user message), an already-deleted session,
            // and an ACP session id that is not a Codex thread id at all --
            // ACP session ids are opaque strings, Codex thread ids are UUIDs.
            if (!isUnknownThreadError(err)) throw err;
            logger.log("Delete request for a session nuwax-harness has no persisted thread for; treating as deleted", {
                sessionId,
                reason: err instanceof Error ? err.message : String(err),
            });
        }
    }

    async renameSession(sessionId: string, name: string): Promise<void> {
        await this.codexClient.threadSetName({ threadId: sessionId, name });
    }

    async runReview(
        sessionId: string,
        target: ReviewTarget,
        onTurnStarted?: (turnId: string, threadId: string) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification> {
        return await this.codexClient.runReview({
            threadId: sessionId,
            target,
            delivery: "inline",
        }, onTurnStarted, onAccepted);
    }

    async runCompact(
        sessionId: string,
        onTurnStarted?: (turnId: string) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification> {
        return await this.codexClient.runCompact({threadId: sessionId}, onTurnStarted, onAccepted);
    }

    async getGoal(sessionId: string): Promise<ThreadGoal | null> {
        const response = await this.codexClient.threadGoalGet({threadId: sessionId});
        return response?.goal ?? null;
    }

    async setGoal(
        sessionId: string,
        objective: string,
        onTurnStarted?: (turnId: string) => void,
        onGoalSet?: (goal: ThreadGoal) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification | null> {
        const params = {
            threadId: sessionId,
            objective,
            status: "active",
        } as const;
        if (onGoalSet === undefined && onAccepted === undefined) {
            return await this.codexClient.runGoalSet(params, onTurnStarted);
        }
        return await this.codexClient.runGoalSet(params, onTurnStarted, undefined, onGoalSet, onAccepted);
    }

    async setGoalStatus(sessionId: string, status: ThreadGoalStatus): Promise<ThreadGoal> {
        let updatedGoal: ThreadGoal | null = null;
        await this.codexClient.runGoalSet({
            threadId: sessionId,
            status,
        }, undefined, undefined, (goal) => {
            updatedGoal = goal;
        });
        if (updatedGoal === null) {
            throw new Error(`Goal update for session ${sessionId} returned no goal`);
        }
        return updatedGoal;
    }

    async resumeGoal(
        sessionId: string,
        onTurnStarted?: (turnId: string) => void,
        onGoalSet?: (goal: ThreadGoal) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification | null> {
        const params = {
            threadId: sessionId,
            status: "active",
        } as const;
        if (onGoalSet === undefined && onAccepted === undefined) {
            return await this.codexClient.runGoalSet(params, onTurnStarted);
        }
        return await this.codexClient.runGoalSet(params, onTurnStarted, undefined, onGoalSet, onAccepted);
    }

    async clearGoal(sessionId: string): Promise<void> {
        await this.codexClient.runGoalClear({threadId: sessionId});
    }

    async awaitMcpServerStartup(
        serverNames: Array<string>,
        afterVersion: number,
        options: McpServerStartupWaitOptions,
    ): Promise<McpStartupResult> {
        return await this.codexClient.mcpStartup.await(serverNames, afterVersion, options);
    }

    getMcpServerStartupVersion(): number {
        return this.codexClient.mcpStartup.version();
    }

    private async createSessionConfig(
        projectPath: string,
        additionalDirectories: string[],
        mcpServers: Array<AcpMcpServer>
    ): Promise<SessionConfig> {
        const sessionRoots = [projectPath, ...additionalDirectories];
        const activeProvider = this.gatewayConfig
            ? {
                apiType: gatewayApiTypeFromConfig(this.gatewayConfig),
                baseUrl: this.gatewayConfig.config.base_url,
            }
            : this.getNativeProviderConfig();
        // Fork (2026-12-14): a deployment that pins reasoning off pins the main
        // thread in the engine too, not only the auxiliary ones (TitleGenerator
        // and PromptSuggestionGenerator already did this). Until now the main
        // thread relied on every `turn/start` carrying `effort: none`, which
        // leaves an in-turn settings update, a role override and a sub-agent
        // free to turn thinking back on. The lock is the engine's
        // `model_reasoning_force_off`; a thread started without it is simply
        // not pinned, so a later thread on an unpinned deployment starts clean.
        const pinned = this.deploymentIntent()?.force_off === true;
        logger.log("Creating session config", {
            projectPath,
            overrideActive: this.gatewayConfig !== null,
            modelProvider: this.getModelProvider(),
            apiType: activeProvider.apiType,
            baseUrlConfigured: activeProvider.baseUrl.length > 0,
        });
        const mergedConfig = {
            ...disableUnsupportedSkills(forceGitRootTurnDiffPaths(mergeGatewayConfig(this.config, this.gatewayConfig))),
            ...this.getEnvContextWindowConfig(),
            ...(pinned ? {model_reasoning_force_off: true} : {}),
            projects: Object.fromEntries(sessionRoots.map(root => [root, {
                trust_level: "trusted",
            }])),
        };
        const configWithWorkspaceRoots = mergeSandboxWorkspaceWriteRoots(mergedConfig, additionalDirectories);
        if (mcpServers.length === 0) {
            return {config: configWithWorkspaceRoots, skippedMcpServers: []};
        }

        const requestedServers = normalizeMcpServers(mcpServers).map(server => ({name: server.name, server}));
        let serversToConfigure = requestedServers;
        if (shouldDeduplicateMcpConflicts()) {
            // Prevents Codex from deep-merging incompatible field types, such as url and stdio schemas.
            const existingNames = await this.getConfigMcpServerNames(projectPath);
            serversToConfigure = requestedServers.filter(mcp => !existingNames.has(mcp.name));
        }
        const skippedMcpServers = requestedServers
            .filter(mcp => !serversToConfigure.includes(mcp))
            .map(mcp => mcp.name);
        if (skippedMcpServers.length > 0) {
            logger.log("Skipping requested MCP servers that the nuwax-harness config already defines", {
                projectPath,
                skippedMcpServers,
            });
        }
        if (serversToConfigure.length === 0) {
            return {config: configWithWorkspaceRoots, skippedMcpServers};
        }

        return {
            config: {
                ...configWithWorkspaceRoots,
                "mcp_servers": Object.fromEntries(serversToConfigure.map(mcp => [mcp.name, toCodexMcpServerConfig(mcp.server)])),
            },
            skippedMcpServers,
        };
    }

    private async getConfigMcpServerNames(projectPath: string): Promise<Set<string>> {
        const response = await this.codexClient.configRead({ includeLayers: true, cwd: projectPath });
        const effectiveMcpServers = response?.config?.["mcp_servers"];
        const configLayers = response?.layers ?? [];
        const layerMcpServers = configLayers.map(layer => {
            return isJsonObject(layer.config) ? layer.config["mcp_servers"] : undefined;
        });
        const configuredMcpServers = [effectiveMcpServers, ...layerMcpServers].filter(isJsonObject);
        if (configuredMcpServers.length === 0) {
            return new Set();
        }
        return new Set(configuredMcpServers.flatMap(server => Object.keys(server)));
    }

    getModelProvider(): string | null {
        return this.gatewayConfig?.modelProvider ?? this.modelProvider;
    }

    private providerConfig(provider: string | null): JsonObject | undefined {
        return provider === null ? undefined : readProviderConfig(mergeGatewayConfig(this.config, this.gatewayConfig), provider);
    }

    /** Copy the active provider definition for hidden sampling threads outside the main session. */
    getModelProviderOverrides(provider: string | null): JsonObject | undefined {
        if (provider === null) return undefined;
        const selected = this.providerConfig(provider);
        return selected === undefined ? undefined : {model_providers: {[provider]: structuredClone(selected)}};
    }

    /**
     * Reads the provider's `thinking_off` map from the engine's effective config.
     *
     * Only disk-defined providers need this: a gateway built from the environment
     * is already in memory (`providerConfig`). The adapter and the engine ship
     * together and the adapter pins the engine, so the typed `Config` response
     * carries the field; there is no engine-version gate (2026-12-04: it rejected
     * every source build, which reports `0.0.0`).
     */
    /**
     * The effective definition of a provider the engine will use: the in-memory
     * one (env gateway, `-c`), else — for a provider defined only in config.toml
     * — the engine's own effective config, read once per provider and cached.
     * (2026-12-06 review round 3: `routeIsRigChat` and `offDecision` used to
     * consult only the in-memory definition, so a pure config.toml rig Chat
     * route never got its Off option and its `reasoning_can_disable = false`
     * was never seen.)
     */
    async effectiveProviderConfig(provider: string | null, cwd: string): Promise<JsonObject | undefined> {
        if (provider === null || provider === OPENAI_PROVIDER_ID) return undefined;
        const inMemory = this.providerConfig(provider);
        if (inMemory !== undefined) return inMemory;
        // (2026-12-06 review round 4) The engine's effective config is per
        // workspace (`config/read` takes a cwd) and changes under a config
        // write: key the cache by cwd, and let any write or routing change
        // drop it. A stale answer here would hand one workspace another's
        // capabilities.
        const key = `${cwd}\u0000${provider}`;
        const cached = this.diskProviderConfigs.get(key);
        if (cached !== undefined) return cached;
        const response = await this.codexClient.configRead({cwd, includeLayers: false});
        const config = readProviderConfig(response?.config, provider);
        if (config !== undefined) this.diskProviderConfigs.set(key, config);
        return config;
    }

    /** Bumped every time the cached engine-side provider definitions are
     * dropped; a session compares it to know whether its view is stale. */
    private providerConfigGeneration = 0;

    /** Forgets every cached engine-side provider definition (a config write,
     * a reload/recovery, or a routing change invalidates them). */
    invalidateProviderConfigCache(): void {
        this.diskProviderConfigs.clear();
        this.providerConfigGeneration += 1;
    }

    /** The current generation of the engine-side provider view (see
     * {@link invalidateProviderConfigCache}). */
    providerConfigGenerationNow(): number {
        return this.providerConfigGeneration;
    }

    /**
     * Whether `provider` is defined only on the engine side (config.toml), i.e.
     * whether any cached view of it exists that a reload could invalidate.
     * An in-memory definition (env gateway, `-c`) never goes stale.
     */
    providerViewIsEngineSide(provider: string | null): boolean {
        return provider !== null && this.providerConfig(provider) === undefined;
    }

    /** @deprecated use {@link effectiveProviderConfig}; kept for the resume path's set shape. */
    async readDiskThinkingOff(provider: string | null, cwd: string): Promise<ReadonlySet<string> | undefined> {
        const config = await this.effectiveProviderConfig(provider, cwd);
        if (config === undefined || !isRigChat(config)) return undefined;
        return new Set(templateThinkingOffModels(config["thinking_off"]));
    }

    /**
     * Plan §2.0 (2026-12-05): what an explicit "off" will do on the session's
     * current route, decided from the provider config the engine will use.
     * The engine owns the final word (verified routes, vendor-default
     * fallback); this is the adapter's pre-check so an off the route is known
     * to refuse fails at selection time, naming the knob, instead of at the
     * first request.
     */
    offDecision(
        provider: string | null,
        model: string,
        diskThinkingOff?: ReadonlySet<string>,
        cwd?: string,
    ): OffDecision {
        const config = this.lookupProviderConfig(provider ?? this.getModelProvider(), cwd);
        const declared = (config ?? undefined) as JsonObject | undefined;
        if (declared === undefined) {
            return diskThinkingOff?.has(model) ? OffDecision.Mechanism : OffDecision.Unknown;
        }
        // The provider's explicit "cannot be turned off" is a statement about the
        // deployment, true on every wire: the Chat bridge refuses locally and the
        // Anthropic typed channel refuses locally, so the adapter names it here
        // before either is reached. (It used to be read only on the Chat wire.)
        if (declared["reasoning_can_disable"] === false) return OffDecision.Refused;
        if (!isRigChat(declared)) return OffDecision.NotChat;
        const mechanisms = declared["thinking_off"];
        if (isJsonObject(mechanisms) && isThinkingOffMechanism(mechanisms[model])) {
            return OffDecision.Mechanism;
        }
        return OffDecision.Unknown;
    }

    /** The provider's effective definition as far as this client knows without
     * an async read: in-memory, else the cached engine config of a disk provider. */
    private lookupProviderConfig(provider: string | null, cwd?: string): JsonObject | undefined {
        const inMemory = this.providerConfig(provider);
        if (inMemory !== undefined) return inMemory;
        if (provider === null) return undefined;
        // The cache is per (cwd, provider). A caller that names the workspace
        // gets that workspace's answer; one that cannot only sees a cached
        // entry when every workspace agrees (a different answer per workspace
        // must not be flattened into one).
        if (cwd !== undefined) {
            return this.diskProviderConfigs.get(`${cwd}\u0000${provider}`);
        }
        const entries = [...this.diskProviderConfigs.entries()]
            .filter(([key]) => key.endsWith(`\u0000${provider}`))
            .map(([, config]) => config);
        if (entries.length === 0) return undefined;
        const first = JSON.stringify(entries[0]);
        return entries.every(entry => JSON.stringify(entry) === first) ? entries[0] : undefined;
    }

    /** True when the session's route is the rig Chat wire, where the off
     * decision and the off-style map apply at all. */
    routeIsRigChat(provider: string | null, cwd?: string): boolean {
        const config = this.lookupProviderConfig(provider ?? this.getModelProvider(), cwd);
        return config !== undefined && isRigChat(config);
    }

    /** @deprecated use {@link offDecision}; kept for the option-list code. */
    routeCanTurnOff(provider: string | null, model: string, diskThinkingOff?: ReadonlySet<string>): boolean {
        return this.offDecision(provider, model, diskThinkingOff) === OffDecision.Mechanism;
    }

    /** When a custom gateway is active, prefer CODEX_MODEL env var over codex's default. */
    private effectiveModel(codexModel: string | null): string | null {
        if (this.gatewayConfig) {
            const envModel = getEnvModel();
            if (envModel) return envModel;
        }
        return codexModel;
    }

    /** Inject CODEX_MODEL_CONTEXT_WINDOW into session config when using custom gateway. */
    private getEnvContextWindowConfig(): JsonObject {
        if (!this.gatewayConfig) return {};
        const window = getEnvContextWindow();
        if (window === undefined) return {};
        return {model_context_window: window};
    }

    private async getResumeModelProvider(): Promise<string> {
        // Prefer an explicit/gateway provider, then the provider persisted in Codex config.
        // Keep OpenAI as the final fallback for ChatGPT-authenticated sessions without a configured provider.
        return (await this.getCurrentModelProvider()) ?? "openai";
    }

    private async refreshSkills(
        cwd: string,
        additionalRoots: string[]
    ): Promise<void> {
        if (!cwd) {
            return;
        }

        // Codex reads the skill files again for each turn by itself, so only a change of the roots needs a request.
        const skillExtraRoots = additionalRoots.map(root => path.join(root, ".agents", "skills"));
        if (!arraysEqual(this.skillExtraRoots, skillExtraRoots)) {
            await this.codexClient.skillsExtraRootsSet({ extraRoots: skillExtraRoots });
            this.skillExtraRoots = skillExtraRoots;
        }
    }

    /**
     * The effort to use when neither the host nor the thinking-disable switch
     * named one.
     *
     * This used to be a bare `"medium"`, which did two kinds of damage. It
     * overrode the operator's own `NUWAX_MODEL_REASONING_EFFORT`, since the
     * adapter sends an explicit effort per turn. And `medium` is a tier many
     * gateways do not have at all — GLM-5.3-Flash takes low/high/max — so a
     * gateway that does not validate effort accepts it and applies something
     * else, with a 200 and no error anywhere.
     *
     * So: the operator's explicit setting wins; then a tier the gateway
     * declared it takes; then `medium`, unchanged, for a gateway that declared
     * nothing. An explicit setting that the declared tiers do not cover is
     * passed through as asked — substituting here would be the silent remap
     * the engine now refuses instead.
     */
    /**
     * The effort a session carries when the host named none.
     *
     * Fork (2026-11-10) replaced a hardcoded `medium` (the `medium` incident:
     * it became the session's effort and gateways without `medium` rejected
     * every request) with: the operator's explicit env setting, else the
     * no-explicit-tier sentinel.
     *
     * Fork (2026-12-05, plan §2.0): the middle step "first tier the gateway
     * declared" is gone. `NUWAX_REASONING_EFFORT_LEVELS` answers *which tiers
     * may pass the gate*, not *which one to pick* — picking its first entry
     * made a validation list choose the session's effort, and a list written
     * `high,max` silently ran every session at `high`. A deployment that relied
     * on the pick sets `NUWAX_MODEL_REASONING_EFFORT` explicitly.
     */
    private fallbackEffort(): string {
        // Fork (2026-12-06): the deployment's intent — `NUWAX_THINKING_CONFIG`
        // merged with the legacy effort variable — replaces the bare env read.
        // `vendor_default` (or nothing) is the sentinel: no explicit tier.
        const intent = this.deploymentIntent();
        if (intent?.force_off) return "none";
        const asked = intent?.default_effort;
        if (asked && asked !== "vendor_default") {
            return asked;
        }
        if (asked === "vendor_default") return DEFAULT_EFFORT;
        // (2026-12-06 review) the legacy variables describe the ENVIRONMENT's
        // deployment and are merged into the environment's intent by
        // readGatewayConfigFromEnv. Once another deployment's gateway is
        // active they say nothing about it; with no gateway the merged intent
        // above already carries them. Either way, no second read here.
        return DEFAULT_EFFORT;
    }

    /**
     * The current deployment's thinking intent. With a gateway, as the gateway
     * carries it (the environment's own deployment or a `providers/set` that
     * brought one). Without a gateway — a provider selected in config.toml —
     * the environment's intent still applies: it rides the session and needs
     * no provider to carry it.
     */
    deploymentIntent(): {default_effort?: string; force_off?: boolean} | undefined {
        if (this.gatewayConfig !== null) {
            return this.gatewayConfig.intent;
        }
        // No gateway: the environment's intent (JSON + legacy variables, merged
        // by readGatewayConfigFromEnv) describes the disk-selected provider's
        // deployment and rides the session. Re-read each time: it is a
        // deployment property, cheap to compute, and caching it would make the
        // answer depend on when it happened to be first asked for.
        const intent = noGatewayThinkingIntent();
        return intent && Object.keys(intent).length > 0 ? intent : undefined;
    }


    /**
     * Resolves a ModelId using the provided ID and reasoning effort.
     * Falls back to model defaults if parameters are missing or unsupported.
     */
    createModelId(availableModels: Model[], modelId: string | null, reasoningEffort: ReasoningEffort | null): ModelId {
        // The deployment's `force_off` pins the effort to "none". The legacy
        // CODEX_DISABLE_THINKING speaks only when the environment describes the
        // active gateway (or there is none).
        const pinned = this.deploymentIntent()?.force_off === true;
        const effectiveEffort: ReasoningEffort | null = pinned ? "none" : reasoningEffort;

        const selectedModel = availableModels.find(m => m.id === modelId);
        if (selectedModel) {
            // No explicit tier (and no operator env/declared ladder) means the
            // model's own default — the sentinel, not `defaultReasoningEffort`.
            // The engine fills that field with a `none` placeholder for every
            // catalog model (`unwrap_or(ReasoningEffort::None)` in
            // openai_models.rs), which is not a tier the session asked for;
            // sending it would turn thinking off on always-thinking gateways.
            return ModelId.create(
                selectedModel.id,
                hasExplicitEffort(effectiveEffort) ? effectiveEffort : this.fallbackEffort(),
            );
        }

        // The gateway narrowed the models, so a model it does not list must not be used. A model it lists but Codex
        // does not know is kept, as below. When it lists none, no model is available and the thread keeps its own;
        // the gateway then refuses the requests.
        const narrowedDefault = availableModels.find(m => m.isDefault) ?? availableModels[0];
        const listed = this.getCachedGatewayListedModels();
        if (modelId && narrowedDefault && listed !== null && !isListedModelId(modelId, listed)) {
            const defaultModel = narrowedDefault;
            logger.log("The gateway does not list the model of the thread; using the default model", {
                model: modelId,
                defaultModel: defaultModel.id,
            });
            const effort = hasExplicitEffort(effectiveEffort)
                ? (findSupportedEffort(defaultModel.supportedReasoningEfforts, effectiveEffort)
                    ?? defaultModel.defaultReasoningEffort)
                : this.fallbackEffort();
            return ModelId.create(defaultModel.id, effort);
        }

        // The configured model is not in Codex's advertised catalog. This is
        // expected for custom providers (e.g. a self-hosted or third-party
        // model), whose model ids the catalog does not enumerate. Keep the
        // requested model id instead of silently substituting the built-in
        // default. This mirrors the Codex CLI, which keeps the configured model
        // and merely warns "Model metadata not found. Defaulting to fallback
        // metadata." Substituting the default here pins a wrong model id onto
        // every turn and makes requests to custom-provider endpoints fail with
        // "unknown model".
        if (modelId) {
            return ModelId.create(
                modelId,
                hasExplicitEffort(effectiveEffort) ? effectiveEffort : this.fallbackEffort(),
            );
        }

        const defaultModel = availableModels.find(m => m.isDefault);
        if (!defaultModel) {
            throw new Error(`Model selection failed: No model found for ID "${modelId}" and no default model is defined.`);
        }

        return ModelId.create(
            defaultModel.id,
            hasExplicitEffort(effectiveEffort) ? effectiveEffort : this.fallbackEffort(),
        );
    }

    async subscribeToSessionEvents(
        sessionId: string,
        eventHandler: (result: ServerNotification) => void | Promise<void>,
        approvalHandler: ApprovalHandler,
        elicitationHandler: ElicitationHandler,
        supportsSubagents: boolean,
        observeInteraction: (result: ServerNotification) => void | Promise<void>,
        waitForChildSession: (childThreadId: string) => Promise<string | null>,
        withUserAction?: import("./subagents/CodexSubagentSubscriptions").SubagentInteraction,
        observeWorkEnd?: (event: ServerNotification) => void,
    ) {
        // The live subscription supersedes an armed restored-usage capture for this session: a
        // snapshot its load never consumed is handed to the new handler, and from here on
        // `thread/tokenUsage/updated` is delivered instead of suppressed.
        this.codexClient.releaseRestoredTokenUsageCapture(sessionId, eventHandler);
        const dispatch = (event: ServerNotification) => {
            this.enqueueSessionNotification(sessionId, () => eventHandler(event));
        };
        this.subagents.subscribe({
            rootSessionId: sessionId,
            supportsSubagents,
            dispatch,
            enqueueInteraction: (event) => {
                // Child observation uses the same serialized, error-reporting queue
                // as ordinary session notifications; callers intentionally do not
                // await the callback registered with app-server.
                this.enqueueSessionNotification(sessionId, () => observeInteraction(event));
            },
            approvalHandler,
            elicitationHandler,
            waitForRootNotifications: () => this.waitForSessionNotifications(sessionId),
            waitForChildSession,
            ...(withUserAction ? {withUserAction} : {}),
            ...(observeWorkEnd ? {observeWorkEnd} : {}),
        });
    }

    redispatchSessionNotifications(sessionId: string, notifications: ServerNotification[], after?: () => Promise<void>): void {
        this.subagents.redispatch(sessionId, notifications);
        if (after) this.enqueueSessionNotification(sessionId, after);
    }

    /** Completion includes async publication, not just invoking its callback. */
    enqueueSessionTransition(sessionId: string, operation: () => void | Promise<void>): Promise<void> {
        return new Promise((resolve, reject) => {
            this.enqueueSessionNotification(sessionId, async () => {
                try { await operation(); resolve(); }
                catch (error) { reject(error); }
            });
        });
    }

    async waitForSessionNotifications(sessionId: string): Promise<void> {
        while (true) {
            const queue = this.sessionNotificationQueues.get(sessionId);
            if (!queue) return;
            await queue;
        }
    }

    private enqueueSessionNotification(sessionId: string, operation: () => void | Promise<void>): void {
        const run = async () => {
            try {
                await operation();
            } catch (error) {
                logger.error("Error handling nuwax-harness session notification", error);
            }
        };

        const previous = this.sessionNotificationQueues.get(sessionId);
        const next = previous ? previous.then(run, run) : run();
        this.sessionNotificationQueues.set(sessionId, next);
        void next.finally(() => {
            if (this.sessionNotificationQueues.get(sessionId) === next) {
                this.sessionNotificationQueues.delete(sessionId);
            }
        });
    }

    async sendPrompt(
        request: acp.PromptRequest,
        agentMode: AgentMode,
        modelId: ModelId,
        serviceTier: TurnServiceTier,
        disableSummary: boolean,
        cwd: string,
        additionalDirectories: string[],
        onTurnStarted?: (turnId: string) => void,
        shouldCancel?: () => boolean,
        clientUserMessageId?: string,
        clearEffortMode?: ModeKind,
    ): Promise<TurnCompletedNotification | null> {
        const input = buildPromptItems(request.prompt);
        const effort: ReasoningEffort | null = isDefaultEffort(modelId.effort)
            ? null
            : (modelId.effort as ReasoningEffort);
        await this.refreshSkills(cwd, additionalDirectories);
        if (shouldCancel?.()) {
            return null;
        }
        // A null top-level effort inherits the thread setting. Clear it with
        // the same turn request so it cannot race a queued settings update.
        const currentMode = this.codexClient.getThreadSettings(request.sessionId)?.collaborationMode;
        const collaborationMode = effort === null && (clearEffortMode !== undefined || currentMode?.settings.reasoning_effort != null)
            ? currentMode
                ? {mode: currentMode.mode, settings: {...currentMode.settings, model: modelId.model, reasoning_effort: null}}
                : createCodexCollaborationMode(clearEffortMode ?? "default", modelId.toString())
            : undefined;
        return await this.codexClient.runTurn({
            threadId: request.sessionId,
            input: input,
            approvalPolicy: agentMode.approvalPolicy,
            approvalsReviewer: agentMode.approvalsReviewer,
            sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy, additionalDirectories),
            summary: disableSummary ? "none" : "auto",
            effort: effort,
            ...(collaborationMode === undefined ? {} : {collaborationMode}),
            model: modelId.model,
            // Omitted when undefined: the engine then keeps the thread's tier.
            ...(serviceTier !== undefined ? {serviceTier} : {}),
            ...(clientUserMessageId !== undefined ? {clientUserMessageId} : {}),
        }, onTurnStarted);
    }

    /**
     * Applies a Fast mode choice to the thread itself, so that it holds until the
     * user changes it again: `thread/resume` then reports the thread as it was
     * left (the engine answers a cleared tier with its `"default"` sentinel).
     */
    async setThreadFastMode(sessionId: string, enabled: boolean): Promise<void> {
        await this.codexClient.setThreadServiceTier(sessionId, enabled ? FAST_SERVICE_TIER : null);
    }

    async setCollaborationMode(sessionId: string, mode: ModeKind, currentModelId: string): Promise<void> {
        await this.codexClient.threadSettingsUpdate({
            threadId: sessionId,
            collaborationMode: createCodexCollaborationMode(mode, currentModelId),
        });
    }

    private getCollaborationMode(sessionId: string): ModeKind {
        return this.codexClient.getThreadSettings(sessionId)?.collaborationMode.mode ?? "default";
    }

    resolveTurnInterrupted(params: { threadId: string, turnId: string }): void {
        this.codexClient.resolveTurnInterrupted(params.threadId, params.turnId);
    }

    markTurnStale(params: { threadId: string, turnId: string }): void {
        this.codexClient.markTurnStale(params.threadId, params.turnId);
    }

    async listSkills(params?: SkillsListParams): Promise<SkillsListResponse> {
        return withoutUnsupportedSkills(await this.codexClient.listSkills(params ?? {}));
    }

    private async awaitNextAccountUpdated(): Promise<AccountUpdatedNotification> {
        if (this.pendingAccountUpdated !== null) {
            return await this.pendingAccountUpdated;
        }
        this.pendingAccountUpdated = this.awaitSingleNotification(
            "account/updated",
            (event: AccountUpdatedNotification) => event,
        );
        try {
            return await this.pendingAccountUpdated;
        } finally {
            this.pendingAccountUpdated = null;
        }
    }

    private async awaitSingleNotification<T>(
        method: "account/login/completed" | "account/updated",
        mapEvent: (event: T) => T,
    ): Promise<T> {
        let disposable: Disposable | undefined;
        const notified = new Promise<T>((resolve) => {
            disposable = this.codexClient.connection.onNotification(method, (event: T) => {
                disposable?.dispose();
                resolve(mapEvent(event));
            });
        });
        return await this.codexClient.waitWhileConnected(method, notified, () => disposable?.dispose());
    }

    async listMcpServers(params: ListMcpServerStatusParams): Promise<ListMcpServerStatusResponse> {
        return this.codexClient.listMcpServerStatus(params);
    }

    /** Reloads the MCP configuration. Codex reconnects the servers of every loaded thread that failed, closed, or changed. */
    async reloadMcpServers(): Promise<void> {
        await this.codexClient.mcpServerReload();
    }

    async mcpServerOauthLogin(
        params: McpServerOauthLoginParams,
    ): Promise<McpServerOauthLoginResponse> {
        return await this.codexClient.mcpServerOauthLogin(params);
    }

    async awaitMcpServerOauthLoginCompleted(
        name: string,
        threadId: string,
        signal?: AbortSignal,
    ): Promise<McpServerOauthLoginCompletedNotification> {
        return await this.codexClient.mcpOauthCompletions.await(name, threadId, signal);
    }

    async listSessions(request: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
        // `codex exec` and `codex review` runs are not chats, so the list leaves them out, as the Codex TUI does.
        const sourceKinds: ThreadSourceKind[] = [
            "cli",
            "vscode",
            "appServer",
            "unknown",
        ];
        const requestedCwd = request.cwd?.trim() ?? null;
        const filterByCwd = (thread: Thread): boolean => {
            if (!requestedCwd) return true;
            if (isAbsolutePathLike(requestedCwd)) {
                return arePathsEqual(thread.cwd, requestedCwd);
            }
            return arePathBasenamesEqual(thread.cwd, requestedCwd);
        };

        const preferredProvider = this.getModelProvider();
        const modelProviders = preferredProvider ? [preferredProvider] : [];
        // The state DB answers in milliseconds. Without the flag, Codex scans and repairs every rollout file on
        // each call, which took about 4 s per page.
        const listResponse = await this.codexClient.threadList({
            cursor: request.cursor ?? null,
            modelProviders: modelProviders,
            sourceKinds: sourceKinds,
            useStateDbOnly: true,
        });

        const mapThreadToSession = (thread: Thread) => ({
            sessionId: thread.id,
            cwd: thread.cwd,
            title: listedSessionTitle(thread),
            updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
        });

        let sessions = listResponse.data.map(mapThreadToSession);
        if (requestedCwd) {
            const filtered = listResponse.data
                .filter(filterByCwd)
                .map(mapThreadToSession);
            if (filtered.length > 0 || isAbsolutePathLike(requestedCwd)) {
                sessions = filtered;
            } else {
                logger.log("Ignoring non-absolute cwd filter for session/list", {cwd: requestedCwd});
            }
        }

        return {
            sessions,
            nextCursor: listResponse.nextCursor ?? null,
        };
    }

    async turnInterrupt(params: { threadId: string, turnId: string }): Promise<void> {
        await this.codexClient.turnInterrupt({
            threadId: params.threadId,
            turnId: params.turnId
        });
    }

    async steerTurn(params: { threadId: string, turnId: string, prompt: acp.ContentBlock[], clientUserMessageId: string }): Promise<TurnSteerResponse> {
        return await this.codexClient.turnSteer({
            threadId: params.threadId,
            expectedTurnId: params.turnId,
            input: buildPromptItems(params.prompt),
            clientUserMessageId: params.clientUserMessageId,
        });
    }

    /** The Codex models, narrowed to the ones that the `providers/set` gateway lists. */
    async fetchAvailableModels(): Promise<Model[]> {
        let models: Model[] = [];
        let cursor: string | null = null;

        do {
            const response = await this.codexClient.listModels({cursor, limit: null});
            models.push(...response.data);
            cursor = response.nextCursor;
        } while (cursor);

        const listed = await this.getGatewayListedModels();
        models = listed === null ? models : narrowToListedModels(models, listed);
        // Fork (2026-12-06): a gateway model the engine's catalog does not list
        // is still the session's model — the effort option is built from
        // `supportedReasoningEfforts`, and without an entry the host can offer
        // no tier at all. Synthesize it from the gateway's own declaration:
        // the tiers are the provider's `reasoning_effort_levels`, the exact list
        // the bridge gates by; nothing is inferred beyond that.
        return this.withConfiguredGatewayModel(models);
    }

    /** The configured gateway model, appended when the engine's list lacks it. */
    private withConfiguredGatewayModel(models: Model[]): Model[] {
        const configured = this.effectiveModel(null);
        const declared = this.gatewayConfig?.config.reasoning_effort_levels;
        // (2026-12-06 review) the declared list narrows a catalog list the
        // engine already returned for this model — the bridge refuses a tier
        // the deployment did not name, so the host must not offer it. Same rule
        // as the engine's `effective_tiers`; the engine applies it server-side
        // too, this keeps older engines honest.
        const narrowed = declared === undefined
            ? models
            : models.map(model => {
                if (model.id !== configured || model.supportedReasoningEfforts.length === 0) {
                    return model;
                }
                const kept = model.supportedReasoningEfforts.filter(option => declared.includes(option.reasoningEffort));
                if (kept.length === model.supportedReasoningEfforts.length) return model;
                // The default must stay inside the surviving tiers (same rule as
                // the engine's `effective_default_level`), or "use the model default"
                // would name a tier the gate refuses.
                const defaultReasoningEffort = kept.some(option => option.reasoningEffort === model.defaultReasoningEffort)
                    ? model.defaultReasoningEffort
                    : kept[0]?.reasoningEffort ?? model.defaultReasoningEffort;
                return {...model, supportedReasoningEfforts: kept, defaultReasoningEffort};
            });
        if (configured === null || narrowed.some(model => model.id === configured)) {
            return narrowed;
        }
        return [...narrowed, gatewayModelEntry(configured, declared ?? [])];
    }

    private async getGatewayListedModels(): Promise<GatewayModelIds | null> {
        const current = this.gatewayConfigSource === "acpProviders" ? this.gatewayConfig : null;
        if (current === null) return null;
        const refreshed: GatewayConfig = {
            ...current,
            config: {...current.config},
            listedModels: current.listedModels ?? null,
        };
        await this.refreshGatewayListing(refreshed);
        if (this.gatewayConfigSource === "acpProviders" && this.gatewayConfig === current) {
            this.gatewayConfig = refreshed;
        }
        return refreshed.listedModels ?? null;
    }

    private getCachedGatewayListedModels(): GatewayModelIds | null {
        return this.gatewayConfigSource === "acpProviders" ? this.gatewayConfig?.listedModels ?? null : null;
    }

    /** Whether {@link fetchAvailableModels} narrows the models to a `providers/set` gateway's listing. */
    private isNarrowedByGateway(): boolean {
        return this.getCachedGatewayListedModels() !== null;
    }

}

export type JsonObject = { [key in string]?: JsonValue }

export type SessionConfig = {
    config: JsonObject,
    skippedMcpServers: string[],
}

function buildPromptItems(prompt: acp.ContentBlock[]): UserInput[] {
    return prompt.map((block): UserInput | null => {
        switch (block.type) {
            case "text":
                return {type: "text", text: block.text, text_elements: []};
            case "image": {
                const url = isSupportedImageUrl(block.uri) ? block.uri : imageDataUrl(block);
                return {type: "image", url};
            }
            case "resource_link":
                return {type: "text", text: formatUriAsLink(block.name, block.uri), text_elements: []};
            case "resource": {
                const resource = block.resource as EmbeddedResourceResource;
                if ("text" in resource) {
                    const link = formatUriAsLink(null, resource.uri);
                    const context = `<context ref="${resource.uri}">\n${resource.text}\n</context>`;
                    return {type: "text", text: `${link}\n${context}`, text_elements: []};
                }
                if (isImageMimeType(resource.mimeType)) {
                    return {type: "image", url: `data:${resource.mimeType};base64,${resource.blob}`};
                }
                const link = formatUriAsLink(null, resource.uri);
                const mimeType = resource.mimeType ?? "application/octet-stream";
                const context = `<context ref="${resource.uri}" mimeType="${mimeType}" encoding="base64">\n${resource.blob}\n</context>`;
                return {type: "text", text: `${link}\n${context}`, text_elements: []};
            }
            case "audio":
                return null;
        }
    }).filter((block): block is UserInput => block !== null);
}

function imageDataUrl(block: acp.ContentBlock & { type: "image" }): string {
    return `data:${block.mimeType};base64,${block.data}`;
}

function isImageMimeType(mimeType: string | null | undefined): mimeType is string {
    return mimeType?.startsWith("image/") ?? false;
}

function isSupportedImageUrl(uri: string | null | undefined): uri is string {
    if (!uri) {
        return false;
    }
    try {
        const protocol = new URL(uri).protocol;
        return protocol === "http:" || protocol === "https:" || protocol === "data:";
    } catch {
        return false;
    }
}

function formatUriAsLink(name: string | null | undefined, uri: string): string {
    if (name && name.length > 0) {
        return `[@${name}](${uri})`;
    }
    if (uri.startsWith("file://")) {
        const path = uri.replace("file://", "");
        const fileName = path.split("/").pop() ?? path;
        return `[@${fileName}](${uri})`;
    }
    return uri;
}

function shouldDeduplicateMcpConflicts(): boolean {
    const disabledByEnv = process.env["DISABLE_MCP_CONFIG_FILTERING"] === "true";
    return !disabledByEnv;
}

type WireApi = "responses" | "chat" | "anthropic";

type GatewayConfigSource = "authentication" | "acpProviders";

/**
 * Everything that the gateway routing gives Codex. A setting that `providers/set` changes belongs here: an unchanged
 * configuration, compared by {@link sameProviderConfig}, does not restart the app-server.
 */
/** The adapter's pre-check of an explicit off on one route (plan §2.0). */
export const OffDecision = {
    /** The provider declares a mechanism for this exact model. */
    Mechanism: "mechanism",
    /** The provider says the route cannot be turned off. */
    Refused: "refused",
    /** Not the rig Chat wire: the off decision does not apply. */
    NotChat: "not_chat",
    /** Neither declared: the engine decides (verified route or vendor default). */
    Unknown: "unknown",
} as const;
export type OffDecision = (typeof OffDecision)[keyof typeof OffDecision];

export interface GatewayConfig {
    modelProvider: string;
    /** The ACP `apiType` the client asked for, kept so `providers/list` reports it back. */
    apiType?: acp.LlmProtocol;
    config: {
        name: string,
        base_url: string,
        http_headers: Record<string, string>,
        wire_api: WireApi,
        experimental_bridge?: EnvBridge,
        experimental_bearer_token?: string,
        max_output_tokens?: number,
        thinking_off?: Record<string, ThinkingOffMechanism>;
        reasoning_effort_levels?: string[];
        reasoning_can_disable?: boolean;
        thinking_effort_style?: ThinkingEffortStyle;
    };
    /** The deployment's intent, applied to a session that has no user choice. */
    intent?: {default_effort?: string; force_off?: boolean};
    /** The models a `providers/set` gateway lists; `null` means no catalog filter. */
    listedModels?: GatewayModelIds | null;
    /** Present only after Harness confirms the policy context for this listing. */
    listingPolicyContext?: string;
}

type GatewayRoutingParams = {
    baseUrl: string;
    headers?: Record<string, string> | undefined;
    providerName?: string | undefined;
    apiType: acp.LlmProtocol;
    /** Explicit OpenAI-family wire (`chat`/`responses`); `undefined` follows `apiType`. */
    wireApi?: WireApi | undefined;
    /** Thinking fields and intent for the deployment (fork 2026-12-06). */
    thinking?: Partial<ThinkingProviderFields> | undefined;
    intent?: {default_effort?: string; force_off?: boolean} | undefined;
    /** The bridge this gateway is served by (fork 2026-12-06 review round 3);
     * `undefined` follows the environment's, else rig. */
    bridge?: EnvBridge | undefined;
};

/**
 * The wire request an ACP client can carry in `_meta`. `providers/set` has no
 * wire field of its own, so this is how `apiType: "openai"` selects a wire
 * explicitly (`chat` is the default) instead of relying on the default.
 */
/** `_meta.bridge` / `_meta.experimental_bridge` on `providers/set` (fork 2026-12-06). */
function readGatewayBridge(meta: acp.SetProviderRequest["_meta"]): EnvBridge | undefined {
    const raw = meta?.["bridge"] ?? meta?.["experimental_bridge"];
    if (raw === undefined || raw === null) return undefined;
    if (raw === "rig" || raw === "native" || raw === "genai") return raw;
    throw RequestError.invalidParams(
        {bridge: raw},
        `Unsupported bridge ${JSON.stringify(raw)}; supported: rig, native, genai`,
    );
}

function readGatewayWireApi(meta: acp.SetProviderRequest["_meta"]): WireApi | undefined {
    const raw = meta?.["wire_api"] ?? meta?.["wireApi"];
    if (raw === undefined || raw === null) return undefined;
    if (raw === "chat" || raw === "responses") return raw;
    throw RequestError.invalidParams(
        {wire_api: raw},
        `Unsupported wire_api ${JSON.stringify(raw)}; supported: chat, responses`,
    );
}

/** The positive tier words the engine spells (`codex_protocol::ReasoningEffort`). */
const REASONING_EFFORT_WORDS: ReadonlySet<string> = new Set([
    "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
]);

/** A gateway model the engine's catalog does not list: the entry a session
 * needs so the effort option exists. Tiers come from the provider's declared
 * list only; an undeclared model advertises none, exactly as before. */
function gatewayModelEntry(modelId: string, tiers: ReadonlyArray<string>): Model {
    const efforts: Array<ReasoningEffortOption> = tiers
        .filter((tier): tier is ReasoningEffort => REASONING_EFFORT_WORDS.has(tier))
        .map(tier => ({reasoningEffort: tier, description: tier}));
    return {
        id: modelId,
        model: modelId,
        upgrade: null,
        upgradeInfo: null,
        availabilityNux: null,
        displayName: modelId,
        description: `Gateway model ${modelId}`,
        modelSpecialty: null,
        hidden: false,
        supportedReasoningEfforts: efforts,
        defaultReasoningEffort: efforts[0]?.reasoningEffort ?? ("none" as ReasoningEffort),
        inputModalities: ["text", "image"],
        supportsPersonality: false,
        multiAgentVersion: null,
        additionalSpeedTiers: [],
        serviceTiers: [],
        defaultServiceTier: null,
        availableAccessPrograms: null,
        isDefault: false,
    } as Model;
}

/**
 * `_meta.thinking` / `_meta.thinking_config` on `providers/set`: the same object
 * as `NUWAX_THINKING_CONFIG` (or its JSON text), parsed once and validated the
 * same way. Returns the provider fields and the intent together — both input
 * spellings yield both halves — and leaves the caller's `_meta` untouched.
 * (2026-12-06 review: the two spellings used to differ, and the intent was
 * smuggled back through a hidden key the host could also set.)
 */
function readGatewayThinking(meta: acp.SetProviderRequest["_meta"]): {
    thinking: Partial<ThinkingProviderFields> | undefined;
    intent: {default_effort?: string; force_off?: boolean} | undefined;
} {
    const raw = meta?.["thinking"] ?? meta?.["thinking_config"];
    if (raw === undefined || raw === null) {
        return {thinking: undefined, intent: undefined};
    }
    let config: ThinkingConfig;
    if (typeof raw === "string") {
        config = parseThinkingConfig(raw);
    } else {
        if (!isJsonObject(raw)) {
            throw RequestError.invalidParams(
                {thinking: raw},
                "thinking must be the NUWAX_THINKING_CONFIG object or its JSON text",
            );
        }
        config = parseThinkingConfig(JSON.stringify(raw));
    }
    const thinking = providerFieldsOf(config);
    const intent = {
        ...(config.default_effort !== undefined ? {default_effort: config.default_effort} : {}),
        ...(config.force_off !== undefined ? {force_off: config.force_off} : {}),
    };
    return {
        thinking: Object.keys(thinking).length === 0 ? undefined : thinking,
        intent: Object.keys(intent).length === 0 ? undefined : intent,
    };
}

/** The custom gateway routing for `params`, not yet listed. Throws `invalid_params` like {@link CodexAcpClient.setProvider}. */
function buildGatewayConfig(params: GatewayRoutingParams): GatewayConfig {
    const apiType = params.apiType;
    const declared = SUPPORTED_GATEWAY_PROTOCOLS[apiType];
    if (!declared) {
        throw RequestError.invalidParams(
            {apiType},
            `Unsupported provider apiType "${apiType}"; supported: ${Object.keys(SUPPORTED_GATEWAY_PROTOCOLS).join(", ")}`,
        );
    }
    if (params.wireApi !== undefined) {
        if (declared === "anthropic") {
            throw RequestError.invalidParams(
                {apiType, wire_api: params.wireApi},
                "wire_api only applies to the OpenAI protocol family",
            );
        }
        // `openai-chat` / `openai-responses` name the wire themselves; a
        // contradicting `_meta.wire_api` is a client bug, not something to
        // resolve silently.
        if (apiType !== "openai" && params.wireApi !== declared) {
            throw RequestError.invalidParams(
                {apiType, wire_api: params.wireApi},
                `wire_api "${params.wireApi}" conflicts with apiType "${String(apiType)}"`,
            );
        }
    }
    const wireApi = params.wireApi ?? declared;
    // (review round 5) The bridge the gateway will carry must be able to serve
    // this wire: checked here, before anything is built, with the same rule the
    // environment gateway applies.
    checkWireBridgeCombination(
        wireApi,
        params.bridge ?? (readGatewayConfigFromEnv()?.config.base_url === params.baseUrl
            ? readGatewayConfigFromEnv()?.config.experimental_bridge
            : undefined),
        {bridge: "_meta.bridge / NUWAX_BRIDGE"},
    );
    if (typeof params.baseUrl !== "string" || params.baseUrl.trim().length === 0) {
        throw RequestError.invalidParams(undefined, "baseUrl must be a non-empty string");
    }
    const providerName = typeof params.providerName === "string" && params.providerName.trim().length > 0
        ? params.providerName
        : "User-provided gateway";
    const headers: Record<string, string> = {
        "X-Client-Feature-ID": "codex",
        ...params.headers,
    };
    // Plan §2.0 (2026-12-04): no inference; only an explicit declaration
    // reaches the provider. The guards match readGatewayConfigFromEnv.
    // The authenticate path sets no bridge, so the gateway is the default rig
    // one; only the wire guard applies here (the env gateway checks both).
    // The deployment's thinking fields: passed in (env gateway, `_meta`), else
    // the environment's object — but only when this gateway IS the
    // environment's deployment. The environment describes one base URL; a
    // gateway to another address is another deployment and inherits nothing
    // (2026-12-06, plan §1: "旧部署的默认值不带过去").
    const envGateway = readGatewayConfigFromEnv();
    // (2026-12-06 review) "the environment describes this deployment" is the
    // same base URL AND wire AND bridge: the same address on another wire is
    // another deployment for the thinking fields (`thinking_off` is Chat-only;
    // inherited onto Responses it would fail its own wire check).
    const envDescribesThisGateway = envDescribes(envGateway, {
        baseUrl: params.baseUrl,
        wireApi,
        bridge: params.bridge,
    });
    const thinking = params.thinking ?? (envDescribesThisGateway
        ? mergeThinkingSources(getEnvThinkingConfig(), {
            effortLevels: getEnvReasoningEffortLevels(),
            thinkingOff: getEnvThinkingOff(),
        }).provider
        : {});
    // (review round 4) Resolve the bridge the gateway will carry FIRST, then
    // check the thinking fields against the real (wire, bridge): a rig-only
    // `thinking_off` on an explicit `genai` must fail here, not be accepted
    // and written onto the definition afterwards.
    const bridge = params.bridge
        ?? (envDescribesThisGateway ? envGateway?.config.experimental_bridge : undefined);
    checkThinkingFieldsAgainstWire(thinking, wireApi, bridge ?? "rig", NUWAX_THINKING_CONFIG_ENV_VAR);
    // The bridge belongs to the deployment identity: when this gateway is the
    // environment's own (or names one explicitly), it is carried on the
    // provider definition so a later same-address merge compares it.
    return {
        modelProvider: CUSTOM_GATEWAY_PROVIDER_ID,
        apiType,
        config: {
            name: providerName,
            base_url: params.baseUrl,
            http_headers: headers,
            wire_api: wireApi,
            ...thinking,
            ...(bridge === undefined ? {} : {experimental_bridge: bridge}),
        },
        ...(params.intent
            ? {intent: params.intent}
            : envDescribesThisGateway && envGateway?.intent && Object.keys(envGateway.intent).length > 0
                ? {intent: envGateway.intent}
                : {}),
        listedModels: null,
    };
}

/**
 * Whether Codex gets the same provider config from both, compared by value with keys in any order.
 * The model listing is a result of the config, not a part of it.
 */
function sameProviderConfig(left: GatewayConfig, right: GatewayConfig): boolean {
    return left.modelProvider === right.modelProvider && isDeepStrictEqual(left.config, right.config);
}

function readMetaAdditionalRoots(meta?: Record<string, unknown> | null): string[] | undefined {
    const rawRoots = meta?.["additionalRoots"];
    if (!Array.isArray(rawRoots)) {
        return undefined;
    }

    return uniqueStrings(rawRoots
        .filter((value): value is string => typeof value === "string")
        .map(value => value.trim())
        .filter(value => value.length > 0));
}

function readAdditionalDirectories(cwd: string, additionalDirectories?: string[],  meta?: Record<string, unknown> | null): string[] {
    const rawDirectories = additionalDirectories ?? readMetaAdditionalRoots(meta);
    if (!rawDirectories) {
        return [];
    }

    const directories: string[] = [];
    const seen = new Set<string>([cwd]);
    for (const directory of rawDirectories) {
        if (typeof directory !== "string") {
            throw RequestError.invalidParams(undefined, "additionalDirectories entries must be strings");
        }
        if (directory.length === 0) {
            throw RequestError.invalidParams(undefined, "additionalDirectories entries must not be empty");
        }
        if (!isAbsoluteProtocolPath(directory)) {
            throw RequestError.invalidParams(undefined, "additionalDirectories entries must be absolute paths");
        }
        if (!seen.has(directory)) {
            seen.add(directory);
            directories.push(directory);
        }
    }

    return directories;
}

function mergeSandboxWorkspaceWriteRoots(config: JsonObject, roots: string[]): JsonObject {
    if (roots.length === 0) {
        return config;
    }

    const existingSandboxConfig = isJsonObject(config["sandbox_workspace_write"])
        ? config["sandbox_workspace_write"]
        : {};
    const existingWritableRoots = Array.isArray(existingSandboxConfig["writable_roots"])
        ? existingSandboxConfig["writable_roots"].filter((value): value is string => typeof value === "string")
        : [];

    return {
        ...config,
        sandbox_workspace_write: {
            ...existingSandboxConfig,
            writable_roots: uniqueStrings([...existingWritableRoots, ...roots]),
        },
    };
}

/** Keep turn-diff path resolution deterministic; cwd-relative paths are experimental in Codex 0.154. */
function forceGitRootTurnDiffPaths(config: JsonObject): JsonObject {
    const features = isJsonObject(config["features"]) ? config["features"] : {};
    return {
        ...config,
        features: {
            ...features,
            cwd_relative_turn_diffs: false,
        },
    };
}

function addAdditionalDirectoriesToSandboxPolicy(
    sandboxPolicy: SandboxPolicy,
    additionalDirectories: string[]
): SandboxPolicy {
    if (additionalDirectories.length === 0 || sandboxPolicy.type !== "workspaceWrite") {
        return sandboxPolicy;
    }

    return {
        ...sandboxPolicy,
        writableRoots: uniqueStrings([...sandboxPolicy.writableRoots, ...additionalDirectories]),
    };
}

function uniqueStrings(values: string[]): string[] {
    return Array.from(new Set(values));
}

function arraysEqual(left: string[], right: string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    return left.every((value, index) => value === right[index]);
}

function isJsonObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readProviderConfig(config: unknown, provider: string): JsonObject | undefined {
    const providers = isJsonObject(config) ? config["model_providers"] : undefined;
    const selected = isJsonObject(providers) && Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    return isJsonObject(selected) ? selected : undefined;
}

function isRigChat(config: JsonObject | undefined): config is JsonObject {
    return config?.["wire_api"] === "chat"
        && (config["experimental_bridge"] == null || config["experimental_bridge"] === "rig");
}

/** Model ids with any declared off mechanism (both spellings turn it off). */
function templateThinkingOffModels(mechanisms: JsonValue | undefined): string[] {
    return isJsonObject(mechanisms)
        ? Object.keys(mechanisms).filter(model => isThinkingOffMechanism(mechanisms[model]))
        : [];
}

function gatewayApiTypeFromConfig(gatewayConfig: GatewayConfig): acp.LlmProtocol {
    if (gatewayConfig.apiType) return gatewayConfig.apiType;
    // A config built without a client-chosen apiType (the environment gateway)
    // reports the protocol family, not the wire: `_meta.wire_api` carries the
    // chat/responses distinction so clients that only know `openai`/`anthropic`
    // keep receiving a value they understand.
    return gatewayConfig.config.wire_api === "anthropic" ? "anthropic" : "openai";
}

/** Whether two provider definitions describe the same deployment: same base
 * URL, same wire, and (when both name one) same bridge. The thinking fields
 * and the intent are properties of this identity, nothing looser. */
function sameDeployment(a: JsonObject, b: JsonObject): boolean {
    if (a["base_url"] !== b["base_url"] || a["wire_api"] !== b["wire_api"]) {
        return false;
    }
    // Compare the EFFECTIVE bridge: an omitted bridge means rig, so an omitted
    // one and an explicit `genai` are different deployments (the old rule only
    // compared when both named one, letting a Chat provider's `thinking_off`
    // leak onto a genai target at the same address). Same rule as `envDescribes`.
    const effectiveBridge = (value: unknown) => (value === undefined ? "rig" : String(value));
    return effectiveBridge(a["experimental_bridge"]) === effectiveBridge(b["experimental_bridge"]);
}

/** Whether the environment gateway describes the deployment a request names. */
function envDescribes(
    envGateway: GatewayConfig | null,
    target: {baseUrl: string; wireApi: WireApi; bridge: string | undefined},
): boolean {
    if (envGateway === null || envGateway.config.base_url !== target.baseUrl) {
        return false;
    }
    if (envGateway.config.wire_api !== target.wireApi) {
        return false;
    }
    return (envGateway.config.experimental_bridge ?? "rig") === (target.bridge ?? "rig");
}

const THINKING_PROVIDER_FIELDS = [
    "reasoning_effort_levels", "reasoning_can_disable", "thinking_off", "thinking_effort_style",
    "thinking_inline",
] as const;

/**
 * Merges the gateway definition into the config (fork 2026-12-06,
 * thinking-json-config-plan §3 T2). The routing and credential fields always
 * come from the gateway. The thinking fields describe the *deployment*, so:
 * a gateway for the same base URL and wire as the provider already in config
 * keeps the thinking fields that provider declared and the gateway did not
 * bring; a gateway for another address is another deployment and inherits
 * nothing from the old one.
 */
function mergeGatewayConfig(config: JsonObject, gatewayConfig: GatewayConfig | null): JsonObject {
    if (gatewayConfig === null) {
        return config;
    }
    const newConfig = {...config};
    if (!newConfig["model_providers"] || typeof newConfig["model_providers"] !== 'object') {
        newConfig["model_providers"] = {};
    } else {
        newConfig["model_providers"] = {...newConfig["model_providers"] as JsonObject};
    }
    const providers = newConfig["model_providers"] as JsonObject;
    const existing = providers[gatewayConfig.modelProvider];
    const merged: JsonObject = {...gatewayConfig.config};
    if (isJsonObject(existing)) {
        const isSameDeployment = sameDeployment(existing, gatewayConfig.config);
        if (isSameDeployment) {
            for (const field of THINKING_PROVIDER_FIELDS) {
                if (merged[field] === undefined && existing[field] !== undefined) {
                    merged[field] = existing[field];
                }
            }
        }
    }
    providers[gatewayConfig.modelProvider] = merged;
    return newConfig;
}

async function* noItems<T>(): AsyncGenerator<T[]> {}

async function* oneItemPage<T>(items: T[]): AsyncGenerator<T[]> {
    if (items.length > 0) yield items;
}

async function* legacySubagentItems(client: CodexAppServerClient, threadId: string): AsyncGenerator<RecordedSubagentEntry[]> {
    const {thread} = await client.threadRead({threadId, includeTurns: true});
    if (thread.id !== threadId) throw new Error("Subagent history names a different thread");
    yield thread.turns.flatMap(turn => turn.items.map(item => ({
        item, turnId: turn.id, completed: recordedItemCompleted(item, turn.status !== "inProgress"),
    })));
    const turn = thread.turns.at(-1);
    if (turn) yield [{turn}];
}

async function* paginatedSubagentItems(client: CodexAppServerClient, threadId: string): AsyncGenerator<RecordedSubagentEntry[]> {
    for await (const page of client.threadItemEntryPages(threadId)) {
        yield page.map(({item, turnId, completedAtMs}) => ({
            item, turnId, completed: recordedItemCompleted(item, completedAtMs !== null),
        }));
    }
    try {
        const {data} = await client.threadTurnsList({threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded"});
        if (data[0]) yield [{turn: data[0]}];
    } catch (error) {
        logger.error(`Failed to read recorded outcome for subagent ${threadId}`, error);
        yield [{turn: null}];
    }
}

function recordedItemCompleted(item: ThreadItem, completed: boolean): boolean {
    switch (item.type) {
        case "commandExecution":
        case "fileChange":
        case "mcpToolCall":
        case "dynamicToolCall":
        case "collabAgentToolCall":
            return item.status !== "inProgress";
        default:
            // Open-ended provider strings (for example image generation status) are not completion flags.
            return completed;
    }
}
