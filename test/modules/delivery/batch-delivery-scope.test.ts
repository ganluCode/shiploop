import { describe, expect, it } from 'vitest';
import { selectBatchDeliveryScope, type BatchDeliveryDependency } from '../../../packages/core/src/adapters/sqlite/batch-delivery-context.ts';

describe('Batch delivery scope', () => {
  it('keeps a historical batch on its frozen dependency edges after a new downstream feature is added', () => {
    const oldFeature = 'feature-old';
    const predecessor = 'feature-predecessor';
    const newSuccessor = 'feature-new-successor';
    const currentEdges: BatchDeliveryDependency[] = [
      { featureId: oldFeature, dependsOnId: predecessor },
      { featureId: newSuccessor, dependsOnId: oldFeature },
    ];

    expect(selectBatchDeliveryScope(
      [oldFeature, predecessor],
      currentEdges,
      [{ featureId: oldFeature, dependsOnId: predecessor }],
    )).toEqual({
      featureIds: [oldFeature, predecessor].sort(),
      edges: [{ featureId: oldFeature, dependsOnId: predecessor }],
    });
  });
});
