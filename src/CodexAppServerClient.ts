import {
    CancellationTokenSource,
    type CancellationToken,
    type MessageConnection,
    RequestType,
} from "vscode-jsonrpc/node";
import {AppServerConnectionLostError, ConnectionLoss} from "./app-server-recovery/ConnectionLoss";
import {explainCodexError} from "./CodexErrorExplanations";
import {McpOauthCompletions} from "./mcp/McpOauthCompletions";
import {McpStartupTracker} from "./mcp/McpStartupTracker";
import {RestoredTokenUsageTracker} from "./RestoredTokenUsageTracker";
import type {
    ClientRequest,
    InitializeParams,
    InitializeResponse,
    ServerNotification
} from "./app-server";
import type {
    CancelLoginAccountParams,
    CancelLoginAccountResponse,
    ConfigReadParams,
    ConfigReadResponse,
    ConfigBatchWriteParams,
    ConfigWriteResponse,
    GetAccountParams,
    GetAccountRateLimitsResponse,
    GetAccountResponse,
    HooksListParams,
    HooksListResponse,
    ListMcpServerStatusParams,
    ListMcpServerStatusResponse,
    LoginAccountParams,
    LoginAccountResponse,
    LogoutAccountResponse,
    McpServerElicitationRequestParams,
    McpServerElicitationRequestResponse,
    McpServerOauthLoginParams,
    McpServerOauthLoginResponse,
    McpServerRefreshResponse,
    McpServerStatusUpdatedNotification,
    ModelListParams,
    ModelListResponse,
    ModelProviderModelsContextResponse,
    ModelProviderModelsListParams,
    ModelProviderModelsListResponse,
    ReviewStartParams,
    ReviewStartResponse,
    SkillsExtraRootsSetParams,
    SkillsListParams,
    SkillsListResponse,
    ThreadGoal,
    ThreadGoalUpdatedNotification,
    ThreadStatus,
    ThreadStatusChangedNotification,
    ThreadArchiveParams,
    ThreadArchiveResponse,
    ThreadDeleteParams,
    ThreadDeleteResponse,
    ThreadUnarchiveParams,
    ThreadUnarchiveResponse,
    ThreadCompactStartParams,
    ThreadCompactStartResponse,
    ThreadGoalClearedNotification,
    ThreadGoalClearParams,
    ThreadGoalClearResponse,
    ThreadGoalGetParams,
    ThreadGoalGetResponse,
    ThreadGoalSetParams,
    ThreadGoalSetResponse,
    ThreadForkParams,
    ThreadForkResponse,
    ThreadLoadedListParams,
    ThreadLoadedListResponse,
    ThreadListParams,
    ThreadListResponse,
    ThreadReadParams,
    ThreadReadResponse,
    ThreadTurnsListParams,
    ThreadTurnsListResponse,
    ThreadItem,
    ThreadItemEntry,
    ThreadItemsListParams,
    ThreadItemsListResponse,
    Turn,
    ThreadResumeParams,
    ThreadResumeResponse,
    ThreadSettings,
    ThreadStartParams,
    ThreadStartResponse,
    ThreadSetNameParams,
    ThreadSetNameResponse,
    ThreadTokenUsageUpdatedNotification,
    ThreadUnsubscribeParams,
    ThreadUnsubscribeResponse,
    ToolRequestUserInputParams,
    ToolRequestUserInputResponse,
    TurnCompletedNotification,
    TurnInterruptParams,
    TurnInterruptResponse,
    TurnStartParams,
    TurnStartResponse,
    TurnSteerParams,
    TurnSteerResponse,
    CommandExecutionRequestApprovalParams,
    CommandExecutionRequestApprovalResponse,
    FileChangeRequestApprovalParams,
    FileChangeRequestApprovalResponse,
    PermissionsRequestApprovalParams,
    PermissionsRequestApprovalResponse,
    ItemCompletedNotification,
    ErrorNotification,
    TurnError,
} from "./app-server/v2";
import type {
    ThreadBackgroundTerminal,
    ThreadBackgroundTerminalsRequest,
    ThreadBackgroundTerminalsTerminateParams,
    ThreadBackgroundTerminalsTerminateResponse,
    ThreadBackgroundTerminalsListParams,
    ThreadBackgroundTerminalsListResponse,
} from "./async-tasks/BackgroundTerminalApi";

/** Bound unresolved background-terminal list RPCs per client and per thread. */
const MAX_PENDING_BACKGROUND_TERMINAL_LIST_REQUESTS = 4;
const pendingBackgroundTerminalLists = new WeakMap<object, Map<string, number>>();
const activeBackgroundTerminalListQueries = new WeakMap<object, Set<string>>();

/** A lookup was not started or could not continue because earlier RPCs are still unanswered. */
export class BackgroundTerminalListDeferredError extends Error {
    constructor(readonly threadId: string, message: string) {
        super(message);
        this.name = "BackgroundTerminalListDeferredError";
    }
}

function pendingBackgroundTerminalListCounts(client: object): Map<string, number> {
    let pending = pendingBackgroundTerminalLists.get(client);
    if (!pending) {
        pending = new Map();
        pendingBackgroundTerminalLists.set(client, pending);
    }
    return pending;
}

/** Whether another page RPC may start without accumulating unanswered requests. */
function canReserveBackgroundTerminalListPage(client: object, threadId: string): boolean {
    const pending = pendingBackgroundTerminalLists.get(client);
    if (!pending) return true;
    if ((pending.get(threadId) ?? 0) > 0) return false;
    let total = 0;
    for (const count of pending.values()) total += count;
    return total < MAX_PENDING_BACKGROUND_TERMINAL_LIST_REQUESTS;
}

/** Whether a new paginated lookup may start for this thread. */
export function canStartBackgroundTerminalList(client: object, threadId: string): boolean {
    if (activeBackgroundTerminalListQueries.get(client)?.has(threadId)) return false;
    return canReserveBackgroundTerminalListPage(client, threadId);
}

function beginBackgroundTerminalListQuery(client: object, threadId: string): () => void {
    let active = activeBackgroundTerminalListQueries.get(client);
    if (!active) {
        active = new Set();
        activeBackgroundTerminalListQueries.set(client, active);
    }
    active.add(threadId);
    return () => active.delete(threadId);
}

