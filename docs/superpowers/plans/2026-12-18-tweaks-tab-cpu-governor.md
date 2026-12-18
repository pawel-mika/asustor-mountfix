# Tweaks Tab & CPU Frequency Governor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a dedicated **Tweaks** tab to MountFix with a CPU Frequency Governor selector (`performance` / `schedutil` / `conservative`), live CPU/VM telemetry, boot persistence, and relocated `enableSysctlTuning` control — on a dedicated feature branch with full tests and updated documentation.

**Architecture:** Mirrors the `HDD Monitor` pattern by introducing a modular CGI (`webman/tweaks.cgi`) and ExtJS 4 mixin (`webman/mf_tweaks.js`) backed by `jq`-free POSIX boot/runtime helpers in `CONTROL/lib.sh` and `CONTROL/start-stop.sh`. Tab saves stay isolated: `config.cgi?act=set` preserves tweak fields when omitted, and `tweaks.cgi?act=apply` preserves `targetVolume` and `selectedApps` while applying `cpuGovernor` immediately to sysfs.

**Tech Stack:** POSIX `sh` / BusyBox `ash`, `awk`, `jq` (CGI runtime only; never in boot/stop), ExtJS 4.0.7 + ASUSTOR ADM 5.1.5 (`AS.ARC.formBase`, `AS.ARC.ajax`), Bash + Node.js VM test suites.

**Spec:** [docs/superpowers/specs/2026-12-18-tweaks-tab-cpu-governor-design.md](../specs/2026-12-18-tweaks-tab-cpu-governor-design.md)

## Global Constraints

- All code, identifiers, comments, logs, UI text, commit messages, and documentation must be written exclusively in English.
- Follow `docs/ADM-UI-GUIDELINES.md`: every `AS.ARC.ajax` call must set `enableFailureReturn: true`; use ExtJS fields (`xtype: 'radiogroup'`, `xtype: 'checkbox'`) inside `AS.ARC.formBase`; never shadow `AS.ARC.appWindow` listeners; never use `layout: 'fit'` inside `AS.ARC.subWindow`.
- `CONTROL/start-stop.sh` and `CONTROL/lib.sh` boot paths must remain 100% `jq`-free and Entware-independent.
- Only expose `performance`, `schedutil`, and `conservative` governors (never `powersave`, `userspace`, or `ondemand`).
- Apply-only UI contract: changing controls in **Tweaks** never mutates `mountfix.conf` or sysfs until **Apply** is clicked.
- Do not add AI attribution trailers (`Co-authored-by`, etc.) to commits.
- Keep `webman/mountfix.js` rebuilt in sync with `webman/mf_*.js` via `./buildJs.sh`.

## Review Focus

1. **Host without `cpufreq` or with restricted `scaling_available_governors` (e.g., active `intel_pstate` or ARM):** `tweaks.cgi?act=get` reports `cpuFreqSupported` and `availableGovernors` accurately; `mf_tweaks.js` disables unsupported options (or shows an unsupported notice) while leaving `enableSysctlTuning` usable; `tweaks.cgi?act=apply` rejects unavailable governors without modifying `mountfix.conf`; `start-stop.sh start` logs a warning and continues booting mounts. (Pinned in Tasks 1, 2, 3)
2. **Legacy `etc/mountfix.conf` without `"cpuGovernor"` (upgrade from older MountFix):** `get_configured_cpu_governor`, `load_mountfix_config`, `tweaks.cgi?act=get`, and `save_mountfix_config` default cleanly to `"performance"` without errors. (Pinned in Tasks 1, 2)
3. **Cross-tab config isolation:** Saving from **App Relocation** (`config.cgi?act=set` without tweak fields) preserves existing `enableSysctlTuning` and `cpuGovernor`; saving from **Tweaks** (`tweaks.cgi?act=apply`) preserves `targetVolume`, `selectedApps`, and `mounts.list`. (Pinned in Task 2)
4. **Disallowed or malformed `cpuGovernor` values (`powersave`, `ondemand`, shell metacharacters, non-string JSON):** Rejected before touching `mountfix.conf` or sysfs with `{"success": false, "error": "..."}`. (Pinned in Tasks 1, 2)
5. **Apply-only UI & AJAX failure unmasking:** Changing radio/checkbox in **Tweaks** updates inline hints with zero AJAX calls; failed `tweaks.cgi?act=apply` unmasks the window via `enableFailureReturn: true` and displays the backend error in `#tweaksStatusInfo`. (Pinned in Task 3)

