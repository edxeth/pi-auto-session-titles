# pi-auto-session-titles

## 🌐 **Join the Community**

> [!NOTE]
> **Building with AI doesn’t have to be a solo grind.**  
> Join our Discord community to meet other people exploring the latest models, tools, workflows, and ideas: **https://discord.gg/whhrDtCrSS**
>
> We talk about what’s new, what’s useful, and what’s actually worth paying attention to in AI.  
> *And if you want more than conversation,* members also get access to **heavily discounted AI products and services** — including deals on tools like **ChatGPT Plus** and more for just a few dollars.

This extension generates automatic session titles for [pi](https://github.com/badlogic/pi-mono).

## What it does

- The extension sets a title after the **first request fully settles**.
- Pi completes automatic retries, compaction recovery, and queued continuation before automatic naming starts.
- The extension uses the original request, the final response from the assistant, tool names, and relevant paths.
- The extension does not change the title when you resume an existing session.
- The `/rename-session` command regenerates the title from the user's requests across the whole session.

Before automatic naming is complete, the session has no explicit title. Pi shows the first user message in the session selector.

### When automatic naming fails

If automatic naming cannot produce a title, the extension shows one warning line above the editor. The line names the safe reason and the next step, for example:

> Session title not generated: no title model is available (model "zai/glm-5v-turbo" is not in the model registry). Check autoSessionTitles in settings.json, then retry with /rename-session, or name the session with /name <title>.

- The warning stays above the editor while the chat scrolls. It has no timer.
- The warning goes away when the session gets a title, through `/name <title>`, a successful `/rename-session`, or another extension. It also goes away when you leave the session.
- Clearing the name does not remove the warning.
- A failed `/rename-session` retry replaces the reason on the same line. If the reason is the same as before, the line does not change, so a short chat warning says that the retry failed.
- Automatic naming runs once per session, so later turns do not repeat the warning or the title request.
- No warning appears when `autoSessionTitles.enabled` is `false`, or when the result arrives after you named the session, cleared its name, switched sessions, or started to leave the session.

## Install

```bash
pi install git:github.com/edxeth/pi-auto-session-titles
```

## Configuration

Set a dedicated model for automatic naming in `~/.pi/agent/settings.json`:

```json
{
  "autoSessionTitles": {
    "enabled": true,
    "provider": "zai",
    "model": "glm-5v-turbo",
    "thinkingLevel": "high"
  }
}
```

If you omit `thinkingLevel`, automatic naming uses `minimal` thinking. This value prevents inheritance of a slow setting for high-reasoning chat.

If you omit `autoSessionTitles.model`, the extension uses the default model of Pi.

## Commands

### `/rename-session`

This command regenerates the session title from the current branch. The title describes the session as a whole, not only the latest work.

The title model receives this evidence:

- the original request: the first user message with the user's own words, up to 600 characters
- an evenly spaced sample of the user's requests in between, in order, each up to 200 characters and 4,000 characters in total; a marker counts the requests left out
- the latest user request, up to 600 characters
- the latest successful assistant reply, up to 600 characters

Older assistant replies are not sent: user requests state the goals, and long assistant text would crowd out the opening request. A loaded skill or an attached file stored inside a user message is replaced with a short label, such as `[skill: pi-docs]` or `[file: notes.md]`. The prompt tells the model to weight the overall arc of the requests more heavily than the latest request.

When title generation fails, the warning names the reason: disabled configuration, a missing title model, authentication failure, a request timeout, a provider error, or output that failed title validation. Provider and credential errors are reduced to safe classifications (rate limit, credentials rejected, server error, network failure); raw error text, payloads, and credentials are never shown. On failure the current title is kept. `/name <title>` is the immediate workaround that sets a session name without AI. Without an automatic-naming warning above the editor, the failure appears as a chat warning. With that warning shown, the failure updates the warning line instead, or adds a short chat warning when the reason has not changed.

A failed title request never produces a fallback title. The deterministic fallback (the opening message's first words) applies only when the title model answered but its output failed validation.

## Notes

- Automatic naming sets only blank session titles.
- If another extension or launcher sets a title first, this extension keeps that title unchanged.
- The `/rename-session` command provides manual title regeneration.
- Automatic naming uses the original request, the final response from the assistant, and tool names.
- When the agent uses built-in file tools, automatic naming includes up to 20 normalized file paths.
- These built-in tools provide a known path field:
  - `read`
  - `edit`
  - `write`
  - `grep`
  - `find`
  - `ls`
- The extension does not extract file paths from custom tools or shell commands.
- The extension does not send these items to the title model:
  - assistant thinking
  - tool-result contents
  - file contents
  - bash commands
  - custom-tool arguments
  - images
  - system prompts
  - available tool schemas
  - other session metadata
- A bare skill invocation, such as `/skill:migrate`, is not the session goal.
- Automatic naming relies on the work that the agent reports and the files that the agent touches.
- The extension limits each context field and the total input for automatic naming.
- The extension also limits the `/rename-session` evidence to about 6,000 characters, so very large sessions do not exceed the title model's context window.
- The extension stops a title-model request after 60 seconds.
- The title request carries the Pi session id. OpenCode gateways route by session and reject requests without `x-opencode-session` (MissingSessionID).
- The configured title model receives relevant paths. These paths can reveal project structure, but they do not contain file contents.
- The extension does not change an automatic title after creation. Compaction does not start automatic naming again.
- The extension keeps titles short and in sentence case. It does not use title case for all words.
- The title prompt states the character budget before generation. Titles are capped at 72 characters.
- An invalid title (over length, over word count, incomplete ending, or ungrounded) triggers one regeneration. The retry prompt names the rejected title and the reason.
- If regeneration still fails, the deterministic fallback applies: the opening message's first words, capped in length. Code never truncates a model title as the primary enforcement.
- A failed title request (provider error, timeout, missing model, authentication) never produces a fallback title; the existing title is kept.
- A failed automatic naming attempt shows a warning line above the editor until the session gets a title or you leave it.
- The configuration for the title model uses `autoSessionTitles.provider`, `autoSessionTitles.model`, and `autoSessionTitles.thinkingLevel` in `~/.pi/agent/settings.json`.

## Development

Install the development dependencies:

```bash
bun install
```

Run the project verification:

```bash
bun run verify
```

The `verify` command runs the behavior tests and the TypeScript type check.
