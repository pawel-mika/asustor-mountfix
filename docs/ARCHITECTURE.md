# MountFix Technical Architecture

This document describes the internal architecture, IPC mechanisms, and data flows of MountFix for ASUSTOR ADM.

---

## 1. Data Migration & Sync-Back Flow

MountFix allows copying and synchronizing application directories between the default storage volume (`/volume1/.@plugins/AppCentral/<app>`) and designated target volumes (such as fast NVMe/SSD storage at `/volumeX/AppCentral/<app>`).

Two primary transfer directions exist:
1. **Migration (HDD -> SSD):** Copies application data from `/volume1` to the target volume before establishing a bind-mount. When overwriting an existing target directory (`force=1`), runs in mirror mode (`--delete`) after explicit user confirmation.
2. **Sync-Back (SSD -> HDD):** Mirrors application data from the SSD volume back to the original `/volume1` storage (`--delete`) before maintenance, uninstallation, or volume restructuring, after explicit user confirmation.

### 1.1 Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant FE as Frontend (mf_actions.js)
    participant CGI as migrate.cgi
    participant Script as common.sh
    participant Lock as Mutex (/tmp/mountfix.lock)
    participant Rsync as Detached Background rsync
    participant Pipe as Temp FIFO (mktemp -d)
    participant Status as File (/tmp/mountfix_transfer.status)

    User->>FE: Click "Copy to Target" / "Sync Back"
    FE->>CGI: POST migrate.cgi?act=migrate|sync_back&app=...&target=...
    CGI->>Script: start_app_transfer() or start_app_sync_back()
    
    Script->>Script: Run safety checks (is_app_bind_mounted, ensure_app_not_busy, target_exists)
    Script->>Lock: acquire_transfer_lock() (atomic mkdir + stale-PID check)
    Script->>Pipe: mktemp -d + mkfifo progress.pipe
    Script->>Status: _write_status_atomic(): "<app>\n0% | Starting ..."
    Script->>Rsync: Detached subshell (</dev/null >/dev/null 2>&1 &)
    Script-->>CGI: Return immediately: {"success": true, "message": "..."}
    CGI-->>FE: HTTP 200 JSON Response
    
    par Async Unbuffered Progress & Rsync Run
        Rsync->>Rsync: detect_rsync_flags() (-aH --numeric-ids [+ -A -X --outbuf=N])
        Rsync->>Pipe: Stream rsync --info=progress2 output (CR \r)
        Script->>Status: _stream_rsync_progress() (unbuffered tr CR->LF + POSIX read) >> status_file
        Rsync-->>Script: wait $rsync_pid (exit code)
        Script->>Status: invalidate_sizes_cache() + _write_status_atomic(): "DONE | 100% | Completed" or "ERROR | ..."
        Script->>Pipe: trap EXIT: rm -rf temp dir
        Script->>Lock: trap EXIT: release_transfer_lock()
    and Frontend Polling Loop (200ms initial, then 500ms)
        loop Polling (monitorMigrationStatus)
            FE->>CGI: GET migrate.cgi?act=status
            CGI->>Script: get_transfer_status_json()
            Script->>Status: Read app (line 1), last non-empty line, lock PID
            Script-->>CGI: Return {"app": "...", "state": "running|done|error", "progress": XX, "lastLine": "...", "pid": N}
            CGI-->>FE: HTTP 200 JSON Response
            FE->>FE: Update modal mask & persistent footer #statusInfo ("Copying <app>: XX% (rate)")
        end
    end

    FE->>FE: Detect state === "done" (or "error")
    FE->>FE: stopMigrationMonitor(), unmaskAll(), call validate(app)
    FE->>User: Display completion or error status