---

## File Structure

- **Create:**
  - `webman/tweaks.cgi` — ADM-authenticated CGI for `GET ?act=get` and `POST ?act=apply`.
  - `webman/mf_tweaks.js` — ExtJS 4 mixin `AS.ARC.apps.MountFix.Tweaks` for the **Tweaks** tab UI, live telemetry rendering, inline hints, and Apply/Refresh actions.
  - `tests/test_tweaks.sh` — End-to-end shell tests for `CONTROL/lib.sh` governor helpers, `CONTROL/start-stop.sh` boot/stop behavior, `webman/scripts/common.sh` tweak persistence, and `webman/tweaks.cgi`.
- **Modify:**
  - `etc/mountfix.conf` — Add default `"cpuGovernor": "performance"`.
  - `CONTROL/lib.sh` — Add `CPU_SYS_DIR`, `validate_cpu_governor`, `get_configured_cpu_governor`, `is_cpu_governor_available`, `apply_cpu_governor_value`.
  - `CONTROL/start-stop.sh` — Add `apply_cpu_governor()` and invoke it in `do_start()` (never `do_stop()`).
  - `webman/scripts/common.sh` — Update `load_mountfix_config` and `save_mountfix_config` (preserve omitted tweak keys + validate `cpuGovernor`); add `get_tweaks_status_json` and `save_mountfix_tweaks`.
  - `buildJs.sh` — Add `"mf_tweaks.js"` to `JS_FILES` before `"mf_core.js"`.
  - `webman/mf_core.js` — Mix in `AS.ARC.apps.MountFix.Tweaks`, remove `#chkSysctlTuning` from `App Relocation`, insert `tweaksPanel` as Tab 2 (`App Relocation` | `Tweaks` | `HDD Monitor`), trigger `loadTweaksStatus(false)` on `tabchange`.
  - `webman/mf_actions.js` — Remove `#chkSysctlTuning` from `setMfConfig`/`getMfConfig`; update `showHelpDialog()` with **Tweaks** & CPU governor guide.
  - `webman/mountfix.js` — Rebuilt output of `./buildJs.sh`.
  - `tests/test_lib_and_cgi.sh`, `tests/test_lifecycle.sh`, `tests/test_ui_build.sh` — Update config schema assertions and add `MountFix.Tweaks` Node VM + `enableFailureReturn` tests.
  - `README.md`, `docs/ARCHITECTURE.md`, `IDEAS.md` — Update user guide, features table, CGI endpoints, Mermaid sequence diagram, and proposal statuses.

---

### Task 1: Feature Branch, Config Default & `jq`-Free Boot Governor Helpers (`CONTROL/lib.sh`, `CONTROL/start-stop.sh`)

**Files:**
- Create: `tests/test_tweaks.sh`
- Modify: `etc/mountfix.conf`
- Modify: `CONTROL/lib.sh`
- Modify: `CONTROL/start-stop.sh`
- Modify: `tests/test_lifecycle.sh:18-22`

**Interfaces:**
- Consumes: `etc/mountfix.conf` JSON format; `CONTROL/start-stop.sh` `log_msg`/`log_warn`/`do_start`.
- Produces (in `CONTROL/lib.sh`):
  - `CPU_SYS_DIR="${CPU_SYS_DIR:-/sys/devices/system/cpu}"`
  - `validate_cpu_governor <gov>` -> exit `0` iff `<gov>` is `performance`, `schedutil`, or `conservative`
  - `get_configured_cpu_governor [cfg_path]` -> prints `performance|schedutil|conservative` (defaults to `performance` when file/key is missing or invalid; `jq`-free)
  - `is_cpu_governor_available <gov>` -> exit `0` iff `<gov>` appears as a whitespace-delimited token in `$CPU_SYS_DIR/cpu0/cpufreq/scaling_available_governors`
  - `apply_cpu_governor_value <gov>` -> validates `<gov>`, checks availability, writes `<gov>` to every `$CPU_SYS_DIR/cpu[0-9]*/cpufreq/scaling_governor`; returns `0` on success, `1` if invalid/unsupported/unwritable.

