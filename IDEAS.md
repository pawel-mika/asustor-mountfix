# Engineering Ideas & Architecture Proposals

This document captures architectural analysis, performance bottlenecks, and proposed engineering improvements for future iterations of MountFix.

---

## 1. Optimize `validate.cgi` & Configuration Validation Performance

> **Status:** **All approaches (A, B, C, D.1, D.2) implemented.** Approaches **A** (single-app `validate(appName)`), **B** (batched single-pass `du -sk` with `awk` human formatting), and **D.1** (non-blocking persistent status bar indicator) shipped in `0.0.0.108`–`0.0.0.115`. Approaches **C** (two-tier `mode=fast` instant state + `mode=sizes` backed by `/tmp/mountfix_sizes.cache` with 10-minute TTL, auto-invalidation on transfer/delete, and manual **Refresh** button with `refresh=1`) and **D.2** (optimistic ExtJS grid updates on `mount`, `unmount`, and `delete_target`) are now implemented as well.

### 1.1 Problem Statement
When MountFix opens or changes configuration states (such as after mounting, unmounting, or switching target volumes), the frontend triggers `validate()` which calls `validate.cgi?act=get&target=/volumeX`.

During this operation, the user interface displays a modal mask (`Validating configuration...`) that blocks interaction for several seconds (typically 5–15 seconds on systems with many installed packages).

### 1.2 Root Cause Analysis
Inspecting `webman/validate.cgi` and `webman/scripts/common.sh` reveals the following pipeline executed for every single package in `/volume1/.@plugins/AppCentral/*`:

1. **Redundant Recursive Traversal on HDD:**
   - Calls `du -sh "$APP_DIR"` (`get_size_human`) to get human-readable source size.
   - Immediately calls `du -sk "$APP_DIR"` (`get_size_kb`) to get numeric size in KB.
   - For applications with massive file counts (e.g. Nextcloud, MariaDB, Photogallery, Docker), each `du` command recursively inspects tens of thousands of inodes on mechanical HDDs, incurring severe disk I/O head seek latency.
2. **Duplicate Recursive Traversal on Target SSD:**
   - If the package folder exists on the target volume, it runs `du -sh "$TARGET_PATH"` followed by `du -sk "$TARGET_PATH"`.
   - Result: Up to **4 distinct recursive `du` process invocations per application** (up to ~100 `du` processes for 25 applications).
3. **Contrast with Fast Mount Checks:**
   - Inode verification (`stat -c %d:%i` in `is_app_bind_mounted`) executes in sub-milliseconds. Recursive `du` disk scanning accounts for >99% of total request execution time.
4. **All-or-Nothing Sweeps:**
   - Even when only a single application state changed (e.g., user clicked *Mount* or *Unmount* on one specific app), the entire list of 20+ packages is rescanned from scratch.
5. **Modal UI Blocking:**
   - The UI enforces `page.maskWindow('Validating configuration...')`, freezing the entire window.

---

### 1.3 Proposed Solutions

#### Approach A: Targeted Single-App Validation (Quick Win)
- **Concept:** `validate.cgi` already supports the parameter `app=PackageName` (`validate.cgi?act=get&target=/volumeX&app=nginx`).
- **Implementation:** Modify `page.validate(appName)` in `webman/mf_actions.js`. When triggered after `mount`, `unmount`, or `sync_back`, pass the active application name.
- **Expected Impact:** Response time drops from ~5–10s to **~50–100ms** for routine user actions.

#### Approach B: Backend Batching & Single-Pass Disk Usage
- **Concept:** Remove duplicate process spawns and calculate sizes in a single pass.
- **Implementation:**
  1. Query `du -sk` once per directory instead of running both `-sh` and `-sk`. Format bytes into human-readable strings (`12.5M`, `1.2G`) on the client side in JavaScript.
  2. Batch source directory queries: Run `du -sk /volume1/.@plugins/AppCentral/*` in one single shell command instead of executing a loop of subshells.
