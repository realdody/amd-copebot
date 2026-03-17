import { Client, EmbedBuilder, Events, GatewayIntentBits, MessageFlags } from "discord.js";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

type ReleaseInfo = {
  url: string;
  version: string;
  title: string;
  published?: string;
};

type BotState = {
  latestUrl?: string;
  lastCheckedAt?: string;
  latestSeenAt?: string;
  latestGithubSha?: string;
  latestGithubAt?: string;
  latestSymbolName?: string;
  latestSymbolSeenAt?: string;
};

type CheckStatus = "new" | "no-change" | "skipped" | "error";

type CheckResult = {
  status: CheckStatus;
  postedCount?: number;
  lastPostedUrl?: string;
  error?: string;
};

type CheckTrigger = "startup" | "interval" | "command";

type ReleaseCandidate = {
  url: string;
  lastmod?: string;
  lastmodMs?: number;
};

type ReleaseUpdateResult = {
  releases: ReleaseInfo[];
  latestUrl?: string;
  latestSeenAt?: string;
  scanned: boolean;
  candidateCount?: number;
};

type TrackerOutcome = {
  postedCount: number;
  lastPostedUrl?: string;
  state?: Partial<BotState>;
};

type GitHubCommitInfo = {
  sha: string;
  url: string;
  message: string;
  author?: string;
  date?: string;
};

type SymbolCandidate = {
  name: string;
  url: string;
  lastmod?: string;
  lastmodMs?: number;
};

const AMD_RELEASE_NOTES_DEFAULT =
  "https://www.amd.com/en/support/kb/release-notes";
const AMD_SITEMAP_DEFAULT = "https://www.amd.com/en.sitemap.xml";
const FFX_REPO_DEFAULT = "GPUOpen-LibrariesAndSDKs/FidelityFX-SDK";
const AMD_SYMBOL_DEFAULT =
  "https://download.amd.com/dir/bin/amdxcffx64.dll/";
const AMD_EMBED_COLOR = 0xed1c24;

const config = {
  token: process.env.DISCORD_TOKEN,
  channelId: process.env.DISCORD_CHANNEL_ID,
  guildId: process.env.DISCORD_GUILD_ID,
  ping: process.env.DISCORD_PING ?? "",
  releaseNotesUrl:
    process.env.AMD_RELEASE_NOTES_URL ?? AMD_RELEASE_NOTES_DEFAULT,
  sitemapUrl: process.env.AMD_SITEMAP_URL ?? AMD_SITEMAP_DEFAULT,
  githubRepo: process.env.FFX_REPO ?? FFX_REPO_DEFAULT,
  githubToken: process.env.GITHUB_TOKEN,
  symbolUrl: process.env.AMD_SYMBOL_URL ?? AMD_SYMBOL_DEFAULT,
  checkIntervalMinutes: Number.parseInt(
    process.env.CHECK_INTERVAL_MINUTES ?? "60",
    10,
  ),
  statePath: resolve(
    process.env.STATE_PATH ?? join(process.cwd(), "state.json"),
  ),
};

const token = requireEnv("DISCORD_TOKEN", config.token);
const channelId = requireEnv("DISCORD_CHANNEL_ID", config.channelId);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