function beginBackgroundTerminalList(client: object, threadId: string): () => void {
    const pending = pendingBackgroundTerminalListCounts(client);
    pending.set(threadId, (pending.get(threadId) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const remaining = (pending.get(threadId) ?? 1) - 1;
        if (remaining > 0) pending.set(threadId, remaining);
        else pending.delete(threadId);
    };
}

export interface ApprovalHandler {
    handleCommandExecution(params: CommandExecutionRequestApprovalParams): Promise<CommandExecutionRequestApprovalResponse>;
    handleFileChange(params: FileChangeRequestApprovalParams): Promise<FileChangeRequestApprovalResponse>;
    handlePermissionsRequest(params: PermissionsRequestApprovalParams): Promise<PermissionsRequestApprovalResponse>;
}

export interface ElicitationHandler {
    handleElicitation(
        params: McpServerElicitationRequestParams,
        options?: {suppressSessionUpdates?: boolean},
    ): Promise<McpServerElicitationRequestResponse>;
    handleUserInput(params: ToolRequestUserInputParams): Promise<ToolRequestUserInputResponse>;
}

export const CommandExecutionApprovalRequest = new RequestType<
    CommandExecutionRequestApprovalParams,
    CommandExecutionRequestApprovalResponse,
    void
>('item/commandExecution/requestApproval');

export const FileChangeApprovalRequest = new RequestType<
    FileChangeRequestApprovalParams,
    FileChangeRequestApprovalResponse,
    void
>('item/fileChange/requestApproval');

export const PermissionsApprovalRequest = new RequestType<
    PermissionsRequestApprovalParams,
    PermissionsRequestApprovalResponse,
    void
>('item/permissions/requestApproval');

const McpServerElicitationRequest = new RequestType<
    McpServerElicitationRequestParams,
    McpServerElicitationRequestResponse,
    void
>('mcpServer/elicitation/request');

const ToolRequestUserInputRequest = new RequestType<
    ToolRequestUserInputParams,
    ToolRequestUserInputResponse,
    void
>('item/tool/requestUserInput');

const GOAL_RUNTIME_EFFECTS_GRACE_MS = 1_000;
const THREAD_SERVICE_TIER_TIMEOUT_MS = 10_000;

/** The number of turns in one page of a full history read. */
const HISTORY_PAGE_TURNS = 5;

/** The number of items in one page of a history replay. */
const HISTORY_PAGE_ITEMS = 100;

/**
 * The longest wait for one page of history. A page takes milliseconds, so a page that takes this long is lost:
 * the load fails and the session closes instead of waiting forever.
 */
const HISTORY_PAGE_TIMEOUT_MS = 60_000;

/**
 * A type-safe client over the Codex App Server's JSON-RPC API.
 * Maps each request to its expected response and exposes clear, typed methods for supported JSON-RPC operations.
 */
export class CodexAppServerClient {
    readonly connection: MessageConnection;
    private approvalHandlers = new Map<string, ApprovalHandler>();
    private elicitationHandlers = new Map<string, ElicitationHandler>();
    readonly mcpStartup = new McpStartupTracker();
    readonly mcpOauthCompletions = new McpOauthCompletions();
    private readonly pendingTurnCompletionResolvers = new Map<string, Map<string, (event: TurnCompletedNotification) => void>>();
    private readonly pendingCompactionCompletionResolvers = new Map<string, Set<(event: CompactionCompletedNotification) => void>>();
    private readonly turnCompletionCaptures = new Map<string, Set<(event: TurnCompletedNotification) => void>>();
    private readonly turnRoutingCaptures = new Map<string, Set<(turnId: string, notification: ServerNotification) => void>>();
    private readonly threadStatusCaptures = new Map<string, Set<(status: ThreadStatus) => void>>();
    private readonly threadGoalUpdateCaptures = new Map<string, Set<(event: ThreadGoalUpdatedNotification) => void>>();
    private readonly threadGoalClearedCaptures = new Map<string, Set<() => void>>();
    private readonly threadSettings = new Map<string, ThreadSettings>();
    private readonly staleTurnIds = new Map<string, Set<string>>();
    private readonly runningTurnIds = new Map<string, string>();
    private readonly leakedReviewErrors = new Map<string, {error: TurnError, failedTurnIds: Set<string>}>();
    /** Ends the notification waits below when the connection is gone, see {@link waitWhileConnected}. */
    readonly connectionLoss: ConnectionLoss;
    /** The `$CODEX_HOME` of the app-server, for the error explanations. */
    private codexHome: string | null = null;

    constructor(connection: MessageConnection) {
        this.connection = connection;
        this.connectionLoss = new ConnectionLoss(connection);
        // The process exit disposes the connection and does not close it, so both events end the MCP waits.
        this.connection.onClose?.(() => this.disposeMcpWaits());
        this.connection.onDispose?.(() => this.disposeMcpWaits());
        this.connection.onUnhandledNotification((data) => {
            const serverNotification = this.dropLeakedReviewError(data as ServerNotification);
            if (isMcpServerStatusUpdatedNotification(serverNotification)) {
                this.mcpStartup.record(serverNotification.params);
            }
            if (serverNotification.method === "mcpServer/oauthLogin/completed") {
                this.mcpOauthCompletions.complete(serverNotification.params);
            }
            if (isTurnCompletedNotification(serverNotification)) {
                if (serverNotification.params.turn.status !== "inProgress"
                    && this.runningTurnIds.get(serverNotification.params.threadId) === serverNotification.params.turn.id) {
                    this.runningTurnIds.delete(serverNotification.params.threadId);
                }
                this.recordTurnCompleted(serverNotification.params);
            }
            if (serverNotification.method === "turn/started") {
                this.runningTurnIds.set(serverNotification.params.threadId, serverNotification.params.turn.id);
            }
            if (isCompactionCompletedNotification(serverNotification)) {
                this.recordCompactionCompleted(serverNotification);
            }
            if (isThreadStatusChangedNotification(serverNotification)) {
                this.recordThreadStatusChanged(serverNotification.params);
            }
            if (isThreadGoalUpdatedNotification(serverNotification)) {
                this.recordThreadGoalUpdated(serverNotification.params);
            }
            if (isThreadGoalClearedNotification(serverNotification)) {
                this.recordThreadGoalCleared(serverNotification.params);
            }
            if (serverNotification.method === "thread/settings/updated") {
                this.threadSettings.set(serverNotification.params.threadId, serverNotification.params.threadSettings);
            }
            const routing = extractTurnRouting(serverNotification);
            if (this.handleStaleTurnNotification(serverNotification, routing)) {
                return;
            }
            this.recordTurnRouting(routing, serverNotification);
            if (this.handleStaleTurnNotification(serverNotification, routing)) {
                return;
            }
            this.notify(serverNotification);
            for (const callback of this.codexEventHandlers) {
                callback({ eventType: "notification", ...serverNotification });
            }
        });

        this.connection.onRequest(CommandExecutionApprovalRequest, async (params) => {
            if (this.isStaleTurn(params.threadId, params.turnId)) {
                return { decision: "cancel" };
            }
            const handler = this.approvalHandlers.get(params.threadId);
            if (!handler) {
                return { decision: "cancel" };
            }
            return await handler.handleCommandExecution(params);
        });

        this.connection.onRequest(FileChangeApprovalRequest, async (params) => {
            if (this.isStaleTurn(params.threadId, params.turnId)) {
                return { decision: "cancel" };
            }
            const handler = this.approvalHandlers.get(params.threadId);
            if (!handler) {
                return { decision: "cancel" };
            }
            return await handler.handleFileChange(params);
        });

        this.connection.onRequest(PermissionsApprovalRequest, async (params) => {
            if (this.isStaleTurn(params.threadId, params.turnId)) {
                return { permissions: {}, scope: "turn", strictAutoReview: false };
            }
            const handler = this.approvalHandlers.get(params.threadId);
            if (!handler) {
                return { permissions: {}, scope: "turn", strictAutoReview: false };
            }
            return await handler.handlePermissionsRequest(params);
        });

        this.connection.onRequest(McpServerElicitationRequest, async (params) => {
            if (this.isStaleTurn(params.threadId, params.turnId)) {
                return { action: "cancel", content: null, _meta: null };
            }
            const handler = this.elicitationHandlers.get(params.threadId);
            if (!handler) {
                return { action: "cancel", content: null, _meta: null };
            }
            return await handler.handleElicitation(params);
        });

        this.connection.onRequest(ToolRequestUserInputRequest, async (params) => {
            if (this.isStaleTurn(params.threadId, params.turnId)) {
                return { answers: {} };
            }
            const handler = this.elicitationHandlers.get(params.threadId);
            if (!handler) {
                return { answers: {} };
            }
            return await handler.handleUserInput(params);
        });
    }

    onApprovalRequest(threadId: string, handler: ApprovalHandler): void {
        this.approvalHandlers.set(threadId, handler);
    }

    onElicitationRequest(threadId: string, handler: ElicitationHandler): void {
        this.elicitationHandlers.set(threadId, handler);
    }

    clearThreadHandlers(threadId: string): void {
        this.notificationHandlers.delete(threadId);
        this.approvalHandlers.delete(threadId);
        this.elicitationHandlers.delete(threadId);
        this.threadSettings.delete(threadId);
        this.restoredTokenUsage.forget(threadId);
    }

    async initialize(params: InitializeParams): Promise<InitializeResponse> {
        const response: InitializeResponse = await this.sendRequest({ method: "initialize", params: params });
        this.codexHome = response?.codexHome ?? null;
        return response;
    }

    async turnStart(params: ExperimentalTurnStartParams): Promise<TurnStartResponse> {
        return await this.sendRequest({ method: "turn/start", params: params });
    }

    async runTurn(params: ExperimentalTurnStartParams, onTurnStarted?: (turnId: string) => void): Promise<TurnCompletedNotification> {
        const capturedCompletions: Array<TurnCompletedNotification> = [];
        const releaseCapture = this.captureTurnCompletions(params.threadId, (event) => {
            capturedCompletions.push(event);
        });

        try {
            const turnStarted = await this.turnStart(params);
            onTurnStarted?.(turnStarted.turn.id);
            const earlyCompletion = capturedCompletions.find(event => event.turn.id === turnStarted.turn.id);
            releaseCapture();
            if (earlyCompletion) {
                return earlyCompletion;
            }
            // Wait for turn completion
            // If turnInterrupt() was called, Codex will send turn/completed event with status "interrupted"
            return await this.awaitTurnCompleted(params.threadId, turnStarted.turn.id);
        } finally {
            releaseCapture();
        }
    }

    async runReview(
        params: ReviewStartParams,
        onTurnStarted?: (turnId: string, threadId: string) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification> {
        const capturedCompletions: Array<TurnCompletedNotification> = [];
        const releaseCapture = this.captureTurnCompletions(params.threadId, (event) => {
            capturedCompletions.push(event);
        });
        // If Codex cannot resolve the review request (e.g. a base branch in a non-git cwd), it reports
        // one fatal error under the review turn id and never starts or completes that turn. A spawned
        // review always reports `enteredReviewMode` first, so a fatal error before it ends the review.
        let reviewTurnId: string | null = null;
        const enteredReviewTurnIds = new Set<string>();
        const unspawnedReviewErrors = new Map<string, ErrorNotification>();
        const finishUnspawnedReview = (error: ErrorNotification) => {
            this.leakedReviewErrors.set(error.threadId, {error: error.error, failedTurnIds: new Set()});
            this.recordTurnCompleted({
                threadId: error.threadId,
                turn: {
                    id: error.turnId,
                    rootTurnId: null,
                    items: [],
                    itemsView: "notLoaded",
                    status: "failed",
                    error: error.error,
                    startedAt: null,
                    completedAt: null,
                    durationMs: null,
                },
            });
        };
        const releaseRoutingCapture = this.captureTurnRoutings(params.threadId, (turnId, notification) => {
            if ((notification.method === "item/started" || notification.method === "item/completed")
                && notification.params.item.type === "enteredReviewMode") {
                enteredReviewTurnIds.add(turnId);
                return;
            }
            if (notification.method !== "error"
                || notification.params.willRetry
                || enteredReviewTurnIds.has(turnId)
                || unspawnedReviewErrors.has(turnId)) {
                return;
            }
            unspawnedReviewErrors.set(turnId, notification.params);
            if (turnId === reviewTurnId) {
                finishUnspawnedReview(notification.params);
            }
        });

        try {
            const reviewStarted = await this.reviewStart(params);
            // The reviewer's own user message carries `clientId: null`, never the caller's, so
            // this response is the earliest signal that Codex accepted the command.
            onAccepted?.();
            onTurnStarted?.(reviewStarted.turn.id, reviewStarted.reviewThreadId);
            const earlyCompletion = capturedCompletions.find(event => event.turn.id === reviewStarted.turn.id);
            releaseCapture();
            if (earlyCompletion) {
                return earlyCompletion;
            }
            const completion = this.awaitTurnCompleted(reviewStarted.reviewThreadId, reviewStarted.turn.id);
            reviewTurnId = reviewStarted.turn.id;
            const earlyError = unspawnedReviewErrors.get(reviewTurnId);
            if (earlyError) {
                finishUnspawnedReview(earlyError);
            }
            return await completion;
        } finally {
            releaseCapture();
            releaseRoutingCapture();
        }
    }

    async runGoalSet(
        params: ThreadGoalSetParams,
        onTurnStarted?: (turnId: string) => void,
        runtimeEffectsGraceMs = GOAL_RUNTIME_EFFECTS_GRACE_MS,
        onGoalSet?: (goal: ThreadGoal) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification | null> {
        let goalTurnId: string | null = null;
        const capturedCompletions: Array<TurnCompletedNotification> = [];
        let resolveGoalTurnCompleted: (event: TurnCompletedNotification) => void = () => {};
        const goalTurnCompleted = new Promise<TurnCompletedNotification>((resolve) => {
            resolveGoalTurnCompleted = resolve;
        });
        const releaseCompletionCapture = this.captureTurnCompletions(params.threadId, (event) => {
            capturedCompletions.push(event);
            if (goalTurnId === event.turn.id) {
                resolveGoalTurnCompleted(event);
            }
        });
        let resolveGoalTurnStarted: (turnId: string) => void = () => {};
        const goalTurnStarted = new Promise<string>((resolve) => {
            resolveGoalTurnStarted = resolve;
        });
        let resolveGoalUpdateHandled: () => void = () => {};
        const matchingGoalUpdateHandled = new Promise<null>((resolve) => {
            resolveGoalUpdateHandled = () => resolve(null);
        });
        let goalUpdateHandled = false;
        let expectedGoal: ThreadGoal | null = null;
        const noGoalTurnStarted = this.createNoGoalTurnStartedPromise(runtimeEffectsGraceMs);
        const capturedGoalUpdates: Array<ThreadGoalUpdatedNotification> = [];
        const releaseRoutingCapture = this.captureTurnRoutings(params.threadId, (turnId) => {
            if (!goalUpdateHandled || goalTurnId !== null) {
                return;
            }
            goalTurnId = turnId;
            onTurnStarted?.(turnId);
            resolveGoalTurnStarted(turnId);
        });
        const releaseGoalUpdateCapture = this.captureThreadGoalUpdates(params.threadId, (event) => {
            capturedGoalUpdates.push(event);
            if (expectedGoal !== null && goalsMatch(event.goal, expectedGoal)) {
                goalUpdateHandled = true;
                resolveGoalUpdateHandled();
                noGoalTurnStarted.goalUpdated();
            }
        });
        const releaseStatusCapture = this.captureThreadStatuses(params.threadId, (status) => {
            if (!goalUpdateHandled || goalTurnId !== null) {
                return;
            }
            noGoalTurnStarted.threadStatusChanged(status);
        });

        const whileConnected = <T>(wait: Promise<T>) => this.waitWhileConnected("the goal update", wait);
        try {
            const goalSetResponse = await this.threadGoalSet(params);
            // `/goal` records no user message, live or in history, so this response is the
            // earliest signal that Codex accepted the command, whether or not a runtime turn
            // ends up running.
            onAccepted?.();
            expectedGoal = goalSetResponse.goal;
            onGoalSet?.(expectedGoal);
            if (capturedGoalUpdates.some(event => goalsMatch(event.goal, expectedGoal!))) {
                goalUpdateHandled = true;
                resolveGoalUpdateHandled();
                noGoalTurnStarted.goalUpdated();
            }
            if (expectedGoal.status !== "active") {
                await whileConnected(matchingGoalUpdateHandled);
                return null;
            }
            const turnId = goalTurnId ?? await whileConnected(Promise.race([goalTurnStarted, noGoalTurnStarted.promise]));
            noGoalTurnStarted.release();
            releaseRoutingCapture();
            releaseStatusCapture();
            releaseGoalUpdateCapture();
            if (turnId === null) {
                return null;
            }
            const earlyCompletion = capturedCompletions.find(event => event.turn.id === turnId);
            if (earlyCompletion) {
                return earlyCompletion;
            }
            return await whileConnected(goalTurnCompleted);
        } finally {
            noGoalTurnStarted.release();
            releaseCompletionCapture();
            releaseRoutingCapture();
            releaseStatusCapture();
            releaseGoalUpdateCapture();
        }
    }

    async runGoalClear(params: ThreadGoalClearParams): Promise<void> {
        let goalClearedHandled = false;
        let resolveGoalClearedHandled: () => void = () => {};
        const matchingGoalClearedHandled = new Promise<void>((resolve) => {
            resolveGoalClearedHandled = () => resolve();
        });
        const releaseGoalClearedCapture = this.captureThreadGoalClears(params.threadId, () => {
            goalClearedHandled = true;
            resolveGoalClearedHandled();
        });

        try {
            const response = await this.threadGoalClear(params);
            if (!response.cleared || goalClearedHandled) {
                return;
            }
            await this.waitWhileConnected("the goal clear", matchingGoalClearedHandled);
        } finally {
            releaseGoalClearedCapture();
        }
    }

    private createNoGoalTurnStartedPromise(
        runtimeEffectsGraceMs: number,
    ): {
        promise: Promise<null>,
        release: () => void,
        goalUpdated: () => void,
        threadStatusChanged: (status: ThreadStatus) => void,
    } {
        let released = false;
        let resolved = false;
        let goalUpdated = false;
        let activeAfterGoalUpdate = false;
        let timeout: ReturnType<typeof setTimeout> | null = null;
        let resolveNoGoalTurnStarted: () => void = () => {};
        const clearTimer = () => {
            if (timeout !== null) {
                clearTimeout(timeout);
                timeout = null;
            }
        };
        const resolveNoTurn = () => {
            if (released || resolved) {
                return;
            }
            resolved = true;
            clearTimer();
            resolveNoGoalTurnStarted();
        };
        const scheduleNoTurnTimer = () => {
            if (released || resolved || !goalUpdated || activeAfterGoalUpdate || timeout !== null) {
                return;
            }
            timeout = setTimeout(resolveNoTurn, runtimeEffectsGraceMs);
        };
        const release = () => {
            if (released) {
                return;
            }
            released = true;
            clearTimer();
        };
        const promise = new Promise<null>((resolve) => {
            resolveNoGoalTurnStarted = () => {
                resolve(null);
            };
        });
        const handleGoalUpdated = () => {
            goalUpdated = true;
            scheduleNoTurnTimer();
        };
        const handleThreadStatusChanged = (status: ThreadStatus) => {
            if (!goalUpdated || released || resolved) {
                return;
            }
            if (status.type === "active") {
                activeAfterGoalUpdate = true;
                clearTimer();
                return;
            }
            if (activeAfterGoalUpdate) {
                resolveNoTurn();
            }
        };
        return {
            promise,
            release,
            goalUpdated: handleGoalUpdated,
            threadStatusChanged: handleThreadStatusChanged,
        };
    }

    async runCompact(
        params: ThreadCompactStartParams,
        onTurnStarted?: (turnId: string) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification> {
        let compactTurnId: string | null = null;
        let resolveCompleted: (event: TurnCompletedNotification) => void = () => {};
        let rejectCompleted: (error: Error) => void = () => {};
        const completed = new Promise<TurnCompletedNotification>((resolve, reject) => {
            resolveCompleted = resolve;
            rejectCompleted = reject;
        });
        // The request acknowledgement can still be pending when the connection closes.
        void completed.catch(() => {});
        // The process exit disposes the connection and does not close it, so both events end the wait.
        const rejectClosed = () => rejectCompleted(new Error("nuwax-harness connection closed during compaction."));
        const closed = this.connection.onClose?.(rejectClosed);
        const disposed = this.connection.onDispose?.(rejectClosed);
        // Item completion reports progress, but Codex still owns the turn until turn/completed.
        const releaseTurnCapture = this.captureTurnCompletions(params.threadId, (event) => {
            if (compactTurnId === null || event.turn.id !== compactTurnId) return;
            if (event.turn.status !== "inProgress") {
                resolveCompleted(event);
            }
        });
        const releaseRoutingCapture = this.captureTurnRoutings(params.threadId, (turnId, notification) => {
            if (compactTurnId !== null) return;
            if (notification.method !== "turn/started"
                && !(notification.method === "item/started" && notification.params.item.type === "contextCompaction")) return;
            compactTurnId = turnId;
            onTurnStarted?.(turnId);
        });
        try {
            await this.threadCompactStart(params);
            // Compaction records no user message, so this is the earliest signal that Codex
            // accepted the command.
            onAccepted?.();
            return await completed;
        } finally {
            releaseTurnCapture();
            releaseRoutingCapture();
            closed?.dispose();
            disposed?.dispose();
        }
    }

    async turnInterrupt(params: TurnInterruptParams): Promise<TurnInterruptResponse> {
        return await this.sendRequest({ method: "turn/interrupt", params: params });
    }

    async turnSteer(params: TurnSteerParams): Promise<TurnSteerResponse> {
        return await this.sendRequest({ method: "turn/steer", params: params });
    }

    async reviewStart(params: ReviewStartParams): Promise<ReviewStartResponse> {
        return await this.sendRequest({ method: "review/start", params: params });
    }

    markTurnStale(threadId: string, turnId: string): void {
        const threadStaleTurns = this.staleTurnIds.get(threadId) ?? new Set<string>();
        threadStaleTurns.add(turnId);
        this.staleTurnIds.set(threadId, threadStaleTurns);
    }

    async threadStart(params: ThreadStartParams): Promise<ThreadStartResponse> {
        return await this.sendRequest({ method: "thread/start", params: params });
    }

    async threadSetName(params: ThreadSetNameParams): Promise<ThreadSetNameResponse> {
        return await this.sendRequest({ method: "thread/name/set", params });
    }

    async threadResume(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
        return await this.sendRequest({ method: "thread/resume", params: params });
    }

    async threadFork(params: ThreadForkParams): Promise<ThreadForkResponse> {
        return await this.sendRequest({ method: "thread/fork", params: params });
    }

    getThreadSettings(threadId: string): ThreadSettings | undefined {
        return this.threadSettings.get(threadId);
    }

    async threadSettingsUpdate(params: ExperimentalThreadSettingsUpdateParams): Promise<void> {
        await this.connection.sendRequest("thread/settings/update", params);
    }

    /** The RPC acknowledges queueing. The settings notification confirms the effective tier. */
    async setThreadServiceTier(threadId: string, serviceTier: "fast" | null): Promise<void> {
        const matches = (tier: string | null | undefined) => serviceTier === "fast"
            ? tier === "priority" || tier === "fast"
            : tier === "default";
        let finish: (error?: Error) => void = () => {};
        const applied = new Promise<Error | undefined>(resolve => {finish = resolve;});
        const unsubscribe = this.onClientTransportEvent(event => {
            if (event.eventType !== "notification") return;
            if (event.method === "thread/settings/updated" && event.params.threadId === threadId
                && matches(event.params.threadSettings.serviceTier)) {
                finish();
            } else if (event.method === "error" && event.params.threadId === threadId
                && event.params.error.message.startsWith("invalid thread settings override:")) {
                finish(new Error(event.params.error.message));
            }
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(
                `nuwax-harness did not confirm the service tier for thread ${threadId}`,
            )), THREAD_SERVICE_TIER_TIMEOUT_MS);
        });
        try {
            const queued = this.threadSettingsUpdate({threadId, serviceTier}).then(() => {
                // Codex suppresses notifications when the effective settings did not change.
                if (matches(this.getThreadSettings(threadId)?.serviceTier)) finish();
            });
            const [, failure] = await this.waitWhileConnected("the thread service tier update", Promise.race([
                Promise.all([queued, applied]),
                deadline,
            ]));
            if (failure) throw failure;
        } finally {
            clearTimeout(timer);
            unsubscribe();
        }
    }

    async threadList(params: ThreadListParams): Promise<ThreadListResponse> {
        return await this.sendRequest({ method: "thread/list", params: params });
    }

    async threadLoadedList(params: ThreadLoadedListParams): Promise<ThreadLoadedListResponse> {
        return await this.sendRequest({ method: "thread/loaded/list", params: params });
    }

    async threadRead(params: ThreadReadParams): Promise<ThreadReadResponse> {
        return await this.sendRequest({ method: "thread/read", params: params });
    }

    async threadTurnsList(params: ThreadTurnsListParams): Promise<ThreadTurnsListResponse> {
        return await this.sendRequest({method: "thread/turns/list", params});
    }

    async threadItemsList(params: ThreadItemsListParams): Promise<ThreadItemsListResponse> {
        return await this.sendRequest({method: "thread/items/list", params});
    }

    /** The turns of a thread in pages, from the first page. See {@link historyPages}. */
    threadTurnPages({threadId, ...params}: Omit<ThreadTurnsListParams, "cursor">): AsyncGenerator<Turn[]> {
        return historyPages(threadId, "thread/turns/list", cursor => this.threadTurnsList({threadId, cursor, ...params}));
    }

    /**
     * The items of a thread, or of one turn, oldest first, in pages.
     *
     * A caller can send each page and drop it, so the history is never in
     * memory at once, even for a turn with thousands of items. The pages end
     * at the item of `lastItemCursor`, an `itemsBackwardsCursor` of
     * thread/resume. Without it, they end at the newest item when the read
     * starts, so an item that arrives during the read is not in the pages.
     */
    async *threadItemPages(
        threadId: string,
        options: {lastItemCursor?: string | null; turnId?: string} = {},
    ): AsyncGenerator<ThreadItem[]> {
        for await (const page of this.threadItemEntryPages(threadId, options)) {
            yield page.map(entry => entry.item);
        }
    }

    /** The pages of {@link threadItemPages}, with the turn of each item. */
    async *threadItemEntryPages(
        threadId: string,
        options: {lastItemCursor?: string | null; turnId?: string} = {},
    ): AsyncGenerator<ThreadItemEntry[]> {
        const turnId = options.turnId ?? null;
        const last = await withHistoryTimeout(this.threadItemsList({
            threadId,
            turnId,
            cursor: options.lastItemCursor ?? null,
            limit: 1,
            sortDirection: "desc",
        }), "thread/items/list", threadId);
        const lastItemId = last.data[0]?.item.id;
        if (lastItemId === undefined) return;
        const pages = historyPages(threadId, "thread/items/list", cursor => this.threadItemsList({
            threadId,
            turnId,
            cursor,
            limit: HISTORY_PAGE_ITEMS,
            sortDirection: "asc",
        }), page => page.some(entry => entry.item.id === lastItemId));
        for await (const page of pages) {
            const lastIndex = page.findIndex(entry => entry.item.id === lastItemId);
            if (lastIndex >= 0) {
                yield page.slice(0, lastIndex + 1);
                return;
            }
            yield page;
        }
    }

    async threadReadWithHistory(threadId: string): Promise<ThreadReadResponse> {
        const response = await this.threadRead({threadId});
        // Legacy stores reconstruct the rollout on each read; paging would repeat
        // that work. Full-history reads are only deprecated for paginated threads.
        if (response.thread.historyMode === "legacy") {
            return await this.threadRead({threadId, includeTurns: true});
        }
        const turns: Turn[] = [];
        for await (const page of this.threadHistoryPages(threadId)) {
            turns.push(...page);
        }
        return {...response, thread: {...response.thread, turns}};
    }

    /**
     * The turns of a thread, oldest first, in pages of full turns. The pages
     * end at the newest turn when the read starts, so a turn that arrives
     * during the read is not in the pages.
     */
    private async *threadHistoryPages(threadId: string): AsyncGenerator<Turn[]> {
        const last = await withHistoryTimeout(this.threadTurnsList({
            threadId,
            cursor: null,
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
        }), "thread/turns/list", threadId);
        const lastTurnId = last.data[0]?.id;
        if (lastTurnId === undefined) return;
        const pages = this.threadTurnPages({threadId, limit: HISTORY_PAGE_TURNS, sortDirection: "asc", itemsView: "full"});
        for await (const page of pages) {
            const lastIndex = page.findIndex(turn => turn.id === lastTurnId);
            if (lastIndex >= 0) {
                yield page.slice(0, lastIndex + 1);
                return;
            }
            yield page;
        }
    }

    async threadArchive(params: ThreadArchiveParams): Promise<ThreadArchiveResponse> {
        return await this.sendRequest({ method: "thread/archive", params: params });
    }

    async threadUnarchive(params: ThreadUnarchiveParams): Promise<ThreadUnarchiveResponse> {
        return await this.sendRequest({ method: "thread/unarchive", params: params });
    }

    async threadDelete(params: ThreadDeleteParams): Promise<ThreadDeleteResponse> {
        return await this.sendRequest({ method: "thread/delete", params: params });
    }

    async threadUnsubscribe(params: ThreadUnsubscribeParams): Promise<ThreadUnsubscribeResponse> {
        return await this.sendRequest({ method: "thread/unsubscribe", params: params });
    }

    async threadCompactStart(params: ThreadCompactStartParams): Promise<ThreadCompactStartResponse> {
        return await this.sendRequest({ method: "thread/compact/start", params: params });
    }

    async threadBackgroundTerminalsList(
        params: ThreadBackgroundTerminalsListParams,
        cancellationToken?: CancellationToken,
    ): Promise<ThreadBackgroundTerminalsListResponse> {
        return await this.sendRequest({method: "thread/backgroundTerminals/list", params}, cancellationToken);
    }

    /** Unanswered background-terminal list RPCs, for one thread or the whole connection. */
    backgroundTerminalListRequestsInFlight(threadId?: string): number {
        const pending = pendingBackgroundTerminalLists.get(this);
        if (!pending) return 0;
        if (threadId !== undefined) return pending.get(threadId) ?? 0;
        let total = 0;
        for (const count of pending.values()) total += count;
        return total;
    }

    async threadBackgroundTerminalsTerminate(params: ThreadBackgroundTerminalsTerminateParams): Promise<ThreadBackgroundTerminalsTerminateResponse> {
        return await this.sendRequest({method: "thread/backgroundTerminals/terminate", params});
    }

    async *backgroundTerminalPages(
        threadId: string,
        options: {signal?: AbortSignal} = {},
    ): AsyncGenerator<ThreadBackgroundTerminal[]> {
        const {signal} = options;
        if (!canStartBackgroundTerminalList(this, threadId)) {
            throw new BackgroundTerminalListDeferredError(
                threadId,
                `Background terminal list for thread ${threadId} is deferred while earlier list requests are awaiting responses`,
            );
        }
        const endQuery = beginBackgroundTerminalListQuery(this, threadId);
        try {
            const seen = new Set<string>();
            let cursor: string | null = null;
            do {
                if (signal?.aborted) throw backgroundTerminalsAbortError(signal);
                if (!canReserveBackgroundTerminalListPage(this, threadId)) {
                    throw new BackgroundTerminalListDeferredError(
                        threadId,
                        `Background terminal list for thread ${threadId} cannot continue while the connection's unanswered list-request limit is reached`,
                    );
                }
                let cancellation: CancellationTokenSource | undefined;
                let onAbort: (() => void) | undefined;
                if (signal) {
                    cancellation = new CancellationTokenSource();
                    onAbort = () => cancellation?.cancel();
                    signal.addEventListener("abort", onAbort, {once: true});
                    if (signal.aborted) cancellation.cancel();
                }
                let request: Promise<ThreadBackgroundTerminalsListResponse>;
                try {
                    request = cancellation
                        ? this.threadBackgroundTerminalsList({threadId, cursor}, cancellation.token)
                        : this.threadBackgroundTerminalsList({threadId, cursor});
                } catch (error) {
                    if (onAbort) signal?.removeEventListener("abort", onAbort);
                    cancellation?.dispose();
                    throw error;
                }
                let response: ThreadBackgroundTerminalsListResponse;
                try {
                    response = await awaitWithAbort(request, signal);
                } catch (error) {
                    if (signal?.aborted) throw backgroundTerminalsAbortError(signal);
                    throw error;
                } finally {
                    if (onAbort) signal?.removeEventListener("abort", onAbort);
                    cancellation?.dispose();
                }
                if (signal?.aborted) throw backgroundTerminalsAbortError(signal);
                yield response.data;
                if (signal?.aborted) throw backgroundTerminalsAbortError(signal);
                cursor = response.nextCursor;
                if (cursor !== null) {
                    if (seen.has(cursor)) throw new Error("nuwax-harness returned a repeated background terminal cursor");
                    seen.add(cursor);
                }
            } while (cursor !== null);
        } finally {
            endQuery();
        }
    }

    async threadGoalSet(params: ThreadGoalSetParams): Promise<ThreadGoalSetResponse> {
        return await this.sendRequest({ method: "thread/goal/set", params: params });
    }

    async threadGoalGet(params: ThreadGoalGetParams): Promise<ThreadGoalGetResponse> {
        return await this.sendRequest({ method: "thread/goal/get", params: params });
    }

    async threadGoalClear(params: ThreadGoalClearParams): Promise<ThreadGoalClearResponse> {
        return await this.sendRequest({ method: "thread/goal/clear", params: params });
    }

    async listMcpServerStatus(params: ListMcpServerStatusParams): Promise<ListMcpServerStatusResponse> {
        return await this.sendRequest({ method: "mcpServerStatus/list", params });
    }

    async mcpServerReload(): Promise<McpServerRefreshResponse> {
        return await this.sendRequest({ method: "config/mcpServer/reload", params: undefined });
    }

    async mcpServerOauthLogin(params: McpServerOauthLoginParams): Promise<McpServerOauthLoginResponse> {
        return await this.sendRequest({ method: "mcpServer/oauth/login", params });
    }

    async accountLogin(params: LoginAccountParams): Promise<LoginAccountResponse> {
        return await this.sendRequest({ method: "account/login/start", params: params });
    }

    async accountLoginCancel(params: CancelLoginAccountParams): Promise<CancelLoginAccountResponse> {
        return await this.sendRequest({ method: "account/login/cancel", params: params });
    }

    async accountLogout(): Promise<LogoutAccountResponse> {
        return await this.sendRequest({ method: "account/logout", params: undefined });
    }

    async configRead(params: ConfigReadParams): Promise<ConfigReadResponse> {
        return await this.sendRequest({ method: "config/read", params: params });
    }

    async hooksList(params: HooksListParams): Promise<HooksListResponse> {
        return await this.sendRequest({method: "hooks/list", params});
    }

    /** Invoked after a successful config write (fork 2026-12-06 review round
     * 4): anything cached from the engine's effective config — provider
     * definitions — is stale from here on. */
    onConfigReloaded?: () => void;

    async configBatchWrite(params: ConfigBatchWriteParams): Promise<ConfigWriteResponse> {
        const response: ConfigWriteResponse = await this.sendRequest({method: "config/batchWrite", params});
        // Any successful write can change a provider's definition on disk; a
        // cached definition is stale from here on whether or not the engine
        // reloaded its own config (a new session reads the disk config fresh).
        this.onConfigReloaded?.();
        return response;
    }
    async accountRead(params: GetAccountParams): Promise<GetAccountResponse> {
        return await this.sendRequest({ method: "account/read", params: params });
    }

    async accountRateLimitsRead(): Promise<GetAccountRateLimitsResponse> {
        return await this.sendRequest({ method: "account/rateLimits/read", params: undefined });
    }

    //TODO create type-safe helper
    async awaitTurnCompleted(threadId: string, turnId: string): Promise<TurnCompletedNotification> {
        let resolver: ((event: TurnCompletedNotification) => void) | undefined;
        const completed = new Promise<TurnCompletedNotification>((resolve) => {
            resolver = resolve;
            const threadResolvers = this.getOrCreatePendingTurnCompletionResolvers(threadId);
            threadResolvers.set(turnId, resolve);
        });
        return await this.waitWhileConnected("the end of the turn", completed, () => {
            const threadResolvers = this.pendingTurnCompletionResolvers.get(threadId);
            if (!threadResolvers || threadResolvers.get(turnId) !== resolver) return;
            threadResolvers.delete(turnId);
            if (threadResolvers.size === 0) {
                this.pendingTurnCompletionResolvers.delete(threadId);
            }
        });
    }

    async awaitCompactionCompleted(threadId: string): Promise<CompactionCompletedNotification> {
        let releaseCapture: () => void = () => {};
        const completed = new Promise<CompactionCompletedNotification>((resolve) => {
            releaseCapture = this.captureCompactionCompletions(threadId, (event) => {
                releaseCapture();
                resolve(event);
            });
        });
        return await this.waitWhileConnected("the end of the compaction", completed, () => releaseCapture());
    }

    /**
     * Waits for `wait`, or rejects with {@link AppServerConnectionLostError} when the connection is lost first.
     * A JSON-RPC response wait needs no such guard: vscode-jsonrpc rejects it on dispose. A notification wait does.
     * `release` removes the registration behind `wait`; it runs once the wait ends either way.
     */
    waitWhileConnected<T>(what: string, wait: Promise<T>, release: () => void = () => {}): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            let ended = false;
            const end = () => {
                if (ended) return false;
                ended = true;
                removeListener();
                release();
                return true;
            };
            let removeListener: () => void = () => {};
            removeListener = this.connectionLoss.onLost(() => {
                if (end()) reject(new AppServerConnectionLostError(what));
            });
            wait.then(
                value => { if (end()) resolve(value); },
                error => { if (end()) reject(error); },
            );
        });
    }

    resolveTurnInterrupted(threadId: string, turnId: string): void {
        this.recordTurnCompleted({
            threadId,
            turn: {
                id: turnId,
                rootTurnId: null,
                items: [],
                itemsView: "notLoaded",
                status: "interrupted",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            },
        });
    }

    async listModels(params: ModelListParams): Promise<ModelListResponse> {
        return await this.sendRequest({ method: "model/list", params });
    }

    async modelProviderModelsContext(): Promise<ModelProviderModelsContextResponse> {
        return await this.sendRequest({method: "modelProvider/models/context", params: undefined});
    }

    async modelProviderModelsList(params: ModelProviderModelsListParams): Promise<ModelProviderModelsListResponse> {
        return await this.sendRequest({method: "modelProvider/models/list", params});
    }

    async skillsExtraRootsSet(params: SkillsExtraRootsSetParams): Promise<void> {
        return await this.sendRequest({ method: "skills/extraRoots/set", params });
    }

    async listSkills(params: SkillsListParams): Promise<SkillsListResponse> {
        return await this.sendRequest({ method: "skills/list", params });
    }

    /**
     * Registers a notification handler for a specific session.
     * Replaces any existing handler for the same session, preventing handler accumulation.
     */
    onServerNotification(sessionId: string, callback: (event: ServerNotification) => void) {
        this.notificationHandlers.set(sessionId, callback);
    }

    /**
     * Arms a per-load capture of the restored `thread/tokenUsage/updated`
     * replay for a thread. The app-server sends the replay right after the
     * resume response — after any handler a previous prompt left registered —
     * so the load flow arms before sending the resume request and consumes the
     * captured snapshot once the fresh session state is installed. Entries are
     * created only by this explicit arming, never passively.
     */
    armRestoredTokenUsageCapture(threadId: string): symbol {
        return this.restoredTokenUsage.arm(threadId);
    }

    /**
     * Marks the resume request that armed this capture as settled. The entry
     * stays armed for the late replay window (until consumed, cleared, or the
     * thread unsubscribes) but becomes evictable under the global cap.
     */
    settleRestoredTokenUsageCapture(threadId: string, owner: symbol): void {
        this.restoredTokenUsage.settle(threadId, owner);
    }

    /** Drops an armed capture without consuming it — the arming load did not complete. */
    clearRestoredTokenUsageCapture(threadId: string, owner: symbol): void {
        this.restoredTokenUsage.clear(threadId, owner);
    }

    /** Releases every per-load capture; call when this client is discarded. */
    dispose(): void {
        this.restoredTokenUsage.dispose();
    }

    /**
     * Takes the restored token usage snapshot captured for a load of this
     * thread, so the session load can surface it. Consumes the capture whether
     * or not the replay arrived: past the load's install point the entry is no
     * longer needed — the app-server sends the replay before any response the
     * remaining load steps await.
     */
    /**
     * Ends the duplicate suppression of a restored-usage capture, because a live subscription now
     * owns the thread. A snapshot the load never consumed is handed to `handler`, so it is not lost.
     */
    releaseRestoredTokenUsageCapture(
        threadId: string,
        handler: (event: ServerNotification) => void | Promise<void>,
    ): void {
        this.restoredTokenUsage.release(threadId, handler);
    }

    takePendingRestoredTokenUsage(threadId: string): ThreadTokenUsageUpdatedNotification | null {
        return this.restoredTokenUsage.take(threadId);
    }

    private codexEventHandlers: Array<(event: CodexConnectionEvent) => void> = [];
    onClientTransportEvent(callback: (event: CodexConnectionEvent) => void){
        this.codexEventHandlers.push(callback);
        return () => {
            const index = this.codexEventHandlers.indexOf(callback);
            if (index !== -1) this.codexEventHandlers.splice(index, 1);
        };
    }

    private notificationHandlers = new Map<string, (event: ServerNotification) => void>();
    private readonly restoredTokenUsage = new RestoredTokenUsageTracker();
    private notify(notification: ServerNotification) {
        const threadId = extractThreadId(notification);
        if (threadId !== null) {
            if (notification.method === "thread/tokenUsage/updated") {
                if (this.restoredTokenUsage.intercept(threadId, notification.params)) return;
            }
            const handler = this.notificationHandlers.get(threadId);
            if (handler) {
                handler(notification);
            }
            return;
        }
        for (const notificationHandler of this.notificationHandlers.values()) {
            notificationHandler(notification);
        }
    }

    /**
     * Codex never ends a review turn whose request failed to resolve, and then reports that turn's
     * error again as the failure of the next turn on the thread, which did not fail. Report that
     * next turn as completed unless it raised a fatal error of its own.
     */
    private dropLeakedReviewError(notification: ServerNotification): ServerNotification {
        if (notification.method === "error") {
            if (!notification.params.willRetry) {
                this.leakedReviewErrors.get(notification.params.threadId)?.failedTurnIds.add(notification.params.turnId);
            }
            return notification;
        }
        if (!isTurnCompletedNotification(notification)) {
            return notification;
        }
        const {threadId, turn} = notification.params;
        const leaked = this.leakedReviewErrors.get(threadId);
        if (!leaked) {
            return notification;
        }
        this.leakedReviewErrors.delete(threadId);
        if (turn.status !== "failed"
            || leaked.failedTurnIds.has(turn.id)
            || turn.error?.message !== leaked.error.message
            || JSON.stringify(turn.error.codexErrorInfo) !== JSON.stringify(leaked.error.codexErrorInfo)) {
            return notification;
        }
        return {...notification, params: {...notification.params, turn: {...turn, status: "completed", error: null}}};
    }

    runningTurnId(threadId: string): string | undefined { return this.runningTurnIds.get(threadId); }

    private recordTurnCompleted(event: TurnCompletedNotification): void {
        const threadResolvers = this.pendingTurnCompletionResolvers.get(event.threadId);
        const resolve = threadResolvers?.get(event.turn.id);
        if (resolve) {
            threadResolvers!.delete(event.turn.id);
            if (threadResolvers!.size === 0) {
                this.pendingTurnCompletionResolvers.delete(event.threadId);
            }
            resolve(event);
            return;
        }

        const captures = this.turnCompletionCaptures.get(event.threadId);
        if (!captures) {
            return;
        }
        for (const capture of captures) {
            capture(event);
        }
    }

    private recordCompactionCompleted(event: CompactionCompletedNotification): void {
        const threadId = extractThreadId(event);
        if (threadId === null) {
            return;
        }
        const resolvers = this.pendingCompactionCompletionResolvers.get(threadId);
        if (!resolvers) {
            return;
        }
        for (const resolve of resolvers) {
            resolve(event);
        }
    }

    private captureCompactionCompletions(
        threadId: string,
        capture: (event: CompactionCompletedNotification) => void,
    ): () => void {
        const captures = this.pendingCompactionCompletionResolvers.get(threadId) ?? new Set();
        captures.add(capture);
        this.pendingCompactionCompletionResolvers.set(threadId, captures);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            captures.delete(capture);
            if (captures.size === 0) {
                this.pendingCompactionCompletionResolvers.delete(threadId);
            }
        };
    }

    private recordThreadStatusChanged(event: ThreadStatusChangedNotification): void {
        const captures = this.threadStatusCaptures.get(event.threadId);
        if (!captures) {
            return;
        }
        for (const capture of captures) {
            capture(event.status);
        }
    }

    private recordThreadGoalUpdated(event: ThreadGoalUpdatedNotification): void {
        const captures = this.threadGoalUpdateCaptures.get(event.threadId);
        if (!captures) {
            return;
        }
        for (const capture of captures) {
            capture(event);
        }
    }

    private recordThreadGoalCleared(event: ThreadGoalClearedNotification): void {
        const captures = this.threadGoalClearedCaptures.get(event.threadId);
        if (!captures) {
            return;
        }
        for (const capture of captures) {
            capture();
        }
    }

    private recordTurnRouting(
        routing: { threadId: string | null, turnId: string | null },
        notification: ServerNotification,
    ): void {
        if (routing.threadId === null || routing.turnId === null) {
            return;
        }
        const captures = this.turnRoutingCaptures.get(routing.threadId);
        if (!captures) {
            return;
        }
        for (const capture of captures) {
            capture(routing.turnId, notification);
        }
    }

    private handleStaleTurnNotification(
        notification: ServerNotification,
        routing: { threadId: string | null, turnId: string | null },
    ): boolean {
        if (!this.isStaleTurn(routing.threadId, routing.turnId)) {
            return false;
        }
        if (isTurnCompletedNotification(notification) && routing.threadId !== null && routing.turnId !== null) {
            this.clearStaleTurn(routing.threadId, routing.turnId);
        }
        for (const callback of this.codexEventHandlers) {
            callback({ eventType: "notification", ...notification });
        }
        return true;
    }

    private isStaleTurn(threadId: string | null, turnId: string | null): boolean {
        if (threadId === null || turnId === null) {
            return false;
        }
        return this.staleTurnIds.get(threadId)?.has(turnId) ?? false;
    }

    private clearStaleTurn(threadId: string, turnId: string): void {
        const threadStaleTurns = this.staleTurnIds.get(threadId);
        if (!threadStaleTurns) {
            return;
        }
        threadStaleTurns.delete(turnId);
        if (threadStaleTurns.size === 0) {
            this.staleTurnIds.delete(threadId);
        }
    }

    private getOrCreatePendingTurnCompletionResolvers(threadId: string): Map<string, (event: TurnCompletedNotification) => void> {
        const existing = this.pendingTurnCompletionResolvers.get(threadId);
        if (existing) {
            return existing;
        }
        const created = new Map<string, (event: TurnCompletedNotification) => void>();
        this.pendingTurnCompletionResolvers.set(threadId, created);
        return created;
    }

    private captureTurnCompletions(threadId: string, capture: (event: TurnCompletedNotification) => void): () => void {
        const captures = this.turnCompletionCaptures.get(threadId) ?? new Set<(event: TurnCompletedNotification) => void>();
        captures.add(capture);
        this.turnCompletionCaptures.set(threadId, captures);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            captures.delete(capture);
            if (captures.size === 0) {
                this.turnCompletionCaptures.delete(threadId);
            }
        };
    }

    private captureTurnRoutings(threadId: string, capture: (turnId: string, notification: ServerNotification) => void): () => void {
        const captures = this.turnRoutingCaptures.get(threadId) ?? new Set<(turnId: string, notification: ServerNotification) => void>();
        captures.add(capture);
        this.turnRoutingCaptures.set(threadId, captures);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            captures.delete(capture);
            if (captures.size === 0) {
                this.turnRoutingCaptures.delete(threadId);
            }
        };
    }

    private captureThreadStatuses(threadId: string, capture: (status: ThreadStatus) => void): () => void {
        const captures = this.threadStatusCaptures.get(threadId) ?? new Set<(status: ThreadStatus) => void>();
        captures.add(capture);
        this.threadStatusCaptures.set(threadId, captures);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            captures.delete(capture);
            if (captures.size === 0) {
                this.threadStatusCaptures.delete(threadId);
            }
        };
    }

    private captureThreadGoalUpdates(threadId: string, capture: (event: ThreadGoalUpdatedNotification) => void): () => void {
        const captures = this.threadGoalUpdateCaptures.get(threadId) ?? new Set<(event: ThreadGoalUpdatedNotification) => void>();
        captures.add(capture);
        this.threadGoalUpdateCaptures.set(threadId, captures);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            captures.delete(capture);
            if (captures.size === 0) {
                this.threadGoalUpdateCaptures.delete(threadId);
            }
        };
    }

    private captureThreadGoalClears(threadId: string, capture: () => void): () => void {
        const captures = this.threadGoalClearedCaptures.get(threadId) ?? new Set<() => void>();
        captures.add(capture);
        this.threadGoalClearedCaptures.set(threadId, captures);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            captures.delete(capture);
            if (captures.size === 0) {
                this.threadGoalClearedCaptures.delete(threadId);
            }
        };
    }

    private disposeMcpWaits(): void {
        this.mcpStartup.dispose();
        this.mcpOauthCompletions.dispose();
    }

    /**
     * The thread ids of the requests in flight that read a whole rollout into the app-server, with their count.
     * When the app-server dies, these tell which thread it was opening, see `AppServerRecovery`.
     */
    private readonly threadLoads = new Map<string, number>();

    /**
     * Runs each request that reads a whole rollout, see `AppServerRecovery.loadThread`: it can refuse a thread that
     * crashed the app-server too often, or run such requests one at a time. By default it runs the request at once.
     */
    threadLoadGate: <T>(threadId: string, request: () => Promise<T>) => Promise<T> = (_threadId, request) => request();

    threadLoadsInFlight(): string[] {
        return [...this.threadLoads.keys()];
    }

    private async sendRequest<R>(request: CodexRequest, cancellationToken?: CancellationToken): Promise<R> {
        const backgroundTerminalThreadId = request.method === "thread/backgroundTerminals/list"
            ? (request.params as {threadId?: unknown} | undefined)?.threadId
            : undefined;
        if (typeof backgroundTerminalThreadId === "string") {
            if (!canReserveBackgroundTerminalListPage(this, backgroundTerminalThreadId)) {
                throw new BackgroundTerminalListDeferredError(
                    backgroundTerminalThreadId,
                    `Background terminal list for thread ${backgroundTerminalThreadId} is deferred while earlier list requests are awaiting responses`,
                );
            }
            const release = beginBackgroundTerminalList(this, backgroundTerminalThreadId);
            try {
                return await this.sendRequestCore<R>(request, cancellationToken);
            } finally {
                release();
            }
        }
        return await this.sendRequestCore<R>(request, cancellationToken);
    }

    private async sendRequestCore<R>(request: CodexRequest, cancellationToken?: CancellationToken): Promise<R> {
        for (const callback of this.codexEventHandlers) {
            callback({ eventType: "request", ...request});
        }
        const loadedThreadId = threadLoadOf(request);
        let result: any;
        try {
            if (loadedThreadId === null) {
                if (cancellationToken !== undefined) {
                    result = await this.connection.sendRequest<R>(request.method, request.params, cancellationToken);
                }
                else if (request.params) {
                    result = await this.connection.sendRequest<R>(request.method, request.params)
                }
                else {
                    result = await this.connection.sendRequest<R>(request.method);
                }
            } else {
                result = await this.threadLoadGate(loadedThreadId, () => this.sendThreadLoad<R>(loadedThreadId, request));
            }
        } catch (err) {
            throw err instanceof Error ? explainCodexError(err, {codexHome: this.codexHome}) : err;
        }
        for (const callback of this.codexEventHandlers) {
            callback({ eventType: "response", ...result});
        }
        return result;
    }

    private async sendThreadLoad<R>(threadId: string, request: CodexRequest): Promise<R> {
        this.threadLoads.set(threadId, (this.threadLoads.get(threadId) ?? 0) + 1);
        try {
            return await this.connection.sendRequest<R>(request.method, (request as {params?: unknown}).params);
        } finally {
            const count = (this.threadLoads.get(threadId) ?? 1) - 1;
            if (count > 0) this.threadLoads.set(threadId, count);
            else this.threadLoads.delete(threadId);
        }
    }
}

