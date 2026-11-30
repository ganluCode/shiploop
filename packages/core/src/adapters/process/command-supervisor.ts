/**
 * F-009 private macOS supervisor entry, not a library import.
 * Starts in its own session/group. Receives NO project script before Core commit.
 * IPC loss fails closed before release and stops the controlled group afterwards.
 * A process deliberately creating a new session/group can escape: trusted projects only.
 */
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Standalone source-mode children do not inherit Vitest's .js-to-.ts resolver.
if (import.meta.url.endsWith('.ts')) {
  const directory = new URL('./', import.meta.url).href;
  registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.startsWith(directory)) {
      const built = new URL(specifier, context.parentURL);
      const source = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (source.href.startsWith(directory) && !existsSync(built) && existsSync(source)) return nextResolve(source.href, context);
    }
    return nextResolve(specifier, context);
  } });
}
const { runCommandSupervisor } = await import('./command-supervisor-runtime.js');

runCommandSupervisor(process);
