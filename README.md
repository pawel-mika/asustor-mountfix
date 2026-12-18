# MountFix for ASUSTOR ADM

A custom ASUSTOR ADM plugin that transparently relocates AppCentral applications from the default `/volume1` HDD storage to a faster SSD/NVMe volume (e.g. `/volume2`) using Linux `mount --bind`.

---

## How It Works & Design Assumptions

ASUSTOR ADM always installs AppCentral packages under `/volume1/.@plugins/AppCentral/<app>` (with `/usr/local/AppCentral/<app>` symlinked there) and does not let users pick a different volume. When `/volume1` is a mechanical HDD, I/O-heavy applications such as `docker-ce`, `photogallery`, or `download-center` suffer from slow disk latency.

MountFix solves this without modifying ADM or reconfiguring applications:

1. **Copy to target** — `rsync` copies `/volume1/.@plugins/AppCentral/<app>` to `/volumeX/AppCentral/<app>`.
2. **Bind-mount** — `mount --bind /volumeX/AppCentral/<app> /volume1/.@plugins/AppCentral/<app>` overlays the SSD directory onto the original path. ADM and the app keep using their standard paths while all reads/writes hit the SSD.
3. **Boot & shutdown persistence** — ADM init scripts (`S02MountFix` / `K02MountFix`) automatically re-establish bind mounts at boot *before* relocated apps start and detach them cleanly at shutdown *after* apps stop.

Key assumptions:
- **SSD/NVMe target required for relocation:** The **App Relocation** tab detects block-device rotational flags (SATA/SAS RAID and NVMe/MMC) and blocks HDD volumes from being selected as relocation targets.
- **Useful on HDD-only NAS too:** Even if your NAS only has mechanical HDDs (no SSD volume), the read-only **HDD Monitor** tab is still useful for tracking which processes or AppCentral packages wake your drives from standby.
- **HDD fallback copy is preserved:** MountFix keeps the original `/volume1/.@plugins/AppCentral/<app>` directory underneath the bind mount. Use **Sync back** to mirror newer SSD data back to `/volume1` before reverting or changing disks.
- **Apps must be stopped before any operation:** Copy, Mount, Unmount, and Sync-back are only safe while the target application is stopped in AppCentral.

---

## Boot & Shutdown Integration (`S02MountFix` / `K02MountFix`)

ADM registers `CONTROL/start-stop.sh` at boot/stop priority `2`:

```text
Boot (rcS.pluginsfs):
  S02MountFix  ->  S20download-center  ->  S50minidlna / S50photogallery  ->  S52entware  ->  S65docker-ce

Shutdown (rcK.pluginsfs, reverse order):
  K80...  ->  K52entware  ->  K35docker-ce  ->  ...  ->  K02MountFix  ->  built-in services (sshd, S21stormand)
```

Because `S02MountFix` runs **before** `S52entware` (and `K02MountFix` runs **after** `K52entware` removes `/opt/bin`), the boot/shutdown path is completely **`jq`-free**:
- `etc/mountfix.conf` (JSON) is the UI source of truth.
- `etc/mounts.list` (`<src>:<tgt>` per line) is atomically generated on every UI save/mount/unmount and during package upgrade (`CONTROL/post-install.sh`), and read with pure POSIX `sh` at boot/shutdown.

### Runtime Stop/Upgrade vs. Real Reboot/Shutdown

MountFix distinguishes normal runtime stops from actual system power events via ADM's `/var/log/halt-action`:

- **Normal runtime (AppCentral Stop / Disable / Upgrade):** Cleanly stops any active **HDD Monitor** background capture worker, then attempts a plain, non-lazy `umount` for each bind mount. If an app is still running and holds files open, MountFix **never kills processes and never uses lazy `umount -l`** — it logs a warning with exact `pid(comm)` holders and leaves the mount intact so running services (e.g. Docker containers) continue uninterrupted.
- **Real system `REBOOT` or `SHUTDOWN`:** Unmounts idle apps in reverse order (~1 s). If lingering processes (such as an SSH `bash`/`tmux` session on `entware`) still hold a mount after the grace window, MountFix sends `SIGTERM` → `SIGKILL` **only to the exact per-path PIDs** found under `/proc` (never `fuser -k -m`) so ADM's `S21stormand` can cleanly unmount `/volume2` and `/volume1`.

