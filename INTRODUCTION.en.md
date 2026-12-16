# dsh-Agent-Butler · Multi-role Task Board and Acceptance Gates — English Introduction

## 1. What it is
This is a Router/Worker collaboration plugin for DeepSeek Harness. It turns requirements into task cards and coordinates multiple roles through a local task board, hard-gate acceptance checks, an artifact store and a kanban interface.

## 2. Key features
1. Local task board and kanban view covering queued, in-progress, review and completed work.
2. Router/Worker separation with role dispatch, capacity management and watchdog sweeps.
3. Rule-based acceptance gates with stored, addressable artifact references.
4. Collaboration tools for self-checks, progress timelines and release checks.

## 3. Requirements and dependencies
Requires DeepSeek Harness with Node.js ≥ 20. Runtime needs lib/, server/, locale/, tools/, icon.svg and cordis.patch.yml from the package; documentation and tests are also shipped. No third-party npm runtime dependencies are required.

## 4. Installation
Extract the release and load dsh-agent-butler as a local DSH plugin. Confirm the installed version is 2.3.2. When upgrading, stop the old plugin before replacing its directory.

## 5. Usage
In DSH, use the plugin tools to create requirements, split tasks and dispatch them to roles. Track progress on the board, run self-checks during review, then approve or return work. See README and docs/ for the complete flow.

## 6. Package and verification
The current release version is **2.3.2**. Release files include `dsh-agent-butler-2.3.2.zip`, a SHA-256 checksum sidecar and build metadata. They are available in the repository’s `releases/` directory and as assets of this version’s GitHub Release. Verify checksums after download.

## 7. Compatibility and limitations
This release is maintenance only: version constants and packaging verification changed, collaboration behavior did not. Execution depends on a configured host and roles; no worker appears unless the host can provide one.
