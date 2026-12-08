import { adoption } from './supervisor/adoption.mjs';
import { control } from './supervisor/control.mjs';
import { dispatch } from './supervisor/dispatch.mjs';
import { nativeGoal } from './supervisor/goal.mjs';
import { inspection } from './supervisor/inspect.mjs';
import { recovery } from './supervisor/recovery.mjs';
import { execution } from './supervisor/run.mjs';
import { scheduler } from './supervisor/scheduler.mjs';
import { envTimeout } from './supervisor/timeouts.mjs';
import { worktree } from './supervisor/worktree.mjs';

export class Supervisor {
  constructor(store) {
    this.store = store; this.runs = new Map(); this.closing = false;
    this.acceptances = new Map(); this.repoAcceptances = new Map();
    this.startRetries = new Map();
    this.targetReleases = new Map(); this.targetReleaseRetries = new Map(); this.targetWake = null;
    this.idleMs = envTimeout('CODEX_RELAY_TURN_IDLE_MS', 1800000);
    this.commandIdleMs = envTimeout('CODEX_RELAY_COMMAND_IDLE_MS', 600000);
  }
}

// Install the methods on the prototype so they share one Supervisor state and
// keep normal method dispatch, including overrides such as execute().
for (const methods of [recovery, dispatch, inspection, adoption, scheduler, execution, nativeGoal, worktree, control]) {
  for (const [name, value] of Object.entries(methods))
    Object.defineProperty(Supervisor.prototype, name, { value, writable:true, configurable:true });
}