---

## Features — What MountFix Does (and When)

| Feature | When It Runs | What It Does |
|---|---|---|
| **Copy to target** | User clicks **Copy to target** | Runs a detached background `rsync` (`-aH --numeric-ids` + auto-probed `-A`/`-X`/`--outbuf=N`) from `/volume1` to `<target>/AppCentral/<app>` with live `%` / transfer-rate progress in both the overlay and footer status bar. If the target folder already exists, prompts before running mirror mode (`--delete`). |
| **Mount** | User clicks **Mount** | Verifies no processes hold the app directory (`pids_using_paths`), executes `mount --bind`, atomically adds the app to `etc/mountfix.conf` and `etc/mounts.list`, and updates the UI optimistically before silent server reconciliation. |
| **Unmount** | User clicks **Unmount** | Prompts for **Unmount & Sync-back** (recommended) or **Unmount only**. Detaches the bind mount, atomically removes the app from `etc/mountfix.conf` and `etc/mounts.list`, and updates the UI optimistically. |
| **Sync back** | User clicks **Sync back** (or **Unmount & Sync-back**) | Mirrors `<target>/AppCentral/<app>/` back to `/volume1/.@plugins/AppCentral/<app>/` using `--delete` (after explicit confirmation) so the HDD copy becomes identical to the SSD copy. |
| **Delete target** | User clicks **Delete target** | Reclaims SSD space by permanently removing `<target>/AppCentral/<app>` only when the app is stopped, unmounted, and removed from boot config. Runs a read-only `rsync --dry-run` diff preview first, offers **Sync back & Delete target** when SSD differences exist, requires explicit checkbox confirmation (and server-side `confirm=<app>`), and refreshes volume free space. |
| **Two-tier validation & size cache** | On window open, volume change, **Refresh**, or after per-app actions | Tier 1 (`mode=fast`, `< 50 ms`, zero `du`) verifies mount/boot state via `stat -c %d:%i` and unlocks action buttons immediately, flagging any `configured != mounted` mismatch. Tier 2 (`mode=sizes`) populates disk usage in the background from a 10-minute `tmpfs` cache (`/tmp/mountfix_sizes.cache`) or a batched single-pass `du -sk` (at most 1 `du` per volume), with an on-demand **Refresh** button (`refresh=1`) and automatic invalidation after transfers or deletions. |
| **CPU Frequency Governor (Tweaks)** | Immediately on **Apply** in **Tweaks** tab & at boot (`start-stop.sh start`) | Selects between `performance` *(ADM Default)*, `schedutil` *(Recommended)*, and `conservative` (`cpuGovernor` in `etc/mountfix.conf`, default `performance`). Dynamically detects `scaling_available_governors`, displays live active governor and per-core MHz, applies to `/sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_governor` on **Apply**, and reapplies `jq`-free at NAS boot. |
| **Memory & Swap / Swappiness Modes (Tweaks)** | Immediately on **Apply** in **Tweaks** tab & at boot (`start-stop.sh start`) | Selects between **ADM Default (Off)** (`default`), **Low Swap** (`low_swap`: `vm.swappiness=1`, `vm.vfs_cache_pressure=10`, 60s dirty writeback), and **Emergency Only / Anti-HDD-Wakeup** (`emergency`: `vm.swappiness=0`, `vm.vfs_cache_pressure=100`, 60s dirty writeback, plus Docker cgroup v1 `memory.swappiness=0` sync) (`swappinessMode` in `etc/mountfix.conf`, default `default`, with automatic fallback from legacy `enableSysctlTuning`). Shows live `vm.swappiness`, `vfs_cache_pressure`, swap usage, and Docker cgroup sync telemetry. |
| **Uninstall guard** | Package uninstall (`CONTROL/pre-uninstall.sh`) | Scans `/proc/mounts` and **blocks real uninstalls** (`exit 1`) if any AppCentral bind mount is still active, listing the mounted apps (automatically skipped during package upgrades). |
| **HDD Activity Monitor** | User opens the **HDD Monitor** tab and clicks **Start** (`30s`–`12h`) | Runs a read-only background observer in `tmpfs` (`/tmp`) that tracks physical HDD `/proc/diskstats` deltas, detects `standby → active` drive wakeups via `hdparm -C` (without waking sleeping drives), attributes I/O to processes and AppCentral packages using `iotop-static` (or `/proc/<pid>/io` fallback) + `st_dev` correlation, snapshots concurrent TCP clients (`/proc/net/tcp`), and exports `JSON` / `CSV` reports in the browser. |
| **Security & logging** | Every CGI request & boot/shutdown | Every CGI verifies a valid ADM **administrator** session (`sid` via `admin.cgi`) and enforces `POST` on mutating endpoints. Boot/shutdown actions log to `var/mountfix.log` (auto-rotated) and emit warnings to ADM System Log. |