- [ ] **Step 1: Create feature branch `feat/tweaks-tab-cpu-governor` and commit spec + plan**

```bash
git checkout -b feat/tweaks-tab-cpu-governor
git add docs/superpowers/specs/2026-12-18-tweaks-tab-cpu-governor-design.md docs/superpowers/plans/2026-12-18-tweaks-tab-cpu-governor.md
git commit -m "docs: add design spec and plan for Tweaks tab and CPU governor"
```

- [ ] **Step 2: Write failing tests in `tests/test_tweaks.sh` and `tests/test_lifecycle.sh`**

In `tests/test_lifecycle.sh:18-22`, extend Test 1 to assert `.cpuGovernor == "performance"` in `etc/mountfix.conf`.

Create `tests/test_tweaks.sh` (executable `chmod +x`) covering:
1. `validate_cpu_governor`: accepts `performance`, `schedutil`, `conservative`; rejects `powersave`, `ondemand`, `userspace`, empty, `schedutil;id`, and multiline values.
2. `get_configured_cpu_governor`: returns `schedutil` when configured; returns `performance` when key is omitted (legacy config), file is missing, or value is invalid (`powersave`); works with `PATH` stripped of `jq`.
3. `is_cpu_governor_available` & `apply_cpu_governor_value` against a mock `$TMP_DIR/sys_cpu/cpu{0,1}/cpufreq/{scaling_governor,scaling_available_governors}`:
   - writes `schedutil` to both `cpu0` and `cpu1` when `scaling_available_governors` contains `performance schedutil conservative`.
   - returns non-zero and leaves `scaling_governor` untouched when `conservative` is missing from `scaling_available_governors` or when `cpufreq` dir does not exist.
4. `CONTROL/start-stop.sh start` (with `PATH` stripped of `jq` and mock `CPU_SYS_DIR`):
   - applies `schedutil` to all mock cores and logs `previous: performance -> schedutil`.
   - when `cpuGovernor` is `performance` and cores are already `performance`, skips write and logs cleanly.
   - when `cpufreq` directory is missing or configured governor is unsupported, logs a warning and still exits `0` (does not abort boot).
   - `CONTROL/start-stop.sh stop` never modifies `scaling_governor`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `bash tests/test_tweaks.sh && bash tests/test_lifecycle.sh`
Expected: FAIL (`validate_cpu_governor: command not found` and `etc/mountfix.conf` missing `cpuGovernor`).

- [ ] **Step 4: Implement `etc/mountfix.conf`, `CONTROL/lib.sh`, and `CONTROL/start-stop.sh`**

1. Update `etc/mountfix.conf` to include `"cpuGovernor": "performance"`.
2. In `CONTROL/lib.sh`:
   - Add `CPU_SYS_DIR="${CPU_SYS_DIR:-/sys/devices/system/cpu}"` near top env defaults.
   - Implement `validate_cpu_governor`, `get_configured_cpu_governor` (using `sed`/`grep` on `"cpuGovernor"` — no `jq`), `is_cpu_governor_available` (`awk` word match across `$CPU_SYS_DIR/cpu0/cpufreq/scaling_available_governors`), and `apply_cpu_governor_value`.
