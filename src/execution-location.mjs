export const executionLocation = task => `${task.host ? task.host + ':' : ''}${task.executionCwd || task.cwd}`;
