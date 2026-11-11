import { describe, expect, it } from 'vitest';
import { buildRequirementInputItems } from '../../../packages/core/src/adapters/work-execution.ts';

describe('Work execution requirement input purposes', () => {
  it('keeps the legacy purpose for one document and makes multiple documents unique', () => {
    expect(buildRequirementInputItems(['artifact-a'])).toEqual([
      { purpose: 'requirements', source: { kind: 'artifact', artifactId: 'artifact-a' } },
    ]);
    expect(buildRequirementInputItems(['artifact-a', 'artifact-b'])).toEqual([
      { purpose: 'requirements', source: { kind: 'artifact', artifactId: 'artifact-a' } },
      { purpose: 'requirements-2', source: { kind: 'artifact', artifactId: 'artifact-b' } },
    ]);
  });

  it('deduplicates repeated artifact references before assigning purposes', () => {
    expect(buildRequirementInputItems(['artifact-a', 'artifact-a', 'artifact-b']).map(item => item.purpose)).toEqual([
      'requirements', 'requirements-2',
    ]);
  });
});