---

## What MountFix Does NOT Do

- **Does not stop or start applications for you.** You must stop and start applications manually in AppCentral.
- **Does not auto-sync-back** on shutdown, reboot, MountFix upgrade, or when you disable MountFix.
- **Does not delete target folders** on the SSD automatically when you unmount an app (use the explicit **Delete target** action after verifying the app works on `/volume1`).
- **Does not allow relocating `MountFix` itself** (blocked both in the UI and server-side).
- **Does not allow selecting HDD volumes** as migration targets.
- **Does not modify or restore `cpuGovernor` or `sysctl` on `stop`/shutdown.**

---

## User Guide & Rules (What You Can and Cannot Do)

### Relocating an Application (HDD → SSD)
1. Open **AppCentral** and **stop** the target application.
2. Open **MountFix** (**App Relocation** tab), select your SSD/NVMe **Target Volume**, and select the application row.
3. Click **Copy to target** and wait for `100%` completion.
4. Click **Mount** (this mounts the app immediately and saves it to boot configuration automatically).
5. Return to **AppCentral** and **start** the application.

![MountFix App Relocation tab](docs/images/app-relocation.png)

### Moving an Application Back to HDD (SSD → HDD)
1. Open **AppCentral** and **stop** the application.
2. Open **MountFix**, select the application, and click **Unmount**.
3. Choose **Unmount & Sync-back** so the latest SSD data is mirrored back to `/volume1`.
4. Return to **AppCentral** and **start** the application.
5. *(Optional)* Once verified on HDD, stop the app again and click **Delete target** in MountFix to inspect any remaining differences and reclaim SSD space.

---

## Tweaks — CPU Frequency Governor & Kernel Sysctl

The **Tweaks** tab consolidates optional kernel/runtime tuning settings with an **Apply-only** workflow (changing selections stages them locally and updates inline descriptions; nothing is saved or written to sysfs until you click **Apply**).

- **CPU Frequency Governor (`cpuGovernor`):**
  - **Live telemetry:** Shows the active governor and per-core frequencies (MHz) read from `/sys/devices/system/cpu/cpu[0-9]*/cpufreq/`.
  - **Supported modes:** Exposes only the 3 NAS-appropriate governors (`powersave`, `userspace`, and legacy `ondemand` are intentionally excluded; unsupported options are disabled automatically based on `scaling_available_governors`):
    - **`performance` *(ADM Default)*** — Keeps CPU cores near maximum clock speed at all times for maximum responsiveness, at the cost of higher idle temperatures and power draw.
    - **`schedutil` *(Recommended)*** — Modern kernel scheduler-driven scaling: lowers idle clocks and ramps to full turbo in sub-milliseconds under load.
    - **`conservative`** — Gradually steps clock speeds up and down rather than jumping straight to maximum; lowest power/thermal profile among dynamic modes, with slightly slower burst ramp-up.
  - **Persistence:** Clicking **Apply** writes the governor immediately to sysfs and persists it to `etc/mountfix.conf` so `S02MountFix` reapplies it `jq`-free on every NAS boot.
