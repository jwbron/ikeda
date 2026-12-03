# G-0.14 spike: post-command scan cost (linux half)

Throwaway spike for gate G-0.14 in `docs/plan.md` (P0b). Verdicts and plan impact are in `docs/evidence/G-0.14.md`.

## Question

What does the post-command scan's before-and-after index of a repository cost (path, inode, size, change time, `node_modules` pruned, symlinks not followed), and, if that is over 150 ms at p95, what does the plan's fallback cost: relist only directories whose mtime changed since the last index, a full walk every 20 commands, and a comparison of every `.git/config` under the root with a host copy on every scan?

## Reproduce

From the repository root, with node 22 or later:

```sh
node spikes/g-0.14-scan/scan.mjs /home/jwies/repos/egg 30 > spikes/g-0.14-scan/run-egg.txt 2>&1
node spikes/g-0.14-scan/scan.mjs /home/jwies/repos/agent-settings 30 > spikes/g-0.14-scan/run-agent-settings.txt 2>&1
```

The egg run takes about 20 s, the agent-settings run about 4 minutes. On the work Mac, run the same command against its largest daily repository.

## Method

`scan.mjs` is read only: `readdirSync`, `lstatSync`, and a read of each `.git/config` under the root into memory. It writes nothing under the root and prints only counts and timings.

- Full index: one synchronous walk recording `[ino, size, ctimeMs]` per entry, skipping directories named `node_modules`, never following symlinks. A before-and-after sample is two walks plus a diff of the two maps (30 samples, after one warm-up walk).
- Async variant: the same index with `fs.promises.readdir` and `lstat` under `Promise.all`, to see whether libuv's thread pool helps (30 samples).
- `.git/config` comparison: every path ending in `/.git/config` in the index, read and compared byte for byte with a copy taken at start (30 samples).
- Fallback: from a full index, each of 40 simulated commands runs an incremental scan before and after (lstat every known directory, relist and lstat the entries of those whose mtime or ctime changed, walk new subdirectories whole) plus the `.git/config` comparison, and every 20th command's before scan is a full walk instead. Nothing changes the repositories during the run, so the incremental scans relist nothing and measure the floor: one lstat per directory.

## Files

`scan.mjs` the spike. `run-egg.txt` and `run-agent-settings.txt` the recorded output.

## Result

Recorded 2026-12-03 on Fedora asahi (linux 7.3.4, aarch64, 10 cores, warm page cache), node 22.23.1. Load average 1.3 to 2.8 from other work on the host during the runs.
