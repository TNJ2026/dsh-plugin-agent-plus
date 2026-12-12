---
description: "Export DSH Sessions as training JSONL and collect model traces through the SDK."
kind: "user-guide"
---

# Training exports and SDK batches

The tools support Session v4 logs from DSH 0.2.3-alpha.4. Export an existing Session, or collect fresh Sessions from a JSONL prompt set. The tools write local files.

## Export an existing Session

Run `/export` in DSH to download the Session ZIP. Use Node.js 24.22.3 or a newer version supported by DSH. Install the command's dependencies with `npm install --prefix training` in the plugin directory. Use `--runtime` with a package.json that resolves an existing matching SDK installation. In a built DSH checkout, use `apps/cli/package.json`.

```sh
node training/cli.js export --input ./session.zip --output ./sft.jsonl.gz --format sft
```

Repeat `--input` to combine ZIPs, Session v4 JSONL logs, or their gzip and Zstandard forms. Duplicate Session IDs are exported once. Use `--descendants` to include child Sessions from a ZIP. A `.gz` output is gzip compressed. The command refuses to overwrite existing files.

On an authenticated DSH Web page, `api/dsh-personal-context/training?sessionId=<ID>&format=sft` downloads one Session. The URL is document-relative. This route reuses the Host's Session log reader and applies the Host's installed projections. If an offline log requires a custom projection, export it through the Host.

## Run a prompt batch

Write `prompts.jsonl` with one unique ID and prompt per line.

```jsonl
{"id":"example-1","prompt":"List the milestone acceptance checks."}
{"id":"example-2","prompt":"Summarize these meeting notes into action items."}
```

Use an SDK profile with a configured model and name a new output directory.

```sh
node training/cli.js batch --input ./prompts.jsonl --output ./training-run \
  --home /absolute/path/to/sdk-home --format trace --concurrency 2
```

Each prompt gets a new Session. The default is serial. `--concurrency` accepts 1 to 8 and Sessions share `--cwd`. Use `--provider`, `--model`, and `--max-tokens` to choose the model and output cap. Use `--patch` to add SDK settings. The batch drives model calls using the selected profile's tools and permissions. Its output contains `dataset.jsonl.gz`, `runs.jsonl`, and raw `sessions/`. Failed cases produce no training samples and make the command exit nonzero.

## Choose the format

- **`trace`** records one successful model request per row. It includes logical messages, the request header, tool definitions and history, and output reconstructed from the recorded model stream. Images and files retain their attachment references. Forks retain inherited prompts as context and export targets from the child's own requests.
- **`sft`** emits `messages` and optional `tools`. Tool result IDs match the assistant's recorded tool calls. Earlier assistant messages have `weight: 0` so the final message is the training target. Reasoning blocks are omitted. Samples with unsupported image or file blocks, tool definition changes, or deferred tool loading are skipped.

Exports can contain system prompts, conversation text, and tool output. Traces can also contain reasoning and attachment references. Review and redact them before sharing or training. Split the training and validation sets by Session to keep requests from one Session together.
