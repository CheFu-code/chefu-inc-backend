# ClamAV upload availability

On 14 December 2026, read-only Fly logs confirmed an OOM kill of `clamscan` immediately before the reported Cloudence upload HTTP 503. The previous `errorCode: "null"` log discarded the terminating signal. The local Fly configuration specified only 1 GB for Node, upload buffers and the scanner combined.

ClamAV's [system requirements](https://docs.clamav.net/) recommend 3 GiB or more for the scanner alone; other applications require additional headroom. [Container guidance](https://docs.clamav.net/manual/Installing/Docker.html) explains signature-engine memory and OOM kills. The repository requests **two shared vCPUs and 4 GB per app machine** in `fly.toml`. Fly's [machine sizing rules](https://fly.io/docs/machines/guides-examples/machine-sizing/) cap shared machines at 2 GB per vCPU. Requesting 4 GB with one shared vCPU caused deployment 2487044 to fail during the machine update, after the image and release command had succeeded. Configuration validation alone did not catch this resource limit. The existing minimum machine count remains unchanged; the larger CPU/RAM allocation increases per-machine hosting cost.

## Recovery

1. Deploy the updated backend/configuration through the normal release process. For a separate manual resize, use `fly scale vm shared-cpu-2x --vm-memory=4096 --app chefu-inc-backend` to change both CPU and RAM together. Raising memory alone on a one-vCPU shared machine fails. Fly's VM config must match the desired live size because subsequent deployments reapply it.
2. Confirm each serving machine has the new memory allocation using `fly machines list --app chefu-inc-backend` and `fly machine status <id> --app chefu-inc-backend`.
3. Retry a small benign upload, then a representative larger upload. Check logs for scanner exit status, signal, elapsed time and fresh OOM events; leave additional headroom for concurrent Chromium work and uploads. Larger machines address the confirmed incident but do not guarantee capacity under every workload.
4. If scanning still fails, the structured reason distinguishes `scanner_missing`, `permission_denied`, `database_unavailable`, `output_limit`, `timeout`, `process_killed` and other failures. `SIGKILL` alone does not prove OOM; correlate it with platform/kernel logs. Timeouts remain 120 seconds rather than being increased without evidence.

The Dockerfile installs ClamAV and downloads signatures with FreshClam during image creation. Redeploying refreshes those bundled definitions; this does not introduce a runtime signature-updater daemon. Plan regular signature refreshes separately. `CLAMSCAN_PATH` can override `/usr/bin/clamscan` when the executable is installed elsewhere.

Cloudence and submissions now share one process-wide scan slot even though they register separate Nest providers. Replicas each retain their own slot and memory budget. This prevents simultaneous signature-engine loads within one Node process. Files are still rejected when malware is detected, and uploads still return 503 when scanning cannot complete. No bypass, unscanned upload fallback or public storage access was added.

Targeted verification: `node --import tsx --test src/common/clamav-scanner.spec.ts`. It uses controlled scanner outcomes and checks temporary-file cleanup and cross-provider serialization; it does not run an actual ClamAV signature engine or resize machines.