- **Expected Impact:** Cuts total execution time by at least 60–75%.

#### Approach C: Two-Tier Decoupling (Instant State vs. Async Sizes)
- **Concept:** Separate critical actionable state from informative metadata.
- **Implementation:**
  1. **Tier 1 (Instant Path, <50ms):** Query only mount status (`stat`) and target folder existence (`test -d`). Return immediately so the UI enables/disables `Mount`, `Unmount`, and `Sync back` buttons instantly.
  2. **Tier 2 (Background Path / Cache):** Query sizes asynchronously or serve them from a lightweight cache (e.g., `/tmp/mountfix_sizes.cache` with a 10–15 minute TTL), since package installation sizes do not fluctuate every second.
- **Expected Impact:** Eliminates perceived latency entirely when navigating the application.

#### Approach D: Non-Blocking Background UI Refresh & Optimistic Updates
- **Concept:** Keep the UI responsive while background checks run.
- **Implementation:**
  1. Replace `page.maskWindow('Validating configuration...')` with a subtle progress indicator (status bar text or grid header spinner).
  2. Apply **optimistic UI updates**: When `mount.cgi` responds with `{ success: true }`, update the ExtJS grid record in-memory immediately (`record.set('mounted', ...)`), without waiting for disk validation to complete.
- **Expected Impact:** Smooth, modern UX with zero UI freezing.

---

## 2. Safe "Delete Target" Workflow

> **Status:** **Implemented** (`0.0.0.131`–`0.0.0.134`: `webman/scripts/common.sh`, `webman/migrate.cgi`, `webman/mf_core.js`, `webman/mf_actions.js`, `tests/test_delete_target.sh`, `tests/test_ui_build.sh`) with multi-layer server-side safety guards, read-only `rsync --dry-run --itemize-changes` diff inspection, recovery-first *"Sync back & Delete target"* workflow, explicit confirmation checkbox modal (ADM `adm3.css` sprite markup) + server-side `confirm=<app>`, and audit logging.

### 2.1 Goal
Allow users to reclaim space on the target SSD volume by deleting `<target>/AppCentral/<app>` after reverting an application to `/volume1`, without risking accidental data loss.

### 2.2 Required Safety Guardrails
1. **Strict Pre-Conditions (UI + Server-Side):**
   - App must be **stopped** (verified server-side via `pids_using_paths`).
   - App must **not be bind-mounted** (`!is_app_bind_mounted`) and not listed in `etc/mounts.list`.
   - Target path must match `<targetVolume>/AppCentral/<validatedAppName>` (never parent dirs, never `MountFix`).
2. **Pre-Delete Diff Inspection:**
   - Before confirming deletion, run a read-only comparison (`rsync --dry-run --itemize-changes` / summary of newer or extra files on SSD vs. `/volume1` HDD) and show the result in the confirmation modal.
3. **Recovery-First Prompt:**
   - If differences exist, offer **"Sync back first, then delete"** alongside **"Delete target only"** and **"Cancel"**.
4. **Explicit Irreversible Confirmation:**
   - Clearly warn that deletion cannot be undone and require explicit confirmation (e.g. typing the application name) before invoking the `POST` delete endpoint.

---

## 3. HDD Wakeup & I/O Diagnostics ("What's Waking My HDD?")

> **Status:** **Implemented** as the **HDD Monitor** tab (`webman/mf_diskwatch.js`, `webman/diskwatch.cgi`, `webman/scripts/diskwatch.sh`, `tests/test_diskwatch.sh`) with duration presets `30s`–`12h` (`30s`, `1m`, `5m`, `10m`, `20m`, `30m`, `45m`, `1h`, `2h`, `3h`, `4h`, `6h`, `8h`, `12h`), selectable `Auto` / `iotop-static` (`1.31`) / `/proc/<pid>/io` collector, `st_dev` HDD vs. SSD attribution, and `Summary` + `Timeline` views.

