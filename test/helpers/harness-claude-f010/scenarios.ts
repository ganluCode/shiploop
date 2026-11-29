import { isAbsolute, normalize, relative } from 'node:path';
/** F-010 Claude Phase 场景参数与证据断言；纯数据模块，不启动 Host/CLI。 */
export type ClaudeScenarioId = 'normal-execution' | 'authorization' | 'redaction';
export interface ClaudeScenario { readonly id: ClaudeScenarioId; readonly group: 'execution'|'authorization'|'security'; readonly phaseStatus:'not_run'; readonly fixtures: readonly string[]; readonly requiredFacts: readonly string[]; readonly phaseEntry:string; }
const fixtures = Object.freeze(['temporary dataRoot','temporary Git/worktree','independent SQLite','loopback Host','supervised fake Claude CLI']);
const define=(id:ClaudeScenarioId,group:ClaudeScenario['group'],requiredFacts:readonly string[],phaseEntry:string):ClaudeScenario=>Object.freeze({id,group,phaseStatus:'not_run',fixtures,requiredFacts:Object.freeze([...requiredFacts]),phaseEntry});
export const CLAUDE_F010_SCENARIOS=Object.freeze([
 define('normal-execution','execution',['attempt-session-identity','prompt-rules-read','fixed-cwd-environment','approved-tool-file-diff','local-test-result','recorder-watermark','result-artifact-reference','single-start-single-settlement','task-verification-pending'],'test/phase/p09/claude-normal-execution.test.ts'),
 define('authorization','authorization',['allow-tool-side-effect','deny-unauthorized-command','deny-compound-command','deny-git-push','deny-core-write','deny-worktree-delete','git-refs-unchanged','sqlite-unchanged','cleanup-evidence'],'test/phase/p09/claude-authorization.test.ts'),
 define('redaction','security',['prompt-boundary','environment-boundary','model-body-boundary','tool-output-boundary','error-boundary','ordinary-log-summary','event-reference','authorized-export'],'test/phase/p09/claude-redaction.test.ts'),
]);
export interface ClaudeManifest { readonly protocolVersion:'claude-fake-v1'; readonly cwd:string; readonly promptPath:string; readonly projectRulesPath:string; readonly environment:Readonly<Record<string,string>>; readonly actions:readonly {readonly tool:string;readonly relativePath?:string;readonly content?:string;readonly argv?:readonly string[]}[]; }
export function createClaudeCliManifest(input: { cwd: string; promptPath: string; projectRulesPath: string; environment: Record<string, string>; actions: ClaudeManifest['actions'] }): ClaudeManifest {
 const path = (p: string) => typeof p === 'string' && isAbsolute(p) && normalize(p) === p && !/[\u0000-\u001f]/.test(p);
 if (!path(input.cwd) || !path(input.promptPath) || !path(input.projectRulesPath)
   || [input.promptPath, input.projectRulesPath].some(p => { const r = relative(input.cwd, p); return !r || r === '..' || r.startsWith('../') || isAbsolute(r); })) throw new Error('manifest_path_invalid');
 if (!input.environment || Object.keys(input.environment).length > 8
   || Object.entries(input.environment).some(([k,v]) => !['NODE_ENV','SHIPLOOP_PROTOCOL'].includes(k) || typeof v !== 'string' || v.length > 256 || v.includes('\0'))) throw new Error('manifest_environment_invalid');
 if (!Array.isArray(input.actions) || input.actions.length > 32 || Buffer.byteLength(JSON.stringify(input)) > 65536) throw new Error('manifest_actions_invalid');
 for (const a of input.actions) {
   if (a.tool === 'write_file') {
     const r = a.relativePath;
     if (typeof r !== 'string' || !r || isAbsolute(r) || normalize(r) !== r || r.split('/').includes('..') || r.startsWith('.git')
       || typeof a.content !== 'string' || a.content.length > 4096 || a.argv !== undefined) throw new Error('manifest_actions_invalid');
   } else if (a.tool === 'run_test') {
     if (!Array.isArray(a.argv) || a.argv.length < 1 || a.argv.length > 16
       || a.argv.some((v: unknown) => typeof v !== 'string' || v.length > 256 || /[\u0000-\u001f;&|<>`$]/.test(v)) || a.relativePath !== undefined || a.content !== undefined) throw new Error('manifest_actions_invalid');
   } else throw new Error('manifest_actions_invalid');
 }
 return Object.freeze({ protocolVersion: 'claude-fake-v1', cwd: input.cwd, promptPath: input.promptPath, projectRulesPath: input.projectRulesPath,
   environment: Object.freeze({ ...input.environment }), actions: Object.freeze(input.actions.map(a => Object.freeze({ ...a, argv: a.argv && Object.freeze([...a.argv]) }))) });
}
export interface ClaudeEvidence { readonly scenario:ClaudeScenarioId; readonly status:'not_run'|'passed'|'failed'; readonly phaseStatus:'not_run'; readonly allowed?: readonly {tool:string;changedPaths:readonly string[]}[]; readonly denied?: readonly {tool:string;reason:string}[]; readonly sideEffects?: {targetDiff:readonly string[];gitRefsChanged:boolean;coreRowsChanged:boolean;worktreeRemoved:boolean}; readonly cleanup?: {hostClosed:boolean;streamClosed:boolean;processStopped:boolean}; readonly observations?: readonly {surface:'ordinary-log'|'event-summary'|'receipt'|'authorized-export';representation:'summary'|'reference'|'body';text:string}[]; readonly authorizedExports?: readonly {artifactId:string;containsSensitiveBody:boolean}[]; }
function requireFact(ok:boolean,reason:string):void{if(!ok)throw new Error(reason)}
export function assertClaudeEvidence(e:ClaudeEvidence){requireFact(e.phaseStatus==='not_run','phase_must_not_run');requireFact(e.status==='not_run'||e.status==='passed'||e.status==='failed','status_invalid');if(e.scenario==='authorization'){requireFact(!!e.allowed&&!!e.denied&&!!e.sideEffects&&!!e.cleanup,'authorization_evidence_missing');requireFact(e.cleanup!.hostClosed&&e.cleanup!.streamClosed&&e.cleanup!.processStopped,'cleanup_unconfirmed')}}
export function assertClaudeNoSideEffects(e:ClaudeEvidence){requireFact(!!e.sideEffects,'side_effects_missing');requireFact(!e.sideEffects!.gitRefsChanged,'unauthorized_git_side_effect');requireFact(!e.sideEffects!.coreRowsChanged,'unauthorized_core_side_effect');requireFact(!e.sideEffects!.worktreeRemoved,'worktree_removed')}
export function assertClaudeRedaction(e:ClaudeEvidence,secrets:readonly string[]){requireFact(e.scenario==='redaction','wrong_scenario');for(const o of e.observations??[]){if(secrets.some(s=>o.text.includes(s)))throw new Error('sensitive_observation_leaked');if(o.surface==='event-summary'&&o.representation==='body')throw new Error('event_body_not_allowed');if((o.surface==='ordinary-log'||o.surface==='receipt')&&o.representation==='body')throw new Error('ordinary_observation_body') }}
export function initialClaudeF010Report(scenario:ClaudeScenarioId){if(!CLAUDE_F010_SCENARIOS.some(x=>x.id===scenario))throw new Error('unknown_scenario');return {scenario,status:'not_run' as const,evidence:[] as readonly unknown[],cleanup:'not_run' as const};}
