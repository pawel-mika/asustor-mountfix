# MountFix ZRAM Swap Design

**Date:** 2026-12-17  
**Repository:** `asustor-mountfix`  
**Status:** On Hold / Frozen (blocked by missing `zsmalloc.ko` in ASUSTOR ADM 5.1.5)

---

## 1. Intent & Why

On ASUSTOR NAS devices (such as the AS5304T), the system swap partition (`/dev/md126`, RAID1 across all bays including spinning HDDs) receives occasional idle memory pages even with `vm.swappiness=1`. Once any pages sit in `/dev/md126`, subsequent reads by otherwise-quiet services (e.g., opening a web dashboard like Homepage) immediately spin up all HDDs.

ASUSTOR ADM 5 (kernel `6.6.x`) ships the kernel module `/lib/modules/$(uname -r)/zram.ko`. Configuring a compressed in-RAM `/dev/zram0` swap device with higher priority (`100`) than `/dev/md126` (`-2`) absorbs routine swap traffic in RAM with zero HDD wakeups, zero SSD wear, and zero Btrfs swapfile/snapshot constraints, while keeping `/dev/md126` active as a fallback safety net.

## 2. Goals, Non-Goals, Anti-Goals

- **Goals:**
  - Persist a configurable ZRAM swap size in `etc/mountfix.conf`: `zramSwapSizeMb` with allowed values `0` (Off), `512`, `1024`, `2048`, `4096` (default `0`).
  - Auto-detect ZRAM support on the NAS (`zram.ko` present or `/sys/class/zram-control` built in, plus `mkswap`/`swapon`/`swapoff`); disable the UI control with a clear reason when unsupported.
  - Apply ZRAM automatically on MountFix `start` (`CONTROL/start-stop.sh`) and on clicking **Apply** in the MountFix UI (`webman/config.cgi?act=set`) when the live `/dev/zram0` state differs from the configured size.
  - On enabling/reconfiguring ZRAM (`size > 0`), safely flush any stale pages out of HDD swap (`/dev/md126` or other non-zram swap) via `swapoff && swapon` when `MemAvailable` has a safe headroom margin (`>= used_swap + 512 MB`), so HDD hibernation works immediately without a NAS reboot.
  - Show live ZRAM status in the UI (e.g., `Active: 2 GB (3 MB used)` or `Inactive` or `Unavailable: zram module not found`).
- **Non-Goals:**
  - Disabling or permanently removing `/dev/md126` (it remains enabled at priority `-2` as an OOM safety net).
  - Creating Btrfs swapfiles or managing multiple ZRAM devices (`zram1+`).
  - Changing ZRAM compression algorithm or exposing low-level tuning knobs (kernel default works out of the box).
- **Anti-Goals:**
  - Running `swapoff` when available RAM is insufficient (risking OOM killer termination of running services).
  - Triggering ZRAM teardown/recreation on unrelated **Apply** clicks when `zramSwapSizeMb` already matches the live `/dev/zram0` size.
  - Failing MountFix startup or blocking `REBOOT`/`SHUTDOWN` if `zram` fails to load or unload.

## 3. Constraints

- **Boot-time jq-free:** `CONTROL/lib.sh` must parse `zramSwapSizeMb` from `mountfix.conf` without `jq` (same pattern as `is_sysctl_tuning_enabled()`), because Entware/`jq` may not be mounted yet at early boot.
- **ADM 5.1.5 ExtJS UI rules:** Follow `docs/ADM-UI-GUIDELINES.md` and `webman/mf_*.js` conventions; rebuild bundled `webman/mountfix.js` via `./buildJs.sh`.
- **English-only repo content:** All code, labels, logs, docs, and tests strictly in English.
- **RAM safety margin:** Reject `zramSwapSizeMb > total_ram_mb / 2` (prevents unsafe 4 GB ZRAM on 2–4 GB NAS models) and require `MemAvailable_KB >= swap_used_KB + 524288` (512 MB buffer) before any `swapoff`.
- **Testability:** All ZRAM helpers must accept injectable paths/commands (`SYS_BLOCK_ROOT`, `PROC_SWAPS`, `PROC_MEMINFO`, `ZRAM_MODULE_PATH`, `INSMOD_BIN`, `MKSWAP_BIN`, `SWAPON_BIN`, `SWAPOFF_BIN`) for deterministic unit & lifecycle tests without touching the host kernel.

## 4. Approaches Considered

1. **Approach 1 (Selected): Shared helpers in `CONTROL/lib.sh` + runtime apply inside existing `config.cgi?act=set` (single `Apply` button).**
   - *Pros:* Single `Apply` button in the UI (no duplicate actions), zero new CGI scripts, identical code path for boot (`start-stop.sh`) and runtime (`config.cgi`), no-op when live ZRAM already matches target size.
   - *Trade-off:* When enabling ZRAM with large stale HDD swap, `Apply` takes a few seconds while flushing `/dev/md126` (already covered by ExtJS `setLoading` mask in `saveConfig()`).
2. **Approach 2 (Rejected): Separate `webman/zram.cgi` + second `Apply ZRAM` button.**
   - *Pros:* Keeps `config.cgi?act=set` purely config-only (<100 ms).
   - *Trade-off:* Confusing dual-Apply UX (easy to save config without applying runtime or vice versa) and extra CGI boilerplate.

## 5. Design Details

### 5.1 Configuration (`etc/mountfix.conf` & `webman/scripts/common.sh`)
- Add optional integer field `zramSwapSizeMb` (default `0`, allowed set: `0, 512, 1024, 2048, 4096`).
- `save_mountfix_config()` validates type/allowlist and writes `zramSwapSizeMb` alongside `targetVolume`, `selectedApps`, `enableSysctlTuning`. Missing field defaults to `0` for backward compatibility.

