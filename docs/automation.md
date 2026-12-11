# Scheduled task runs

On DSH 0.2.3-alpha.4, enabling the plugin and restarting adds run records to the existing scheduled tasks page. Open a task's records to see execution status, its Session, a result preview, and web links in the reply. Previews are capped at 500 characters. Open the Session for the full reply.

## Run an approved script

Add the script to `personal-schedule.config.scripts` in the profile patch. Each binding has a name, an absolute working directory and script path, and the script's SHA-256 digest. It can also specify arguments and a timeout. Select Script under Run in and choose the binding. The Host needs Bash and full read-only confinement. Records show the run state, exit code, and retained output. Script runs need neither a Session nor a model.

On startup, the updated plugin moves any existing script tasks and run history into a separate store. If you already created script tasks with an earlier build, start DSH once with the updated plugin enabled before switching back to the native scheduler. The native scheduler can then load and run Session tasks. Re-enable the plugin on a compatible host to use the saved script tasks again.

## Send a result to IM

Enable the DSH IM bundle and configure an admitted chat. Add a route to `personal-schedule-im.config.routes` with `taskId`, `bot`, `chat`, and an inclusive UTC timestamp `from`. A task can have one destination. Only completed replies attributable to a single scheduled run are sent. Confirmed failures can be retried from the run record using the saved response. Verify unknown outcomes in the target chat. See the Chinese guide for the profile patch examples. [Profile configuration](automation.zh.md).
