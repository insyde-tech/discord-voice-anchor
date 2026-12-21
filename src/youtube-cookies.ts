import fs from 'fs';
import path from 'path';

// Resolves the YouTube cookie string. Priority: YOUTUBE_COOKIES env var,
// then YOUTUBE_COOKIES_1..N part vars (for hosts with env value length
// caps), then YOUTUBE_COOKIES_FILE. Returns undefined when nothing is
// configured. Logs every read/parse step so cookie problems are visible at
// startup. Cookie VALUES are never logged — only their names.
export const COOKIE_DEBUG_PREFIX = '[youtube-cookies]';

// Cookie names that indicate a logged-in YouTube session. Used only to warn
// about incomplete exports; their values are never logged.
export const YOUTUBE_SESSION_COOKIE_NAMES = [
    'SID',
    'HSID',
    'SSID',
    'SAPISID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID',
    '__Secure-1PSID',
    '__Secure-3PSID',
    'LOGIN_INFO',
];

// Strips one matching pair of surrounding double or single quotes. Users
// often paste the value wrapped in double quotes; dotenv (.env files) strips
// them, but real env vars (Docker -e, hosting panels, systemd) do not, so
// stripping here makes both habits safe.
export function withoutSurroundingQuotes(raw: string): string {
    const trimmedForQuotes = raw.trim();
    const first = trimmedForQuotes[0];
    const last = trimmedForQuotes[trimmedForQuotes.length - 1];
    if ((first === '"' || first === "'") && first === last && trimmedForQuotes.length >= 2) {
        return trimmedForQuotes.slice(1, -1);
    }
    return raw;
}

// Parses whatever cookie string a user can realistically paste into .env:
// - a raw Cookie header ("name1=value1; name2=value2"), possibly split
//   across multiple lines
// - a Netscape cookies.txt export (tab-separated columns, "#HttpOnly_"
//   prefixed rows, comment lines starting with "#")
// - a JSON array exported by a browser cookie extension
// Returns a normalized "name=value; name=value" header plus cookie names,
// or null when nothing parseable was found.
export function parseCookieString(raw: string): { header: string; names: string[] } | null {
    const trimmed = withoutSurroundingQuotes(raw).trim();
    if (!trimmed) {
        return null;
    }

    const pairs = new Map<string, string>();

    const addPair = (name: string, value: string): void => {
        const cleanName = name.trim();
        if (!cleanName || cleanName.startsWith('#')) {
            return;
        }
        // Last occurrence wins, matching how a Cookie header would collapse
        // duplicate names sent by the server.
        pairs.set(cleanName, value.trim());
    };

    // JSON export format: [{ "name": "...", "value": "..." }, ...].
    if (trimmed.startsWith('[')) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                for (const entry of parsed) {
                    if (typeof entry !== 'object' || entry === null) {
                        continue;
                    }
                    const record = entry as Record<string, unknown>;
                    const name = record.name ?? record.key;
                    const value = record.value;
                    if (typeof name === 'string' && typeof value === 'string') {
                        addPair(name, value);
                    }
                }
            }
        } catch {
            console.warn(
                `${COOKIE_DEBUG_PREFIX} input looks like JSON but could not be parsed — falling back to plain-string parsing`,
            );
        }
    }

    if (!pairs.size) {
        for (const line of trimmed.split(/\r?\n/)) {
            const cleanLine = line.trim();
            const isPlainComment = cleanLine.startsWith('#') && !cleanLine.startsWith('#HttpOnly_');
            if (!cleanLine || isPlainComment) {
                continue;
            }

            // Netscape "#HttpOnly_" rows carry the httpOnly flag in the
            // comment prefix; strip it to expose the tab-separated fields.
            const body = cleanLine.startsWith('#HttpOnly_')
                ? cleanLine.slice('#HttpOnly_'.length)
                : cleanLine;
            const fields = body.split('\t');

            // Netscape rows have 7 tab-separated columns ending with the
            // cookie name and value.
            if (fields.length >= 7) {
                addPair(fields[5], fields[6] ?? '');
                continue;
            }

            // Otherwise treat the line as raw Cookie header fragments split
            // on ";". Split on the FIRST "=" so values containing "=" survive.
            for (const chunk of body.split(';')) {
                const equalsIndex = chunk.indexOf('=');
                if (equalsIndex === -1) {
                    continue;
                }
                addPair(chunk.slice(0, equalsIndex), chunk.slice(equalsIndex + 1));
            }
        }
    }

    if (!pairs.size) {
        return null;
    }

    const names = [...pairs.keys()];
    const header = names.map((name) => `${name}=${pairs.get(name)}`).join('; ');
    return { header, names };
}