### 5.2 Core ZRAM Logic (`CONTROL/lib.sh`)
- `get_zram_swap_size_mb([cfg])`: jq-free parser returning integer MB (`0` if missing/invalid).
- `detect_zram_support()`: returns 0 if (`/sys/class/zram-control` exists OR `/sys/block/zram0` exists OR `/lib/modules/$(uname -r)/zram.ko` exists) AND `mkswap`/`swapon`/`swapoff` are available.
- `get_zram_status_json()`: returns `{supported, active, sizeMb, usedMb, reason}` from `detect_zram_support()`, `/proc/swaps`, and `/sys/block/zram0/disksize`.
- `apply_zram_swap(target_mb)`:
  1. Validate `target_mb` in `{0, 512, 1024, 2048, 4096}` and `target_mb <= total_ram_mb / 2`.
  2. Check current `/dev/zram0` active state & `disksize`: if already matching `target_mb` (and if `target_mb > 0`, HDD swap has `0` used or cannot safely flush), return cleanly without recreating `zram0`.
  3. If `/dev/zram0` is currently active: check `MemAvailable >= zram_used + 512 MB`; if insufficient, abort with clear warning/error without modifying swap. Otherwise `swapoff /dev/zram0` and `echo 1 > /sys/block/zram0/reset`.
  4. If `target_mb > 0`: load `zram.ko` if `/sys/block/zram0` does not exist (`insmod` / `modprobe`), write `((target_mb * 1048576))` to `/sys/block/zram0/disksize`, run `mkswap /dev/zram0`, run `swapon -p 100 /dev/zram0`.
  5. Flush non-zram swap partitions (e.g., `/dev/md126`) if `used > 0` and `MemAvailable >= non_zram_used + 512 MB`: `swapoff <dev> && swapon <dev>`. (Non-fatal warning if headroom is insufficient.)

### 5.3 Lifecycle (`CONTROL/start-stop.sh`)
- `start`: call `apply_zram_swap "$(get_zram_swap_size_mb)"` right after `apply_sysctl_tuning` (non-fatal on error, logged via `log_msg`/`log_warn`).
- `stop`: during `is_system_shutdown`, skip ZRAM teardown so shutdown is fast. On manual app stop/uninstall, call `apply_zram_swap 0` (safe: skips if `MemAvailable` is below safety margin).

### 5.4 CGI & ExtJS UI (`webman/config.cgi`, `webman/mf_core.js`, `webman/mf_actions.js`)
- `config.cgi?act=get`: include `"zram": { "supported": ..., "active": ..., "sizeMb": ..., "usedMb": ..., "maxAllowedMb": ..., "reason": "..." }`.
- `config.cgi?act=set`: after `save_mountfix_config` succeeds, call `apply_zram_swap` and return updated `zram` status + any warning message (config save still succeeds even if ZRAM flush warns on low RAM).
- UI (`mf_core.js` under `chkSysctlTuning`): compact horizontal row with `ZRAM swap:` combobox (`Off (0 MB)`, `512 MB`, `1 GB`, `2 GB`, `4 GB` — options above `maxAllowedMb` omitted/disabled) and a live status label (`Active: 2 GB (3 MB used)` / `Inactive` / `Unavailable: ...`). Disabled when `!zram.supported`.
- Rebuild `webman/mountfix.js` with `./buildJs.sh`.

### 5.5 Verification
- Unit tests for `get_zram_swap_size_mb`, `detect_zram_support`, `apply_zram_swap` (0 → 2G, 512M → 1G resize cycle, 2G → 0 disable, low-RAM guard blocking unsafe `swapoff`, HDD swap flush when headroom permits, no-op when already at target size).
- Config validation tests (`zramSwapSizeMb` allowlist + backward compatibility when absent).
- Lifecycle tests (`start-stop.sh start` / `stop` / shutdown skip) and UI tests (`tests/test_ui_build.sh`).

---

## 6. Current Status & Blocker (Frozen)

This feature branch (`feat/zram-swap`) is **frozen / on hold** pending a firmware fix from ASUSTOR.

### Root Cause Observed on Production NAS (AS5304T, ADM 5.1.5, Kernel `6.6.x`)
- ADM 5.1.5 ships `/lib/modules/6.6.x/zram.ko` (`vermagic: 6.6.x SMP mod_unload modversions`) with a hard module dependency: `depends: zsmalloc`.
- `/lib/modules/6.6.x/modules.dep.bb` declares `zram.ko` -> `zsmalloc`.
- However, **`zsmalloc.ko` is missing** from `/lib/modules/6.6.x/` (and everywhere else on the root filesystem), and `CONFIG_ZSMALLOC` is not built into the kernel (`zs_create_pool` is absent from `/proc/kallsyms`).
- Attempting to load `zram.ko` fails in the kernel with:
  ```text
  zram: Unknown symbol zs_create_pool (err -2)
  zram: Unknown symbol zs_malloc (err -2)
  ...
  ```

### Next Steps Once ASUSTOR Fixes the Firmware
When a future ADM release includes `zsmalloc.ko` (or builds `CONFIG_ZSMALLOC=y`):
1. Prefer `modprobe zram` over direct `insmod /lib/modules/.../zram.ko` in `CONTROL/lib.sh` so module dependencies are resolved automatically.
2. Extend `detect_zram_support()` to verify `zsmalloc` availability (module file or built-in symbol) so older ADM builds cleanly report ZRAM as unavailable instead of failing on `Apply`.
3. Re-test on live ADM hardware, then merge `feat/zram-swap` into `master`.