```

---

## 2. IPC & Progress Tracking Mechanism

### 2.1 Temporary Files and Paths

All transient IPC and lock paths live under `${TMPDIR:-/tmp}` (overridable via environment variables in tests):

| File Path | Type | Purpose |
| :--- | :--- | :--- |
| `/tmp/mountfix_transfer.status` | Plain Text | Atomically updated status file holding the app name, live rsync progress lines, and final `DONE` / `ERROR` marker. |
| `/tmp/mountfix_sizes.cache` | Plain Text (`tmpfs`) | Atomic 10-minute TTL cache of batched `du -sk` source/target sizes for `validate.cgi?mode=sizes`; invalidated on completed transfer/delete or bypassed via `refresh=1`. |
| `/tmp/mountfix.lock/` | Directory Mutex | Atomic global transfer lock (`mkdir`) containing `pid` and `owner` files, with stale-PID recovery. |
| `/tmp/mountfix_xfer.XXXXXX/progress.pipe` | Temp FIFO (`mktemp -d`) | Per-transfer named pipe capturing `rsync` stdout/stderr; removed automatically on subshell `EXIT`. |
| `/tmp/mountfix_mount.XXXXXX`, `/tmp/mountfix_umount.XXXXXX` | Temp File (`mktemp`) | Per-call stderr capture for `mount --bind` and `umount`; removed immediately after reading. |

### 2.2 Non-Blocking Subshell & Unbuffered Progress Streaming

1. **Detached Background Execution:** `_launch_rsync_transfer()` redirects all standard descriptors on the background subshell (`( ... ) </dev/null >/dev/null 2>&1 &`) and ignores `SIGHUP` (`trap '' HUP`), so `migrate.cgi`'s `$(...)` command substitution and `lighttpd` return immediately instead of blocking until `rsync` finishes.
2. **Unbuffered CR → LF Normalization:** `rsync --info=progress2` emits carriage returns (`\r`), not newlines (`\n`), to update progress in place. When supported, `detect_rsync_flags()` adds `--outbuf=N` (unbuffered — `--outbuf=L` would buffer `\r` lines until exit), and `_stream_rsync_progress()` converts `\r` to `\n` without pipe block-buffering stalls (`stdbuf -i0 -o0 tr '\r' '\n'`, BSD `tr -u`, or BusyBox `tr`'s unbuffered syscalls piped into a POSIX `while IFS= read -r` loop).

### 2.3 Status File Lifecycle

The status file (`/tmp/mountfix_transfer.status`) follows a two-part layout:
- **Line 1:** Target application name (e.g., `Nextcloud`).
- **Subsequent lines / Last non-empty line:** Ongoing rsync progress lines or final state marker.

1. **Initialization (atomic write via `_write_status_atomic`):**
   ```text
   Nextcloud
   0% | Starting transfer...
   ```
2. **In-Flight Updates:** Continuous flushed progress lines appended from `_stream_rsync_progress < "$pipe" >> "$STATUS_FILE"`, e.g.:
   ```text
   Nextcloud
   10,485,760   15%   12.50MB/s    0:00:05
   25,165,824   36%   14.20MB/s    0:00:03
   ```
3. **Completion or Failure (atomic write *after* `wait "$rsync_pid"`):**
   ```sh
   if [ "$rsync_status" -eq 0 ]; then
       _write_status_atomic "$app_name" "DONE | 100% | Completed"
   else
       _write_status_atomic "$app_name" "ERROR | ${fail_prefix} (exit code: ${rsync_status})"
   fi
   ```

### 2.4 Status Extraction (`get_transfer_status_json`)

When `migrate.cgi?act=status` is invoked, `get_transfer_status_json()` in `webman/scripts/common.sh`:
- Returns `{"progress": 0, "state": "idle", "status": "idle", "pid": null}` if `$STATUS_FILE` does not exist.
- Reads line 1 (`app`) and the last non-empty line via `awk 'NF { line = $0 } END { print line }'`.
- Derives an explicit `state` from the last line prefix: `"DONE |"*` → `"done"` (`progress: 100`), `"ERROR |"*` → `"error"`, otherwise `"running"`.
- Reads `$TRANSFER_LOCK_DIR/pid` and includes it as `"pid"` only if the process is alive (`kill -0`), else `null`.
- Extracts the last percentage match with POSIX `awk` and emits a JSON-escaped response:
  ```json
  {"app": "Nextcloud", "state": "running", "progress": 36, "lastLine": "25,165,824   36%   14.20MB/s    0:00:03", "pid": 12345}
  ```

### 2.5 Frontend Polling (`mf_actions.js`)

Communication between backend and frontend relies on periodic **HTTP GET polling** rather than WebSockets or Server-Sent Events (SSE) to ensure full compatibility with ADM's lighttpd/CGI environment.

- **Trigger:** Method `page.monitorMigrationStatus(actionLabel, callbackOnComplete)`.
- **Interval:** Chained `setTimeout()` (`200 ms` initial poll, then `500 ms`; prevents overlapping in-flight requests) stopped via `stopMigrationMonitor()` on completion, error, or window `beforeclose`.
- **UI Feedback:** Updates both the active mask text (`updateMaskMessage()`) and the persistent footer `#statusInfo` (`persist: true`) with live percentage and optional transfer rate (`Copying <app>: 42% (14.20MB/s)`).
- **Termination Conditions:**
  - `state === 'error'` or `lastLine` contains `"ERROR"`: Stops polling, unmasks UI, displays error message.
  - `state === 'done'` (matching the active app): Stops polling, unmasks UI, shows completion status, runs targeted `validate(app)`, and triggers `callbackOnComplete`. Reaching `100%` while `state === 'running'` does **not** terminate early.
  - AJAX failure / network error: Stops polling, unmasks UI, alerts the user.

