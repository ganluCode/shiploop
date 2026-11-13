import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { mapStateEvent } from '../../../packages/core/src/ports/events.ts';
import { validateStateEventWire } from '../../../packages/host/src/client/app-wire.ts';

const row=(payload:Record<string,unknown>)=>({id:randomUUID(),sequence:1,eventType:'workspace.cleanup_evaluated',
  aggregateType:'feature',aggregateId:randomUUID(),aggregateRevision:1,projectId:randomUUID(),occurredAtUtcMs:1000,payload});

it('projects cleanup diagnostics through Core and HostClient without breaking event consumers',()=>{
  for(const status of ['retained','cleaned']) {
    const payload={schemaVersion:1,status,reason:status==='cleaned'?'cleanup_succeeded':'dependency_content_protected'};
    const event=mapStateEvent(row(payload));
    expect(validateStateEventWire(event).payload).toEqual(payload);
  }
});

it('rejects unexpected cleanup states and private payload fields',()=>{
  expect(()=>mapStateEvent(row({schemaVersion:1,status:'deleted_anything',reason:'unknown'}))).toThrow();
  expect(()=>mapStateEvent(row({schemaVersion:1,status:'retained',reason:'cleanup_disabled',path:'/private'}))).toThrow();
});
