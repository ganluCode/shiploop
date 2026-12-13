/**
 * F-009 private macOS supervisor entry, not a library import.
 * Starts in its own session/group. Receives NO project script before Core commit.
 * IPC loss fails closed before release and stops the controlled group afterwards.
 * A process deliberately creating a new session/group can escape: trusted projects only.
 */
import { existsSync } from 'node:fs';
import * as moduleApi from 'node:module';

// Standalone source-mode children do not inherit Vitest's .js-to-.ts resolver.
if (import.meta.url.endsWith('.ts')) {
  // Prefer synchronous hooks when available. The supervisor is a short-lived
  // process and must finish module resolution before its IPC lifecycle ends.
  const directory = new URL('./', import.meta.url).href;
  const resolveHook = (specifier: string, context: { parentURL?: string }, nextResolve: (specifier: string, context: unknown) => unknown) => {
    if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.startsWith(directory)) {
      const source = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (source.href.startsWith(directory) && existsSync(source)) {
        try { return nextResolve(source.href, context); } catch { /* fall through */ }
      }
    }
    return nextResolve(specifier, context);
  };
  const syncRegisterHooks = (moduleApi as typeof moduleApi & {
    registerHooks?: (hooks: { resolve: typeof resolveHook }) => void;
  }).registerHooks;
  if (typeof syncRegisterHooks === 'function') {
    syncRegisterHooks({ resolve: resolveHook });
  } else {
    const loader = `
      export async function resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.startsWith(${JSON.stringify(directory)})) {
          const source = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
          if (source.href.startsWith(${JSON.stringify(directory)})) {
            try { return await nextResolve(source.href, context); } catch {}
          }
        }
        return nextResolve(specifier, context);
      }
    `;
    moduleApi.register(`data:text/javascript,${encodeURIComponent(loader)}`, { parentURL: import.meta.url });
  }
}
const { runCommandSupervisor } = await import('./command-supervisor-runtime.js');

runCommandSupervisor(process);