---

## 3. Safety Guardrails & Pre-conditions

Data transfer and mount operations enforce strict server-side safety constraints to prevent data corruption or filesystem conflicts:

1. **Unmounted Prerequisite (`is_app_bind_mounted`):**
   - Migration and sync-back are immediately rejected if the application is currently bind-mounted. The application must be unmounted before any transfer.
2. **Server-Side Busy-Process Guard (`ensure_app_not_busy`):**
   - `start_app_transfer`, `start_app_sync_back`, `mount_app`, and `unmount_app` all run `pids_using_paths` against both `/volume1/.@plugins/AppCentral/<app>` and `<target>/AppCentral/<app>` and reject the operation if any running process holds files, `cwd`, `root`, `exe`, or `maps` under either path.
3. **Atomic Single-Transfer Mutex (`acquire_transfer_lock` / `release_transfer_lock`):**
   - Uses atomic `mkdir /tmp/mountfix.lock` (storing `pid` and `owner` token) so only one transfer runs at a time, replacing loose substring `pgrep` matching. Stale locks from dead processes are detected via `kill -0` and recovered automatically; live locks are released on subshell `EXIT` via `trap`.
4. **Safe `rsync` Flags & Mirror Mode (`detect_rsync_flags`):**
   - Uses `-aH --numeric-ids` (archive, hard links, numeric UIDs/GIDs) and probes both `rsync --version` and a live `--dry-run` against the source/destination filesystems before enabling `-A` (ACLs) and `-X` (extended attributes, required by Docker `overlay2`), plus `--outbuf=N` when supported.
   - Unsafe `-u` (mtime-only update) is removed. Both directions use unified trailing-slash app paths (`"$src/" "$dst/"`) so `--delete` can never touch sibling apps.
   - Sync-back always runs with `--delete`; Copy-to-Target adds `--delete` when `force=1`.
5. **Collision Detection & Explicit Confirmation:**
   - If the target directory already exists and contains files during Copy-to-Target, the backend halts and returns `{"success": false, "target_exists": true}` unless called with `force=1`.
   - The frontend displays explicit modal confirmations warning about mirror mode (`--delete`) before forced Copy-to-Target, standalone Sync-back, and Unmount & Sync-back.

---

## 4. Boot & Shutdown Bind-Mount Lifecycle (`S02MountFix` / `K02MountFix`)

ADM registers `CONTROL/start-stop.sh` at boot/stop priority `2` (`/usr/local/etc/init.d/S02MountFix` and `K02MountFix`):
- **Boot order (`rcS.pluginsfs`):** `S02MountFix` runs *before* relocated applications (`S20download-center`, `S50minidlna`, `S50photogallery`, `S52entware`, `S65docker-ce`).
- **Shutdown order (`rcK.pluginsfs`, sorted with `sort -r`):** `K80…` → `K52entware` → `K35docker-ce` → … → `K02MountFix`, followed later by built-in system services (`sshd` and `S21stormand`).

### 4.1 `jq`-Free Configuration (`etc/mounts.list`)