3. In `CONTROL/start-stop.sh`:
   - Add `apply_cpu_governor()` using `get_configured_cpu_governor`, checking `CPU_SYS_DIR/cpu0/cpufreq/scaling_governor`, logging previous → target (or skipping if unchanged / warning if unavailable/unsupported), and calling `apply_cpu_governor_value`.
   - Call `apply_cpu_governor` inside `do_start()` right after `apply_sysctl_tuning`. Do **not** call it in `do_stop()`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bash tests/test_tweaks.sh && bash tests/test_lifecycle.sh && bash tests/test_stop_safety.sh`
Expected: PASS (exit 0).

- [ ] **Step 6: Commit**

```bash
git add etc/mountfix.conf CONTROL/lib.sh CONTROL/start-stop.sh tests/test_tweaks.sh tests/test_lifecycle.sh
git commit -m "feat: add jq-free CPU governor helpers and boot persistence"
```

---

### Task 2: Config Isolation in `webman/scripts/common.sh` & New `webman/tweaks.cgi`

**Files:**
- Create: `webman/tweaks.cgi`
- Modify: `webman/scripts/common.sh:145-260`
- Modify: `tests/test_tweaks.sh`
- Modify: `tests/test_lib_and_cgi.sh:299,565`

**Interfaces:**
- Consumes (from Task 1 `CONTROL/lib.sh`): `CPU_SYS_DIR`, `validate_cpu_governor`, `get_configured_cpu_governor`, `is_cpu_governor_available`, `apply_cpu_governor_value`.
- Produces (in `webman/scripts/common.sh`):
  - `PROC_SWAPPINESS_FILE="${PROC_SWAPPINESS_FILE:-/proc/sys/vm/swappiness}"`
  - `PROC_SWAPS_FILE="${PROC_SWAPS_FILE:-/proc/swaps}"`
  - `load_mountfix_config()` -> default JSON includes `"cpuGovernor": "performance"`.
  - `save_mountfix_config <json>` -> validates optional `cpuGovernor` (only `performance|schedutil|conservative`) and optional boolean `enableSysctlTuning`; when either key is `null`/omitted in `<json>`, preserves its current value from existing `mountfix.conf` (defaulting to `false` / `"performance"`).
  - `get_tweaks_status_json()` -> outputs JSON object `{ "config": { "cpuGovernor": "...", "enableSysctlTuning": bool }, "runtime": { "cpuFreqSupported": bool, "activeGovernor": "...", "availableGovernors": [...], "allowedGovernors": ["performance","schedutil","conservative"], "coreFreqsMhz": [...], "swappiness": "...", "swapUsedKB": N, "swapTotalKB": N } }`.
  - `save_mountfix_tweaks <json>` -> validates `{ "cpuGovernor": "...", "enableSysctlTuning": bool }`, checks governor availability when `cpufreq` is supported (rejects unavailable governor before writing config), updates `mountfix.conf` preserving `targetVolume` and `selectedApps` (with backup rotation), and applies `cpuGovernor` to sysfs when supported.
- Produces (HTTP CGI `webman/tweaks.cgi`):
  - `GET tweaks.cgi?act=get&sid=...` -> `{"success": true, "config": ..., "runtime": ...}`
  - `POST tweaks.cgi?act=apply&sid=...` (JSON body `{cpuGovernor, enableSysctlTuning}`) -> `{"success": true, "msg": "Tweaks applied", "config": ..., "runtime": ...}` or `{"success": false, "error": "..."}`

- [ ] **Step 1: Add failing tests to `tests/test_tweaks.sh` and update `tests/test_lib_and_cgi.sh`**

1. In `tests/test_lib_and_cgi.sh` lines 299 and 565, update the exact normalized JSON assertions to include `"cpuGovernor":"performance"`.
2. Append to `tests/test_tweaks.sh` tests for:
   - `save_mountfix_config` preserving existing `enableSysctlTuning: true` and `cpuGovernor: "schedutil"` when Tab 1 posts `{targetVolume, selectedApps}` without tweak keys.
   - `save_mountfix_config` rejecting invalid `cpuGovernor` (`"powersave"`, `123`).
   - `tweaks.cgi` auth & method enforcement: missing/invalid `sid` fails closed; `GET ?act=apply` returns `Method not allowed: POST required`; unknown `act` returns `Invalid action`.
   - `GET tweaks.cgi?act=get`: returns live `activeGovernor`, `availableGovernors`, `coreFreqsMhz` (e.g. `1630000` kHz -> `1630`), `swappiness`, `swapUsedKB`, `swapTotalKB`, and `config` (including legacy `mountfix.conf` without `cpuGovernor` defaulting to `"performance"`).
   - `GET tweaks.cgi?act=get` when `cpufreq` dir is missing: returns `cpuFreqSupported: false`, `availableGovernors: []`, `coreFreqsMhz: []`.
   - `POST tweaks.cgi?act=apply`: saves `{cpuGovernor: "schedutil", enableSysctlTuning: true}` preserving existing `targetVolume` and `selectedApps` in `mountfix.conf`, writes `schedutil` to mock `scaling_governor` files, and returns updated `config` + `runtime`.
   - `POST tweaks.cgi?act=apply` with unavailable governor (e.g. `conservative` not in `scaling_available_governors`) or disallowed governor (`powersave`): returns `success: false` and leaves both `mountfix.conf` and mock `scaling_governor` unchanged.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bash tests/test_tweaks.sh && bash tests/test_lib_and_cgi.sh`