/** The thread whose rollout `request` reads: a resume, a fork (of the source thread) or a history read. */
function threadLoadOf(request: CodexRequest): string | null {
    const params = (request as {params?: unknown}).params as {threadId?: unknown, includeTurns?: unknown} | undefined;
    if (typeof params?.threadId !== "string") return null;
    switch (request.method) {
        case "thread/resume":
        case "thread/fork":
        case "thread/turns/list":
        case "thread/items/list":
            return params.threadId;
        case "thread/read":
            return params.includeTurns === true ? params.threadId : null;
        default:
            return null;
    }
}

export type CodexConnectionEvent =
    | ({ eventType: "request" } & CodexRequest)
    | ({ eventType: "response" } & unknown)
    | ({ eventType: "notification" } & ServerNotification);

export type CompactionCompletedNotification =
    | { method: "thread/compacted", params: Extract<ServerNotification, { method: "thread/compacted" }>["params"] }
    | { method: "item/completed", params: ItemCompletedNotification & { item: Extract<ItemCompletedNotification["item"], { type: "contextCompaction" }> } };

type CodexRequest = DistributiveOmit<ClientRequest, "id"> | ThreadBackgroundTerminalsRequest

type DistributiveOmit<T, K extends keyof any> = T extends any
    ? Omit<T, K>
    : never;

