import type { LogFields } from '../../../packages/core/src/ports/structured-log.ts';
import { sentinels } from './scenario-config.ts';

/** Exercises the production projection boundary without executing untrusted serializers. */
export function projectionFault(kind: 'serialization' | 'redaction') {
  let observed = false;
  const target = kind === 'serialization' ? { toJSON() { throw new Error(sentinels.prompt); } } : {};
  const fields = new Proxy(target, kind === 'serialization' ? {
    getOwnPropertyDescriptor(object, key) {
      if (key === 'toJSON') observed = true;
      return Reflect.getOwnPropertyDescriptor(object, key);
    },
  } : {
    ownKeys() { observed = true; throw new Error(sentinels.credential); },
  });
  return { fields: fields as LogFields, observed: () => observed };
}
