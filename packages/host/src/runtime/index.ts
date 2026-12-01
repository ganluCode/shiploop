export { CODEX_CURRENT_CLI_VERSION, CODEX_SUPPORTED_CLI_VERSIONS, isSupportedCodexCliVersion, createCodexPreflight, CODEX_UNVERIFIED_CAPABILITIES, CODEX_PROTOCOL_CAPABILITIES, CODEX_RECOVERY_CAPABILITIES } from './codex-capabilities.js';
export type { CodexProbe, CodexCliVersion } from './codex-capabilities.js';

export { createNativeSecurityProjection } from './native-security.js';
export type { NativeSecurityCapabilities, NativeCommandRestriction, NativeSecurityOptions, NativeSecurityConfiguration } from './native-security.js';
export { createClaudePreToolUse } from './claude-pretooluse.js';
export type { ClaudeHookAssembly } from './claude-pretooluse.js';

/**
 * F-006 runtime 面公共出口（纯 re-export；import 无副作用）。
 */
export { BIND_OVERRIDE_ENV_KEYS, startHost } from './host-startup.js';
export type { HostStartOptions, RunningHost } from './host-startup.js';
export {
  SERVER_HEADERS_TIMEOUT_MS,
  SERVER_REQUEST_TIMEOUT_MS,
  createHostLifecycleServer,
} from './http-transport.js';
export type { HostActivityCounts, HostLifecycleContext } from './http-transport.js';
export { handleApplicationRequest, resolveAppRoute } from './app-transport.js';
export type {
  ApplicationOperation,
  ApplicationRequestInput,
  HostApplicationContext,
  ResolvedAppRoute,
} from './app-transport.js';
export {
  SSE_BATCH_LIMIT,
  SSE_DRAIN_WAIT_MS,
  SSE_HEARTBEAT_INTERVAL_MS,
  SSE_MAX_BATCH_BYTES,
  SSE_MAX_PENDING_BYTES,
  SSE_POLL_INTERVAL_MS,
  createEventStreamHub,
} from './sse-transport.js';
export type {
  EventStreamHub,
  EventStreamHubOptions,
  EventStreamRequestInput,
  ReplayLowerBoundReader,
} from './sse-transport.js';
export { createOfflineRestoreService, createOfflineBackupVerificationService } from './offline-restore.js';
export { createMaintenanceController } from './maintenance.js';
export type { MaintenanceController, MaintenanceControllerOptions } from './maintenance.js';
export {
  createHostStopController,
  createIdleActivityGate,
  wireHostSignalShutdown,
} from './host-stop.js';
export type {
  HostActivityCountsView,
  HostActivityGate,
  HostStopController,
  HostStopControllerDeps,
  QuiesceAwaitResult,
  QuiesceEntryResult,
  SignalShutdownCapable,
  SignalShutdownOutcome,
  StopRespond,
} from './host-stop.js';
export {
  HOST_START_ENTRY_USAGE,
  parseHostStartArgv,
  runHostStartEntry,
} from './start-entry.js';
export type {
  HostStartEntryIo,
  HostStartEntryOutcome,
  HostStartEntryOverrides,
  HostStartEntrySuccessResult,
  ParsedHostStartArgv,
} from './start-entry.js';
export { createMcpRuntimeAudit, McpAuditError, MCP_AUDIT_BODY_BYTES } from './mcp-runtime-audit.js';
export type { McpRuntimeAudit, McpStderrAudit } from './mcp-runtime-audit.js';
export { createMcpStdioConnection, createMcpStdioConnectionManager, startMcpStdioConnections, McpStdioError } from './mcp-stdio.js';
export type {
  McpStdioCloseResult, McpStdioConnection, McpStdioConnectionManager, McpStdioConnectionOptions,
  McpStdioConnectionState, McpStdioErrorCode, McpStdioManagerStartOptions, McpStdioProcessRegistration,
  McpStdioProcessRegistrar, McpStdioProcessInspector, McpStdioReady, McpStdioStopStatus,
} from './mcp-stdio.js';

