import { accessSync } from 'node:fs'

for (const entry of [
  './runtime/schedule/index.js',
  './runtime/schedule/service.js',
  './runtime/schedule/typert.host.js',
  './runtime/remotes/client.js',
  './runtime/primitives/client.js',
  './runtime/ui/client.js',
]) {
  try {
    accessSync(new URL(entry, import.meta.url))
  } catch (error) {
    throw new Error('Build the automation runtime with npm run assemble:automation before packing.', { cause: error })
  }
}
