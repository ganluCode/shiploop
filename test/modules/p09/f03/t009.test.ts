import { expect, it } from 'vitest';
import { projectLogFields } from '../../../../packages/core/src/application/structured-log.ts';

it('保留真实 OTel 标识并与 debug UUID 字段分离，拒绝无效标识', () => {
  const spanId = '12345678-1234-4123-8123-123456789abc';
  const fields = projectLogFields({ projectId: 'project-one', spanId, traceId: '1'.repeat(32), otelSpanId: '2'.repeat(16) });
  expect(fields.ok && fields.fields).toMatchObject({ projectId: 'project-one', spanId, traceId: '1'.repeat(32), otelSpanId: '2'.repeat(16) });
  const invalid = projectLogFields({ traceId: '0'.repeat(32), otelSpanId: spanId });
  expect(invalid.ok && invalid.fields).toEqual({});
});
