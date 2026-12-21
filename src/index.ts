import {
    AudioPlayer,
    AudioPlayerStatus,
    StreamType,
    VoiceConnectionStatus,
    createAudioPlayer,
    createAudioResource,
    entersState,
    generateDependencyReport,
    getVoiceConnection,
    joinVoiceChannel,
} from '@discordjs/voice';
import { Quality, Ytdl, YtdlError, YtdlErrorCode } from '@distube/ytdl-core';
import {
    ActivityType,
    ChannelType,
    Client,
    Events,
    GatewayIntentBits,
    PermissionsBitField,
    REST,
    Routes,
    SlashCommandBuilder,
    DiscordAPIError,
    ChatInputCommandInteraction,
} from 'discord.js';
import 'dotenv/config';
import play from 'play-dl';
import { COOKIE_DEBUG_PREFIX, resolveYoutubeCookie } from './youtube-cookies';

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.CLIENT_ID;
const guildId = process.env.GUILD_ID;

if (!token || !clientId) {
    console.error('Error: DISCORD_TOKEN and CLIENT_ID must be set in your .env file.');
    process.exit(1);
}

const youtubeCookieHeader = resolveYoutubeCookie();
if (youtubeCookieHeader) {
    const appliedCount = youtubeCookieHeader.split('; ').length;
    console.log(
        `${COOKIE_DEBUG_PREFIX} setting ${appliedCount} cookies on the YouTube client — all getInfo/download/search requests will use them`,
    );
} else {
    console.log(
        `${COOKIE_DEBUG_PREFIX} starting the YouTube client without cookies (anonymous requests)`,
    );
}

const commands = [
    new SlashCommandBuilder()
        .setName('connect')
        .setDescription('Join a voice channel and stay connected.')
        .addChannelOption((option) =>
            option
                .setName('channel')
                .setDescription('The voice channel to join')
                .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
                .setRequired(true),
        ),
    new SlashCommandBuilder()
        .setName('disconnect')
        .setDescription('Leave the current voice channel.'),
    new SlashCommandBuilder()
        .setName('play')
        .setDescription('Play audio from a YouTube, Spotify, or SoundCloud link.')
        .addStringOption((option) =>
            option.setName('link').setDescription('The link to play').setRequired(true),
        ),
    new SlashCommandBuilder().setName('pause').setDescription('Pause the current playback.'),
    new SlashCommandBuilder().setName('resume').setDescription('Resume paused playback.'),
    new SlashCommandBuilder().setName('next').setDescription('Play the next queued track.'),
    new SlashCommandBuilder().setName('previous').setDescription('Replay the previous track.'),
    new SlashCommandBuilder().setName('queue').setDescription('Show the current queue.'),
    new SlashCommandBuilder().setName('help').setDescription('Show available commands.'),
    new SlashCommandBuilder()
        .setName('clear-queue')
        .setDescription('Clear the entire queue and stop current playback'),
    new SlashCommandBuilder()
        .setName('play-lofi')
        .setDescription('Play lofi music from lofi girl on YouTube'),
].map((command) => command.toJSON());

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

interface QueueEntry {
    url: string;
    title: string;
}

interface GuildQueueState {
    player: AudioPlayer;
    queue: QueueEntry[];
    history: QueueEntry[];
    current: QueueEntry | null;
    textChannelId?: string;
}

// One player and queue per guild so playback state is isolated per
// server and /next and /previous can rotate through played tracks.
const guildStates = new Map<string, GuildQueueState>();

function getOrCreateGuildState(guildId: string): GuildQueueState {
    const existing = guildStates.get(guildId);
    if (existing) {
        return existing;
    }

    const player = createAudioPlayer();
    player.on('error', (error) => {
        console.error(`Audio player error for guild ${guildId}:`, error);
    });
    player.on('stateChange', (oldState, newState) => {
        console.log(`Audio player for guild ${guildId}: ${oldState.status} -> ${newState.status}`);
        if (
            newState.status === AudioPlayerStatus.Idle &&
            oldState.status !== AudioPlayerStatus.Idle
        ) {
            void advanceQueue(guildId);
        }
    });

    const state: GuildQueueState = {
        player,
        queue: [],
        history: [],
        current: null,
        textChannelId: undefined,
    };
    guildStates.set(guildId, state);
    return state;
}

