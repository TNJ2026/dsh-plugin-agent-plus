import { accessSync } from 'node:fs'

for (const entry of [
  './runtime/schedule/index.js',
  './runtime/schedule/service.js',
  './runtime/schedule/typert.host.js',
  './runtime/schedule/package.json',
  './runtime/remotes/index.js',
  './runtime/remotes/client.js',
  './runtime/remotes/package.json',
  './runtime/primitives/index.js',
  './runtime/primitives/client.js',
  './runtime/primitives/package.json',
  './runtime/ui/index.js',
  './runtime/ui/client.js',
  './runtime/ui/package.json',
]) {
  try {
    accessSync(new URL(entry, import.meta.url))
  } catch (error) {
    throw new Error('Build the automation runtime with npm run assemble:automation before packing.', { cause: error })
  }
}