// Warns when the parsed cookie set lacks the names YouTube sets on a real
// logged-in session, which is the usual symptom of a bad export.
export function logSessionCookieWarning(names: string[]): void {
    const missing = YOUTUBE_SESSION_COOKIE_NAMES.filter((name) => !names.includes(name));
    if (missing.length) {
        console.warn(
            `${COOKIE_DEBUG_PREFIX} parsed cookie set is missing login cookies ` +
                `(${missing.join(', ')}) — YouTube may treat the session as anonymous. ` +
                'Re-export cookies from a logged-in browser if /play keeps failing.',
        );
    }
}

// Splits a normalized cookie header into chunks of at most maxPartLength
// chars, breaking only BETWEEN cookies (at ";"), never mid name=value.
// Used to fit cookie exports under hosting-panel env value caps (e.g.
// fadehost's 2000-char limit). A single cookie longer than the cap is
// emitted as its own oversized part so callers can warn about it.
export function splitCookieHeaderIntoParts(header: string, maxPartLength = 1900): string[] {
    const cookies = header.split('; ');
    const parts: string[] = [];
    let current = '';

    for (const cookie of cookies) {
        if (!cookie) {
            continue;
        }
        const candidate = current ? `${current}; ${cookie}` : cookie;
        if (current && candidate.length > maxPartLength) {
            parts.push(current);
            current = cookie;
        } else {
            current = candidate;
        }
    }
    if (current) {
        parts.push(current);
    }

    return parts;
}

// Escapes a value for a double-quoted .env assignment line.
export function toEnvQuotedValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');
}

function collectYoutubeCookieParts(): { joined: string; partCount: number } | undefined {
    const partPattern = /^YOUTUBE_COOKIES_(\d+)$/;
    const partEntries = Object.keys(process.env)
        .map((key) => {
            const match = key.match(partPattern);
            return match ? { index: Number(match[1]), value: process.env[key] ?? '' } : null;
        })
        .filter((entry): entry is { index: number; value: string } => entry !== null)
        .filter((entry) => entry.value.trim().length > 0)
        .sort((a, b) => a.index - b.index);

    if (!partEntries.length) {
        return undefined;
    }

    // "All filled out" check: parts are written as a contiguous 1..N run.
    // A gap means one variable was lost or emptied, and the joined header
    // would silently miss those cookies.
    const indices = partEntries.map((entry) => entry.index);
    const expected = Array.from({ length: indices.length }, (_, i) => i + 1);
    const hasGap = indices.some((index, i) => index !== expected[i]);
    if (hasGap || indices[0] !== 1) {
        const missing = expected.filter((index) => !indices.includes(index));
        console.warn(
            `${COOKIE_DEBUG_PREFIX} YOUTUBE_COOKIES_<n> part numbering is incomplete ` +
                `(${indices.join(', ')} present${missing.length ? `, missing ${missing.join(', ')}` : ''}) — rerun pnpm cookies:split or fill the missing variables`,
        );
    }

    // Join with newlines: the parser treats newlines as separators, so parts
    // with or without trailing ";" both parse cleanly. Strip stray quotes per
    // part so panel-pasted quoting cannot corrupt cookie names.
    const joined = partEntries.map((entry) => withoutSurroundingQuotes(entry.value)).join('\n');
    return { joined, partCount: partEntries.length };
}

