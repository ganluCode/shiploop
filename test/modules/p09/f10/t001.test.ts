import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { expect, it, vi } from 'vitest';
import { HARNESS_VERSION_MAPPING } from '../../../../packages/core/src/ports/harness-runtime.ts';
import { CLAUDE_CLI_PROFILE, negotiateClaudeCli, mapClaudeCliFailure, createClaudeHarnessWorkRuntimeFactory } from '../../../../packages/host/src/runtime/claude-cli-contract.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import type { HarnessAdapter } from '../../../../packages/core/src/ports/harness-runtime.ts';

const executable = '/trusted/claude';
function request() {
  const digest = 'a'.repeat(64), owner = { principalId: 'owner', hostInstanceId: 'host' };
  const strategy = { runtime: 'claude-cli', provider: 'local', model: 'model' };
  const permissions = { grants: [], isolation: 'trusted_project' };
  const ref = (purpose: string) => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose, version: 1,
    contentHash: digest, sizeBytes: 4, locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  return validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
    owner, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' }, invocationId: 'invocation', strategy,
    prompt: ref('prompt'), inputManifest: ref('manifest'), cwd: { root: 'managed-work', relativePath: '.' }, permissions,
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' },
    workAccess: { schemaVersion: 1, projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', invocationId: 'invocation',
      executionVersion: 1, owner, strategy, permissions, grantId: '11111111-1111-4111-8111-111111111111', policyDigest: digest,
      authentication: { status: 'ready', digest, sourceRef: '11111111-1111-4111-8111-111111111111', kind: 'local_login' }, resources: { digest, entries: [] } } });
}
function good() {
  return { evidenceKind: 'injected', executable, available: true, versionOutput: '2.1.119 (Claude Code)',
    flags: [...CLAUDE_CLI_PROFILE.requiredFlags], inputFormat: 'stream-json', outputFormat: 'stream-json', print: true,
    terminalResult: true, settingsIsolated: true, permissionMode: 'default', bare: false,
    preToolUse: { available: true, blocking: true, errorsFailClosed: true, configurationVerified: true } };
}
const check = (value: unknown, versions: unknown = HARNESS_VERSION_MAPPING) => negotiateClaudeCli(value, { executable, versions });
it('keeps the observed CLI pin, inherited Harness/data versions and unverified live capabilities distinct', () => {
  const ready = check(good());
  expect(ready.cliVersion).toBe('2.1.119');
  expect(ready.versions).toEqual(HARNESS_VERSION_MAPPING);
  expect(ready.capabilities).toEqual({ conversationResume: 'unverified', executionRecovery: 'unsupported', usage: 'unverified', toolInterception: 'supported' });
  expect(ready.nativeValidation).toBe('not_run');
  expect(CLAUDE_CLI_PROFILE.preToolUse.requestFields).toContain('tool_input');
  expect(CLAUDE_CLI_PROFILE.preToolUse.responseFields).toContain('permissionDecision');
  expect(Object.isFrozen(CLAUDE_CLI_PROFILE.requiredFlags)).toBe(true);
});
it.each(['2.1.118 (Claude Code)', '2.1.120 (Claude Code)', '2.1.334 (Claude Code)', '2.1.333-beta (Claude Code)', '3.0.0 (Claude Code)', '2.1.119-beta', 'private-error'])('refuses incompatible/unparsed native version %s', versionOutput => {
  expect(() => check({ ...good(), versionOutput })).toThrow('claude_cli_version_incompatible');
});
it('separately rejects adapter, event and result schema mismatch without using CLI semver for Core schemas', () => {
  for (const key of ['harnessContractVersion', 'eventSchemaVersion', 'resultSchemaVersion'] as const) {
    expect(() => check(good(), { ...HARNESS_VERSION_MAPPING, [key]: 999 })).toThrow('claude_contract_version_mismatch');
  }
});
it('refuses missing CLI, unresolved executable, noninteractive/format mismatch and unobserved flags', () => {
  expect(() => check({ available: false })).toThrow('claude_cli_missing');
  const mutations = [ { executable: '/other/claude' }, { print: false }, { inputFormat: 'text' }, { outputFormat: 'text' },
    { settingsIsolated: false }, { flags: [] }, { terminalResult: false }, { permissionMode: 'bypassPermissions' } ];
  for (const change of mutations) expect(() => check({ ...good(), ...change })).toThrow();
});
it.each(['available', 'blocking', 'errorsFailClosed', 'configurationVerified'])('fails closed when required hook %s is unverified', field => {
  expect(() => check({ ...good(), preToolUse: { ...good().preToolUse, [field]: false } })).toThrow('claude_pretooluse_unverified');
});
it('never uses bare mode or missing probe facts as permission success', () => {
  expect(() => check({ ...good(), bare: true })).toThrow('claude_pretooluse_unverified');
  expect(() => check({ ...good(), preToolUse: undefined })).toThrow('claude_pretooluse_unverified');
});
it.each([
  ['authentication_required', 'authentication'], ['cli_missing', 'missing_runtime'], ['permission_denied', 'permission'],
  ['configuration_invalid', 'configuration'], ['version_incompatible', 'configuration'], ['protocol_invalid', 'protocol'],
  ['process_failed', 'process'], ['timeout', 'timeout'],
])('maps explicit controlled reason %s to existing RuntimeError kind %s', (code, kind) => {
  const error = mapClaudeCliFailure({ code, stderr: 'PRIVATE_TOKEN' });
  expect(error.kind).toBe(kind); expect(error.message).not.toContain('PRIVATE_TOKEN');
});
it('does not guess authentication from general exit codes or unstructured diagnostics', () => {
  expect(mapClaudeCliFailure({ exitCode: 1, stderr: 'auth private' })).toMatchObject({ kind: 'process', reason: 'claude_process_unknown_exit' });
  expect(mapClaudeCliFailure({ spawnCode: 'ENOENT' })).toMatchObject({ kind: 'missing_runtime' });
  expect(mapClaudeCliFailure(Error('private credentials'))).toMatchObject({ kind: 'process', reason: 'claude_process_unknown' });
});
it('exports an explicit opt-in factory and stops failed probing before trusted preparation, without registering a production route', async () => {
  const probe = vi.fn(async () => ({ available: false }));
  const forRequest = vi.fn(async () => { throw Error('must not resolve input or start a process'); });
  const descriptor = { schemaVersion: 1 as const, runtimeId: 'claude-cli', contractVersion: 2 as const, adapterVersion: '0.1.0', providers: [{ providerId: 'local', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] };
  const capabilities = { initialInput: 'supported' as const, cancel: 'supported' as const, stop: 'supported' as const, usage: 'supported' as const, permissions: {}, isolation: { trusted_project: 'supported' as const }, recovery: { conversation: 'supported' as const, checkpoint: 'supported' as const } };
  const factory = createClaudeHarnessWorkRuntimeFactory({ executable, probe, descriptor, capabilities, eventIdentityPrefix: () => 'claude.test', forRequest });
  const context = { capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'claude-cli', providers: descriptor.providers }]) };
  const entry = factory(context as Parameters<typeof factory>[0]).entries[0];
  expect(entry.capabilities).toMatchObject({ usage: 'unverified', recovery: { conversation: 'unverified', checkpoint: 'unsupported' } });
  await expect((entry.adapter as HarnessAdapter).prepare(request())).rejects.toMatchObject({ kind: 'missing_runtime', reason: 'claude_cli_missing' });
  expect(probe).toHaveBeenCalledTimes(1);
  expect(probe.mock.calls[0]).toEqual([{ executable, profileId: CLAUDE_CLI_PROFILE.profileId }]);
  expect(forRequest).not.toHaveBeenCalled();
});

 it('accepts the current stable Claude Code but still rejects absent hook evidence', () => {
   const latest = { ...good(), versionOutput: '2.1.333 (Claude Code)' };
   expect(check(latest).cliVersion).toBe('2.1.333');
   expect(() => check({ ...latest, preToolUse: { ...latest.preToolUse, blocking: false } }))
     .toThrow('claude_pretooluse_unverified');
 });