export { createMcpStartupPlanParser, buildMcpStartupPlan, prepareMcpStartupPlan, parseMcpStartupPlan, resolveMcpStartupPlan,
  MCP_PI_TOOL_NAME_MAX_LENGTH, MCP_STARTUP_MAX_ARGV, MCP_STARTUP_MAX_ENVIRONMENT, MCP_STARTUP_MAX_SERVERS,
  MCP_STARTUP_MAX_TOOLS_PER_SERVER, MCP_STARTUP_PLAN_REASONS, MCP_STARTUP_PLAN_SCHEMA_VERSION, McpStartupPlanError,
} from './mcp-startup-plan.js';
export type {
  McpApprovedServerDefinition, McpResourceResolutionInput, McpStartupPlan, McpStartupPlanGap,
  McpStartupPlanInput, McpStartupPlanParserOptions, McpStartupPlanReason, McpStartupServerPlan,
  McpStartupToolMapping, McpTrustedResourceResolver,
} from './mcp-startup-plan.js';

export {
  createMcpToolCatalog,
  discoverMcpTools,
  validateMcpDiscoveredTools,
  MCP_CALL_LIMITS,
  MCP_DISCOVERY_LIMITS,
  McpToolCatalogError,
} from './mcp-tool-catalog.js';
export type {
  McpCallLimits,
  McpToolBinding,
  McpToolCallContext,
  McpToolCatalog,
  McpToolEndpoint,
  McpToolFailureReason,
} from './mcp-tool-catalog.js';

export type { PiInferenceSource } from './pi-inference-preflight.js';


export { createPiGitAgentRuntimeAdapter } from './pi-git-agent-adapter.js';
export { productionPiGitAgentRuntime, createProductionPiGitAgentDriver } from './production-pi-git-agent.js';
export type { ProductionGitAgentAuthority, ProductionGitAgentBinding, ProductionGitAgentRecord } from './production-pi-git-agent.js';
export type { PiGitAgentRuntimeDriver, PiGitAgentRuntimeOptions } from './pi-git-agent-adapter.js';
export { createPiWorkRuntimeFactory, createPiHarnessBridge } from './pi-work-runtime.js';
export type { PiWorkRuntimeOptions, PiHarnessBridgeOptions } from './pi-work-runtime.js';
export {
  createPiAuthenticationCatalog,
  createPiEnvironmentAuthenticationSource,
  createPiLocalLoginAuthenticationSource,
  PI_AUTHENTICATION_MAX_FILE_BYTES,
  PI_AUTHENTICATION_MAX_KEY_BYTES,
} from './pi-authentication.js';
export {
  PI_NATIVE_SESSION_FORMAT,
  PI_NATIVE_SESSION_FORMAT_VERSION,
  PI_RECOVERY_EVIDENCE_REF,
  PI_RUNTIME_RECOVERY_CAPABILITIES,
  PI_RUNTIME_RECOVERY_DESCRIPTOR,
  PI_ADAPTER_VERSION,
  PI_RUNTIME_CAPABILITIES,
  PI_RUNTIME_ID,
  PI_SDK_LICENSE,
  PI_SDK_VERSION,
  assertPiStartupCompatible,
  createPiRuntimeAdapter,
  createPiRuntimeDescriptor,
  createPiSdkSessionFactory,
} from './pi-adapter.js';
export type {
  PiCapabilityStatus,
  PiManagedRecoverySource,
  PiRecoverySourceManager,
  PiRecoveryWriterLease,
  PiRuntimeAdapterOptions,
  PiRuntimeCapabilities,
  PiRuntimeDescriptor,
  PiRuntimeRegistration,
  PiSession,
  PiSessionFactory,
  PiSessionFactoryOptions,
  PiStartupCancellableAdapter,
  PiSubmissionToolDefinition,
  PiTrustedAssembly,
  PiTrustedInputReader,
} from './pi-adapter.js';
export type { PiMcpAssembly } from './pi-mcp-session.js';
export { validatePiSubmissionTools } from './pi-adapter.js';

