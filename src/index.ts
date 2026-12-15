#!/usr/bin/env node

import {startCodexConnection} from "./CodexJsonRpcConnection";
import {resolveCodexBinaryPath} from "./resolveCodexBinary";
import {childProcessEnv, isThinkingDisabled, NUWAX_MAX_OUTPUT_TOKENS_ENV_VAR, readGatewayConfigFromEnv, resolveEnvAlias} from "./CodexEnvConfig";
import {CodexAcpServer, type CodexProcessState} from "./CodexAcpServer";
import {createJsonStream} from "./StdUtils";
import {isCodexAuthRequest} from "./CodexAuthMethod";
import {CodexAcpClient} from "./CodexAcpClient";
import {CodexAppServerClient} from "./CodexAppServerClient";
import packageJson from "../package.json";
import {logger} from "./Logger";
import {CodexAppServerSupervisor} from "./app-server-recovery/CodexAppServerSupervisor";
import {runLoginCommand} from "./login";
import {runCodexCli} from "./CodexCli";
import {prepareCodexHookConfig} from "./CodexHookConfig";
import {harnessLogDirArgs} from "./HarnessLogDir";
import {createAcpAgentRouter} from "./AcpAgentRouter";
import type {AcpClientConnection, AcpV2Connection} from "./ACPSessionConnection";

if (process.argv.includes("--version") || process.argv.includes("-v") || process.argv.includes("-V")) {
    console.log(packageJson.version);
    process.exit(0);
}

if (process.argv[2] === "login") {
    const args = process.argv.slice(3);
    runLoginCommand(args)
        .then((success) => process.exit(success ? 0 : 1))
        .catch((error) => {
            console.error("Login error:", error.message);
            process.exit(1);
        });
} else if (process.argv[2] === "cli") {
    const args = process.argv.slice(3);
    runCodexCli(resolveEnvAlias("NUWAX_PATH", "CODEX_PATH").value, args)
        .then((exitCode) => process.exit(exitCode))
        .catch((error) => {
            console.error("nuwax-harness CLI error:", error.message);
            process.exit(1);
        });
} else {
    startAcpServer()
        .catch((error) => {
            console.error("Startup error:", error instanceof Error ? error.message : error);
            process.exit(1);
        });
}

async function startAcpServer(): Promise<void> {
    // NUWAX_PATH/CODEX_PATH wins; otherwise the nuwax-harness package supplies
    // its own binary, downloading it on demand.
    const codexPath = resolveEnvAlias("NUWAX_PATH", "CODEX_PATH").value ?? resolveCodexBinaryPath();
    // Fail fast on a malformed gateway configuration here, at boot, instead of leaving the
    // error to the first client connect (the gateway is also seeded per client in CodexAcpClient).
    readGatewayConfigFromEnv();
    // ...and on a misspelled thinking switch (2026-12-14). Without a gateway
    // the switch is read lazily per session, so this is the only place that
    // fails at boot for every deployment shape.
    isThinkingDisabled();
    const configString = resolveEnvAlias("NUWAX_CONFIG", "CODEX_CONFIG").value;
    const authRequestString = process.env["DEFAULT_AUTH_REQUEST"];
    const modelProvider = process.env["MODEL_PROVIDER"];
    const config = configString ? JSON.parse(configString) : undefined;
    const hookConfig = prepareCodexHookConfig(config);
    // Engine logs follow the host's log directory when it names one (see HarnessLogDir).
    hookConfig.appServerStartupArgs.push(...harnessLogDirArgs());
    const parsedAuthRequest = authRequestString ? JSON.parse(authRequestString) : undefined;
    const defaultAuthRequest = parsedAuthRequest && isCodexAuthRequest(parsedAuthRequest) ? parsedAuthRequest : undefined;

    logger.log("Startup", {
        name: packageJson.name,
        version: packageJson.version,
        codexPath: codexPath,
        modelProvider: modelProvider ?? null,
        configKeys: Object.keys(config ?? {}),
        defaultAuthConfigured: defaultAuthRequest !== undefined,
        defaultAuthMethod: defaultAuthRequest?.methodId ?? null,
    });

    const codexChildEnv = childProcessEnv();
    const codexProcessState: CodexProcessState = {
        // The supervisor disposes the connection itself, after the last output of the process was read.
        connection: startCodexConnection(codexPath, codexChildEnv, hookConfig.appServerStartupArgs, {disposeOnExit: false}),
        codexPath,
        env: codexChildEnv,
        config: hookConfig.sessionConfig,
        appServerStartupArgs: hookConfig.appServerStartupArgs,
        modelProvider,
        stderr: "",
    };
    const supervisor = new CodexAppServerSupervisor(codexProcessState);
    codexProcessState.supervisor = supervisor;

    process.stdin.on("close", () => {
        // Ends the stdin of the app-server, sends SIGTERM if it is still running 2 s later, and never restarts it.
        supervisor.shutdown();
    });

    const acpJsonStream = createJsonStream(process.stdin, process.stdout);

    function createAgent(connection: AcpClientConnection | AcpV2Connection): CodexAcpServer {
        const appServerClient = new CodexAppServerClient(codexProcessState.connection.connection);
        const codexClient = new CodexAcpClient(appServerClient, hookConfig.sessionConfig, modelProvider);
        return new CodexAcpServer(
            connection,
            codexClient,
            defaultAuthRequest,
            undefined,
            undefined,
            codexProcessState,
        );
    }

    createAcpAgentRouter(createAgent).connect(acpJsonStream);
}