- **Memory & Swap (`swappinessMode`):**
  - **Live telemetry:** Displays active `vm.swappiness`, `vm.vfs_cache_pressure`, swap usage (MB), and Docker cgroup v1 `memory.swappiness=0` sync count (when Docker cgroups are present).
  - **Supported modes:**
    - **`ADM Default (Off)` (`default`)** — Leaves kernel `vm.swappiness`, `vfs_cache_pressure`, and writeback timers untouched on boot. When switching back to `default` via **Apply** from another mode, restores standard ADM defaults (`60` / `100` / `500` / `3000`, Docker cgroup `60`); staying in `default` while changing only CPU governor leaves manual `sysctl` overrides untouched.
    - **`Low Swap` (`low_swap`)** — Sets `vm.swappiness=1`, `vm.vfs_cache_pressure=10`, and 60s dirty writeback (`dirty_writeback_centisecs=6000`, `dirty_expire_centisecs=6000`). Keeps filesystem metadata cached longer while still allowing minor swap usage under page-cache pressure.
    - **`Emergency Only / Anti-HDD-Wakeup` (`emergency`)** — Sets `vm.swappiness=0`, `vm.vfs_cache_pressure=100`, 60s dirty writeback, and propagates `0` to existing Docker cgroup v1 hierarchies (`/sys/fs/cgroup/memory/docker/memory.swappiness` and `docker/*/memory.swappiness`) to stop containers from leaking anonymous pages into HDD swap `/dev/md126`.
  - **Persistence & backward compatibility:** Clicking **Apply** applies the mode immediately and persists `swappinessMode` (keeping legacy `enableSysctlTuning` synchronized) for `jq`-free boot application via `S02MountFix`. Existing configs with `enableSysctlTuning: true` and no `swappinessMode` automatically map to `low_swap`.

---

## HDD Monitor — Diagnosing HDD Wakeups & Disk I/O

The **HDD Monitor** tab helps you find out **which processes or AppCentral applications are still reading/writing to mechanical HDDs** (preventing disk hibernation/standby) and whether those apps can be relocated to SSD.

> **HDD-only NAS?** You do **not** need an SSD volume to use **HDD Monitor**. Even on a NAS with mechanical HDDs only, you can install MountFix and use this read-only tab to see which ADM services, background jobs, or AppCentral packages keep waking your drives from standby.

### How It Works
- **Read-only & zero HDD wakeups:** The background worker runs at low priority (`nice 10`) and keeps all locks, state files, and reports strictly in RAM (`tmpfs` under `/tmp`). Reading `/proc` and `/sys` never touches physical disks, and per-PID file-descriptor inspection runs *only* during samples where `/proc/diskstats` confirms physical HDD I/O occurred.
- **Duration presets (`30s`–`12h`):** Adaptive sampling intervals (`1s` for `30s`–`1m`, `3s` for `5m`–`20m`, `5s` for `30m`–`1h`, and `10s` for `2h`–`12h`) keep CPU usage low even on overnight captures. You can close MountFix or your browser while a long capture runs and reopen it later to view live progress or the finished report.
- **Selectable I/O collectors:**
  - **Auto (`iotop-static`)** *(recommended)*: Uses the bundled static `x86-64` `iotop-c 1.31` binary (via Linux Netlink `taskstats`) for very low CPU overhead, kernel-thread I/O (`jbd2`), and better detection of short-lived processes. Automatically falls back to `/proc/io` if unavailable or on non-`x86-64` architectures.
  - **`/proc/io (script)`**: Zero-dependency POSIX collector reading `/proc/<pid>/io` deltas + `D`-state.
