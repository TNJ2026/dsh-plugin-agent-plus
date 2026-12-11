# Build the automation runtime

The runtime uses DSH commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` (0.2.3-alpha.4). The integration is packaged with the personal context bundle. Other host versions keep their own schedule implementation.

Use a separate clean checkout of that commit to build the artifacts. Apply `automation/source/schedule.patch` from this plugin, install DSH's dependencies, and run DSH's `pnpm run build`. In the plugin checkout, run `npm run assemble:automation -- /absolute/path/to/built/deepseek-harness` and then `npm pack`. The assembler copies the runtime and browser assets into the package. The patch contains the source changes, generated contracts, and DSH regression fixtures used to build them.

The Schedule service and its browser implementation use the original task storage, wire namespace, and UI surfaces. The addon uses the Host's task input error class so the original agent tools preserve their error handling. Its direct list and view methods withhold script targets from those tools. The IM adapter consumes the stock Host service. The settings and tests in the source patch also cover its original host-side IM integration.