Because `S02MountFix` starts before `S52entware` (and `K02MountFix` stops after `K52entware` removes `/opt/bin`), boot and shutdown scripts cannot depend on Entware's `jq`:
- `etc/mountfix.conf` remains the JSON source of truth for the ExtJS UI.
- `generate_mounts_list()` (in `CONTROL/lib.sh`) validates `targetVolume` (`^/volume[0-9]+$`) and each selected package name, and atomically writes `etc/mounts.list` (`<targetVol>/AppCentral/<app>:/volume1/.@plugins/AppCentral/<app>`, one entry per line).
- `etc/mounts.list` is regenerated automatically on every UI config save (`save_mountfix_config`) and during package `install`/`upgrade` (`CONTROL/post-install.sh`).
- At boot/shutdown, `get_mount_configs()` reads `etc/mounts.list` using pure POSIX `sh` (`while IFS=: read -r src tgt`).

### 4.2 Safe & Fast Unmount Strategy (`do_stop`)

ADM enforces a 60-second per-script shutdown timeout (`/etc/script/script_trap.sh`), and `S21stormand stop` requires all cross-volume bind mounts between `/volume2` and `/volume1` to be detached cleanly before volumes can unmount:

0. **Worker Stop (`stop_diskwatch_if_running`):** Stops any active **HDD Monitor** background worker (`webman/scripts/diskwatch.sh`) before handling mounts (also executed in `CONTROL/pre-install.sh` during package `upgrade`).
1. **Target Discovery (`collect_stop_entries`):** Combines configured entries from `mounts.list` with any live `/volume1/.@plugins/AppCentral/<app>` bind mounts discovered directly from `/proc/mounts`, deduplicated and reversed (`sed -n '1!G;h;$p'`).
2. **`umount`-First Fast Path:** Attempts a plain, non-lazy `umount "$tgt"` first. Idle directories unmount in `~0.01 s` without scanning `/proc`; busy mounts immediately return `EBUSY` with no side effects (lazy `umount -l` and filesystem-wide `fuser -m` are never used).
3. **Per-Path Holder Inspection (`pids_using_paths`):** Only when `umount` fails with `EBUSY`, scans `/proc/[0-9]*/{cwd,root,exe,fd/*,maps}` for exact path prefix matches on `$tgt` and `$src`, formatting holders as `pid(comm)` within a shared wall-clock budget (`STOP_MAX_SECONDS=12`).
4. **Context-Aware Handling (`/var/log/halt-action`):**
   - **Normal runtime (AppCentral stop / disable / upgrade — `halt-action` empty):** Never sends signals to running processes; logs a warning and leaves busy mounts intact so running services (e.g., Docker) continue uninterrupted.
   - **System `REBOOT` or `SHUTDOWN` (`halt-action` contains `REBOOT`/`SHUTDOWN`):** Sends `SIGTERM` (2 s grace) followed by `SIGKILL` (1 s) *only* to the exact per-path PIDs still holding the mount (e.g., lingering SSH `tmux`/`bash` sessions on `entware`), then performs a clean `umount` so `stormand` shuts down cleanly.

### 4.3 Observability & Logging

- **Persistent Log:** Every `start`/`stop` action logs timestamped entries to `/usr/local/AppCentral/MountFix/var/mountfix.log` (automatically rotated when exceeding 500 lines).
- **ADM System Event Log:** Warnings (such as skipped busy mounts or shutdown `SIGTERM` cleanup) are also emitted to ADM's system log via `/usr/sbin/syslog --log 0 --level 1 --user SYSTEM --event "[MountFix] ..."`.

### 4.4 Shared Library (`CONTROL/lib.sh`)

`CONTROL/lib.sh` is the single POSIX/BusyBox `ash` library sourced by `CONTROL/start-stop.sh`, `CONTROL/post-install.sh`, `CONTROL/pre-uninstall.sh`, and `webman/scripts/common.sh`. It holds path builders, validators (`validate_app_name`, `validate_target_volume`, `validate_mount_pair`, `is_protected_app` — `MountFix` can never be relocated, `validate_cpu_governor`, `validate_swappiness_mode`), `is_mounted`, `is_app_bind_mounted`, `pids_using_paths`, `json_escape`, `is_sysctl_tuning_enabled`, swappiness/VM helpers (`get_configured_swappiness_mode`, `apply_docker_cgroup_swappiness`, `apply_swappiness_mode_value`), CPU governor helpers (`get_configured_cpu_governor`, `is_cpu_governor_available`, `apply_cpu_governor_value`), and the `mounts.list` helpers. Paths are overridable by environment variables (`MF_ROOT`, `CONFIG_FILE`, `PROC_ROOT`, `DIR_VOL1`, `CPU_SYS_DIR`, `CGROUP_MEM_DIR`, `SYSCTL_BIN`, …) so tests run against temp dirs.

