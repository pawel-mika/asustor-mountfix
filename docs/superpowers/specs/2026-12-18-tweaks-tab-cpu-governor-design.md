# Tweaks Tab & CPU Frequency Governor Design

**Date:** 2026-12-18  
**Branch (planned):** `feat/tweaks-tab-cpu-governor`  
**Scope:** Variant A — Dedicated `Tweaks` tab, CPU Frequency Governor selector (`performance` / `schedutil` / `conservative`), and relocating the existing `enableSysctlTuning` checkbox into `Tweaks`.

---

## 1. Intent & Why

ASUSTOR ADM 5.x kernels build with `CONFIG_CPU_FREQ_DEFAULT_GOV_PERFORMANCE=y` and run `intel_pstate` in `passive` (`intel_cpufreq`) mode. On x86-64 NAS units (e.g. AS5304T / Celeron J4105), this pins all CPU cores near maximum turbo (`~2.40 GHz`) even during light idle activity. Switching the governor to `schedutil` drops idle clocks (`~0.8–1.7 GHz`) while preserving sub-millisecond turbo ramp-up under load.

At the same time, the **App Relocation** tab's `Options` fieldset should remain focused on relocation actions rather than accumulating system-level tuning controls. Extracting a dedicated **Tweaks** tab keeps the primary screen clean, avoids ADM 5.1.5 ExtJS layout clipping, and establishes a modular home for future kernel/runtime tuning (such as `IDEAS.md` §5 multi-mode swappiness).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Add a dedicated **Tweaks** tab in MountFix (`App Relocation` | `Tweaks` | `HDD Monitor`).
- Add a **CPU Frequency Governor** selector exposing only the 3 NAS-appropriate governors:
  1. `performance` *(ADM Default)* — Keeps CPU cores near maximum clock speed at all times for maximum responsiveness, at the cost of higher idle temperatures and power draw.
  2. `schedutil` *(Recommended)* — Modern kernel scheduler-driven scaling: lowers clocks when idle and ramps to full turbo in sub-milliseconds under load.
  3. `conservative` — Gradually steps clock speeds up and down rather than jumping straight to maximum; lowest power/thermal profile among dynamic modes, with slightly slower burst ramp-up.
- Dynamically read `scaling_available_governors` from sysfs and disable unsupported options (or disable the governor controls with an informational note if `cpufreq` is unavailable on the host).
- Display live read-only runtime telemetry in **Tweaks**: active governor + per-core frequencies (MHz), plus current `vm.swappiness` and swap usage.
- Move the existing `enableSysctlTuning` checkbox from **App Relocation** into **Tweaks** (keeping its existing boot-only opt-in semantics).
- Enforce an **Apply-only** UI contract: changing radio buttons or checkboxes only stages values locally and updates inline hints; nothing is saved or written to sysfs until the user clicks **Apply**.
- Persist `cpuGovernor` in `etc/mountfix.conf` (default `"performance"`) and apply it both immediately on **Apply** and at boot via `CONTROL/start-stop.sh start` (`jq`-free).
- Keep tab saves isolated: clicking **Apply** on **App Relocation** never overwrites tweak settings, and clicking **Apply** on **Tweaks** never overwrites `targetVolume` or `selectedApps`.
- Add full test coverage (shell unit tests, CGI tests, boot/stop lifecycle tests, Node VM UI tests, end-to-end build) and update all documentation (`README.md`, `docs/ARCHITECTURE.md` with sequence diagram, `IDEAS.md`, and the in-app Quick Guide Help modal).

### Non-Goals
- Multi-mode VM/Swappiness + Docker cgroup `memory.swappiness` (`IDEAS.md` §5) — deferred to a follow-up PR once live NAS testing concludes.
- Exposing `powersave` (locks passive `intel_pstate` to 800 MHz), `userspace`, or legacy `ondemand`.
- Applying `enableSysctlTuning` immediately on **Apply** (keeps existing boot-only behavior).
- Restoring `cpuGovernor` or `sysctl` on `start-stop.sh stop` / shutdown.

### Anti-Goals
- Never write to `/sys/devices/system/cpu/...` when clicking a radio button before **Apply**.
- Never introduce a `jq` or Entware dependency into `CONTROL/start-stop.sh`.
- Never violate `docs/ADM-UI-GUIDELINES.md` (every `AS.ARC.ajax` call must set `enableFailureReturn: true`; use ExtJS fields inside `AS.ARC.formBase`; never shadow `AS.ARC.appWindow` listeners).