interface SpotifyOEmbed {
    title?: string;
    author_name?: string;
}

interface SpotifyResolvedTrack {
    query: string;
    title: string;
    durationMs?: number;
}

function extractMetaContent(html: string, property: string): string | null {
    const propertyIndex = html.indexOf(`property="${property}"`);
    if (propertyIndex === -1) {
        return null;
    }

    const contentIndex = html.indexOf('content="', propertyIndex);
    if (contentIndex === -1) {
        return null;
    }

    const start = contentIndex + 'content="'.length;
    const end = html.indexOf('"', start);
    if (end === -1) {
        return null;
    }

    return html.slice(start, end);
}

function decodeHtmlEntities(value: string): string {
    return value
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'");
}

// play-dl cannot stream Spotify audio directly and its Spotify resolver
// requires authorized API credentials, so resolve the track name and
// artist from the public track page metadata instead.
async function resolveSpotifyQuery(link: string): Promise<SpotifyResolvedTrack | null> {
    let canonicalUrl: string;
    try {
        const url = new URL(link);
        url.search = '';
        canonicalUrl = url.href;
    } catch {
        return null;
    }

    const pageResponse = await fetch(canonicalUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (pageResponse.ok) {
        const html = await pageResponse.text();
        const title = extractMetaContent(html, 'og:title');
        if (title) {
            const description = extractMetaContent(html, 'og:description') ?? '';
            const artist = decodeHtmlEntities(description).split('·')[0]?.trim() ?? '';
            const decodedTitle = decodeHtmlEntities(title);
            const query = `${artist} ${decodedTitle}`.trim();
            if (!query) {
                return null;
            }

            const displayTitle = artist ? `${artist} - ${decodedTitle}` : decodedTitle;

            let durationMs: number | undefined;
            const durationIndex = html.indexOf('music:duration');
            if (durationIndex !== -1) {
                const contentIndex = html.indexOf('content="', durationIndex);
                if (contentIndex !== -1) {
                    const start = contentIndex + 'content="'.length;
                    const end = html.indexOf('"', start);
                    const seconds = Number(html.slice(start, end));
                    if (Number.isFinite(seconds) && seconds > 0) {
                        durationMs = seconds * 1000;
                    }
                }
            }

            return { query, title: displayTitle, durationMs };
        }
    }

    const oembedResponse = await fetch(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`,
        { headers: { 'User-Agent': 'Voice Anchor' } },
    );
    if (!oembedResponse.ok) {
        return null;
    }

    const data: unknown = await oembedResponse.json();
    if (typeof data !== 'object' || data === null) {
        return null;
    }

    const oembed = data as SpotifyOEmbed;
    const title = typeof oembed.title === 'string' ? oembed.title.trim() : '';
    const author = typeof oembed.author_name === 'string' ? oembed.author_name.trim() : '';
    const query = `${author} ${title}`.trim();
    const displayTitle = author ? `${author} - ${title}` : title;
    return query ? { query, title: displayTitle } : null;
}

// Spotify playlist and album pages embed their track IDs in order.
// Fetch the page once and extract all track IDs.
async function resolveSpotifyPlaylistTrackIds(link: string): Promise<string[]> {
    let canonicalUrl: string;
    try {
        const url = new URL(link);
        url.search = '';
        canonicalUrl = url.href;
    } catch {
        return [];
    }

    const response = await fetch(canonicalUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!response.ok) {
        return [];
    }

    const html = await response.text();
    return [
        ...new Set([...html.matchAll(/track\/([A-Za-z0-9]{22})/g)].map((match) => match[1])),
    ].slice(0, 50);
}

// Resolve a single Spotify track ID to a playable YouTube QueueEntry.
async function resolveSpotifyTrackEntry(trackId: string): Promise<QueueEntry | null> {
    const resolved = await resolveSpotifyQuery(`https://open.spotify.com/track/${trackId}`);
    if (!resolved) {
        return null;
    }

    const foundUrl = await searchYouTube(resolved.query);
    if (!foundUrl) {
        return null;
    }

    return { url: foundUrl, title: resolved.title };
}

let soundCloudClientReady = false;

// SoundCloud search and streaming require a client ID. Fetch a public
// one once and cache it in memory via play-dl instead of requiring
// user-managed credentials.
async function ensureSoundCloudClientId(): Promise<void> {
    if (soundCloudClientReady) {
        return;
    }

    try {
        const clientId = await play.getFreeClientID();
        await play.setToken({ soundcloud: { client_id: clientId } });
        soundCloudClientReady = true;
    } catch (error) {
        soundCloudClientReady = false;
        throw error;
    }
}

type LinkKind =
    | 'yt_video'
    | 'yt_playlist'
    | 'sp_track'
    | 'sp_playlist'
    | 'sp_album'
    | 'so_track'
    | 'so_playlist';

function classifyLink(link: string): LinkKind | null {
    let url: URL;
    try {
        url = new URL(link);
    } catch {
        return null;
    }

    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean);

    if (host === 'youtu.be') {
        return parts[0] ? 'yt_video' : null;
    }

    if (host.endsWith('youtube.com')) {
        if (url.pathname === '/playlist') {
            return url.searchParams.has('list') ? 'yt_playlist' : null;
        }
        if (url.searchParams.has('v') || parts[0] === 'shorts' || parts[0] === 'embed') {
            return 'yt_video';
        }
        return null;
    }

    if (host === 'open.spotify.com') {
        const section = parts.find(
            (part) => part === 'track' || part === 'playlist' || part === 'album',
        );
        if (section === 'track') {
            return 'sp_track';
        }
        if (section === 'playlist') {
            return 'sp_playlist';
        }
        if (section === 'album') {
            return 'sp_album';
        }
        return null;
    }

    if (host.endsWith('soundcloud.com')) {
        if (parts.includes('sets')) {
            return 'so_playlist';
        }
        return parts.length >= 2 ? 'so_track' : null;
    }

    return null;
}

const ytdlClient = new Ytdl({ cookie: youtubeCookieHeader });

async function searchYouTube(query: string): Promise<string | null> {
    const results = await ytdlClient.search(query, { limit: 1 });
    return results[0]?.url ?? null;
}

function cleanYouTubeTitle(title: string): string {
    let cleaned = title.trim();
    for (let i = 0; i < 3; i++) {
        const stripped = cleaned
            .replace(/\s*[-–—]\s*Official\s+(Music\s+)?Video\s*$/i, '')
            .replace(
                /\s*[\(\[][^()\[\]]*(Official|Lyric|Audio|Music Video|Video|MV)[^()\[\]]*[\)\]]\s*$/i,
                '',
            )
            .trim();
        if (stripped === cleaned) {
            break;
        }
        cleaned = stripped;
    }
    return cleaned || title.trim();
}

async function getYouTubeAudioStream(url: string) {
    try {
        const info = await ytdlClient.getInfo(url);
        const stream = ytdlClient.download(info, {
            quality: Quality.HighestAudio,
            filter: { hasAudio: true, hasVideo: false },
        });
        return { stream, title: cleanYouTubeTitle(info.videoDetails.title) };
    } catch (error) {
        if (YtdlError.is(error)) {
            if (
                error.code === YtdlErrorCode.AUTH_FAILED ||
                error.code === YtdlErrorCode.BOT_CHECK
            ) {
                throw new Error(
                    `YouTube cookies are expired or invalid (${error.code}). ` +
                        'Refresh your YOUTUBE_COOKIES or YOUTUBE_COOKIES_FILE and restart the bot.',
                );
            }
        }
        throw error;
    }
}

// Wraps safeReply(interaction, ) so an expired interaction (DiscordAPIError 10062:
// "Unknown interaction") does not crash the bot. This happens when the
// interaction token expires before a slow lookup (e.g. YouTube extraction)
// finishes — common on VPS/datacenter IPs.
async function safeReply(
    interaction: ChatInputCommandInteraction,
    options: Parameters<ChatInputCommandInteraction['reply']>[0],
): Promise<void> {
    try {
        await interaction.reply(options);
    } catch (error) {
        if (error instanceof DiscordAPIError && error.code === 10062) {
            console.warn(
                `Interaction ${interaction.id} expired before reply could be sent — user may have taken too long or the interaction was already acknowledged.`,
            );
            return;
        }
        throw error;
    }
}

// Wraps interaction.editReply() with the same Unknown-interaction protection.
async function safeEditReply(
    interaction: ChatInputCommandInteraction,
    options: Parameters<ChatInputCommandInteraction['editReply']>[0],
): Promise<void> {
    try {
        await interaction.editReply(options);
    } catch (error) {
        if (error instanceof DiscordAPIError && error.code === 10062) {
            console.warn(
                `Interaction ${interaction.id} expired before editReply could be sent — user may have taken too long or the interaction was already acknowledged.`,
            );
            return;
        }
        throw error;
    }
}

async function playUrl(guildId: string, entry: QueueEntry): Promise<void> {
    const state = getOrCreateGuildState(guildId);
    const connection = getVoiceConnection(guildId);
    if (!connection) {
        throw new Error('Not connected to a voice channel.');
    }

    const { stream, title } = await getYouTubeAudioStream(entry.url);
    if (!entry.title) {
        entry.title = title;
    }
    const resource = createAudioResource(stream, { inputType: StreamType.Arbitrary });
    state.current = entry;
    connection.subscribe(state.player);
    state.player.play(resource);
}

// Move the finished track into history and keep playing queued tracks
// until one starts successfully or the queue is empty.
async function advanceQueue(guildId: string): Promise<void> {
    const state = guildStates.get(guildId);
    if (!state) {
        return;
    }

    if (state.current) {
        state.history.push(state.current);
        state.current = null;
    }

    while (state.queue.length) {
        const nextEntry = state.queue.shift();
        if (!nextEntry) {
            return;
        }

        try {
            await playUrl(guildId, nextEntry);
            if (state.textChannelId) {
                const channel = client.channels.cache.get(state.textChannelId);
                if (channel && 'send' in channel) {
                    await channel.send(`Now playing: ${nextEntry.title || nextEntry.url}`);
                }
            }
            return;
        } catch (error) {
            console.error(
                `Failed to play queued track ${nextEntry.url} for guild ${guildId}:`,
                error,
            );
        }
    }
}

async function resolveSoundCloudQuery(link: string): Promise<string | null> {
    await ensureSoundCloudClientId();
    const info = await play.soundcloud(link);
    if (!('name' in info) || !info.name) {
        return null;
    }

    const artist = 'user' in info && info.user ? info.user.name : '';
    const displayTitle = artist ? `${artist} - ${info.name}` : info.name;
    return displayTitle.trim() || null;
}

async function resolveSoundCloudPlaylistFirstQuery(link: string): Promise<string | null> {
    await ensureSoundCloudClientId();
    const info = await play.soundcloud(link);
    const firstTrack = 'tracks' in info ? info.tracks[0] : undefined;
    const permalink = firstTrack && 'permalink' in firstTrack ? firstTrack.permalink : undefined;

    if (!permalink) {
        return null;
    }

    return resolveSoundCloudQuery(permalink);
}

async function registerCommands(readyClient?: Client, targetGuildId?: string): Promise<void> {
    const rest = new REST({ version: '10' }).setToken(token!);

    if (targetGuildId) {
        await rest.put(Routes.applicationGuildCommands(clientId!, targetGuildId), {
            body: [],
        });
        await rest.put(Routes.applicationGuildCommands(clientId!, targetGuildId), {
            body: commands,
        });
        console.log(`Slash commands registered for server ${targetGuildId}.`);
        return;
    }

    if (guildId) {
        await rest.put(Routes.applicationGuildCommands(clientId!, guildId!), {
            body: [],
        });
        await rest.put(Routes.applicationGuildCommands(clientId!, guildId!), {
            body: commands,
        });
        console.log(`Slash commands registered for server ${guildId}.`);
    } else {
        await rest.put(Routes.applicationCommands(clientId!), {
            body: [],
        });

        if (readyClient) {
            for (const guild of readyClient.guilds.cache.values()) {
                try {
                    await rest.put(Routes.applicationGuildCommands(clientId!, guild.id), {
                        body: [],
                    });
                } catch (error) {
                    console.error(`Failed to clear commands for ${guild.id}:`, error);
                }
            }
        }

        await rest.put(Routes.applicationCommands(clientId!), {
            body: commands,
        });
        console.log('Global slash commands registered (may take up to 1 hour to appear).');
    }
}

client.once(Events.ClientReady, async (readyClient) => {
    console.log(`Logged in as ${readyClient.user.tag}`);
    console.log(generateDependencyReport());

    try {
        await registerCommands(readyClient);
    } catch (error) {
        console.error('Failed to register slash commands:', error);
    }

    await readyClient.user.setPresence({
        activities: [
            // {
            //     name: 'ah ah ah ah staying alive. staying alive..',
            //     type: ActivityType.Listening,
            // },
            {
                name: 'Voice Anchor • /help',
                type: ActivityType.Listening,
            },
        ],
        status: 'dnd',
    });
});

client.on(Events.GuildDelete, (guild) => {
    console.log(`Left or was removed from server: ${guild.name} (${guild.id})`);
    const connection = getVoiceConnection(guild.id);
    if (connection) {
        connection.destroy();
        console.log(`Destroyed voice connection for ${guild.id}.`);
    }
    guildStates.delete(guild.id);
});

client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    if (!interaction.guild) {
        await safeReply(interaction, {
            content: 'This command can only be used inside a server.',
        });
        return;
    }

    if (interaction.commandName === 'connect') {
        const channel = interaction.options.getChannel('channel', true);

        if (
            channel.type !== ChannelType.GuildVoice &&
            channel.type !== ChannelType.GuildStageVoice
        ) {
            await safeReply(interaction, {
                content: 'Please select a voice channel or stage channel.',
            });
            return;
        }

        await interaction.deferReply();

        const member = interaction.guild.members.me;
        const hasPermission = member
            ? member.permissionsIn(channel.id).has(PermissionsBitField.Flags.Connect)
            : false;

        if (!hasPermission) {
            await safeEditReply(interaction, {
                content: 'I do not have permission to connect to that voice channel.',
            });
            return;
        }

        // Destroy any existing connection for this guild before creating a new one.
        // Prevents orphaned voice connections and duplicate event listeners.
        const existing = getVoiceConnection(interaction.guild.id);
        if (existing) {
            existing.destroy();
        }

        joinVoiceChannel({
            channelId: channel.id,
            guildId: interaction.guild.id,
            adapterCreator: interaction.guild.voiceAdapterCreator,
            selfDeaf: true,
            selfMute: false,
        });

        const connection = getVoiceConnection(interaction.guild.id);

        if (!connection) {
            await safeEditReply(interaction, {
                content: 'I do not have permission to connect to that voice channel.',
            });
            return;
        }

        try {
            await entersState(connection, VoiceConnectionStatus.Ready, 10_000);
            await safeEditReply(
                interaction,
                `Connected to <#${channel.id}>. I'm connected and waiting for your orders, overlord.`,
            );
        } catch {
            await safeEditReply(interaction, {
                content: 'I do not have permission to connect to that voice channel.',
            });
            connection.destroy();
        }
        return;
    }

    if (interaction.commandName === 'disconnect') {
        const connection = getVoiceConnection(interaction.guild.id);

        if (!connection) {
            await safeReply(interaction, {
                content: 'I am not connected to any voice channel right now.',
            });
            return;
        }

        connection.destroy();
        guildStates.delete(interaction.guild.id);
        await safeReply(interaction, 'Disconnected from the voice channel.');
        return;
    }

    if (interaction.commandName === 'play') {
        const link = interaction.options.getString('link', true);

        await interaction.deferReply();

        const connection = getVoiceConnection(interaction.guild.id);

        if (!connection) {
            await safeEditReply(interaction, {
                content: 'I am not connected to any voice channel right now. Use /connect first.',
            });
            return;
        }

        try {
            const kind = classifyLink(link);
            if (!kind) {
                await safeEditReply(interaction, {
                    content: 'Please provide a valid YouTube, Spotify, or SoundCloud link.',
                });
                return;
            }

            // Every platform resolves to a YouTube video and streams its
            // audio with @distube/ytdl-core, which handles current
            // decipher and SABR requirements. The bundled ffmpeg-static
            // binary transcodes the audio to Opus for Discord.
            const youtubeEntries: QueueEntry[] = [];

            if (kind === 'yt_video') {
                const info = await ytdlClient.getInfo(link);
                youtubeEntries.push({
                    url: link,
                    title: cleanYouTubeTitle(info.videoDetails.title),
                });
            } else if (kind === 'yt_playlist') {
                try {
                    const playlist = await ytdlClient.getPlaylist(link);
                    for (const video of playlist.videos) {
                        if (video.url) {
                            youtubeEntries.push({
                                url: video.url,
                                title: cleanYouTubeTitle(video.title),
                            });
                        }
                    }
                } catch {
                    const videoId = new URL(link).searchParams.get('v');
                    if (videoId) {
                        youtubeEntries.push({
                            url: `https://www.youtube.com/watch?v=${videoId}`,
                            title: '',
                        });
                    }
                }

                if (!youtubeEntries.length) {
                    await safeEditReply(interaction, {
                        content:
                            'Could not read that YouTube playlist. Please check the link and try again.',
                    });
                    return;
                }
            } else if (kind === 'sp_track') {
                // Spotify audio cannot be streamed directly, so resolve
                // the track metadata and stream the matching YouTube video.
                const resolved = await resolveSpotifyQuery(link);
                if (!resolved) {
                    await safeEditReply(interaction, {
                        content:
                            'Could not read that Spotify track. Please check the link and try again.',
                    });
                    return;
                }

                const foundUrl = await searchYouTube(resolved.query);
                if (!foundUrl) {
                    await safeEditReply(interaction, {
                        content: 'Could not find a playable version of that Spotify track.',
                    });
                    return;
                }

                youtubeEntries.push({ url: foundUrl, title: resolved.title });
            } else if (kind === 'sp_playlist' || kind === 'sp_album') {
                const trackIds = await resolveSpotifyPlaylistTrackIds(link);
                if (!trackIds.length) {
                    await safeEditReply(interaction, {
                        content:
                            'Could not read that Spotify playlist. Please check the link and try again.',
                    });
                    return;
                }

                // Resolve and play the first track immediately so playback starts without delay.
                const firstEntry = await resolveSpotifyTrackEntry(trackIds[0]);
                if (!firstEntry) {
                    await safeEditReply(interaction, {
                        content:
                            'Could not read that Spotify playlist. Please check the link and try again.',
                    });
                    return;
                }

                youtubeEntries.push(firstEntry);

                const guildId = interaction.guild!.id;

                // Resolve remaining tracks in the background so they queue up as they're found.
                void (async () => {
                    try {
                        const state = getOrCreateGuildState(guildId);
                        for (const trackId of trackIds.slice(1)) {
                            const entry = await resolveSpotifyTrackEntry(trackId);
                            if (entry) {
                                state.queue.push(entry);
                            }
                        }
                    } catch (error) {
                        console.error(
                            'Failed to resolve remaining Spotify playlist tracks:',
                            error,
                        );
                    }
                })();
            } else if (kind === 'so_track') {
                const query = await resolveSoundCloudQuery(link);
                if (!query) {
                    await safeEditReply(interaction, {
                        content:
                            'Could not read that SoundCloud track. Please check the link and try again.',
                    });
                    return;
                }

                const foundUrl = await searchYouTube(query);
                if (!foundUrl) {
                    await safeEditReply(interaction, {
                        content: 'Could not find a playable version of that SoundCloud track.',
                    });
                    return;
                }

                youtubeEntries.push({ url: foundUrl, title: query });
            } else if (kind === 'so_playlist') {
                const query = await resolveSoundCloudPlaylistFirstQuery(link);
                if (!query) {
                    await safeEditReply(interaction, {
                        content:
                            'Could not read that SoundCloud playlist. Please check the link and try again.',
                    });
                    return;
                }

                const foundUrl = await searchYouTube(query);
                if (!foundUrl) {
                    await safeEditReply(interaction, {
                        content: 'Could not find a playable version of that SoundCloud track.',
                    });
                    return;
                }

                youtubeEntries.push({ url: foundUrl, title: query });
            } else {
                await safeEditReply(interaction, {
                    content: 'Please provide a valid YouTube, Spotify, or SoundCloud link.',
                });
                return;
            }

            const state = getOrCreateGuildState(interaction.guild.id);
            state.textChannelId = interaction.channel!.id;
            state.queue.push(...youtubeEntries);

            if (state.player.state.status === AudioPlayerStatus.Idle) {
                const nextEntry = state.queue.shift();
                if (!nextEntry) {
                    await safeEditReply(interaction, {
                        content: 'Failed to play that link. Please check the link and try again.',
                    });
                    return;
                }

                await playUrl(interaction.guild.id, nextEntry);
                await safeEditReply(
                    interaction,
                    `Now playing: ${nextEntry.title || nextEntry.url}`,
                );
            } else {
                if (kind === 'sp_playlist' || kind === 'sp_album') {
                    await safeEditReply(
                        interaction,
                        `Now playing first track from playlist, remaining tracks are being added in the background: ${link}`,
                    );
                } else {
                    await safeEditReply(
                        interaction,
                        `Queued ${youtubeEntries.length} track(s): ${link}`,
                    );
                }
            }
        } catch (error) {
            console.error(
                `Failed to play audio for guild ${interaction.guild.id} link ${link}:`,
                error,
            );
            await safeEditReply(interaction, {
                content: 'Failed to play that link. Please check the link and try again.',
            });
        }
        return;
    }

    if (interaction.commandName === 'pause') {
        const state = guildStates.get(interaction.guild.id);
        if (!state || state.player.state.status !== AudioPlayerStatus.Playing) {
            await safeReply(interaction, { content: 'Nothing is playing right now.' });
            return;
        }

        state.player.pause();
        await safeReply(interaction, 'Paused.');
        return;
    }

    if (interaction.commandName === 'resume') {
        const state = guildStates.get(interaction.guild.id);
        if (!state || state.player.state.status !== AudioPlayerStatus.Paused) {
            await safeReply(interaction, { content: 'Nothing is paused right now.' });
            return;
        }

        state.player.unpause();
        await safeReply(interaction, 'Resumed.');
        return;
    }

    if (interaction.commandName === 'next') {
        const state = guildStates.get(interaction.guild.id);
        if (!state || !state.queue.length) {
            await safeReply(interaction, { content: 'No next track in the queue.' });
            return;
        }

        state.textChannelId = interaction.channel!.id;

        const nextEntry = state.queue.shift();
        if (!nextEntry) {
            await safeReply(interaction, { content: 'No next track in the queue.' });
            return;
        }

        const previousCurrent = state.current;

        try {
            await playUrl(interaction.guild.id, nextEntry);
        } catch (error) {
            console.error(`Failed to play next track for guild ${interaction.guild.id}:`, error);
            await safeReply(interaction, { content: 'Failed to play the next track.' });
            return;
        }

        if (previousCurrent) {
            state.history.push(previousCurrent);
        }
        await safeReply(interaction, `Now playing: ${nextEntry.title || nextEntry.url}`);
        return;
    }

    if (interaction.commandName === 'previous') {
        const state = guildStates.get(interaction.guild.id);
        if (!state || !state.history.length) {
            await safeReply(interaction, { content: 'No previous track to replay.' });
            return;
        }

        const previousEntry = state.history[state.history.length - 1];
        if (!previousEntry) {
            await safeReply(interaction, { content: 'No previous track to replay.' });
            return;
        }

        const currentEntry = state.current;
        try {
            await playUrl(interaction.guild.id, previousEntry);
        } catch (error) {
            console.error(
                `Failed to replay previous track for guild ${interaction.guild.id}:`,
                error,
            );
            await safeReply(interaction, { content: 'Failed to replay the previous track.' });
            return;
        }

        state.history.pop();
        if (currentEntry) {
            state.queue.unshift(currentEntry);
        }
        await safeReply(interaction, `Now playing: ${previousEntry.title || previousEntry.url}`);
        return;
    }

    if (interaction.commandName === 'queue') {
        const state = guildStates.get(interaction.guild.id);
        if (!state || (!state.current && !state.queue.length)) {
            await safeReply(interaction, { content: 'Nothing is playing and the queue is empty.' });
            return;
        }

        const lines: string[] = [];
        lines.push(`Now playing: ${state.current?.title || state.current?.url || 'Nothing'}`);
        if (state.queue.length) {
            lines.push('', 'Up next:');
            const shown = state.queue.slice(0, 15);
            shown.forEach((entry, index) => {
                lines.push(`${index + 1}. ${entry.title || entry.url}`);
            });
            if (state.queue.length > shown.length) {
                lines.push(`…and ${state.queue.length - shown.length} more`);
            }
        }

        await safeReply(interaction, { content: lines.join('\n') });
        return;
    }

    if (interaction.commandName === 'help') {
        await safeReply(interaction, {
            content: [
                'Commands:',
                '/connect <channel> - Join a voice channel and stay connected.',
                '/disconnect - Leave the current voice channel.',
                '/play <link> - Play a YouTube, Spotify, or SoundCloud link.',
                'Playlists: YouTube and Spotify playlists queue every track and auto-advance when a track ends (use /next to skip ahead). SoundCloud playlists play their first track only.',
                '/pause - Pause playback.',
                '/resume - Resume playback.',
                '/next - Play the next queued track.',
                '/previous - Replay the previous track.',
                '/queue - Show the current queue.',
                '/help - Show this help.',
                '/clear-queue - Clear the entire queue and stop current playback',
                '/play-lofi - Play lofi music from lofi girl on YouTube',
            ].join('\n'),
        });
        return;
    }

    if (interaction.commandName === 'clear-queue') {
        const state = guildStates.get(interaction.guild.id);
        if (!state) {
            await safeReply(interaction, { content: 'No queue found for this server.' });
            return;
        }

        state.queue = [];
        state.player.stop();
        await safeReply(interaction, 'Queue cleared and playback stopped.');
        return;
    }

    if (interaction.commandName === 'play-lofi') {
        const link = 'https://www.youtube.com/watch?v=rFZHOHl-L8A';

        await interaction.deferReply();

        const connection = getVoiceConnection(interaction.guild.id);
        if (!connection) {
            await safeEditReply(interaction, {
                content: 'I am not connected to any voice channel right now. Use /connect first.',
            });
            return;
        }

        try {
            const youtubeEntries: QueueEntry[] = [];

            const info = await ytdlClient.getInfo(link);
            youtubeEntries.push({
                url: link,
                title: cleanYouTubeTitle(info.videoDetails.title),
            });

            const state = getOrCreateGuildState(interaction.guild.id);
            state.textChannelId = interaction.channel!.id;
            state.queue.push(...youtubeEntries);

            if (state.player.state.status === AudioPlayerStatus.Idle) {
                const nextEntry = state.queue.shift();
                if (!nextEntry) {
                    await safeEditReply(interaction, {
                        content: 'Failed to play that link. Please check the link and try again.',
                    });
                    return;
                }

                await playUrl(interaction.guild.id, nextEntry);
                await safeEditReply(
                    interaction,
                    `Now playing: ${nextEntry.title || nextEntry.url}`,
                );
            } else {
                await safeEditReply(interaction, `Queued lofi track: ${link}`);
            }
        } catch (error) {
            console.error(`Failed to play lofi audio for guild ${interaction.guild.id}:`, error);
            await safeEditReply(interaction, {
                content: 'Failed to play that link. Please check the link and try again.',
            });
        }
        return;
    }
});

client.login(token);