type ExperimentalTurnStartParams = TurnStartParams & Pick<ExperimentalThreadSettingsUpdateParams, "collaborationMode">;

export interface ExperimentalThreadSettingsUpdateParams {
    threadId: string;
    /** Omit every other field to leave that setting unchanged. */
    collaborationMode?: {
        mode: "default" | "plan";
        settings: {
            model: string;
            reasoning_effort: string | null;
            developer_instructions: string | null;
        };
    };
    /**
     * The engine reads this as a double option: `null` clears the thread's
     * service tier, an omitted field leaves it unchanged. It applies to
     * subsequent turns and is what `thread/resume` reports back.
     */
    serviceTier?: "fast" | null;
}

function isMcpServerStatusUpdatedNotification(notification: ServerNotification): notification is {
    method: "mcpServer/startupStatus/updated";
    params: McpServerStatusUpdatedNotification;
} {
    return notification.method === "mcpServer/startupStatus/updated";
}

function isTurnCompletedNotification(notification: ServerNotification): notification is {
    method: "turn/completed";
    params: TurnCompletedNotification;
} {
    return notification.method === "turn/completed";
}

function isThreadStatusChangedNotification(notification: ServerNotification): notification is {
    method: "thread/status/changed";
    params: ThreadStatusChangedNotification;
} {
    return notification.method === "thread/status/changed";
}

