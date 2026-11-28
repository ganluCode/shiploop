import { isDeepStrictEqual } from 'node:util';
import type { WorkResourceSnapshot } from '../ports/work-resources.js';

/** A heartbeat can advance lease bookkeeping without changing a stopped writer. */
export function sameWorkResourceWriter(current: WorkResourceSnapshot, observed: WorkResourceSnapshot): boolean {
  if (!isDeepStrictEqual({ ...current, leases: undefined }, { ...observed, leases: undefined })
    || current.leases.length !== observed.leases.length) return false;
  return current.leases.every((lease, index) => {
    const previous = observed.leases[index];
    if (lease.revision < previous.revision || lease.updatedAtUtcMs < previous.updatedAtUtcMs
      || lease.leaseUntilUtcMs < previous.leaseUntilUtcMs) return false;
    const stable = ({ revision: _revision, updatedAtUtcMs: _updated, leaseUntilUtcMs: _until, ...identity }: typeof lease) => identity;
    return isDeepStrictEqual(stable(lease), stable(previous));
  });
}
