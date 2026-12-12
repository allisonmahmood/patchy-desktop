---
name: record-feature-clip
description: Record a short real Patchy Desktop feature demonstration for a pull request or release note, with a poster and optional GIF.
---

# Record one feature

Stage the flow with [test-patchy-desktop](../test-patchy-desktop/SKILL.md) and fictional data. Capture only the app. Keep pairing, account names, personal projects, tokens and notifications out of frame. Save media outside the checkout.

For shared UI, pair the web client before recording. Use `preview_status` and a dedicated `preview_open` tab, then reuse its tab ID. Resize to 1280 × 800, rehearse the steps and return to the start. Use `preview_recording_start`, perform the flow, pause on the outcome and call `preview_recording_stop`. For an Electron-only feature, use an authorized recording of the actual app window. A browser demo cannot verify native behavior.

With ffmpeg and ffprobe on PATH, run `pnpm clip:whats-new <recording> --gif` from the repo root. Omit `--gif` for MP4 and WebP only. If the clip exceeds 12 seconds or 1.5 MB, simplify the steps and record again.

Watch the clip and check the poster for private data, blank frames and legibility. Close the recording tab and stop your dev session. For an authorized PR, attach evidence on GitHub. Otherwise return the local files. Never commit the media.