function isThreadGoalUpdatedNotification(notification: ServerNotification): notification is {
    method: "thread/goal/updated";
    params: ThreadGoalUpdatedNotification;
} {
    return notification.method === "thread/goal/updated";
}

function isThreadGoalClearedNotification(notification: ServerNotification): notification is {
    method: "thread/goal/cleared";
    params: ThreadGoalClearedNotification;
} {
    return notification.method === "thread/goal/cleared";
}

function isCompactionCompletedNotification(notification: ServerNotification): notification is CompactionCompletedNotification {
    if (notification.method === "thread/compacted") {
        return true;
    }
    return notification.method === "item/completed" && notification.params.item.type === "contextCompaction";
}

function goalsMatch(left: ThreadGoal, right: ThreadGoal): boolean {
    return left.threadId === right.threadId
        && left.objective === right.objective
        && left.status === right.status
        && left.tokenBudget === right.tokenBudget
        && left.updatedAt === right.updatedAt;
}

function extractThreadId(notification: ServerNotification): string | null {
    const params = notification.params as { threadId?: unknown } | undefined;
    if (params && typeof params.threadId === "string") {
        return params.threadId;
    }
    return null;
}

function backgroundTerminalsAbortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error
        ? signal.reason
        : new Error("Listing background terminals was aborted.");
}