export type { PiPreparedRecovery } from './pi-native-session.js';

export { createHostWorkToolAccess } from './work-tool-access.js';
export type { HostWorkToolAccess, HostWorkToolAuthentication } from './work-tool-access.js';
// P05-1 / F-006：规划候选受限提交的 Pi 自定义工具桥（可信装配注入）。
export { createPlanningCandidateSubmitTool, PLANNING_SUBMIT_TOOL_NAME } from './work-submission-tools.js';
export type { PlanningCandidateSubmitToolOptions } from './work-submission-tools.js';

export { createSecureHarnessWorkRuntimeFactory } from './secure-harness.js';
export type { SecureHarnessFactoryOptions, SecureHarnessRegistration, SecureHarnessTools } from './secure-harness.js';

export { CLAUDE_CURRENT_CLI_VERSION, CLAUDE_SUPPORTED_CLI_VERSIONS, CLAUDE_CLI_PROFILE, negotiateClaudeCli, mapClaudeCliFailure, createClaudeHarnessWorkRuntimeFactory } from './claude-cli-contract.js';
export type { ClaudeCliProbe, ClaudeCliProbeInput } from './claude-cli-contract.js';
export {
  ClaudeStreamDecoder, ClaudeStreamMapper, mapClaudeStderr,
  CLAUDE_STREAM_MAX_EVENTS, CLAUDE_STREAM_MAX_OUTPUT_BYTES, CLAUDE_STREAM_MAX_RECORD_BYTES,
} from './claude-stream-protocol.js';
export type {
  ClaudeMappedRecord, ClaudeStreamDecoderOptions, ClaudeStreamMapperOptions, ClaudeStreamRequestIdentity,
} from './claude-stream-protocol.js';
export { createClaudeHarnessConnection } from './claude-harness-adapter.js';
export type { ClaudeHarnessConnectionOptions } from './claude-harness-adapter.js';
export {
  normalizeClaudeResult, normalizeClaudeUsage,
} from './claude-result-normalization.js';
export type {
  ClaudeNativeTerminal, ClaudeProcessFacts, ClaudeUsageObservation, ClaudeFinalUsage,
  ClaudeUsageNormalizationInput, ClaudeUsageNormalization, ClaudeResultPublisher,
  ClaudePublishedResultReference, ClaudeResultNormalizationInput, ClaudeResultError,
  ClaudeNormalizedResult,
} from './claude-result-normalization.js';

export { createCodexAdapter } from './codex-adapter.js';
export type { CodexAdapterOptions } from './codex-adapter.js';
export { createCodexWorkRuntimeFactory } from './codex-work-runtime.js';
export type { CodexTrustedRegistration, CodexWorkRuntimeFactoryOptions } from './codex-work-runtime.js';

export { createCodexPreparation } from './codex-preparation.js';
export type { CodexPreparationOptions, CodexNativeBinding } from './codex-preparation.js';
export type { CodexRecoveryOptions, CodexRecoveryLease } from './codex-recovery.js';

export { createHarnessCredentialDiagnostics, withHarnessCredentialGate } from './harness-credentials.js';
export type { HarnessCredentialSelection, HarnessCredentialSource, HarnessCredentialState,
  HarnessCredentialDiagnosis, HarnessCredentialDiagnostics } from './harness-credentials.js';

export { createProductionHarnessFactory, productionHarnessLaunchSettings } from './production-harness.js';
export type { ProductionHarnessRoute, ProductionHarnessLaunchSettings } from './production-harness.js';
export { productionHarnessOptions } from './production-harness-options.js';
export type { ProductionHarnessInstallation } from './production-harness-options.js';
export { createRunTraceSink } from './run-trace-sink.js';
export { createHostTelemetry } from './host-telemetry.js';
export type { HostTelemetry, HostTelemetryConfiguration, HostTelemetryDependencies } from './host-telemetry.js';