Expected: FAIL (`webman/tweaks.cgi` not found, `cpuGovernor` missing from normalized config).

- [ ] **Step 3: Implement `webman/scripts/common.sh` changes and `webman/tweaks.cgi`**

1. In `webman/scripts/common.sh`:
   - Update `load_mountfix_config` default JSON to `{"targetVolume": "", "selectedApps": [], "enableSysctlTuning": false, "cpuGovernor": "performance"}`.
   - Update `save_mountfix_config`:
     - Extend `jq -e` schema check to allow `.cpuGovernor == null` or `(.cpuGovernor | type == "string") and (.cpuGovernor == "performance" or .cpuGovernor == "schedutil" or .cpuGovernor == "conservative")`.
     - If `enableSysctlTuning` or `cpuGovernor` is `null` in `$post_data`, read the existing value from `$config_file` (if present and valid) before falling back to `false` / `"performance"`.
     - Write `{targetVolume, selectedApps, enableSysctlTuning, cpuGovernor}` atomically with existing backup rotation.
   - Add `get_tweaks_status_json()` reading `CPU_SYS_DIR` (`scaling_governor`, `scaling_available_governors`, `cpu[0-9]*/cpufreq/scaling_cur_freq` divided by 1000 for MHz), `PROC_SWAPPINESS_FILE`, and `PROC_SWAPS_FILE` (summing total/used KB across non-header rows via `awk`).
   - Add `save_mountfix_tweaks()` validating `{cpuGovernor, enableSysctlTuning}`, checking `is_cpu_governor_available` when `cpufreq` is supported (returning a clear error message if unsupported), merging into `load_mountfix_config` via `jq` + `save_mountfix_config`, and calling `apply_cpu_governor_value` when `cpufreq` is supported.
2. Create `webman/tweaks.cgi` (`chmod +x`), following `webman/config.cgi`'s exact sourcing, `require_adm_session`, `require_post_method`, and `send_response`/`send_json_error` pattern.

- [ ] **Step 4: Run tests to verify they pass**

Run: `sh -n webman/tweaks.cgi webman/scripts/common.sh && bash tests/test_tweaks.sh && bash tests/test_lib_and_cgi.sh`
Expected: PASS (exit 0).

- [ ] **Step 5: Commit**

```bash
git add webman/tweaks.cgi webman/scripts/common.sh tests/test_tweaks.sh tests/test_lib_and_cgi.sh
git commit -m "feat: add tweaks.cgi endpoint and preserve tweak config across tab saves"
```

---

### Task 3: Dedicated `Tweaks` Tab UI (`webman/mf_tweaks.js`) & App Integration

**Files:**
- Create: `webman/mf_tweaks.js`
- Modify: `buildJs.sh:16-21`
- Modify: `webman/mf_core.js:6,295-303,362-376`
- Modify: `webman/mf_actions.js:340-353,1179-1199`
- Modify: `webman/mountfix.js` (rebuilt via `./buildJs.sh`)
- Modify: `tests/test_ui_build.sh`

**Interfaces:**
- Consumes (from Task 2): `GET tweaks.cgi?act=get`, `POST tweaks.cgi?act=apply` with JSON `{ cpuGovernor, enableSysctlTuning }`.
- Produces (in `webman/mf_tweaks.js` `AS.ARC.apps.MountFix.Tweaks`):
  - `tweaksApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'tweaks.cgi'`
  - `createTweaksPanel()` -> `AS.ARC.formBase` (`itemId: 'tweaksPanel'`, `title: 'Tweaks'`) containing:
    - CPU Frequency Governor fieldset (`#tweaksCpuStatus`, `#rgCpuGovernor` with `#rbGovPerformance`, `#rbGovSchedutil`, `#rbGovConservative`, `#tweaksCpuHint`)
    - Memory & Writeback (Sysctl) fieldset (`#tweaksVmStatus`, `#chkSysctlTuning`, `#tweaksVmHint`)
    - Bottom footer toolbar (`#tweaksStatusInfo`, `#btnTweaksRefresh`, `#btnTweaksApply`, Cancel)
  - `getCpuGovernorHintHtml(gov)` -> 1–2 sentence description for `performance`, `schedutil`, or `conservative` + Help trigger
  - `loadTweaksStatus(silent)` -> `GET tweaks.cgi?act=get` (`enableFailureReturn: true`), updates live readouts, sets radio/checkbox values without triggering Apply, disables unavailable governors
  - `applyTweaks()` -> `POST tweaks.cgi?act=apply` (`enableFailureReturn: true`), masks window during flight, updates status + live telemetry on success, surfaces error on failure