async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return await promise;
    if (signal.aborted) throw backgroundTerminalsAbortError(signal);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(backgroundTerminalsAbortError(signal));
        signal.addEventListener("abort", onAbort, {once: true});
    });
    try {
        return await Promise.race([promise, aborted]);
    } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
    }
}

function extractTurnRouting(notification: ServerNotification): { threadId: string | null, turnId: string | null } {
    const params = notification.params as {
        threadId?: unknown,
        turnId?: unknown,
        turn?: { id?: unknown },
    } | undefined;
    const threadId = extractThreadId(notification);
    if (params && typeof params.turnId === "string") {
        return {threadId, turnId: params.turnId};
    }
    if (params && typeof params.turn?.id === "string") {
        return {threadId, turnId: params.turn.id};
    }
    return {threadId, turnId: null};
}

/**
 * The pages of a history list, from the first page. A page request fails when Codex does not answer
 * within {@link HISTORY_PAGE_TIMEOUT_MS}. The read fails when Codex returns a cursor a second time.
 *
 * With `endsHistory`, the next page is requested while the caller uses a page, so at most two pages are in memory.
 * No page is requested after the page that `endsHistory` accepts. Without it, a page is requested when the caller asks.
 */
async function* historyPages<T>(
    threadId: string,
    method: string,
    requestPage: (cursor: string | null) => Promise<{data: T[]; nextCursor: string | null}>,
    endsHistory?: (page: T[]) => boolean,
): AsyncGenerator<T[]> {
    type Page = {data: T[]; nextCursor: string | null};
    const request = (cursor: string | null): Promise<Page> => {
        const page = withHistoryTimeout(requestPage(cursor), method, threadId);
        // A caller that stops early never reads the next page. Its failure is not an unhandled rejection.
        page.catch(() => {});
        return page;
    };
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let next: Promise<Page> | null = null;
    do {
        const page: Page = await (next ?? request(cursor));
        next = null;
        cursor = page.nextCursor;
        const repeated = cursor !== null && seenCursors.has(cursor);
        if (cursor !== null && !repeated) {
            seenCursors.add(cursor);
            if (endsHistory && !endsHistory(page.data)) next = request(cursor);
        }
        yield page.data;
        if (repeated) {
            throw new Error("nuwax-harness returned a repeated thread history cursor");
        }
    } while (cursor !== null);
}

/** The page, or an error when Codex does not answer within {@link HISTORY_PAGE_TIMEOUT_MS}. */
async function withHistoryTimeout<T>(page: Promise<T>, method: string, threadId: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(
            `nuwax-harness did not answer ${method} for thread ${threadId} within ${HISTORY_PAGE_TIMEOUT_MS / 1000} s`,
        )), HISTORY_PAGE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([page, timeout]);
    } finally {
        clearTimeout(timer);
    }
}