### 4.5 CGI Security & Response Contract

- ADM's `lighttpd` does **not** authenticate `apps/MountFix/*.cgi`, so every CGI calls `require_adm_session()` first. It runs ADM's own `/usr/webman/portal/apis/admin.cgi` locally with `act=get-nonstop&sid=<sid>` and fails closed unless ADM answers `"success": true` (valid administrator session).
- Mutating actions (`config.cgi?act=set`, `tweaks.cgi?act=apply`, `mount.cgi?act=mount|unmount`, `migrate.cgi?act=migrate|sync_back|delete_target`, `diskwatch.cgi?act=start|stop`) enforce `REQUEST_METHOD=POST` via `require_post_method()`; read-only actions (`act=get`, `act=status`, `act=delete_preview`) accept `GET`.
- `mount_app` and `unmount_app` atomically sync `etc/mountfix.conf` and `etc/mounts.list` (`update_mountfix_app_config`), and `validate.cgi` supports two-tier loading (`mode=fast` for instant `< 50 ms` mount/config state with zero `du`, and `mode=sizes` for cached/batched `du -sk` sizes via `/tmp/mountfix_sizes.cache` with 10-minute TTL and `refresh=1` bypass, while defaulting to backward-compatible `mode=full`).
- **Two-Tier Validation & Optimistic UI (`IDEAS.md` §1 C / D.2):** On full sweeps, `mf_actions.js` issues `mode=fast` first (unlocking action buttons as soon as mount/config state arrives) and immediately follows with a non-blocking `mode=sizes` request guarded by a monotonic `_validateSeq` counter. A **Refresh** button (`#btnRefresh`) next to the volume selector forces `refresh=1`. Successful `mount`, `unmount`, and `delete_target` responses update the ExtJS grid record optimistically before running silent background reconciliation.
- All responses go through `send_json` / `send_json_error` (`Content-Type: application/json`, escaped strings). Unknown `act` returns `{"success": false, "error": "Invalid action"}`.
- `save_mountfix_config` accepts `{targetVolume, selectedApps:[{name}], enableSysctlTuning, swappinessMode, cpuGovernor}` with a valid volume, existing non-protected packages, optional boolean `enableSysctlTuning`, optional `swappinessMode` (`default|low_swap|emergency`), and optional `cpuGovernor` (`performance|schedutil|conservative`). When tweak keys are omitted by the **App Relocation** tab, existing values in `mountfix.conf` are preserved (defaulting to `false` / `"default"` / `"performance"`, with legacy `enableSysctlTuning: true` mapping to `"low_swap"`). Conversely, `save_mountfix_tweaks` preserves `targetVolume` and `selectedApps` and keeps `enableSysctlTuning` synchronized with `swappinessMode`.
- ADM's `AS.ARC.ajax` calls `failure(json)` whenever the top-level `success` is `false`; the UI reads `json.result.target_exists` / `json.result.error` there.
- Volume detection (`get_volume_rotational`) resolves SATA (`sdd4` → `sdd`) and NVMe/MMC (`nvme0n1p1` → `nvme0n1`) partitions, and `get_volumes_json` uses `df -Ph`.

### 4.6 ADM ExtJS UI Integration Notes (Verified on ADM 5.1.5)

