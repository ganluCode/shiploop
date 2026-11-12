import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CoreApplicationOptions } from 'shiploop-core/assembly';
import type { ProductionPiConfig } from './production-pi-config.js';
import { createProductionCredentialStore } from './production-pi-auth.js';
import { resolveProductionRg } from './production-command-tools.js';
import { captureProjectDocuments, parseProjectDocumentSnapshot } from './production-project-documents.js';

/** Read-only local checks. No spawn, auth refresh, Git write, or inference. */
export function productionExecutionReadiness(dataRoot: string, config?: ProductionPiConfig): NonNullable<CoreApplicationOptions['executionReadiness']> {
  return async input => {
    const issues: Awaited<ReturnType<NonNullable<CoreApplicationOptions['executionReadiness']>>>[number][] = [];
    if (!config) issues.push({stage:'runtime',reason:'production_pi_not_configured'});
    if (!resolveProductionRg()) issues.push({stage:'tools',reason:'rg_unavailable'});
    if (!existsSync(process.execPath) || !existsSync(fileURLToPath(new URL('./production-pi-runner.js', import.meta.url)))) {
      issues.push({stage:'runtime',reason:'production_runner_unavailable'});
    }
    const credentials = createProductionCredentialStore(dataRoot);
    for (const {taskId,preferred,strategy} of input.strategies) {
      const provider = config?.providers.find(provider => provider.id === strategy.provider);
      if (strategy.runtime !== 'pi' || !provider?.models.includes(strategy.model)) {
        issues.push({stage:'runtime',reason:preferred ? 'model_not_registered' : 'fallback_model_not_registered',taskId});
      }
      if (strategy.credentialRef !== `credential://pi/${strategy.provider}`) {
        issues.push({stage:'authentication',reason:'credential_reference_invalid',taskId});
      }
      if (preferred) {
        try { if (!await credentials.read(strategy.provider)) issues.push({stage:'authentication',reason:'credential_missing',taskId}); }
        catch { issues.push({stage:'authentication',reason:'credential_invalid',taskId}); }
      }
    }
    try {
      if (input.managedContext !== undefined) parseProjectDocumentSnapshot(input.managedContext, input.featureId);
      else await captureProjectDocuments(input.sourceRoot, input.featureId, { inspectGit: false });
    }
    catch { issues.push({stage:'documents',reason:'project_documents_invalid'}); }
    return issues;
  };
}
