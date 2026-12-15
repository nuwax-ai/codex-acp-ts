import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createCodexMockTestFixture, stubGatewayModelListing} from "../acp-test-utils";

stubGatewayModelListing(["model-id"]);

// Every variable the thinking intent is derived from, plus the gateway ones: a
// developer's own environment must not pick the deployment for the test.
const ENV_VARS = [
    "NUWAX_DISABLE_THINKING", "CODEX_DISABLE_THINKING",
    "NUWAX_THINKING_CONFIG",
    "NUWAX_MODEL_REASONING_EFFORT", "CODEX_MODEL_REASONING_EFFORT",
    "NUWAX_REASONING_EFFORT_LEVELS",
    "NUWAX_THINKING_OFF", "NUWAX_THINKING_OFF_STYLE",
    "NUWAX_BASE_URL", "CODEX_BASE_URL",
    "NUWAX_API_PROTOCOL", "CODEX_API_PROTOCOL",
    "NUWAX_WIRE_API", "CODEX_WIRE_API",
    "NUWAX_BRIDGE", "CODEX_BRIDGE",
    "NUWAX_API_KEY", "CODEX_API_KEY", "OPENAI_API_KEY",
    "NUWAX_PROVIDER_ID", "CODEX_PROVIDER_ID",
    "NUWAX_PROVIDER_NAME", "CODEX_PROVIDER_NAME",
    "NUWAX_MODEL", "CODEX_MODEL",
];

const ENTRIES = ["newSession", "resumeSession", "loadSession"] as const;
type Entry = typeof ENTRIES[number];

/**
 * Runs an entry that opens a main thread and resolves with the session config
 * it handed the engine, or rejects with the error that stopped it first.
 */
function openMainThread(entry: Entry): Promise<Record<string, unknown>> {
    const fixture = createCodexMockTestFixture();
    const client = fixture.getCodexAcpClient();
    const appServer = fixture.getCodexAppServerClient();
    vi.spyOn(client, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(client, "refreshSkills").mockResolvedValue(undefined);
    let captured: Record<string, unknown> | undefined;
    // `config` is typed as a JSON map or `null` on both thread/start and thread/resume.
    const capture = (params: unknown) => {
        const {config} = params as {config?: {[key: string]: unknown} | null};
        captured = (config ?? undefined) as Record<string, unknown> | undefined;
        return Promise.reject(new Error(`captured ${entry}`));
    };
    vi.spyOn(appServer, "threadStart").mockImplementation(capture);
    vi.spyOn(appServer, "threadResume").mockImplementation(capture);
    const request = {cwd: "/workspace", mcpServers: []};
    const run = {
        newSession: () => client.newSession(request),
        resumeSession: () => client.resumeSession({...request, sessionId: "thread-1"}),
        loadSession: () => client.loadSession({...request, sessionId: "thread-1"}),
    };
    return run[entry]().then(
        () => { throw new Error(`${entry} did not reach thread/start or thread/resume`); },
        (error: unknown) => {
            if (error instanceof Error && error.message === `captured ${entry}`) return captured ?? {};
            throw error;
        },
    );
}

// A deployment that pins reasoning off pins the main thread in the engine too
// (`model_reasoning_force_off`, 2026-12-14): an in-turn settings update, a
// role override or a sub-agent would otherwise be free to turn thinking back
// on. Only the auxiliary threads (title, prompt suggestions) carried it before.
describe("main thread thinking lock (model_reasoning_force_off)", () => {
    beforeEach(() => {
        for (const name of ENV_VARS) vi.stubEnv(name, undefined);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it.each(ENTRIES)("locks the main thread of %s when the switch pins thinking off", async (entry) => {
        vi.stubEnv("NUWAX_DISABLE_THINKING", "1");
        const config = await openMainThread(entry);
        expect(config["model_reasoning_force_off"]).toBe(true);
    });

    it.each(ENTRIES)("starts %s without the lock when nothing pins thinking", async (entry) => {
        const config = await openMainThread(entry);
        expect(config).not.toHaveProperty("model_reasoning_force_off");
    });

    it("takes the pin from either spelling or from the JSON object", async () => {
        vi.stubEnv("CODEX_DISABLE_THINKING", "true");
        expect((await openMainThread("newSession"))["model_reasoning_force_off"]).toBe(true);
        vi.stubEnv("CODEX_DISABLE_THINKING", undefined);
        vi.stubEnv("NUWAX_THINKING_CONFIG", '{"force_off":true}');
        expect((await openMainThread("newSession"))["model_reasoning_force_off"]).toBe(true);
    });

    it("does not lock on an off switch: it makes no statement", async () => {
        vi.stubEnv("NUWAX_DISABLE_THINKING", "false");
        const config = await openMainThread("newSession");
        expect(config).not.toHaveProperty("model_reasoning_force_off");
    });

    it("carries the lock with an environment gateway too", async () => {
        vi.stubEnv("NUWAX_BASE_URL", "https://gateway.example/v1");
        vi.stubEnv("NUWAX_API_KEY", "secret-test-token");
        vi.stubEnv("NUWAX_DISABLE_THINKING", "on");
        const config = await openMainThread("newSession");
        expect(config["model_reasoning_force_off"]).toBe(true);
    });

    it("refuses a misspelled switch before any thread is opened", async () => {
        vi.stubEnv("NUWAX_DISABLE_THINKING", "treu");
        await expect(openMainThread("newSession")).rejects.toThrow(
            'Invalid NUWAX_DISABLE_THINKING value "treu"; expected true/1/yes/on or false/0/no/off',
        );
    });
});