---

## 3. Approaches Considered

### Approach 1 (Selected): Dedicated `webman/tweaks.cgi` + `webman/mf_tweaks.js`
- Mirrors the existing `diskwatch.cgi` + `mf_diskwatch.js` modular pattern.
- `webman/tweaks.cgi` serves `GET ?act=get` (config + live CPU/VM telemetry, zero `du`/AppCentral overhead) and `POST ?act=apply` (validates & saves tweak keys only, applies `cpuGovernor` immediately, returns refreshed status).
- `webman/mf_tweaks.js` defines mixin `AS.ARC.apps.MountFix.Tweaks` (added to `buildJs.sh` and `mf_core.js`).
- `save_mountfix_config` in `webman/scripts/common.sh` preserves existing `enableSysctlTuning` and `cpuGovernor` when omitted by **App Relocation**'s `config.cgi?act=set`, while `save_mountfix_tweaks` preserves `targetVolume` and `selectedApps`.

### Approach 2 (Rejected): Extend `config.cgi` + `mf_actions.js` / `mf_core.js`
- Avoids adding 2 files, but bloats `mf_actions.js` (already 1287 lines), mixes live sysfs mutations into `config.cgi?act=set`, and couples unapplied edits across **App Relocation** and **Tweaks**.

---

## 4. Technical Design

### 4.1 Configuration Schema (`etc/mountfix.conf`)
```json
{
  "targetVolume": "",
  "selectedApps": [],
  "enableSysctlTuning": false,
  "cpuGovernor": "performance"
}
```
- `cpuGovernor` accepts `"performance"`, `"schedutil"`, or `"conservative"`. Missing/null defaults to `"performance"` for backward compatibility with existing installations.

### 4.2 Shared Boot/Runtime Library (`CONTROL/lib.sh` & `CONTROL/start-stop.sh`)
- `CPU_SYS_DIR="${CPU_SYS_DIR:-/sys/devices/system/cpu}"` (overridable in tests).
- `validate_cpu_governor <gov>`: returns 0 only for `performance`, `schedutil`, or `conservative`.
- `get_configured_cpu_governor [cfg]`: `jq`-free POSIX reader extracting `"cpuGovernor"` from `mountfix.conf`; returns `"performance"` if absent or invalid.
- `is_cpu_governor_available <gov>`: checks `CPU_SYS_DIR/cpu0/cpufreq/scaling_available_governors` as a whitespace-delimited word match.
- `apply_cpu_governor_value <gov>`: validates `<gov>`, verifies availability, writes `<gov>` to every `CPU_SYS_DIR/cpu[0-9]*/cpufreq/scaling_governor`, and returns non-zero if no writable policy exists or any write fails.
- In `CONTROL/start-stop.sh`: `apply_cpu_governor()` runs in `do_start()` alongside `apply_sysctl_tuning()`. It reads the configured governor, skips cleanly if `cpufreq` is absent or if the governor is already active (or logs `previous -> new` when applying), logs a warning if the configured governor is not supported by the kernel, and never runs on `stop`.

### 4.3 CGI Endpoint (`webman/tweaks.cgi` + `webman/scripts/common.sh`)
- Enforces `require_adm_session` on all actions and `require_post_method` on `act=apply`.
- `GET tweaks.cgi?act=get`:
  - Returns `{ success: true, config: { cpuGovernor, enableSysctlTuning }, runtime: { cpuFreqSupported, activeGovernor, availableGovernors, allowedGovernors, coreFreqsMhz, swappiness, swapUsedKB, swapTotalKB } }`.
  - Reads sysfs (`scaling_governor`, `scaling_available_governors`, `scaling_cur_freq`) and `/proc/sys/vm/swappiness` + `/proc/swaps` (all path-overridable via env vars for tests).
- `POST tweaks.cgi?act=apply`:
  - Validates JSON body `{ cpuGovernor, enableSysctlTuning }`: `cpuGovernor` must pass `validate_cpu_governor`, `enableSysctlTuning` must be boolean.
  - If `cpufreq` is supported and the requested `cpuGovernor` is not in `scaling_available_governors`, rejects with `{"success": false, "error": "..."}` before saving.
  - Persists updated `cpuGovernor` and `enableSysctlTuning` into `etc/mountfix.conf` (preserving `targetVolume` and `selectedApps`, with standard backup rotation).
  - Applies `cpuGovernor` to sysfs when `cpufreq` is supported.
  - Returns `{ success: true, msg: "Tweaks applied", config: ..., runtime: ... }`.