- [ ] **Step 1: Add failing UI build & Node VM tests to `tests/test_ui_build.sh`**

Add checks to `tests/test_ui_build.sh`:
1. Every `AS.ARC.ajax({` call in `webman/mf_tweaks.js` sets `enableFailureReturn: true`.
2. `webman/mountfix.js` contains `Tweaks`, `AS.ARC.apps.MountFix.Tweaks`, `tweaks.cgi`, `schedutil`, `conservative`, and `Quick Guide` mentions CPU Frequency Governor / Tweaks.
3. Update existing Test 20 in `tests/test_ui_build.sh:446-465` so `setMfConfig`/`getMfConfig` tests reflect that `#chkSysctlTuning` moved out of `App Relocation` to `Tweaks`.
4. Add a new Node VM test block for `MountFix.Tweaks`:
   - `createTweaksPanel()` exposes exactly the 3 allowed governors (`performance`, `schedutil`, `conservative`) and never `powersave`, `userspace`, or `ondemand`.
   - `loadTweaksStatus()` populates `#tweaksCpuStatus`, `#tweaksVmStatus`, sets `#rgCpuGovernor` and `#chkSysctlTuning`, and disables any governor missing from `runtime.availableGovernors` (and disables all 3 + shows notice when `cpuFreqSupported === false`).
   - Selecting a radio option updates `#tweaksCpuHint` and triggers **zero** AJAX requests (Apply-only contract).
   - `applyTweaks()` sends `POST` to `tweaks.cgi?act=apply` with `{ cpuGovernor, enableSysctlTuning }`, updates status on success, and unmasks + surfaces backend error on `{ success: false, error: '...' }` failure.

- [ ] **Step 2: Run UI tests to verify they fail**

Run: `bash tests/test_ui_build.sh`
Expected: FAIL (`webman/mf_tweaks.js` missing).

- [ ] **Step 3: Implement `webman/mf_tweaks.js`, wire into `buildJs.sh`, `mf_core.js`, `mf_actions.js`, and rebuild `mountfix.js`**

1. Create `webman/mf_tweaks.js` following `docs/ADM-UI-GUIDELINES.md`:
   - `Ext.define('AS.ARC.apps.MountFix.Tweaks', { ... })`
   - `radiogroup` (`#rgCpuGovernor`, `columns: 1`, `vertical: true`) with explicit `height` / clean `anchor` layout so ADM 5.1.5 ExtJS 4 does not clip items.
   - Radio labels:
     - `performance (ADM Default)` (`inputValue: 'performance'`, `itemId: 'rbGovPerformance'`)
     - `schedutil (Recommended)` (`inputValue: 'schedutil'`, `itemId: 'rbGovSchedutil'`)
     - `conservative` (`inputValue: 'conservative'`, `itemId: 'rbGovConservative'`)
   - Radio `change` listener calls `fn.updateCpuGovernorHint(val)` only (no AJAX).
   - Inline hint includes an `<a href="#">` or inline link button invoking `fn.showHelpDialog()` (preventing default navigation).
   - Every `AS.ARC.ajax` call sets `enableFailureReturn: true`.
2. In `buildJs.sh`: add `"mf_tweaks.js"` to `JS_FILES` right after `"mf_diskwatch.js"`.
3. In `webman/mf_core.js`:
   - Add `'AS.ARC.apps.MountFix.Tweaks'` to `mixins`.
   - Remove the `#chkSysctlTuning` checkbox item from `App Relocation`'s `Options` fieldset.
   - Create `var tweaksPanel = fn.createTweaksPanel();` and set `mainTabPanel.items = [mainPanel, tweaksPanel, diskwatchPanel]`.
   - In `mainTabPanel`'s `tabchange` listener, call `fn.loadTweaksStatus(false)` when `newCard && newCard.itemId === 'tweaksPanel'`.
