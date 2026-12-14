import { $, log, usePowerShell, type LogEntry } from 'zx';

if (process.platform === 'win32') usePowerShell();

$.verbose = true;

export { $ };

export const logWithoutStdout = (entry: LogEntry) => {
  if (entry.kind !== 'stdout') log(entry);
};