- **Titlebar Help Icon:** Pass `exTitleButtons: [{ cls: 'x-tool-question', tooltip, handler }]` to `desktop.createWindow()` (do **not** pass `tools`, which bypasses `AS.ARC.appWindow.createExtraHeaderButtonsConfig`, and do not attach custom `listeners` to the button item).
- **Window Lifecycle Listeners & Scrollbars:** Attach `afterrender`/`beforeclose` via `this.win.on(...)` *after* `desktop.createWindow()` returns — passing `listeners` in the config object overwrites `AS.ARC.appWindow.prototype.listeners` (PerfectScrollbar management on `.x-panel-body`, resize updates, and click-to-focus). Do not call `Ps.initialize(win.body.dom)` manually.
- **AJAX Failure Delivery:** Always pass `enableFailureReturn: true` to `AS.ARC.ajax(...)` so HTTP 5xx, network errors, and timeouts invoke the `failure` handler and unmask `maskStack`.
- **Dialogs:** Use `AS.ARC.msgWindow` for short confirmations/warnings and `createSubWindow(cfg)` (`AS.ARC.subWindow` with `win.resizable = true` set after construction, containing a single `xtype: 'asPanelTop10'` item — **never** `layout: 'fit'`, which overlaps the 60px footer under `adm3.css`, and never explicit `width` on `fbar` buttons) for scrollable modals like *MountFix Quick Guide*, *Delete Target Copy*, or *Timeline Event Details*. Note: ADM's `adm3.css` globally sets `input[type="checkbox"] { display: none; }` and draws its themed 16×16 sprite on `input[type="checkbox"] + label span`, so checkboxes inside raw HTML panels must use `<input type="checkbox" id="..."><label for="..."><span></span><div>...</div></label>` (only one empty `<span>` inside `<label>`).
- **Non-Blocking Validation Guard:** `validate()` tracks in-flight requests via `_validatingCount` and disables the five **Options** action buttons (`Copy to target`, `Mount`, `Unmount`, `Sync back`, `Delete target`) while validation is running, keeping the window scrollable/responsive without allowing actions on stale state.
- **Safe Delete Target (`act=delete_preview` / `act=delete_target`):** Enforces multi-layer server-side pre-conditions (`ensure_delete_target_allowed` — forbids `/volume1`, symlinks, missing `/volume1` fallback copy, active mounts/submounts, boot config entries, AppCentral `enabled=true`, and busy PIDs), previews SSD vs. HDD differences via `rsync --dry-run --itemize-changes --delete`, offers recovery-first *Sync back & Delete target* when differences exist, requires explicit UI confirmation checkbox + server-side `confirm=<app>`, deletes via filesystem-bounded `find -xdev -depth -delete` under `/tmp/mountfix.lock`, and appends an audit entry to `var/mountfix.log`.

---

## 5. HDD Activity Monitor (`diskwatch.cgi` / `diskwatch.sh`)

MountFix includes a read-only background observer (`webman/scripts/diskwatch.sh`, controlled by `webman/diskwatch.cgi` and rendered in the **HDD Monitor** tab via `webman/mf_diskwatch.js`) for diagnosing mechanical HDD wakeups:

- **Zero HDD footprint:** Lock (`/tmp/mountfix_diskwatch.lock`), work directory (`/tmp/mountfix_diskwatch.state`), and atomic JSON report (`/tmp/mountfix_diskwatch.status.json`) live exclusively in `tmpfs` (`/tmp`).
- **Dynamic HDD discovery:** Detects `rotational == 1` physical base disks, their partitions, rotational `md*` arrays, and all `/proc/mounts` mountpoints backed by those devices (including `/` on `md0` and `/volume1` on `md1`), while excluding NVMe/SSD and virtual devices.
- **Dual collector & adaptive intervals:** Supports `30s`–`12h` whitelisted durations (`1s` / `3s` / `5s` / `10s` intervals) and selectable `auto` / `iotop-static` (`bin/iotop-static`, `iotop-c 1.31` invoked with `-b -o -P -k -d <interval> -n 2 -q` under BusyBox `timeout`) / `proc-io` (`/proc/[0-9]*/io` deltas + `D`-state) collectors.
- **Attribution, wakeup correlation & JSON safety:** On physical `/proc/diskstats` deltas, active PIDs are correlated against HDD `st_dev` (capped at 32 non-virtual FDs with early exit) and checked against `etc/mounts.list` (`hdd_relocatable` vs `ssd_mounted` vs `system`). Per-disk `standby`/`sleeping` → `active/idle` transitions are tracked across `hdparm -C` checks (including zero-block-I/O `(spin-up / SMART ioctl)` wakeups), and concurrent non-loopback TCP clients (`SMB`, `ADM-Web`, `SSH`, `DLNA`, `NFS`, `FTP`) are snapshotted from `/proc/net/tcp` + `tcp6` while filtering out stale `TIME_WAIT` sockets older than `interval + 4s`. Status JSON is serialized directly in `awk -F'\t'` (preventing POSIX `IFS` tab-collapsing on empty `appName` fields) with a **2000**-entry timeline ring buffer, `jq -e` self-healing on read, and client-side `JSON` / `CSV` `Blob` export in `webman/mf_diskwatch.js`. Active workers are stopped automatically during `CONTROL/start-stop.sh stop` and `CONTROL/pre-install.sh` (`upgrade`).

