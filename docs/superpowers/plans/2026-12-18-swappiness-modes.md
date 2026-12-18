# Swappiness & VM Memory Modes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the single `enableSysctlTuning` checkbox in the existing **Tweaks** tab with a 3-mode **Swappiness / VM Memory Mode** selector (`default`, `low_swap`, `emergency` with Docker cgroup v1 propagation), live runtime application on **Apply**, `jq`-free boot persistence, full test coverage, and updated documentation/diagrams.

**Architecture:** Extend `CONTROL/lib.sh` with `jq`-free `swappinessMode` validation, config reading (with backward-compatible fallback from `enableSysctlTuning`), and sysctl/Docker-cgroup application helpers. Update `CONTROL/start-stop.sh`, `webman/scripts/common.sh`, and `webman/mf_tweaks.js` so **Apply** persists and immediately applies the selected mode while preserving App Relocation settings and displaying live `vm.swappiness`, `vfs_cache_pressure`, swap usage, and Docker cgroup status.

**Tech Stack:** POSIX `sh` / BusyBox `ash`, `awk`, `jq` (CGI only; boot path strictly `jq`-free), ExtJS 4.0.7 (ASUSTOR ADM 5.1.5), Bash test suite (`tests/run_all.sh`), Mermaid diagrams in Markdown.

**Spec:** [IDEAS.md](../../../IDEAS.md) (§5 Kernel VM Sysctl & Swappiness Modes, building on §6 Dedicated Tweaks Tab already shipped in `v0.1.11`).

## Global Constraints

- **Feature branch:** All work happens on a new branch `feat/swappiness-modes` created from `master` (never commit directly to `master`).
- **Strict English:** All code, identifiers, comments, UI labels, docs, and Conventional Commit messages must be in English (no AI attribution trailers).
- **Boot path `jq`-free:** `CONTROL/lib.sh` and `CONTROL/start-stop.sh` must never require `jq` or Entware on `start`/`stop`.
- **ADM 5.1.5 ExtJS 4 rules:** Follow `docs/ADM-UI-GUIDELINES.md` (anchor layout on `Tweaks` tab, `enableFailureReturn: true` on `AS.ARC.ajax`, guard destroyed windows, rebuild `webman/mountfix.js` via `./buildJs.sh`).
- **Backward compatibility:** Existing `etc/mountfix.conf` files without `swappinessMode` map `enableSysctlTuning: true` → `low_swap` and `false`/missing → `default`. Saving `swappinessMode` keeps `enableSysctlTuning` synchronized (`false` for `default`, `true` otherwise).
- **Zero destructive NAS actions:** All tests run against temporary mock directories/scripts; never touch live NAS paths.

## Review Focus

- **Legacy config upgrade (`enableSysctlTuning: true` with no `swappinessMode`):** Must resolve to `low_swap` on both `start-stop.sh start` (jq-free) and `tweaks.cgi?act=get`, never silently resetting opted-in users to `default` — pinned in Task 1 & Task 3 tests.
- **No-op when staying in `default` on Apply:** Clicking **Apply** in the Tweaks tab to change only `cpuGovernor` while `swappinessMode` remains `default` must NOT overwrite manual kernel sysctl values — pinned in Task 3 tests.
- **Docker cgroup v1 absent or read-only:** NAS units without Docker or running cgroup v2 must succeed cleanly when applying `emergency` mode (log/ignore missing `/sys/fs/cgroup/memory/docker`) — pinned in Task 1 & Task 2 tests.
- **Cross-tab config isolation:** Saving from **App Relocation** (`config.cgi?act=set` or `update_mountfix_app_config`) omits `swappinessMode` and must preserve the persisted `swappinessMode` value — pinned in Task 3 tests.
- **Invalid `swappinessMode` injection:** Any value outside `default|low_swap|emergency` (or non-string JSON type) must be rejected by `save_mountfix_config` and `save_mountfix_tweaks` without modifying `mountfix.conf` or kernel sysctl — pinned in Task 1 & Task 3 tests.

