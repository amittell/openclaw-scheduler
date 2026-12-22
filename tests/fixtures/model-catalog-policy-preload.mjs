import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

// Subprocess tests provide a synthetic administrator policy without touching /etc
// or adding a runtime override for the protected path.
const directories = process.platform === 'darwin' ? ['/', '/private', '/private/etc'] : ['/', '/etc'];
const policy = `${directories.at(-1)}/openclaw-scheduler-model-catalog.json`;
const fixturePolicy = process.env.SCHEDULER_TEST_MODEL_CATALOG_POLICY;
const policyDescriptor = -1;
const lstat = fs.lstatSync;
const open = fs.openSync;
const fstat = fs.fstatSync;
const read = fs.readFileSync;
const close = fs.closeSync;

if (process.geteuid?.() === 0) process.geteuid = () => 501;
fs.lstatSync = (path, ...args) => directories.includes(path)
  ? { uid: 0, mode: 0o755, isDirectory: () => true }
  : lstat(path, ...args);
fs.openSync = (path, ...args) => {
  if (path !== policy) return open(path, ...args);
  if (!fixturePolicy) throw new Error('Model catalog policy fixture is missing');
  return policyDescriptor;
};
fs.fstatSync = (descriptor, ...args) => {
  if (descriptor === policyDescriptor) {
    return { uid: 0, mode: 0o644, size: Buffer.byteLength(fixturePolicy), isFile: () => true };
  }
  return fstat(descriptor, ...args);
};
fs.readFileSync = (source, ...args) => source === policyDescriptor
  ? fixturePolicy
  : read(source, ...args);
fs.closeSync = descriptor => {
  if (descriptor !== policyDescriptor) return close(descriptor);
};
syncBuiltinESMExports();