- **HDD vs. SSD separation:** Automatically discovers physical `rotational == 1` drives, their partitions, and rotational `md*` RAID arrays, then correlates active PIDs' open file descriptors (`st_dev`) against HDD mountpoints (`/` on `md0`, `/volume1` on `md1`, etc.) so SSD-only containers and apps are filtered out.
- **Standby wakeup & network client correlation:** Tracks per-disk `standby`/`sleeping` → `active/idle` transitions via `hdparm -C` (catching both block-I/O wakeups and zero-block-I/O SMART/ioctl spin-ups) and snapshots concurrent non-loopback TCP clients from `/proc/net/tcp` + `tcp6` (`SMB`, `ADM-Web`, `SSH`, `DLNA`, `NFS`, `FTP`, filtering out stale `TIME_WAIT` sockets).
- **Zero-I/O Export:** Use the **Export** menu (**Export JSON (Full Report)**, **Export CSV (Summary)**, **Export CSV (Timeline)**) to download capture results directly in your browser without writing anything to the NAS.

### How to Interpret Results

1. **Header status bar & controls:**
   - **Capture status:** Shows live elapsed/total progress while recording, and displays the `HH:MM–HH:MM` capture window once **Completed** or **Stopped**.
   - **HDD Power:** Drive power state from `hdparm -C` (updated on start, every ~60s on long captures, on wakeups, and on completion without waking standby drives) — `standby` (green) means spun down; `active/idle` (amber) means awake.
   - **Physical HDD I/O, Wakeups & I/O events:** Total KB read/written across physical rotational disks, **Wakeups** (actual `standby → active` drive spin-ups), and **I/O events** (total sampling intervals that recorded HDD activity). Enable **Wakeups only (Timeline)** to hide routine active-disk I/O and inspect spin-up triggers only.
2. **Summary (Top Culprits) tab:** Aggregates up to the top 50 processes that touched HDD during the capture, sorted first by **Wakeups**, then by hit count and write/read volume.

   ![MountFix HDD Monitor Summary tab](docs/images/hdd-monitor-summary.png)

   | Relocation Badge | Meaning | Recommended Action |
   |---|---|---|
   | **Still on HDD — can relocate** *(amber)* | AppCentral package currently running from `/volume1` HDD. | Switch to **App Relocation** to move it to SSD. |
   | **Mounted on SSD** *(green)* | AppCentral package is already relocated to SSD, but accessed user files on an HDD share (e.g. `mc` from `entware` browsing `/volume1`). | Normal when accessing HDD data; no relocation needed. |
   | **System / Kernel** *(gray)* | ADM system daemon (`logmand`, `lighttpd`) or kernel thread (`jbd2/md1-8` ext4 journal flush, `md1_raid*`). | Check Timeline to see what triggered the flush (often `md0`/`sd*2` system logs or `md1`/`sd*4` data writes). |

3. **Timeline tab:** Chronological log (newest first by default; click the **Time** column header to toggle sort direction; capped at the latest **2000** events, showing `Timeline (last 2000 of N)` if truncated) with exact timestamps, per-device `+R/+W` deltas, active processes, and concurrent network clients.

   ![MountFix HDD Monitor Timeline tab](docs/images/hdd-monitor-timeline.png)

   - **`sd*2` / `md0`** corresponds to ADM's system root partition (`/`).
   - **`sd*4` / `md1`** corresponds to the primary HDD data volume (`/volume1`).
   - **`WAKE`** highlights events where a drive transitioned from `standby` to `active/idle`. **Double-click** any timeline row to open **Timeline Event Details** with active processes, concurrent network context, and the full RAID/disk/partition breakdown:

   ![MountFix HDD Monitor Timeline Event Details](docs/images/hdd-monitor-event-details.png)

   - **`(kernel/short-lived process)`** means either a kernel metadata/journal flush (e.g. delayed SMB/ext4 writeback) or a short-lived process (such as a fast CGI request) that exited before the sample finished — check **Active Network Context** (`net: SMB(...), ADM-Web(...)`) on that row for clues.
   - **`(spin-up / SMART ioctl)`** / **`spin-up (0K)`** means `hdparm -C` observed a drive wake from `standby` with zero sector reads/writes (typically a SMART poll or device ioctl).