---

### Task 0: Create Feature Branch & Verify Clean Baseline

**Files:**
- None (git branch setup + baseline test run)

**Interfaces:**
- Produces: Clean feature branch `feat/swappiness-modes` off `master`.

- [ ] **Step 1: Create and switch to `feat/swappiness-modes`**

```bash
git checkout -b feat/swappiness-modes
```

- [ ] **Step 2: Run existing test suite to verify green baseline**

Run: `bash tests/run_all.sh`
Expected: All existing test suites pass with exit code 0.

---

### Task 1: Add `jq`-Free Swappiness Mode Helpers to `CONTROL/lib.sh` & Default Config

**Files:**
- Modify: `CONTROL/lib.sh`
- Modify: `etc/mountfix.conf`
- Test: `tests/test_tweaks.sh`

**Interfaces:**
- Produces in `CONTROL/lib.sh`:
  - Env vars with defaults: `SYSCTL_BIN="${SYSCTL_BIN:-sysctl}"`, `CGROUP_MEM_DIR="${CGROUP_MEM_DIR:-/sys/fs/cgroup/memory}"`
  - `validate_swappiness_mode <mode>` → returns `0` iff `<mode>` is `default`, `low_swap`, or `emergency`
  - `get_configured_swappiness_mode [config_file]` → prints `default|low_swap|emergency` (jq-free; falls back to `low_swap` if `swappinessMode` is absent and `enableSysctlTuning` is `true`, else `default`)
  - `apply_docker_cgroup_swappiness <value>` → writes `<value>` (`0`, `1`, or `60`) to `${CGROUP_MEM_DIR}/docker/memory.swappiness` and `${CGROUP_MEM_DIR}/docker/*/memory.swappiness` if present; prints count of updated cgroup files; returns `0` even if Docker cgroup dir is absent
  - `apply_swappiness_mode_value <mode> [apply_default_values]` → validates `<mode>`; for `low_swap` applies `vm.swappiness=1`, `vm.vfs_cache_pressure=10`, `vm.dirty_writeback_centisecs=6000`, `vm.dirty_expire_centisecs=6000`; for `emergency` applies `vm.swappiness=0`, `vm.vfs_cache_pressure=100`, `vm.dirty_writeback_centisecs=6000`, `vm.dirty_expire_centisecs=6000` + `apply_docker_cgroup_swappiness 0`; for `default` restores ADM defaults (`60`, `100`, `500`, `3000` + Docker cgroup `60`) only when `apply_default_values=1`, otherwise no-ops.

- [ ] **Step 1: Add failing unit tests for swappiness mode helpers in `tests/test_tweaks.sh`**

Add tests covering:
- `validate_swappiness_mode` accepts `default`, `low_swap`, `emergency` and rejects `""`, `off`, `zero`, `EMERGENCY`, injection strings, and newlines.
- `get_configured_swappiness_mode` (under `PATH="$MIN_PATH"` without `jq`): reads explicit `swappinessMode`, maps legacy `enableSysctlTuning: true` (no `swappinessMode`) → `low_swap`, maps legacy `false` / missing file / invalid value → `default`.
- `apply_swappiness_mode_value` against mock `SYSCTL_BIN` + mock `CGROUP_MEM_DIR`:
  - `low_swap` writes `vm.swappiness=1`, `vm.vfs_cache_pressure=10`, `vm.dirty_writeback_centisecs=6000`, `vm.dirty_expire_centisecs=6000`.
  - `emergency` writes `vm.swappiness=0`, `vm.vfs_cache_pressure=100`, `vm.dirty_writeback_centisecs=6000`, `vm.dirty_expire_centisecs=6000`, and sets `0` in mock `docker/memory.swappiness` and `docker/abc123/memory.swappiness`.
  - `emergency` succeeds cleanly when `CGROUP_MEM_DIR` does not exist.
  - `default` with `apply_default_values=0` does not call `sysctl`; with `apply_default_values=1` writes `60`, `100`, `500`, `3000` and sets Docker cgroup `memory.swappiness` to `60`.

