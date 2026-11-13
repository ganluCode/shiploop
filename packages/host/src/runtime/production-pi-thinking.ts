import type { SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { ProductionPiConfig } from './production-pi-config.js';

/** The SDK needs an internal thinking state; an absent policy must not become a provider override. */
export function productionThinkingOptions(options: SimpleStreamOptions | undefined,
  configured: NonNullable<ProductionPiConfig['execution']>['thinkingLevel']): SimpleStreamOptions {
  if (configured !== undefined) return options ?? {};
  return { ...options, reasoning: undefined, thinkingBudgets: undefined,
    async onPayload(payload, model) {
      const changed = await options?.onPayload?.(payload, model);
      const value = changed ?? payload;
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
      const result = { ...value } as Record<string, unknown>;
      // Pi can synthesize disabled/none parameters even when reasoning is omitted.
      for (const key of ['reasoning', 'reasoning_effort', 'thinking', 'enable_thinking']) delete result[key];
      if (Array.isArray(result.include)) {
        const include = result.include.filter(item => item !== 'reasoning.encrypted_content');
        if (include.length) result.include = include;
        else delete result.include;
      }
      return result;
    },
  };
}