### Important Rules & Awareness
- **Always stop the app first:** Attempting to copy, mount, unmount, sync-back, or delete target data of a running app is blocked by both the UI and the backend (`installed.json` + `pids_using_paths` check) to prevent database or filesystem corruption.
- **Understand mirror mode (`--delete`):** Both **Sync back** and **Copy to target** (when overwriting an existing target directory) use `rsync --delete`. Files removed on the source side will also be removed on the destination side.
- **Be careful with `entware`:** `entware` provides `jq`, `bash`, and `rsync` used by MountFix and starts *after* `S02MountFix`. MountFix displays an explicit warning before copying or mounting `entware`.
- **Disabling MountFix in AppCentral:** Disabling or upgrading MountFix while relocated apps are running will **not** crash or unmount them; they stay mounted on SSD until the next reboot (after which a disabled MountFix will not re-mount them).
- **Before uninstalling MountFix:** You **must** stop, unmount, and sync-back all relocated apps first. `pre-uninstall.sh` will refuse to uninstall MountFix while any bind mount is active.
- **Keep backups:** Always maintain independent backups of critical application data (databases, Docker volumes, photos) before relocating or syncing back.
- **Kernel `sysctl` tuning caveat:** Selecting `low_swap` or `emergency` in **Tweaks** extends kernel dirty writeback timers to 60 seconds system-wide (reducing disk wakeups, but increasing the window of unflushed RAM writes on sudden power loss — recommended only with a UPS).

---

## Installation, Prerequisites & Local Build