- `save_mountfix_config()` in `webman/scripts/common.sh`:
  - Accepts optional `cpuGovernor` (validated against `performance|schedutil|conservative`) and optional `enableSysctlTuning` (boolean).
  - When `enableSysctlTuning` or `cpuGovernor` is omitted (`null`) in the payload, preserves the current value from existing `mountfix.conf` (falling back to `false` / `"performance"` if no config exists yet).

### 4.4 Frontend (`webman/mf_tweaks.js`, `webman/mf_core.js`, `webman/mf_actions.js`, `buildJs.sh`)
- `webman/mf_tweaks.js` defines `AS.ARC.apps.MountFix.Tweaks`:
  - `createTweaksPanel()` returns an `AS.ARC.formBase` panel (`itemId: 'tweaksPanel'`, `title: 'Tweaks'`) with:
    1. **CPU Frequency Governor** fieldset:
       - Live status component (`#tweaksCpuStatus`): e.g. `Active: schedutil — Cores: 1630 / 1690 / 1720 / 1650 MHz` (or unsupported notice).
       - `radiogroup` (`#rgCpuGovernor`) with 3 options: `performance (ADM Default)`, `schedutil (Recommended)`, `conservative`.
       - Dynamic 1–2 sentence inline description (`#tweaksCpuHint`) updating on selection change + clickable `Help` link calling `fn.showHelpDialog()`.
    2. **Memory & Writeback (Sysctl)** fieldset:
       - Live status component (`#tweaksVmStatus`): e.g. `vm.swappiness=1 | Swap: 0.0 MB / 2048.0 MB used`.
       - `checkbox` (`#chkSysctlTuning`) moved from `App Relocation`.
       - Concise inline hint noting boot-only behavior and UPS caveat.
    3. Bottom footer toolbar: `#tweaksStatusInfo` + **Refresh** (`#btnTweaksRefresh`) + **Apply** (`#btnTweaksApply`) + **Cancel**.
  - `loadTweaksStatus(silent)` (`GET tweaks.cgi?act=get`, `enableFailureReturn: true`).
  - `applyTweaks()` (`POST tweaks.cgi?act=apply`, `enableFailureReturn: true`).
- `webman/mf_core.js`:
  - Mix in `AS.ARC.apps.MountFix.Tweaks`.
  - Remove `#chkSysctlTuning` from `App Relocation`'s `Options` fieldset.
  - Insert `tweaksPanel` as tab index 1 in `mfTabPanel` (`[mainPanel, tweaksPanel, diskwatchPanel]`), and call `fn.loadTweaksStatus(false)` in `tabchange` when `newCard.itemId === 'tweaksPanel'`.
- `webman/mf_actions.js`:
  - Update `showHelpDialog()` to document the **Tweaks** tab and the 3 CPU Frequency Governor modes (`performance`, `schedutil`, `conservative`).
  - Keep `getMfConfig()` / `setMfConfig()` focused on `App Relocation` (no longer reading `#chkSysctlTuning`, which is owned by `Tweaks`).
- `buildJs.sh`:
  - Add `"mf_tweaks.js"` to `JS_FILES` before `"mf_core.js"`.

### 4.5 Documentation & Tests
- **Tests:**
  - New `tests/test_tweaks.sh`: unit tests for `validate_cpu_governor`, `get_configured_cpu_governor`, `apply_cpu_governor_value`, `tweaks.cgi` (`act=get`, `act=apply`, auth/POST enforcement, unavailable governor rejection, isolated config preservation), and `start-stop.sh` boot governor application (`jq`-free, skipped on `stop`).
  - Update `tests/test_lib_and_cgi.sh`, `tests/test_lifecycle.sh`, `tests/test_ui_build.sh` (add `MountFix.Tweaks` Node VM tests + `enableFailureReturn: true` check on `mf_tweaks.js`), and run full `./tests/run_all.sh`.
- **Docs:**
  - `README.md`: update Features table, add **Tweaks & CPU Frequency Governor** section, update CGI API list.
  - `docs/ARCHITECTURE.md`: update `CONTROL/lib.sh` & config schema notes, add **Tweaks & CPU Governor Flow** section with a Mermaid sequence diagram.
  - `IDEAS.md`: mark §6 and §7 as implemented (keeping §5 as proposed/in testing).