---

## 6. Tweaks: CPU Frequency Governor & Swappiness Modes (`tweaks.cgi` / `mf_tweaks.js`)

MountFix isolates system-level tuning in a dedicated **Tweaks** tab (`webman/mf_tweaks.js`, backed by `webman/tweaks.cgi`, `webman/scripts/common.sh`, and `CONTROL/lib.sh`):

- **Dynamic capability detection & telemetry:** `get_tweaks_status_json()` reads `/sys/devices/system/cpu/cpu0/cpufreq/{scaling_governor,scaling_available_governors}`, per-core `scaling_cur_freq` (converted from kHz to MHz), `/proc/sys/vm/swappiness`, `/proc/sys/vm/vfs_cache_pressure`, `/proc/swaps`, and Docker cgroup v1 `memory.swappiness` counts under `/sys/fs/cgroup/memory/docker`. Only the 3 NAS-safe governors (`performance`, `schedutil`, `conservative`) and 3 swappiness modes (`default`, `low_swap`, `emergency`) are exposed; unsupported governors are disabled automatically in the UI and rejected server-side before modifying `mountfix.conf`.
- **Apply-only & `jq`-free boot persistence:** UI selections only update inline hints until the user clicks **Apply**, which persists `{cpuGovernor, swappinessMode, enableSysctlTuning}` (preserving `targetVolume`/`selectedApps`), immediately writes `scaling_governor` across all CPU policies, and applies `swappinessMode` via `sysctl` + Docker cgroup v1 `memory.swappiness` (`emergency` sets `0`; transitioning back to `default` restores ADM defaults, while staying in `default` is a no-op). On NAS boot, `CONTROL/start-stop.sh start` reads `cpuGovernor` and `swappinessMode` without `jq` (`get_configured_cpu_governor()`, `get_configured_swappiness_mode()` with legacy `enableSysctlTuning: true` → `low_swap` fallback) and reapplies them (never touching governors or sysctl on `stop`/shutdown).

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant FE as Frontend (mf_tweaks.js)
    participant CGI as tweaks.cgi
    participant Script as common.sh / lib.sh
    participant Conf as etc/mountfix.conf
    participant Sysfs as cpufreq / sysctl / Docker cgroup

    User->>FE: Open Tweaks tab (or click Refresh)
    FE->>CGI: GET tweaks.cgi?act=get&sid=...
    CGI->>Script: get_tweaks_status_json()
    Script->>Conf: Read cpuGovernor & swappinessMode (jq-free fallback)
    Script->>Sysfs: Read cpufreq, swappiness, vfs_cache_pressure, swaps, docker cgroups
    Script-->>CGI: config + runtime JSON
    CGI-->>FE: HTTP 200 JSON
    FE->>FE: Render live MHz/VM/Docker status & disable unsupported radios

    User->>FE: Select governor / swappiness mode, click Apply
    FE->>CGI: POST tweaks.cgi?act=apply&sid=...
    CGI->>Script: save_mountfix_tweaks(body)
    Script->>Script: validate_cpu_governor() + validate_swappiness_mode()
    Script->>Conf: Merge tweak keys (preserving targetVolume & selectedApps)
    Script->>Sysfs: apply_cpu_governor_value() -> cpu[0-9]*/cpufreq/scaling_governor
    Script->>Sysfs: apply_swappiness_mode_value() -> sysctl + docker*/memory.swappiness
    Script->>Script: get_tweaks_status_json()
    CGI-->>FE: HTTP 200 JSON (updated config + runtime)
    FE->>User: Refresh live status & show confirmation
```

---

## 7. Additional Architecture Topics

For full audit history, field findings, ADM 5.1.5 UI rules, and engineering proposals, see [docs/TECHNICAL-REVIEW.md](TECHNICAL-REVIEW.md), [docs/ADM-UI-GUIDELINES.md](ADM-UI-GUIDELINES.md), and [IDEAS.md](../IDEAS.md).

