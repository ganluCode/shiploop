export const planningVerificationPolicy = {
  checkDefinitions: [{
    checkKey: 'unit-core', scope: 'module', kind: 'command', argv: ['node', 'test.js'],
    cwdRef: null, environmentRef: null, timeout: 30_000, required: true, requirementRefs: [],
  }],
  modules: ['core', 'planning'].map(moduleKey => ({
    moduleKey, allowedTargets: ['packages/core'], impactScope: ['packages/core'], sharedHighRiskFiles: [],
  })),
  fullFallback: { checkRefs: ['unit-core'] },
};
