/** Synthetic protocol driver. Import is inert; Phase supplies real I/O in cli.mjs.
 * @param {string} scenario
 * @param {{nativeSessionId:string, emit:(record:object)=>unknown, barrier:(name:string)=>Promise<void>, hook:()=>Promise<string>, startTool:()=>Promise<void>, waitTool:()=>Promise<void>, fault:(name:string)=>Promise<void>}} io
 */
export async function runFaultProtocol(scenario, io) {
  const session_id = io.nativeSessionId;
  const emit = record => io.emit({ ...record, session_id });
  emit({ type: 'system', subtype: 'init' });
  await io.barrier('prepared');
  if (await io.hook() !== 'allow') {
    emit({ type: 'result', subtype: 'error', result: 'permission_denied', is_error: true });
    return;
  }
  emit({ type: 'assistant', message: { id: 'msg-tool', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'controlled-tool' } }] } });
  await io.startTool();
  // The real I/O implementation only acknowledges after a child-written marker.
  await io.barrier('tool-running');
  emit({ type: 'assistant', message: { id: 'msg-usage', content: [{ type: 'text', text: 'partial' }], usage: { input_tokens: 5, output_tokens: 2 } } });
  await io.barrier('trigger');
  const faults = ['timeout', 'duplicate-cancel', 'nonzero-exit', 'cli-crash', 'hook-disconnected', 'hook-malformed', 'output-truncated'];
  if (faults.includes(scenario)) { await io.fault(scenario); return; }
  if (['result-tool-alive', 'identity-probe-failed', 'resource-verification-failed'].includes(scenario)) {
    emit({ type: 'result', subtype: 'success', result: 'candidate', usage: { input_tokens: 5, output_tokens: 2 } });
    await io.fault(scenario); return;
  }
  await io.waitTool();
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'controlled-tool-stopped', is_error: false }] } });
  emit({ type: 'result', subtype: 'success', result: 'synthetic-completion', usage: { input_tokens: 5, output_tokens: 2 }, duration_ms: 1 });
}
