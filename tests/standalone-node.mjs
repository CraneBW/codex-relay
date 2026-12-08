// Standalone fixtures can run under Antigravity. Skip automatic ancestry-based
// route discovery in these subprocesses while allowing explicit fixture routes.
Object.defineProperty(process, 'ppid', { value:1 });