- [ ] **Step 2: Run `tests/test_tweaks.sh` to verify new tests fail**

Run: `bash tests/test_tweaks.sh`
Expected: FAIL (`validate_swappiness_mode: not found`).

- [ ] **Step 3: Implement helpers in `CONTROL/lib.sh` and add `"swappinessMode": "default"` to `etc/mountfix.conf`**

- Add `SYSCTL_BIN` and `CGROUP_MEM_DIR` env defaults near the top of `CONTROL/lib.sh`.
- Implement `validate_swappiness_mode`, `get_configured_swappiness_mode`, `apply_docker_cgroup_swappiness`, and `apply_swappiness_mode_value` in `CONTROL/lib.sh`.
- Add `"swappinessMode": "default"` to `etc/mountfix.conf`.
- Update `Test 1` in `tests/test_lifecycle.sh` to also assert `.swappinessMode == "default"`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bash tests/test_tweaks.sh && bash tests/test_lifecycle.sh`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add CONTROL/lib.sh etc/mountfix.conf tests/test_tweaks.sh tests/test_lifecycle.sh
git commit -m "feat: add jq-free swappinessMode helpers and Docker cgroup sync"
```

---

### Task 2: Wire `swappinessMode` into `CONTROL/start-stop.sh`

**Files:**
- Modify: `CONTROL/start-stop.sh`
- Test: `tests/test_lifecycle.sh`

**Interfaces:**
- Consumes from Task 1: `get_configured_swappiness_mode`, `apply_swappiness_mode_value`.

- [ ] **Step 1: Add failing boot-lifecycle tests in `tests/test_lifecycle.sh`**

Extend `Test 7` in `tests/test_lifecycle.sh` (running with mock `SYSCTL_BIN` and mock `CGROUP_MEM_DIR`) to assert:
- `swappinessMode: "default"` → `sysctl` is NOT invoked; log records disabled/ADM default.
- Legacy `enableSysctlTuning: true` (no `swappinessMode`) → resolves to `low_swap`, applies `vm.swappiness=1`, `vm.vfs_cache_pressure=10`, `vm.dirty_writeback_centisecs=6000`, `vm.dirty_expire_centisecs=6000`, logs previous values.
- `swappinessMode: "emergency"` → applies `vm.swappiness=0`, `vm.vfs_cache_pressure=100`, `vm.dirty_writeback_centisecs=6000`, `vm.dirty_expire_centisecs=6000`, writes `0` to mock Docker cgroups, logs mode and previous values.
- `start-stop.sh stop` does NOT invoke `sysctl` or touch Docker cgroups.

- [ ] **Step 2: Run `tests/test_lifecycle.sh` to verify new assertions fail**

Run: `bash tests/test_lifecycle.sh`
Expected: FAIL on `emergency` mode assertions.

- [ ] **Step 3: Update `apply_sysctl_tuning()` in `CONTROL/start-stop.sh`**

Replace binary `is_sysctl_tuning_enabled` check with `mode=$(get_configured_swappiness_mode)`:
- If `mode = "default"`, log `"Swappiness/sysctl tuning set to ADM default; skipping."` and return 0.
- Otherwise log previous `swappiness`, `vfs_cache_pressure`, `dirty_writeback_centisecs`, `dirty_expire_centisecs` plus target `mode`, and call `apply_swappiness_mode_value "$mode" 0`.

- [ ] **Step 4: Run `tests/test_lifecycle.sh` and `tests/test_start_stop.sh`**

