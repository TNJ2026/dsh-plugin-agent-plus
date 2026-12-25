# Scheduled task runs

On DSH 0.3.0-alpha.1 and 0.3.0-rc.1, Agent Plus uses the native scheduler for local delivery. Only new deliveries observed while the bridge is running are eligible. A single task must match its saved prompt and finish within an hour. Mixed turns, multi-task batches and edited inputs are skipped. Results are limited to 8,000 characters. Disabled or uncertain deliveries are never automatically replayed. The script runner and enhanced scheduling UI remain exclusive to 0.2.3-alpha.4.

On DSH 0.2.3-alpha.4, enabling the plugin and restarting adds run records to the existing scheduled tasks page. Open a task's records to see execution status, its Session, a result preview, and web links in the reply. Previews are capped at 500 characters. Open the Session for the full reply.

## Native delivery settings

Open **消息投递** in the saved task details in Automation. Keep the result in the DSH conversation, save a local text file or display a macOS notification. DSH manages the execution location and working directory. Legacy chat routes are ignored and existing tasks continue to run.

One additional destination is available per task. Local files use hashed delivery IDs in `personal-context/deliveries` under the profile. macOS notifications include the first 220 characters and require system permissions. The test button sends test content to the saved destination.

Select success, failure, every completion, changed content or important results. Failures send a status only. Importance checks send successful replies to the default model and may incur charges. Change detection compares the reply digest with the most recent successful delivery on that route in the retained log.

Expand **Recent deliveries** to see all outcomes for this task over the last seven days. The local log and failed message bodies expire after seven days. Delivered text files are unaffected. Change detection keeps a separate digest of the last successful delivery. Confirmed failures retain the reply for retry to the unchanged destination. Check uncertain outcomes at the destination.

## Run an approved script

Add the script to `personal-schedule.config.scripts` in the profile patch. Each binding has a name, an absolute working directory and script path, and the script's SHA-256 digest. It can also specify arguments and a timeout. Select Script under Run in and choose the binding. The Host needs Bash and full read-only confinement. Records show the run state, exit code, and retained output. Script runs need neither a Session nor a model.

On startup, the updated plugin moves any existing script tasks and run history into a separate store. If you already created script tasks with an earlier build, start DSH once with the updated plugin enabled before switching back to the native scheduler. The native scheduler can then load and run Session tasks. Re-enable the plugin on a compatible host to use the saved script tasks again.