4. In `webman/mf_actions.js`:
   - Remove `#chkSysctlTuning` handling from `setMfConfig()` and `getMfConfig()`.
   - Add a concise **Tweaks (CPU Governor & Kernel Sysctl)** section to `showHelpDialog()` explaining `performance (ADM Default)`, `schedutil (Recommended)`, `conservative`, Apply-only behavior, and the boot-only `sysctl` caveat.
5. Run `./buildJs.sh` to regenerate `webman/mountfix.js`.

- [ ] **Step 4: Run UI tests to verify they pass**

Run: `bash tests/test_ui_build.sh`
Expected: PASS (exit 0).

- [ ] **Step 5: Commit**

```bash
git add webman/mf_tweaks.js webman/mf_core.js webman/mf_actions.js webman/mountfix.js buildJs.sh tests/test_ui_build.sh
git commit -m "feat: add Tweaks tab UI with CPU frequency governor selector"
```

---

### Task 4: Documentation, Architecture Diagrams, `IDEAS.md`, and Full Verification

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `IDEAS.md`

**Interfaces:**
- Consumes: Finalized APIs, file paths, config schema, and UI labels from Tasks 1–3.
- Produces: Accurate, synchronized English documentation and Mermaid sequence diagram.

- [ ] **Step 1: Update `README.md`**

1. Update the **Features** table:
   - Update **Optional `sysctl` tuning** row to note it lives in the **Tweaks** tab.
   - Add a **CPU Frequency Governor (Tweaks)** row describing `performance (ADM Default)` / `schedutil (Recommended)` / `conservative`, live telemetry, immediate Apply, and boot persistence via `S02MountFix`.
2. Update **What MountFix Does NOT Do**: note it does not restore `cpuGovernor` or `sysctl` on `stop`/shutdown.
3. Add a **Tweaks — CPU Frequency Governor & Kernel Sysctl** user-guide section explaining the 3 modes, why `powersave` is excluded, Apply-only behavior, and live MHz/swappiness readouts.
4. Update the CGI API section (around line 173) to document `GET tweaks.cgi?act=get` and `POST tweaks.cgi?act=apply`, and note `cpuGovernor` in `mountfix.conf`.

- [ ] **Step 2: Update `docs/ARCHITECTURE.md`**

1. Update Section 4.4 (`CONTROL/lib.sh`) to list `validate_cpu_governor`, `get_configured_cpu_governor`, `is_cpu_governor_available`, and `apply_cpu_governor_value`.
2. Update Section 4.5 (CGI Security & Response Contract) to include `tweaks.cgi?act=apply` (`POST`), `cpuGovernor` in config schema, and cross-tab config preservation.
3. Add a new **Section 6: Tweaks & CPU Frequency Governor Flow (`tweaks.cgi` / `mf_tweaks.js`)** (renumbering Additional Architecture Topics to Section 7) with:
   - A Mermaid `sequenceDiagram` showing `User -> FE (mf_tweaks.js) -> tweaks.cgi -> common.sh/lib.sh -> mountfix.conf & sysfs` for both `act=get` and `act=apply`, plus boot-time `S02MountFix -> lib.sh -> sysfs`.
   - Summary of dynamic `scaling_available_governors` detection and `jq`-free boot persistence.

- [ ] **Step 3: Update `IDEAS.md`**

- Update **Section 6 (Dedicated "Tweaks" Tab)** status banner to **Implemented** (listing `webman/mf_tweaks.js`, `webman/tweaks.cgi`, `tests/test_tweaks.sh`).
- Update **Section 7 (CPU Frequency Governor Selector)** status banner to **Implemented**.
- Leave **Section 5 (Kernel VM Sysctl & Swappiness Modes)** as **In Live Testing & Proposed Expansion** (noting that the **Tweaks** tab is now in place for it).

- [ ] **Step 4: Run full verification suite**

Run:
```bash
bash tests/run_all.sh
```
Expected: All test suites (including `test_tweaks.sh`, `test_ui_build.sh`, `test_lib_and_cgi.sh`, `test_lifecycle.sh`, `test_stop_safety.sh`, `test_end_to_end_build.sh`) pass with `0` failures.

- [ ] **Step 5: Commit documentation updates**

```bash
git add README.md docs/ARCHITECTURE.md IDEAS.md
git commit -m "docs: document Tweaks tab, CPU governor selector, and architecture diagram"
```