Run: `bash tests/test_lifecycle.sh && bash tests/test_start_stop.sh`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add CONTROL/start-stop.sh tests/test_lifecycle.sh
git commit -m "feat: apply configured swappinessMode on boot in start-stop.sh"
```

---

### Task 3: Extend `common.sh` & `tweaks.cgi` for `swappinessMode`, Live Apply, and Telemetry

**Files:**
- Modify: `webman/scripts/common.sh`
- Test: `tests/test_tweaks.sh`

**Interfaces:**
- Consumes from Task 1: `validate_swappiness_mode`, `get_configured_swappiness_mode`, `apply_swappiness_mode_value`.
- Produces via `tweaks.cgi?act=get` and `tweaks.cgi?act=apply`:
  - `config`: `{"cpuGovernor": "<gov>", "swappinessMode": "<mode>", "enableSysctlTuning": <bool>}`
  - `runtime`: adds `"vfsCachePressure": "<val>"`, `"dockerCgroupCount": <int>`, `"dockerCgroupZeroCount": <int>` alongside existing `cpuFreqSupported`, `activeGovernor`, `availableGovernors`, `allowedGovernors`, `coreFreqsMhz`, `swappiness`, `swapUsedKB`, `swapTotalKB`.
  - `POST tweaks.cgi?act=apply` accepts `{"cpuGovernor": "...", "swappinessMode": "default|low_swap|emergency"}` (and still accepts legacy `enableSysctlTuning` boolean if `swappinessMode` is omitted).

- [ ] **Step 1: Add failing CGI & config-persistence tests in `tests/test_tweaks.sh`**

Add tests for:
- `save_mountfix_config` preserves `swappinessMode` when omitted (App Relocation save) and rejects invalid `swappinessMode` (e.g. `"zero"`, `123`).
- `GET tweaks.cgi?act=get` returns `config.swappinessMode` (including legacy `enableSysctlTuning: true` → `"low_swap"`), `runtime.vfsCachePressure`, `runtime.dockerCgroupCount`, `runtime.dockerCgroupZeroCount` using mock `PROC_VFS_CACHE_PRESSURE_FILE` and `CGROUP_MEM_DIR`.
- `POST tweaks.cgi?act=apply` with `{"cpuGovernor":"schedutil","swappinessMode":"emergency"}`:
  - Persists `swappinessMode: "emergency"` and `enableSysctlTuning: true` (preserving `targetVolume` and `selectedApps`).
  - Immediately invokes `SYSCTL_BIN` with `vm.swappiness=0`, `vm.vfs_cache_pressure=100`, `dirty_writeback_centisecs=6000`, `dirty_expire_centisecs=6000` and writes `0` to mock Docker cgroups.
- `POST tweaks.cgi?act=apply` transitioning from `"emergency"` → `"default"`:
  - Persists `swappinessMode: "default"` and `enableSysctlTuning: false`.
  - Restores ADM defaults (`vm.swappiness=60`, `vm.vfs_cache_pressure=100`, `dirty_writeback_centisecs=500`, `dirty_expire_centisecs=3000`) and Docker cgroups `60`.
- `POST tweaks.cgi?act=apply` keeping `"default"` → `"default"` (changing only `cpuGovernor`):
  - Does NOT invoke `SYSCTL_BIN`.
- `POST tweaks.cgi?act=apply` with invalid `swappinessMode` (`"zero"`) fails cleanly without mutating `mountfix.conf` or invoking `SYSCTL_BIN`.

- [ ] **Step 2: Run `tests/test_tweaks.sh` to verify new tests fail**

Run: `bash tests/test_tweaks.sh`
Expected: FAIL.

- [ ] **Step 3: Update `load_mountfix_config`, `save_mountfix_config`, `get_tweaks_status_json`, and `save_mountfix_tweaks` in `webman/scripts/common.sh`**

- `load_mountfix_config`: include `"swappinessMode": "default"` in fallback JSON.
- `save_mountfix_config`: accept optional string `swappinessMode`, validate via `validate_swappiness_mode`, preserve existing `swappinessMode` when omitted, keep `enableSysctlTuning` in sync when `swappinessMode` is explicitly provided, and write all 5 keys (`targetVolume`, `selectedApps`, `enableSysctlTuning`, `swappinessMode`, `cpuGovernor`).
- `get_tweaks_status_json`: read `swappinessMode` via `get_configured_swappiness_mode`, read `${PROC_VFS_CACHE_PRESSURE_FILE:-/proc/sys/vm/vfs_cache_pressure}`, count Docker cgroup `memory.swappiness` files and how many equal `0`, and include them in the JSON output.
- `save_mountfix_tweaks`: accept `swappinessMode` (or fallback from `enableSysctlTuning`), validate before writing config, read previous `swappinessMode` before saving, persist merged config, apply `cpuGovernor` if supported, and call `apply_swappiness_mode_value "$mode" "$restore_default"` (where `restore_default=1` only when transitioning from non-`default` to `default`).

- [ ] **Step 4: Run `tests/test_tweaks.sh` and `tests/test_lib_and_cgi.sh` and `tests/test_config_parsing.sh`**

Run: `bash tests/test_tweaks.sh && bash tests/test_lib_and_cgi.sh && bash tests/test_config_parsing.sh`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add webman/scripts/common.sh tests/test_tweaks.sh
git commit -m "feat: add swappinessMode persistence, live apply, and VM telemetry to tweaks.cgi"
```