export function resolveYoutubeCookie(): string | undefined {
    const youtubeCookies = process.env.YOUTUBE_COOKIES;
    const youtubeCookiesFile = process.env.YOUTUBE_COOKIES_FILE;
    const parts = collectYoutubeCookieParts();

    if (youtubeCookies) {
        if (parts) {
            console.warn(
                `${COOKIE_DEBUG_PREFIX} both YOUTUBE_COOKIES and YOUTUBE_COOKIES_<n> parts are set — using YOUTUBE_COOKIES and ignoring the ${parts.partCount} parts`,
            );
        }
        console.log(
            `${COOKIE_DEBUG_PREFIX} YOUTUBE_COOKIES env var detected (${youtubeCookies.length} chars) — parsing`,
        );
        const parsed = parseCookieString(youtubeCookies);
        if (!parsed) {
            console.warn(
                `${COOKIE_DEBUG_PREFIX} YOUTUBE_COOKIES was set but no name=value cookies could be parsed from it — check the quoting/format in .env`,
            );
            return undefined;
        }
        console.log(
            `${COOKIE_DEBUG_PREFIX} parsed ${parsed.names.length} cookies from YOUTUBE_COOKIES: ${parsed.names.join(', ')}`,
        );
        logSessionCookieWarning(parsed.names);
        return parsed.header;
    }

    if (parts) {
        console.log(
            `${COOKIE_DEBUG_PREFIX} ${parts.partCount} YOUTUBE_COOKIES_<n> part vars detected (${parts.joined.length} joined chars) — parsing`,
        );
        const parsed = parseCookieString(parts.joined);
        if (!parsed) {
            console.warn(
                `${COOKIE_DEBUG_PREFIX} YOUTUBE_COOKIES_<n> parts were set but no name=value cookies could be parsed — split parts must break between cookies (at ";"), not mid name=value`,
            );
            return undefined;
        }
        console.log(
            `${COOKIE_DEBUG_PREFIX} parsed ${parsed.names.length} cookies from YOUTUBE_COOKIES_<n> parts: ${parsed.names.join(', ')}`,
        );
        logSessionCookieWarning(parsed.names);
        return parsed.header;
    }

    if (youtubeCookiesFile) {
        const resolvedPath = path.isAbsolute(youtubeCookiesFile)
            ? youtubeCookiesFile
            : path.resolve(process.cwd(), youtubeCookiesFile);
        console.log(
            `${COOKIE_DEBUG_PREFIX} YOUTUBE_COOKIES_FILE detected — reading ${resolvedPath}`,
        );
        try {
            const contents = fs.readFileSync(resolvedPath, 'utf-8');
            console.log(
                `${COOKIE_DEBUG_PREFIX} read ${contents.length} bytes from ${resolvedPath} — parsing`,
            );
            const parsed = parseCookieString(contents);
            if (!parsed) {
                console.warn(
                    `${COOKIE_DEBUG_PREFIX} no name=value cookies could be parsed from ${resolvedPath} — check that it is a Netscape cookies.txt export`,
                );
                return undefined;
            }
            console.log(
                `${COOKIE_DEBUG_PREFIX} parsed ${parsed.names.length} cookies from ${resolvedPath}: ${parsed.names.join(', ')}`,
            );
            logSessionCookieWarning(parsed.names);
            return parsed.header;
        } catch (error) {
            console.warn(`${COOKIE_DEBUG_PREFIX} failed to read ${resolvedPath}:`, error);
            return undefined;
        }
    }

    console.log(
        `${COOKIE_DEBUG_PREFIX} no YOUTUBE_COOKIES, YOUTUBE_COOKIES_<n> parts, or YOUTUBE_COOKIES_FILE configured — YouTube requests will be anonymous and may hit bot verification`,
    );
    return undefined;
}