### 3.1 Goal
Help the user identify **which processes or AppCentral packages are still reading/writing to mechanical HDD volumes** (e.g. `/volume1`) so they can either relocate those apps to SSD with MountFix or diagnose why drives fail to enter hibernation/standby.

### 3.2 Technical Approaches & Trade-offs

#### A. Process-Level I/O Collection (Two-Backend Strategy)
Both `/proc/<pid>/io` and `iotop` rely on Linux `CONFIG_TASK_IO_ACCOUNTING` and measure per-process storage I/O (`read_bytes` / `write_bytes`), **not** which disk/volume was hit.

1. **Zero-dependency default — `/proc/<pid>/io` delta sampling:**
   - Take two snapshots of `/proc/[0-9]*/io` (`read_bytes`, `write_bytes`, `cancelled_write_bytes`) separated by a short window (e.g. 3–5 seconds) and compute per-PID deltas in `awk`.
   - **Pros:** Zero external binaries, works out of the box on any ASUSTOR architecture, easy to test and maintain in POSIX `sh` + `awk`.
   - **Cons:** Misses very short-lived processes that start and exit between the two snapshots; does not report `%IO` wait.
2. **Bundled `iotop-static` (`x86-64`) backend:**
   - Because ASUSTOR ADM does not ship `iotop`, bundling a statically compiled `iotop-static` (e.g. `iotop-c` built statically for `x86-64`, matching `CONTROL/config.json`'s `architecture: "x86-64"`) inside the APKG (e.g. `bin/iotop-static`, with optional override via `/opt/sbin/iotop-static`) makes it work out of the box for all users.
   - Invoke it in non-interactive batch mode (e.g. `iotop-static -b -o -P -k -q ...`, adjusted to exact CLI flags of the compiled binary) and parse output with `awk`.
   - **Pros:** Uses Linux Netlink `taskstats` (accurate real-time rates, catches thread/process activity cleanly, reports `%IO` wait), works even when nothing extra is installed on the NAS.
   - **Cons:** Requires maintaining a reproducible build recipe for the static `x86-64` binary (and keeping `/proc/<pid>/io` as a zero-binary fallback).

*(Note: Classic `/proc/sys/vm/block_dump` was removed in Linux 5.15+, so it is not available on ADM 5.x kernels.)*

#### B. Critical Missing Piece: Attributing I/O to HDD vs. SSD
Neither `/proc/<pid>/io` nor `iotop` tells you **which volume** a process touched. To filter out SSD activity and pinpoint HDD culprits:
1. **Disk-level verification (zero wakeup):**
   - Check `/sys/block/<dev>/stat` (or `/proc/diskstats`) sector read/write deltas for the HDD RAID/member devices during the same sampling window to confirm physical HDD I/O actually occurred.
   - Check drive power state via `hdparm -C /dev/sdX` (or `smartctl -i -n standby`) — safe to run without waking sleeping drives.
2. **Per-PID device correlation via `st_dev`:**
   - Resolve the device ID of `/volume1` (`stat -c %d /volume1`).
   - For each PID with non-zero I/O delta, inspect `/proc/<pid>/fd/*` and `/proc/<pid>/cwd` using `stat -L -c %d`.
   - **Key advantage with MountFix:** Files inside a bind-mounted AppCentral app report the **SSD's `st_dev`**, not `/volume1`'s `st_dev`, so relocated apps are automatically separated from real HDD access.
3. **AppCentral mapping:**
   - Match active HDD paths (`/volume1/.@plugins/AppCentral/<app>/...`) or process `cmdline` against installed AppCentral packages to highlight: *"This process belongs to `<app>`, which is currently on HDD — consider relocating it to SSD."*

### 3.3 Sampling Modes, Prototype Scripts & Safety Constraints
- **Reference prototypes:** Initial non-root shell observers are archived in `docs/prototypes/diskwatch/` (`diskwatch.sh`, `diskwatch2.sh`, `diskwatch3.sh`) — not packaged into the APKG (`build.sh` only packs `CONTROL/`, `webman/`, `etc/`).
  - **What to carry over:** Event-driven logging on `/proc/diskstats` changes, writing strictly to `tmpfs` (`/tmp`) so the observer never triggers HDD writes.
  - **What to improve when integrating into MountFix (runs as `root`):**
    1. Replace CPU-burn guessing (`/proc/*/stat`) with real per-PID I/O deltas (`/proc/[0-9]*/io` `read_bytes`/`write_bytes` or bundled `iotop-static`), keeping `D`-state detection as an extra signal.
    2. Dynamically detect rotational HDD block devices (`rotational == 1`) and their partitions/`md*` instead of hardcoding `sd[a-c][24]`.
    3. Initialize `prevhdd` *before* the loop so the first sample does not emit a false `HDD-ACTIVITY` event on idle/sleeping drives.
    4. Compute and store **deltas** (`+R / +W`) rather than raw cumulative boot counters.
- **Supported durations & adaptive intervals:**
  - Preset durations: `5s`, `30s`, `60s`, `300s` (5m), `600s` (10m), `1200s` (20m).
  - Short runs (`5 / 30 / 60s`): 1s sampling interval; longer background runs (`300 / 600 / 1200s`): 3s sampling interval with lock/PID/status JSON in `/tmp` (`tmpfs`), Start/Stop controls, and auto-stop timer.
- **UI Presentation:** A lightweight "HDD Activity Monitor" modal or tab showing:
  - Controls (`5s / 30s / 60s / 5m / 10m / 20m`, Start/Stop, progress `elapsed / total`), HDD power state (`standby` / `active/idle`), and total physical HDD read/write delta during the capture.
  - **Tab 1 — Summary (Top Culprits):** Aggregated per process (`Process / AppCentral`, `HDD Hits`, `Read/Write KB`, `D-state`, `Last Seen`, `Target Volume`, and a *"Still on HDD — can relocate"* badge for unmounted AppCentral packages).
  - **Tab 2 — Timeline:** Chronological list of actual HDD activity events (`HH:MM:SS | dev (+R/+W) | active processes`).
  - Badge indicating which collector ran (`iotop-static` vs `/proc/io`).

### 3.4 HDD Monitor v2: Wakeup Transitions, Network Client Attribution & Export

> **Status:** **Implemented** (`0.1.4`–`0.1.9`) — motivated by field investigations of open ADM browser tabs (`volume.cgi` short-lived CGI polling) and hidden macOS `nobrowse` SMB mounts (`dirty_writeback` 4 KB metadata flushes every ~30 min), both of which appear in `iotop-static` only as `(kernel/short-lived process)`.

1. **Real `standby -> active` wakeup detection (`wakeupCount` + `WAKE` badge + per-culprit `wakeups`):**
   - Tracks per-disk standby state across `hdparm -C` checks (read-only, never wakes sleeping drives, including ASUSTOR `standby(0x0)`), preserves mid-spinup transitions across periodic 60s refreshes, marks zero-block-I/O spin-ups as `(spin-up / SMART ioctl)`, and sorts Summary culprits by `Wakeups` first.
2. **Zero-HDD-I/O network client snapshot (`/proc/net/tcp` + `tcp6`):**
   - On each HDD I/O or wakeup event, parses `/proc/net/tcp` and `tcp6` in POSIX `awk` for `ESTABLISHED` and fresh `TIME_WAIT` (filtering out stale `TIME_WAIT` sockets older than `interval + 4s`) non-loopback clients on known NAS ports (`SMB` 445/139, `ADM-Web` from `/etc/nas.conf`, `SSH` from `/etc/nas.conf` `[Sshd]` + `/etc/ssh/sshd_config`, `DLNA` 8200, `NFS` 2049, `FTP` 21) and attaches deduplicated `Service(IP)` tags.
3. **UI Ergonomics & Client-Side Export:**
   - Widened the MountFix ADM window to 80% of the ExtJS desktop viewport width and height.
   - Balanced Timeline columns (`Time` fixed with `WAKE` badge and sequence sort toggle, `HDD Devices (+R/+W)` and `Active Processes` at `flex: 1` 50/50), raised the ring buffer cap to **2000** events (`Timeline (last 2000 of N)` truncation indicator + `HH:MM–HH:MM` capture window), added a **Wakeups only (Timeline)** filter, and added a resizable `760×600` **Timeline Event Details** modal on row double-click.
   - Added an in-browser **Export** menu (`JSON` full report, `CSV` Summary, `CSV` Timeline) using `Blob` downloads with zero NAS/HDD I/O, and ensured package stop/upgrade cleanly stops any active worker.

---

## 4. ARM / ARM64 ASUSTOR Platform Support

> **Status:** **Proposed (backlog — pending user demand / feedback).**

### 4.1 Goal
Allow installing MountFix on ARM-based ASUSTOR NAS models (especially 64-bit `arm64` devices running ADM 5.x, such as the 2- and 4-bay Drivestor / AS11 / AS33 series) where users either mix SATA SSD + HDD volumes or want the read-only **HDD Monitor** tab to diagnose drive wakeups.

### 4.2 Why Most of MountFix Already Works
- All core backend scripts, CGIs, and the ExtJS 4 UI are architecture-independent POSIX `sh`, `awk`, and JavaScript.
- **HDD Monitor (`webman/scripts/diskwatch.sh`) already has an automatic fallback:** `detect_io_collector()` probes `bin/iotop-static` by executing it and, when the binary is missing or incompatible with the host CPU, transparently falls back to the built-in zero-binary `proc-io` (`/proc/[0-9]*/io`) collector.

### 4.3 Packaging Options
1. **Single architecture-independent package (`"architecture": "any"` in `CONTROL/config.json`):**
   - Simplest change: one `MountFix_<ver>_any.apk` installs on `x86-64`, `arm64`, and older ARM models.
   - Uses bundled `bin/iotop-static` on `x86-64` and falls back to `proc-io` on ARM (optionally, a cross-compiled `aarch64` `iotop-static` binary could also be bundled and selected via `uname -m`).
   - **Must verify first:** confirm on a live `x86-64` ADM 5.x NAS that AppCentral allows upgrading an existing `x86-64` installation with an `any` package without errors.
2. **Per-architecture APKs in CI (`x86-64` + `arm64`):**
   - Extend `build.sh` and `.github/workflows/release.yml` to build and attach two `.apk` artifacts per GitHub Release: `MountFix_<ver>_x86-64.apk` (with `x86-64` `iotop-static`) and `MountFix_<ver>_arm64.apk` (either without `iotop-static` or with a cross-compiled `arm64` binary).
   - Preserves the exact `x86-64` architecture metadata for existing installations.

### 4.4 Caveats & Verification Needed
- **Entware dependency (`depends: ["entware"]`):** Verify `jq`, `rsync`, and `bash` availability and paths on ARM64 Entware.
- **Kernel I/O accounting:** Confirm `CONFIG_TASK_IO_ACCOUNTING` (`/proc/<pid>/io`) is enabled on Realtek/ARM64 ADM 5.x kernels (without it, HDD Monitor still tracks `/proc/diskstats` activity but cannot attribute KB/s per PID via `proc-io`).
- **Labeling:** Without physical ARM hardware for testing, mark ARM64 support as experimental / community-tested in `README.md` until verified by users.

---

## 5. Kernel VM Sysctl & Swappiness Modes

> **Status:** **Implemented** (`CONTROL/lib.sh`, `CONTROL/start-stop.sh`, `webman/scripts/common.sh`, `webman/mf_tweaks.js`, `webman/mf_actions.js`, `etc/mountfix.conf`, `tests/test_tweaks.sh`, `tests/test_lifecycle.sh`, `tests/test_ui_build.sh`) — 3-mode `swappinessMode` selector (`default`, `low_swap`, `emergency` with Docker cgroup v1 `memory.swappiness` sync), immediate Apply + `jq`-free boot persistence, backward-compatible `enableSysctlTuning` fallback, and live `vfs_cache_pressure` / Docker cgroup telemetry.

### 5.1 Field Findings (`swappiness=0` & Docker cgroups)
- **Observation:** With MountFix's current `sysctl` defaults (`vm.swappiness=1`, `vm.vfs_cache_pressure=10`), idle process pages (e.g. `homepage` Next.js, `defenderd`, `python3.14`) still get pushed into HDD swap (`/dev/md126`) during page-cache spikes despite >11 GB available RAM. Later access to those apps reads from `/dev/md126` and wakes sleeping HDDs.
- **Docker cgroup v1 quirk:** Setting global `vm.swappiness=0` does **not** propagate to already-created container cgroups under `/sys/fs/cgroup/memory/docker/*` (which stay at `1`). Applying `0` to `/sys/fs/cgroup/memory/docker/memory.swappiness` and all existing `docker*/memory.swappiness` was required to stop container processes (`glances` / `python3.14`) from leaking into `/dev/md126`.
- **Live test on NAS (manual `root` override, no plugin changes yet):**
  - `sysctl -w vm.swappiness=0` (emergency-only swap on kernel 6.6) + Docker cgroup `memory.swappiness=0`
  - `sysctl -w vm.vfs_cache_pressure=100` (reclaim dentry/inode cache before pushing anonymous pages to swap)

### 5.2 Proposed UX: User-Selectable Swappiness Mode (in **Tweaks** Tab)
Instead of a single hardcoded sysctl checkbox, let users choose a **Swappiness / VM Memory Mode** (applied only on **Apply**, persisted in `mountfix.conf` and `CONTROL/start-stop.sh`), with a short 1–2 sentence inline hint for the selected option and full documentation in the main Help:
1. **ADM Default (Off)** — Leave kernel `vm.swappiness` and `vm.vfs_cache_pressure` untouched (ADM defaults).
2. **Low Swap (`swappiness=1`, `vfs_cache_pressure=10`)** — Current MountFix behavior; keeps metadata cached longer while still allowing minor swap usage under page-cache pressure.
3. **Emergency Only / Anti-HDD-Wakeup (`swappiness=0`, `vfs_cache_pressure=100` + Docker cgroups)** — Strongly prevents anonymous pages (including Docker containers) from touching HDD swap `/dev/md126` unless RAM + cache are truly exhausted.

- **Follow-up once live test is confirmed stable (`cat /proc/swaps` stays at `0`):**
  - Implement in `CONTROL/start-stop.sh`, `webman/tweaks.cgi`, `webman/scripts/common.sh`, `etc/mountfix.conf`, the **Tweaks** tab (`webman/mf_tweaks.js`), `README.md`, and `tests/test_tweaks.sh` / `tests/test_lifecycle.sh`.

---

## 6. Dedicated "Tweaks" Tab (UI Restructuring)

> **Status:** **Implemented** (`webman/mf_tweaks.js`, `webman/tweaks.cgi`, `webman/mf_core.js`, `webman/mf_actions.js`, `tests/test_tweaks.sh`, `tests/test_ui_build.sh`) — dedicated **Tweaks** tab (`App Relocation` | `Tweaks` | `HDD Monitor`) with Apply-only workflow, isolated cross-tab config persistence, live CPU/VM telemetry, and relocated `enableSysctlTuning` control.

### 6.1 Problem Statement
The main **MountFix** tab's `Options` fieldset is becoming crowded as system-level tuning features grow (VM sysctl / swappiness modes, CPU frequency governor, future swap/ZRAM tuning). Keeping everything on the primary relocation screen hurts readability and risks ExtJS layout clipping in ADM 5.1.5.

### 6.2 Proposed Layout
- Introduce a dedicated **`Tweaks`** tab alongside the main AppCentral relocation tab and **HDD Monitor**.
- Move all kernel/runtime tuning controls into **`Tweaks`** (grouped into clean fieldsets: **Memory & Swap**, **CPU Frequency Governor**, etc.), leaving the main tab focused purely on target volume selection and AppCentral mount/relocation operations.
- **Consistent interaction contract:**
  - All tweak controls are staged locally in the UI and take effect **only when clicking `Apply`**.
  - Each selector displays a concise **1–2 sentence inline description** of the currently selected mode, with a link/reference to the **main Help** for full technical details and trade-offs.
  - Show live read-only status next to each tweak (e.g., active governor + MHz, current `vm.swappiness` / swap usage) so users can verify the runtime effect immediately.

---

## 7. CPU Frequency Governor Selector (`performance` / `schedutil` / `conservative`)

> **Status:** **Implemented** (`CONTROL/lib.sh`, `CONTROL/start-stop.sh`, `webman/scripts/common.sh`, `webman/tweaks.cgi`, `webman/mf_tweaks.js`, `etc/mountfix.conf`, `tests/test_tweaks.sh`, `tests/test_ui_build.sh`) — exposes `performance (ADM Default)`, `schedutil (Recommended)`, and `conservative` with dynamic `scaling_available_governors` gating, live per-core MHz readout, immediate Apply, and `jq`-free boot persistence.

### 7.1 Motivation & Field Findings
- Auditing the ADM 5.1 kernel `.config` and live NAS revealed `CONFIG_CPU_FREQ_DEFAULT_GOV_PERFORMANCE=y` with `intel_pstate` running in `passive` (`intel_cpufreq`) mode.
- As a result, all 4 Celeron J4105 cores remain pinned around `~2.40 GHz` (near 2.5 GHz max turbo) even during light idle activity. Switching to `schedutil` immediately dropped idle clocks to `~1.63–1.79 GHz` (and lower toward `800 MHz` in quiet periods) while keeping instant turbo ramp-up under load.

### 7.2 Supported Modes (Radio Buttons or Dropdown)
Expose only the 3 NAS-appropriate governors (intentionally excluding `powersave`, which locks CPUs to `800 MHz` under `intel_pstate=passive` and severely degrades responsiveness, as well as `userspace` and legacy `ondemand`):

1. **`performance` *(ADM Default)*** — Keeps CPU cores near maximum clock speed at all times for maximum responsiveness, at the cost of higher idle temperatures and power draw.
2. **`schedutil` *(Recommended)*** — Modern kernel scheduler-driven scaling: lowers clocks when idle and ramps to full turbo in sub-milliseconds under load. Best balance of responsiveness, thermals, and power.
3. **`conservative`** — Gradually steps clock speeds up and down rather than jumping straight to maximum. Lowest power/thermal profile among dynamic modes, with slightly slower ramp-up on short bursts.

### 7.3 UX & Backend Requirements
- **UI (inside the `Tweaks` tab):** Radio group or dropdown with `(ADM Default)` clearly marked on `performance`, a **1–2 sentence inline explanation** updating for the selected option, full comparison in the **main Help**, and live readout of active governor + per-core frequency (`scaling_cur_freq`).
- **Apply-only behavior:** Changing the selection in the UI does nothing until the user clicks **`Apply`**.
- **Persistence & Safety:**
  - Persist selection in `etc/mountfix.conf` (defaulting to `performance` / unchanged) and apply on `CONTROL/start-stop.sh start` across `/sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_governor`.
  - Detect available governors dynamically from `scaling_available_governors` and gracefully disable/hide unsupported options on NAS models or kernels that use a different `cpufreq` driver (e.g. `intel_pstate` active mode or ARM).
