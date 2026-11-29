/** Actual local files only. Phase scenarios are requirements until F-009/F-010 registers real assets.
 * This selection index never changes official Task/Feature policy or grants approval.
 */
export const P09_8_LOCAL_CHECK_GROUPS = Object.freeze({
  preparation: Object.freeze(['test/modules/p09/f08/t001.test.ts', 'test/modules/p09/f08/t002.test.ts']),
  permissions: Object.freeze(['test/modules/p09/f08/t003.test.ts', 'test/modules/p09/f08/t004.test.ts']),
  supervision: Object.freeze(['test/modules/p09/f08/t005.test.ts', 'test/modules/p09/f08/t006.test.ts']),
  auditAndAssembly: Object.freeze(['test/modules/p09/f08/t007.test.ts', 'test/modules/p09/f08/t008.test.ts']),
});
export const P09_8_AFFECTED_REGRESSION_CANDIDATES = Object.freeze([
  'test/modules/runtime/p04-1-pi-composition.test.ts',
  'test/modules/runtime/p04-4-f007-composition-root.test.ts',
  'test/modules/runtime/production-pi-runner.test.ts',
  'test/modules/runtime/production-pi-controls.test.ts',
  'test/modules/runtime/p06-4-f007-mcp-audit.test.ts',
  'test/modules/runtime/p07-2-f001-recorder-bounds.test.ts',
  'test/modules/runtime/p04-5-work-recording-publisher.test.ts',
  'test/modules/runtime/production-command-tools.test.ts',
]);
export const P09_8_PHASE_SCENARIO_REQUIREMENTS = Object.freeze([
  'F009: approved command/cwd/environment and actual output evidence',
  'F009: workspace drift/permission denied with no unauthorized side effects',
  'F009: split-secret output/required publication failure through actual Host artifacts',
  'F010: concurrent ownership/execution fencing/unknown-stop resource retention',
]);