- **Installing on ASUSTOR ADM (`x86-64`, ADM 5.0+):**
  1. Install **Entware** from **AppCentral** first (required dependency; `CONTROL/pre-install.sh` automatically checks `jq`, `bash`, and `rsync` via `opkg`).
  2. Download the latest `MountFix_<version>_x86-64.apk` from [**GitHub Releases**](https://github.com/pawel-mika/asustor-mountfix/releases).
  3. In ADM, open **AppCentral → Management → Manual Install**, select the `.apk` file, and complete installation.
- **Local development & packaging:** Requires `jq`, `tar`, and `zip`.
  - `./build.sh` — packages the current version from `CONTROL/config.json` into `./out/` without dirtying tracked files.
  - `./build.sh --bump` — increments the SemVer patch version (`MAJOR.MINOR.PATCH`) in `CONTROL/config.json` before packaging.
  - `./tests/run_all.sh` — runs all 11 behavioural and build verification test suites.
- **CI / Automated Releases:** Pushing to `master` (unless the commit message contains `[skip ci]`) triggers `.github/workflows/release.yml`, which runs `./tests/run_all.sh`, bumps the patch version, tags `v<version>`, and publishes the built `.apk` to GitHub Releases.

---

## Developer Reference

- **APKG Layout:** `CONTROL/` (manifest, lifecycle hooks, `lib.sh`, `start-stop.sh`), `webman/` (POSIX `sh` CGIs, `scripts/common.sh`, `scripts/diskwatch.sh`, ExtJS 4 UI `mf_actions.js` / `mf_diskwatch.js` / `mf_tweaks.js` / `mf_core.js` / `mf_main.js` bundled into `mountfix.js`), `etc/` (`mountfix.conf`, generated `mounts.list`), `bin/` (bundled `iotop-static`).
- **CGI API:** All endpoints require a valid ADM administrator `sid`; mutating actions require `POST`.
  - `GET config.cgi?act=get` — returns current config, installed apps (excluding `MountFix`), volumes (SSD/HDD + free space), and package version.
  - `POST config.cgi?act=set` — validates and saves `{targetVolume, selectedApps}` (preserving `swappinessMode`, `enableSysctlTuning`, and `cpuGovernor` when omitted) and regenerates `etc/mounts.list`.
  - `GET tweaks.cgi?act=get` / `POST tweaks.cgi?act=apply` — returns live CPU governor/per-core MHz + `vm.swappiness`/`vfs_cache_pressure`/swap/Docker-cgroup telemetry and persisted tweak config, or validates, saves `{cpuGovernor, swappinessMode}` (preserving `targetVolume` and `selectedApps`, keeping `enableSysctlTuning` synced), and immediately applies both CPU governor and VM/Docker-cgroup settings.
  - `GET validate.cgi?act=get&target=VOL[&app=NAME][&mode=full|fast|sizes][&refresh=1]` — returns per-app mount state, `configured`/`mismatch` flags (`mode=fast` skips `du` completely), and cached/batched `du -sk` sizes (`mode=sizes`, backed by `/tmp/mountfix_sizes.cache` with 10-minute TTL; `refresh=1` forces recalculation).
  - `POST mount.cgi?act=mount|unmount&app=NAME&target=VOL` — binds/unbinds the app and atomically syncs boot configuration.
  - `POST migrate.cgi?act=migrate|sync_back&app=NAME&target=VOL[&force=1]` / `GET migrate.cgi?act=status` — starts or polls detached background `rsync` transfers protected by `/tmp/mountfix.lock`.
  - `GET migrate.cgi?act=delete_preview&app=NAME&target=VOL` / `POST migrate.cgi?act=delete_target&app=NAME&target=VOL&confirm=NAME` — inspects SSD vs. HDD differences (`rsync --dry-run`) and safely removes `<target>/AppCentral/<app>` under `/tmp/mountfix.lock`.
  - `POST diskwatch.cgi?act=start&duration=SEC[&collector=MODE]` / `POST diskwatch.cgi?act=stop` / `GET diskwatch.cgi?act=status` — controls and polls the read-only HDD Activity Monitor (`30`s up to `43200`s / `12h`).
- **Additional Documentation:**
  - [docs/ADM-UI-GUIDELINES.md](docs/ADM-UI-GUIDELINES.md) — field-verified ASUSTOR ADM 5.1.5 ExtJS 4 / `adm3.css` rules and UI pitfalls.
  - [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — internal IPC, transfer engine, lock protocol, and boot/shutdown lifecycle.
  - [docs/TECHNICAL-REVIEW.md](docs/TECHNICAL-REVIEW.md) — full security/reliability audit, ADM 5.1.5 field verification, and Stage 1–2 implementation history.
  - [IDEAS.md](IDEAS.md) — engineering proposals and architecture notes (§1 `validate.cgi` optimization A–D, §2 Safe *Delete target*, §3 *HDD Monitor* v1/v2, §5 *Swappiness Modes*, §6 *Tweaks* tab, and §7 *CPU Frequency Governor* implemented; §4 ARM/ARM64 support in backlog).

---

## Disclaimer & License

> **Use this software at your own risk.** MountFix performs low-level bind-mount, file-mirroring (`rsync --delete`), and optional Linux kernel (`sysctl` / `cpufreq`) operations. It is provided *"as is"*, without warranty of any kind. The author is not liable for any data loss, system instability, service downtime, or hardware damage. Future ASUSTOR ADM updates may alter how AppCentral or volumes operate.

Licensed under the **[MIT License](LICENSE)**.

### Third-Party Software

MountFix bundles a statically linked `x86-64` binary of **`iotop-c` 1.31** (`bin/iotop-static`, invoked as a standalone CLI subprocess by the HDD Monitor). `iotop-c` is licensed under the **GNU General Public License v2.0 or later** ([licenses/GPL-2.0.txt](licenses/GPL-2.0.txt)) and statically links `musl` (MIT) and `ncurses` (MIT/X11). Full copyright notices, license terms, and upstream source links are documented in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