---

### Task 4: Update Tweaks Tab UI (`webman/mf_tweaks.js`) & Quick Guide (`webman/mf_actions.js`)

**Files:**
- Modify: `webman/mf_tweaks.js`
- Modify: `webman/mf_actions.js`
- Rebuild: `webman/mountfix.js` (via `./buildJs.sh`)
- Test: `tests/test_ui_build.sh`

**Interfaces:**
- Consumes from Task 3: `tweaks.cgi?act=get` (`config.swappinessMode`, `runtime.swappiness`, `runtime.vfsCachePressure`, `runtime.swapUsedKB`, `runtime.swapTotalKB`, `runtime.dockerCgroupCount`, `runtime.dockerCgroupZeroCount`) and `POST tweaks.cgi?act=apply` (`{cpuGovernor, swappinessMode}`).

- [ ] **Step 1: Add failing UI tests in `tests/test_ui_build.sh`**

Update the `MountFix.Tweaks` section in `tests/test_ui_build.sh` to assert:
- `#rgSwappinessMode` radiogroup exposes exactly `['default', 'low_swap', 'emergency']` with ADM Default / Recommended labels.
- `loadTweaksStatus` populates `#rgSwappinessMode`, updates `#tweaksVmHint` with the mode-specific hint + `See Quick Guide (?)` link, and renders live `vm.swappiness`, `vfs_cache_pressure`, swap MB, and Docker cgroup sync status when `dockerCgroupCount > 0`.
- Selecting a different swappiness radio updates `#tweaksVmHint` locally without issuing any AJAX call (Apply-only contract).
- `applyTweaks()` sends `POST` with `{ cpuGovernor, swappinessMode }` (no legacy `enableSysctlTuning` checkbox needed) and unmasks on failure.
- `showHelpDialog()` documents all 3 swappiness modes (`ADM Default`, `Low Swap`, `Emergency Only / Anti-HDD-Wakeup`) and the UPS caveat.

- [ ] **Step 2: Run `tests/test_ui_build.sh` to verify new assertions fail**

Run: `bash tests/test_ui_build.sh`
Expected: FAIL.

- [ ] **Step 3: Implement Swappiness Mode selector in `webman/mf_tweaks.js` and update Quick Guide in `webman/mf_actions.js`**

