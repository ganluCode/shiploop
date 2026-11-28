/**
 * F-009 private macOS supervisor entry, not a library import.
 * Starts in its own session/group. Receives NO project script before Core commit.
 * IPC loss fails closed before release and stops the controlled group afterwards.
 * A process deliberately creating a new session/group can escape: trusted projects only.
 */
import { runCommandSupervisor } from './command-supervisor-runtime.js';

runCommandSupervisor(process);