const fetchHeaders = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/xml;q=0.9,*/*;q=0.8",
};

const pingText = formatPing(config.ping);
const safeIntervalMinutes = Number.isFinite(config.checkIntervalMinutes)
  ? config.checkIntervalMinutes
  : 60;
const checkIntervalMs = Math.max(safeIntervalMinutes, 5) * 60_000;

let checkInProgress = false;

client.once(Events.ClientReady, async () => {
  logInfo(`Logged in as ${client.user?.tag ?? "unknown user"}`);
  await registerCommands();
  await checkForUpdates("startup");
  setInterval(() => {
    void checkForUpdates("interval");
  }, checkIntervalMs);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) {
    return;
  }
  if (interaction.commandName !== "check") {
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await checkForUpdates("command");

  if (result.status === "new") {
    const count = result.postedCount ?? 1;
    const latestUrl = result.lastPostedUrl ?? "(unknown url)";
    await interaction.editReply(
      `Posted ${count} update${count === 1 ? "" : "s"}. Latest: ${latestUrl}`,
    );
    return;
  }

  if (result.status === "no-change") {
    await interaction.editReply("No new updates found.");
    return;
  }

  if (result.status === "skipped") {
    await interaction.editReply("A check is already running. Try again soon.");
    return;
  }

  await interaction.editReply(
    `Check failed: ${result.error ?? "Unknown error"}`,
  );
});

await client.login(token);

async function checkForUpdates(trigger: CheckTrigger): Promise<CheckResult> {
  if (checkInProgress) {
    logWarn("Check already in progress", { trigger });
    return { status: "skipped" };
  }
  checkInProgress = true;
  const sources = [config.releaseNotesUrl, config.sitemapUrl];
  logInfo("Checking for driver updates", { trigger, sources });

  try {
    const state = await loadState(config.statePath);
    const nextState: BotState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
    };
    let postedCount = 0;
    let lastPostedUrl: string | undefined;
    let trackerSuccess = 0;
    let trackerFailures = 0;

    const releaseOutcome = await runTracker("release", async () =>
      runReleaseTracker(state, sources),
    );
    if (releaseOutcome.outcome) {
      trackerSuccess += 1;
      postedCount += releaseOutcome.outcome.postedCount;
      lastPostedUrl = releaseOutcome.outcome.lastPostedUrl ?? lastPostedUrl;
      if (releaseOutcome.outcome.state) {
        Object.assign(nextState, releaseOutcome.outcome.state);
      }
    } else if (releaseOutcome.error) {
      trackerFailures += 1;
    }

    const githubOutcome = await runTracker("github", async () =>
      runGithubTracker(state),
    );
    if (githubOutcome.outcome) {
      trackerSuccess += 1;
      postedCount += githubOutcome.outcome.postedCount;
      lastPostedUrl = githubOutcome.outcome.lastPostedUrl ?? lastPostedUrl;
      if (githubOutcome.outcome.state) {
        Object.assign(nextState, githubOutcome.outcome.state);
      }
    } else if (githubOutcome.error) {
      trackerFailures += 1;
    }

    const symbolOutcome = await runTracker("symbols", async () =>
      runSymbolTracker(state),
    );
    if (symbolOutcome.outcome) {
      trackerSuccess += 1;
      postedCount += symbolOutcome.outcome.postedCount;
      lastPostedUrl = symbolOutcome.outcome.lastPostedUrl ?? lastPostedUrl;
      if (symbolOutcome.outcome.state) {
        Object.assign(nextState, symbolOutcome.outcome.state);
      }
    } else if (symbolOutcome.error) {
      trackerFailures += 1;
    }

    await saveState(config.statePath, nextState);

    if (postedCount > 0) {
      return {
        status: "new",
        postedCount,
        lastPostedUrl,
      };
    }

    if (trackerFailures > 0 && trackerSuccess === 0) {
      return {
        status: "error",
        error: "All trackers failed. Check logs for details.",
      };
    }

    return { status: "no-change" };
  } catch (error) {
    const message = formatError(error);
    logError("Failed to check for updates", { trigger, error: message });
    return { status: "error", error: message };
  } finally {
    checkInProgress = false;
  }
}

async function sendReleaseMessage(release: ReleaseInfo) {
  const embed = new EmbedBuilder()
    .setTitle(release.title)
    .setURL(release.url)
    .setColor(AMD_EMBED_COLOR)
    .setDescription(
      "New AMD driver release notes are live.",
    )
    .addFields(
      { name: "Version", value: release.version, inline: true },
      {
        name: "Release Date",
        value: release.published ?? "Unknown",
        inline: true,
      },
      { name: "Release Notes", value: `[Open on AMD](${release.url})` },
    )
    .setFooter({ text: "AMD Release Notes" })
    .setTimestamp(new Date());

  await sendEmbedMessage(embed, {
    type: "release",
    url: release.url,
    version: release.version,
  });
}

async function sendGithubMessage(commit: GitHubCommitInfo) {
  const shortSha = commit.sha.slice(0, 7);
  const description = formatCommitMessage(commit.message);
  const embed = new EmbedBuilder()
    .setTitle("FidelityFX-SDK Update")
    .setURL(commit.url)
    .setColor(0x2da44e)
    .setDescription(description)
    .addFields(
      { name: "Commit", value: shortSha, inline: true },
      {
        name: "Author",
        value: commit.author ?? "Unknown",
        inline: true,
      },
      {
        name: "Date",
        value: commit.date ? formatDate(commit.date) : "Unknown",
        inline: true,
      },
      {
        name: "Repository",
        value: `[${config.githubRepo}](https://github.com/${config.githubRepo})`,
      },
    )
    .setFooter({ text: "GitHub" })
    .setTimestamp(new Date());

  await sendEmbedMessage(embed, {
    type: "github",
    sha: commit.sha,
    url: commit.url,
  });
}

async function sendSymbolMessage(candidate: SymbolCandidate) {
  const embed = new EmbedBuilder()
    .setTitle("AMD Symbol Server Update")
    .setURL(candidate.url)
    .setColor(AMD_EMBED_COLOR)
    .setDescription("New amdxcffx64.dll symbols are available.")
    .addFields(
      { name: "Directory", value: candidate.name, inline: true },
      {
        name: "Last Modified",
        value: formatSymbolTimestamp(candidate.lastmodMs) ?? "Unknown",
        inline: true,
      },
      { name: "Download", value: `[Open directory](${candidate.url})` },
    )
    .setFooter({ text: "AMD Symbol Server" })
    .setTimestamp(new Date());

  await sendEmbedMessage(embed, {
    type: "symbols",
    directory: candidate.name,
    url: candidate.url,
  });
}

async function sendEmbedMessage(
  embed: EmbedBuilder,
  details: Record<string, unknown>,
) {
  const channel = await client.channels.fetch(channelId);
  if (!channel || !channel.isSendable()) {
    throw new Error("Configured DISCORD_CHANNEL_ID is not a text channel.");
  }

  await channel.send({ content: pingText || undefined, embeds: [embed] });
  logInfo("Posted update", details);
}

async function runReleaseTracker(
  state: BotState,
  sources: string[],
): Promise<TrackerOutcome> {
  const updates = await findReleaseUpdates(sources, state);
  const stateUpdate: Partial<BotState> = {
    latestUrl: updates.latestUrl ?? state.latestUrl,
    latestSeenAt: updates.latestSeenAt ?? state.latestSeenAt,
  };

  if (updates.releases.length === 0) {
    logInfo("No new release notes", {
      latest: updates.latestUrl ?? state.latestUrl ?? "unknown",
    });
    return { postedCount: 0, state: stateUpdate };
  }

  for (const release of updates.releases) {
    await sendReleaseMessage(release);
  }

  const latestRelease = updates.releases[updates.releases.length - 1];
  if (latestRelease) {
    stateUpdate.latestUrl = updates.latestUrl ?? latestRelease.url;
  }

  return {
    postedCount: updates.releases.length,
    lastPostedUrl: latestRelease?.url,
    state: stateUpdate,
  };
}

async function runGithubTracker(state: BotState): Promise<TrackerOutcome> {
  const commit = await fetchLatestGithubCommit(
    config.githubRepo,
    config.githubToken,
  );
  const stateUpdate: Partial<BotState> = {
    latestGithubSha: commit.sha,
    latestGithubAt: commit.date,
  };

  if (state.latestGithubSha === commit.sha) {
    logInfo("No new GitHub commits", {
      repo: config.githubRepo,
      sha: commit.sha,
    });
    return { postedCount: 0, state: stateUpdate };
  }

  await sendGithubMessage(commit);
  return {
    postedCount: 1,
    lastPostedUrl: commit.url,
    state: stateUpdate,
  };
}

async function runSymbolTracker(state: BotState): Promise<TrackerOutcome> {
  const symbolUrl = ensureTrailingSlash(config.symbolUrl);
  const { text } = await fetchText(symbolUrl);
  const candidates = extractSymbolCandidates(text, symbolUrl);
  if (candidates.length === 0) {
    logWarn("No symbol server entries found", { source: symbolUrl });
    return { postedCount: 0 };
  }

  candidates.sort((a, b) => (a.lastmodMs ?? 0) - (b.lastmodMs ?? 0));
  const latest = candidates[candidates.length - 1];
  logInfo("Symbol server scanned", {
    source: symbolUrl,
    candidates: candidates.length,
    latest: latest?.name ?? "unknown",
  });

  const stateUpdate: Partial<BotState> = {
    latestSymbolName: latest?.name ?? state.latestSymbolName,
    latestSymbolSeenAt: latest?.lastmodMs
      ? new Date(latest.lastmodMs).toISOString()
      : state.latestSymbolSeenAt,
  };

  const lastSeenMs = state.latestSymbolSeenAt
    ? Date.parse(state.latestSymbolSeenAt)
    : Number.NaN;
  let newCandidates: SymbolCandidate[] = [];

  if (Number.isFinite(lastSeenMs)) {
    newCandidates = candidates.filter(
      (candidate) => (candidate.lastmodMs ?? 0) > lastSeenMs,
    );
  } else if (latest) {
    if (state.latestSymbolName && state.latestSymbolName === latest.name) {
      return { postedCount: 0, state: stateUpdate };
    }
    newCandidates = [latest];
  }

  if (newCandidates.length === 0) {
    return { postedCount: 0, state: stateUpdate };
  }

  newCandidates.sort((a, b) => (a.lastmodMs ?? 0) - (b.lastmodMs ?? 0));
  for (const candidate of newCandidates) {
    await sendSymbolMessage(candidate);
  }

  const latestCandidate = newCandidates[newCandidates.length - 1];
  return {
    postedCount: newCandidates.length,
    lastPostedUrl: latestCandidate?.url,
    state: stateUpdate,
  };
}

async function runTracker(
  name: string,
  runner: () => Promise<TrackerOutcome>,
): Promise<{ outcome?: TrackerOutcome; error?: string }> {
  try {
    const outcome = await runner();
    return { outcome };
  } catch (error) {
    const message = formatError(error);
    logError(`Tracker failed: ${name}`, { error: message });
    return { error: message };
  }
}

async function findReleaseUpdates(
  sources: string[],
  state: BotState,
): Promise<ReleaseUpdateResult> {
  let lastError: Error | null = null;

  for (const source of sources) {
    try {
      const { text } = await fetchText(source);

      if (isSitemapSource(source, text)) {
        const result = await resolveSitemapUpdates(text, state);
        if (result.scanned) {
          logInfo("Sitemap scanned", {
            source,
            candidates: result.candidateCount ?? 0,
            newReleases: result.releases.length,
            latest: result.latestUrl ?? "unknown",
          });
          return result;
        }
        continue;
      }

      const releaseUrls = extractReleaseUrls(text);
      logInfo("Source scanned", { source, matches: releaseUrls.length });

      if (releaseUrls.length === 0) {
        if (isReleaseNotesUrl(source)) {
          logWarn("Release notes page provided directly", { source });
          const release = await fetchReleaseDetails(source, "unknown");
          if (state.latestUrl === release.url) {
            return { releases: [], latestUrl: release.url, scanned: true };
          }
          return { releases: [release], latestUrl: release.url, scanned: true };
        }
        continue;
      }

      const latestUrl = pickLatestReleaseUrl(releaseUrls);
      if (state.latestUrl === latestUrl) {
        return { releases: [], latestUrl: latestUrl, scanned: true };
      }

      const version = parseReleaseVersion(latestUrl) ?? "unknown";
      const release = await fetchReleaseDetails(latestUrl, version);
      return { releases: [release], latestUrl: latestUrl, scanned: true };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  const sourcesList = sources.join(", ");
  if (lastError) {
    throw new Error(
      `No release notes URLs found. Sources checked: ${sourcesList}. Last error: ${lastError.message}`,
    );
  }
  throw new Error(
    `No release notes URLs found. Sources checked: ${sourcesList}.`,
  );
}

async function resolveSitemapUpdates(
  content: string,
  state: BotState,
): Promise<ReleaseUpdateResult> {
  const candidates = extractReleaseCandidatesFromSitemap(content);
  if (candidates.length === 0) {
    return { releases: [], scanned: false, candidateCount: 0 };
  }

  const withDates = candidates.filter((candidate) =>
    Number.isFinite(candidate.lastmodMs),
  );
  if (withDates.length === 0) {
    const urls = candidates.map((candidate) => candidate.url);
    const latestUrl = pickLatestReleaseUrl(urls);
    if (state.latestUrl === latestUrl) {
      return { releases: [], latestUrl, scanned: true, candidateCount: candidates.length };
    }
    const version = parseReleaseVersion(latestUrl) ?? "unknown";
    const release = await fetchReleaseDetails(latestUrl, version);
    return {
      releases: [release],
      latestUrl,
      scanned: true,
      candidateCount: candidates.length,
    };
  }

  withDates.sort((a, b) => (a.lastmodMs ?? 0) - (b.lastmodMs ?? 0));
  const latest = withDates[withDates.length - 1];
  const lastSeenMs = state.latestSeenAt
    ? Date.parse(state.latestSeenAt)
    : Number.NaN;

  let newCandidates: ReleaseCandidate[] = [];
  if (Number.isFinite(lastSeenMs)) {
    newCandidates = withDates.filter(
      (candidate) => (candidate.lastmodMs ?? 0) > lastSeenMs,
    );
  } else if (latest) {
    if (state.latestUrl && state.latestUrl === latest.url) {
      return {
        releases: [],
        latestUrl: latest.url,
        latestSeenAt: latest.lastmod,
        scanned: true,
        candidateCount: candidates.length,
      };
    }
    newCandidates = [latest];
  }

  if (newCandidates.length === 0) {
    return {
      releases: [],
      latestUrl: latest?.url,
      latestSeenAt: latest?.lastmod,
      scanned: true,
      candidateCount: candidates.length,
    };
  }

  newCandidates.sort((a, b) => (a.lastmodMs ?? 0) - (b.lastmodMs ?? 0));
  const releases: ReleaseInfo[] = [];
  for (const candidate of newCandidates) {
    const version = parseReleaseVersion(candidate.url) ?? "unknown";
    const release = await fetchReleaseDetails(candidate.url, version);
    if (!release.published && candidate.lastmod) {
      release.published = formatDate(candidate.lastmod);
    }
    releases.push(release);
  }

  return {
    releases,
    latestUrl: latest?.url,
    latestSeenAt: latest?.lastmod,
    scanned: true,
    candidateCount: candidates.length,
  };
}

async function fetchLatestGithubCommit(
  repo: string,
  token?: string,
): Promise<GitHubCommitInfo> {
  const url = `https://api.github.com/repos/${repo}/commits?per_page=1`;
  const headers: Record<string, string> = {
    "User-Agent": "driver-bot",
    Accept: "application/vnd.github+json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Failed to fetch GitHub commits (${response.status})`);
  }

  const data = (await response.json()) as unknown;
  const item = Array.isArray(data) ? data[0] : data;
  if (!item || typeof item !== "object" || !("sha" in item)) {
    throw new Error("No commit data returned from GitHub.");
  }

  const commitData = item as {
    sha?: string;
    html_url?: string;
    commit?: {
      message?: string;
      author?: { name?: string; date?: string };
    };
    author?: { login?: string };
  };
  if (!commitData.sha) {
    throw new Error("No commit SHA returned from GitHub.");
  }

  logInfo("GitHub commit fetched", { repo, sha: commitData.sha });

  return {
    sha: commitData.sha,
    url: commitData.html_url ?? `https://github.com/${repo}/commit/${commitData.sha}`,
    message: commitData.commit?.message ?? "New commit",
    author: commitData.commit?.author?.name ?? commitData.author?.login,
    date: commitData.commit?.author?.date,
  };
}

function extractSymbolCandidates(
  content: string,
  baseUrl: string,
): SymbolCandidate[] {
  const candidates: SymbolCandidate[] = [];
  const rowPattern =
    /<A HREF="([^"]+)">[^<]*<\/A>\s+(\d{2}-[A-Za-z]{3}-\d{4})\s+(\d{2}:\d{2})/gi;
  let match = rowPattern.exec(content);

  while (match) {
    const href = match[1]?.trim();
    if (!href || href === "../") {
      match = rowPattern.exec(content);
      continue;
    }
    const name = href.endsWith("/") ? href.slice(0, -1) : href;
    const timestamp = parseSymbolTimestamp(match[2], match[3]);
    const lastmodMs = Number.isFinite(timestamp) ? timestamp : undefined;
    const lastmod = lastmodMs ? new Date(lastmodMs).toISOString() : undefined;
    const url = new URL(href, baseUrl).toString();
    candidates.push({ name, url, lastmod, lastmodMs });
    match = rowPattern.exec(content);
  }

  return candidates;
}

function parseSymbolTimestamp(datePart?: string, timePart?: string): number | undefined {
  if (!datePart || !timePart) {
    return undefined;
  }
  const dateMatch = datePart.match(/(\d{2})-([A-Za-z]{3})-(\d{4})/);
  const timeMatch = timePart.match(/(\d{2}):(\d{2})/);
  if (!dateMatch || !timeMatch) {
    return undefined;
  }
  const day = Number(dateMatch[1]);
  const monthName = dateMatch[2];
  const year = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const monthMap: Record<string, number> = {
    Jan: 0,
    Feb: 1,
    Mar: 2,
    Apr: 3,
    May: 4,
    Jun: 5,
    Jul: 6,
    Aug: 7,
    Sep: 8,
    Oct: 9,
    Nov: 10,
    Dec: 11,
  };
  const month = monthMap[monthName as keyof typeof monthMap];
  if (month === undefined) {
    return undefined;
  }
  return Date.UTC(year, month, day, hour, minute);
}

function extractReleaseCandidatesFromSitemap(
  content: string,
): ReleaseCandidate[] {
  const candidates: ReleaseCandidate[] = [];
  const urlPattern =
    /<url>\s*<loc>([^<]+)<\/loc>(?:\s*<lastmod>([^<]+)<\/lastmod>)?/gi;
  let match = urlPattern.exec(content);

  while (match) {
    const url = match[1]?.trim();
    if (!url || !isReleaseNotesUrl(url)) {
      match = urlPattern.exec(content);
      continue;
    }
    const lastmod = match[2]?.trim();
    const lastmodMs = lastmod ? Date.parse(lastmod) : undefined;
    candidates.push({
      url,
      lastmod,
      lastmodMs: Number.isFinite(lastmodMs) ? lastmodMs : undefined,
    });
    match = urlPattern.exec(content);
  }

  return candidates;
}

function isSitemapSource(url: string, content: string): boolean {
  if (url.endsWith(".sitemap.xml")) {
    return true;
  }
  return content.includes("<urlset");
}

function radWinReleasePattern(): RegExp {
  return /(?:https?:\/\/www\.amd\.com)?\/[^"'<>\s]*\/release-notes\/rn-rad-win-\d{2}-\d{1,2}(?:-\d{1,2})?(?:-[a-z0-9-]+)?(?:\.html)?/gi;
}

function amdgpuReleasePattern(): RegExp {
  return /(?:https?:\/\/www\.amd\.com)?\/[^"'<>\s]*\/release-notes\/rn-amdgpu-windows-[a-z0-9-]*\d+-\d+-\d+(?:-[a-z0-9-]+)?(?:\.html)?/gi;
}

function isRadWinReleaseUrl(url: string): boolean {
  return /\/release-notes\/rn-rad-win-\d{2}-\d{1,2}(?:-\d{1,2})?(?:-[a-z0-9-]+)?(?:\.html)?$/i.test(
    url,
  );
}

function isAmdgpuReleaseUrl(url: string): boolean {
  return /\/release-notes\/rn-amdgpu-windows-[a-z0-9-]*\d+-\d+-\d+(?:-[a-z0-9-]+)?(?:\.html)?$/i.test(
    url,
  );
}

function extractReleaseUrls(source: string): string[] {
  const matches = [
    ...(source.match(radWinReleasePattern()) ?? []),
    ...(source.match(amdgpuReleasePattern()) ?? []),
  ];
  if (matches.length === 0) {
    return [];
  }
  const normalized = matches.map((match) =>
    match.startsWith("http") ? match : `https://www.amd.com${match}`,
  );
  return Array.from(new Set(normalized));
}

function pickLatestReleaseUrl(urls: string[]): string {
  const withVersion = urls
    .map((url) => ({ url, versionKey: buildVersionKey(url) }))
    .filter((entry): entry is { url: string; versionKey: number } =>
      Number.isFinite(entry.versionKey),
    );

  if (withVersion.length === 0) {
    const [first] = urls;
    if (!first) {
      throw new Error("No release URLs available to compare.");
    }
    return first;
  }

  withVersion.sort((a, b) => b.versionKey - a.versionKey);
  const [latest] = withVersion;
  if (!latest) {
    throw new Error("Failed to identify latest release URL.");
  }
  return latest.url;
}

function buildVersionKey(url: string): number {
  const radMatch = url.match(/rn-rad-win-(\d{2})-(\d{1,2})(?:-(\d{1,2}))?/i);
  if (radMatch) {
    const year = 2000 + Number(radMatch[1]);
    const month = Number(radMatch[2]);
    const patch = radMatch[3] ? Number(radMatch[3]) : 0;
    return year * 10_000 + month * 100 + patch;
  }

  const amdgpuMatch = url.match(
    /rn-amdgpu-windows-[a-z0-9-]*?(\d+)-(\d+)-(\d+)/i,
  );
  if (amdgpuMatch) {
    const major = Number(amdgpuMatch[1]);
    const minor = Number(amdgpuMatch[2]);
    const patch = Number(amdgpuMatch[3]);
    return major * 10_000 + minor * 100 + patch;
  }

  return Number.NaN;
}

function parseReleaseVersion(url: string): string | null {
  const radMatch = url.match(/rn-rad-win-(\d{2})-(\d{1,2})(?:-(\d{1,2}))?/i);
  if (radMatch) {
    const year = radMatch[1];
    const month = String(Number(radMatch[2]));
    const patch = radMatch[3] ? String(Number(radMatch[3])) : null;
    return patch ? `${year}.${month}.${patch}` : `${year}.${month}`;
  }

  const amdgpuMatch = url.match(
    /rn-amdgpu-windows-[a-z0-9-]*?(\d+)-(\d+)-(\d+)/i,
  );
  if (amdgpuMatch) {
    const major = amdgpuMatch[1];
    const minor = amdgpuMatch[2];
    const patch = amdgpuMatch[3];
    return `${major}.${minor}.${patch}`;
  }

  return null;
}

function isReleaseNotesUrl(url: string): boolean {
  return isRadWinReleaseUrl(url) || isAmdgpuReleaseUrl(url);
}

async function fetchReleaseDetails(
  url: string,
  version: string,
): Promise<ReleaseInfo> {
  const { text } = await fetchText(url);
  const title =
    extractTitle(text) ?? `AMD Driver Release Notes ${version}`;
  const published = extractPublishedDate(text);

  return {
    url,
    version,
    title,
    published: published ?? undefined,
  };
}

function extractTitle(source: string): string | null {
  const match = source.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (!match) {
    return null;
  }
  const title = match[1];
  if (!title) {
    return null;
  }
  return title.replace(/\s*\|\s*AMD.*$/i, "").trim();
}

function extractPublishedDate(source: string): string | null {
  const jsonLdMatch = source.match(/"datePublished"\s*:\s*"([^"]+)"/i);
  const metaMatch = source.match(
    /property="article:published_time"\s*content="([^"]+)"/i,
  );
  const nameMatch = source.match(/name="date"\s*content="([^"]+)"/i);
  const raw = jsonLdMatch?.[1] ?? metaMatch?.[1] ?? nameMatch?.[1];
  if (!raw) {
    return null;
  }
  return formatDate(raw);
}

function formatDate(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return raw;
  }
  return parsed.toISOString().slice(0, 10);
}

function formatCommitMessage(message: string): string {
  const firstLine = message.split("\n")[0]?.trim() ?? "New commit";
  if (firstLine.length <= 256) {
    return firstLine;
  }
  return `${firstLine.slice(0, 253)}...`;
}

function formatSymbolTimestamp(lastmodMs?: number): string | null {
  if (!lastmodMs) {
    return null;
  }
  const date = new Date(lastmodMs).toISOString().replace("T", " ");
  return `${date.slice(0, 16)} UTC`;
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

async function fetchText(url: string): Promise<{ text: string }> {
  const response = await fetch(url, { headers: fetchHeaders });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url} (${response.status})`);
  }
  return { text: await response.text() };
}

async function registerCommands() {
  if (!client.application) {
    logWarn("Discord application not ready; skipping command registration");
    return;
  }

  const commands = [
    {
      name: "check",
      description: "Check for AMD driver updates now",
    },
  ];

  try {
    if (config.guildId) {
      await client.application.commands.set(commands, config.guildId);
      logInfo("Registered guild commands", { guildId: config.guildId });
      return;
    }

    await client.application.commands.set(commands);
    logInfo("Registered global commands");
  } catch (error) {
    logError("Failed to register slash commands", {
      error: formatError(error),
    });
  }
}

async function loadState(path: string): Promise<BotState> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as BotState;
  } catch {
    return {};
  }
}

async function saveState(path: string, state: BotState) {
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function formatPing(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("<@")) {
    return trimmed;
  }
  if (trimmed.startsWith("role:")) {
    return `<@&${trimmed.slice(5).trim()}>`;
  }
  if (trimmed.startsWith("user:")) {
    return `<@${trimmed.slice(5).trim()}>`;
  }
  if (/^\d+$/.test(trimmed)) {
    return `<@${trimmed}>`;
  }
  return trimmed;
}

function requireEnv(name: string, value?: string): string {
  if (!value) {
    logError(`Missing ${name} in environment variables.`);
    process.exit(1);
  }
  return value;
}

function logInfo(message: string, details?: Record<string, unknown>) {
  logWithLevel("INFO", message, details);
}

function logWarn(message: string, details?: Record<string, unknown>) {
  logWithLevel("WARN", message, details);
}

function logError(message: string, details?: Record<string, unknown>) {
  logWithLevel("ERROR", message, details);
}

function logWithLevel(
  level: "INFO" | "WARN" | "ERROR",
  message: string,
  details?: Record<string, unknown>,
) {
  const timestamp = new Date().toISOString();
  const suffix = details ? ` ${JSON.stringify(details)}` : "";
  const line = `${timestamp} [${level}] ${message}${suffix}`;
  if (level === "ERROR") {
    console.error(line);
    return;
  }
  if (level === "WARN") {
    console.warn(line);
    return;
  }
  console.log(line);
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