- In `webman/mf_tweaks.js`:
  - Add `getSwappinessModeHintHtml(mode)` and `updateSwappinessModeHint(mode)` with concise 1–2 sentence inline hints for `default`, `low_swap`, and `emergency` (including the 60s dirty-writeback UPS note on `low_swap`/`emergency`) + `See Quick Guide (?)` link.
  - Replace `#chkSysctlTuning` in the **Memory & Swap (Sysctl)** fieldset with `#rgSwappinessMode` (`xtype: 'radiogroup'`, `columns: 1`, `vertical: true`):
    1. `ADM Default (Off)` (`inputValue: 'default'`, `#rbSwapDefault`)
    2. `Low Swap (swappiness=1, vfs_cache_pressure=10)` (`inputValue: 'low_swap'`, `#rbSwapLow`)
    3. `Emergency Only / Anti-HDD-Wakeup (swappiness=0, vfs_cache_pressure=100 + Docker cgroups)` (`inputValue: 'emergency'`, `#rbSwapEmergency`)
  - Wire `afterrender` click handler on `#tweaksVmHint` for `.mf-tweaks-help-link` → `fn.showHelpDialog()`.
  - Update `applyTweaksDataToUI` to render `vfs_cache_pressure` and optional `Docker cgroups=0: X/Y` in `#tweaksVmStatus`, and set `#rgSwappinessMode` with `suspendEvents()`/`resumeEvents()`.
  - Update `applyTweaks()` to send `{ cpuGovernor: selectedGov, swappinessMode: selectedSwapMode }`.
- In `webman/mf_actions.js`:
  - Update the **Tweaks** section of `showHelpDialog()` to document the 3 Swappiness / VM Memory modes, immediate Apply + boot persistence, Docker cgroup v1 sync, and the 60s dirty writeback UPS recommendation.
- Rebuild `webman/mountfix.js` via `sh ./buildJs.sh`.

- [ ] **Step 4: Run `tests/test_ui_build.sh`**

Run: `bash tests/test_ui_build.sh`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add webman/mf_tweaks.js webman/mf_actions.js webman/mountfix.js tests/test_ui_build.sh
git commit -m "feat: add 3-mode Swappiness selector to Tweaks tab and Quick Guide"
```

---

### Task 5: Update All Documentation, README, Diagrams & Full Verification

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `IDEAS.md`

**Interfaces:**
- None (documentation & end-to-end verification).

- [ ] **Step 1: Update `README.md`**

- Update the `Features` / `System Tweaks` / `Architecture & Technical Details` tables and bullets to describe the 3 **Swappiness / VM Memory Modes** (`default`, `low_swap`, `emergency` with Docker cgroup v1 sync), immediate **Apply** + boot persistence, live telemetry (`vm.swappiness`, `vfs_cache_pressure`, swap usage, Docker cgroup sync), UPS caveat for 60s dirty writeback, and `tweaks.cgi` JSON contract.
- Update the `IDEAS.md` link summary in `README.md` to mark §5 as implemented.

- [ ] **Step 2: Update `docs/ARCHITECTURE.md`**

- Update §4.4 (`CONTROL/lib.sh` helper list), §4.5 (`save_mountfix_config` / `save_mountfix_tweaks` schema with `swappinessMode` and legacy `enableSysctlTuning` fallback), and §6 (**Tweaks: CPU Frequency Governor & Swappiness Modes**).
- Update the Mermaid `sequenceDiagram` in §6 to include `swappinessMode`, `Sysctl` / Docker cgroup v1 (`/sys/fs/cgroup/memory/docker`), `vfs_cache_pressure`, and live Apply + boot persistence flow.

- [ ] **Step 3: Update `IDEAS.md`**

- Update §5 status banner to **Implemented** (listing touched files and tests), matching the format of §6 and §7.

- [ ] **Step 4: Run full test suite & end-to-end APKG build test**

Run: `bash tests/run_all.sh`
Expected: Every test script passes (including `test_tweaks.sh`, `test_lifecycle.sh`, `test_ui_build.sh`, `test_end_to_end_build.sh`).

- [ ] **Step 5: Commit**

```bash
git add README.md docs/ARCHITECTURE.md IDEAS.md
git commit -m "docs: document Swappiness modes, Docker cgroup sync, and updated Tweaks diagram"
```
