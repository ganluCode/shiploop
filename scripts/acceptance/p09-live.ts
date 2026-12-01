/** Registration only: no live transport or authorization is implied by this plan. */
export type P09LiveNodeMajor = 22 | 24 | 26;
export type P09LiveRuntime = 'codex' | 'claude';
export interface P09LiveSelection { readonly nodeMajor: P09LiveNodeMajor; readonly runtime: P09LiveRuntime }
export interface P09LiveCell extends P09LiveSelection {
  readonly status: 'not_run';
  readonly reason: 'authorization_required' | 'not_selected';
}

export function createP09LivePlan(selection?: P09LiveSelection): P09LiveCell[] {
  if (selection && (![22, 24, 26].includes(selection.nodeMajor) || !['codex', 'claude'].includes(selection.runtime))) {
    throw new Error('invalid_live_selection');
  }
  const nodes: readonly P09LiveNodeMajor[] = [22, 24, 26];
  const runtimes: readonly P09LiveRuntime[] = ['codex', 'claude'];
  return nodes.flatMap(nodeMajor => runtimes.map(runtime => ({
    nodeMajor, runtime, status: 'not_run' as const,
    reason: selection && (selection.nodeMajor !== nodeMajor || selection.runtime !== runtime)
      ? 'not_selected' as const : 'authorization_required' as const,
  })));
}

export interface P09LiveFeatureRequest extends P09LiveSelection { readonly projectId?: string; readonly featureId?: string; readonly authorizationRef?: string | null }
export interface P09LiveFeatureResult {
  readonly status: 'not_run'; readonly reason: 'authorization_required'; readonly selection: P09LiveSelection;
  readonly projectId: string | null; readonly featureId: string | null;
}
/** Registration-only Feature entry. It never opens a transport, starts a model, or implies approval. */
export function runP09LiveFeature(request: P09LiveFeatureRequest): P09LiveFeatureResult {
  createP09LivePlan(request);
  if (request.authorizationRef !== undefined && request.authorizationRef !== null && typeof request.authorizationRef !== 'string') throw new Error('invalid_authorization_ref');
  return { status:'not_run', reason:'authorization_required', selection:{nodeMajor:request.nodeMajor,runtime:request.runtime}, projectId:request.projectId??null, featureId:request.featureId??null };
}
