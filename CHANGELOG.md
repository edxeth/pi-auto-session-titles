# Changelog

## [Unreleased]

## [1.2.0] - 2026-12-01

### Changed

#### `/rename-session` titles the whole session
Refs: `737511e`

`/rename-session` now names the session after everything you asked for, not only the latest work. Automatic naming is unchanged.

Before, the command sent the first user message plus the newest turns, so titles for long sessions described only the most recent task. A loaded skill or an attached file stored inside the first message could also fill the space, so your real request never reached the title model. The title model now receives the original request, an evenly spaced sample of your requests in between, the latest request, and the latest successful assistant reply, about 6,000 characters in total. Skills and files are replaced with short labels such as `[skill: pi-docs]` or `[file: notes.md]`. See [`/rename-session`](README.md#rename-session).

### Fixed

#### Title requests no longer break Anthropic conversation threads
Refs: `e2c5179`

Fixed the title request taking over the session's Anthropic message thread.

Pi keys Anthropic threads by the session id, and the title request carries that id. With the `anthropic` provider on Pi 1.5.1 or later, and with every `api.anthropic.com` provider on Pi 1.6.0 or later, the title reply replaced the conversation's thread, so the next chat request resent the whole conversation. The title request is now sent as a side request, and the conversation keeps its thread.

#### Automatic naming failures stay visible above the editor
Refs: `dff3b9b`, `250e16e`

Fixed automatic naming failing without any message. The session simply stayed untitled.

A failed attempt now shows one warning line above the editor with the reason and the next step, such as retrying with `/rename-session` or naming the session with `/name <title>`. The line stays until the session gets a title or you leave it. A failed `/rename-session` retry updates the same line; if the reason has not changed, a short chat warning says that the retry failed. No warning appears when `autoSessionTitles.enabled` is `false`. See [When automatic naming fails](README.md#when-automatic-naming-fails).
