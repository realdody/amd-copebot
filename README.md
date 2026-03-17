# driver-bot

Discord bot that tracks AMD Software: Adrenalin Edition driver updates and posts them to a channel using rich embeds.

## Setup

Install dependencies:

```bash
bun install
```

Environment variables:

- `DISCORD_TOKEN` (required)
- `DISCORD_CHANNEL_ID` (required)
- `DISCORD_GUILD_ID` (optional) — register slash commands instantly in a guild
- `DISCORD_PING` (optional) — use `<@userId>`, `<@&roleId>`, or `user:ID` / `role:ID`
- `AMD_RELEASE_NOTES_URL` (optional, default: `https://www.amd.com/en/support/kb/release-notes`)
- `AMD_SITEMAP_URL` (optional, default: `https://www.amd.com/en.sitemap.xml`)
- `AMD_SYMBOL_URL` (optional, default: `https://download.amd.com/dir/bin/amdxcffx64.dll/`)
- `FFX_REPO` (optional, default: `GPUOpen-LibrariesAndSDKs/FidelityFX-SDK`)
- `GITHUB_TOKEN` (optional) — raises GitHub API rate limits
- `CHECK_INTERVAL_MINUTES` (optional, default: `60`, minimum enforced: `5`)
- `STATE_PATH` (optional, default: `./state.json`)

Run the bot:

```bash
bun run index.ts
```

## Notes

- `/check` runs an on-demand update check and replies with the result.
- Global slash command registration can take a while; set `DISCORD_GUILD_ID` for instant updates while testing.
- The bot stores the latest release URL in `state.json` so it won’t re-post the same update.
- The bot checks `AMD_RELEASE_NOTES_URL` first, then falls back to `AMD_SITEMAP_URL`.
- It matches release notes like `RN-RAD-WIN-YY-M-D` (including preview suffixes) and `RN-AMDGPU-WINDOWS-*-X-Y-Z`.
- If AMD blocks scraping on the default page, point `AMD_RELEASE_NOTES_URL` (or `AMD_SITEMAP_URL`) to any RSS/JSON/HTML page that contains those links.
- It also tracks new commits in the FidelityFX-SDK repo and new directories in the AMD symbol server listing.
