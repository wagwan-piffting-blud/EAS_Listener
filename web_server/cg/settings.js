import { CRAWL_FONTS } from "./fonts.js";
import { SCREEN_PRESETS } from "./screens/index.js";
import { clamp, hexColor } from "./util.js";

const STORAGE_KEY = "cgen.settings.v2";

const option = (value, label) => ({ value, label });

// Every setting the page understands. Each key is also its URL parameter; `aliases` are extra
// spellings accepted from a URL, and `show` decides whether the options panel lists the field.
export const SCHEMA = [
    { key: "mode", group: "Layout", label: "Mode", type: "select", def: "crawl",
        options: [option("crawl", "Crawl"), option("screen", "Screen"), option("screencrawl", "Screen + crawl")],
        aliases: { "screen+crawl": "screencrawl", "screen crawl": "screencrawl", both: "screencrawl" } },
    { key: "preset", group: "Layout", label: "Screen", type: "select", def: "dasdec",
        options: SCREEN_PRESETS.map((preset) => option(preset.id, preset.label)), show: (s) => s.mode !== "crawl" },
    { key: "fit", group: "Layout", label: "Scaling", type: "select", def: "contain",
        options: [option("contain", "Letterbox"), option("stretch", "Stretch to fill")], show: (s) => s.mode !== "crawl" },

    { key: "font", group: "Crawl", label: "Font", type: "select", def: "vds",
        options: CRAWL_FONTS.map((font) => option(font.id, font.label)), show: crawlShown },
    { key: "fontFamily", group: "Crawl", label: "Custom family", type: "text", def: "Arial, sans-serif",
        show: (s) => crawlShown(s) && s.font === "custom" },
    { key: "fontSize", group: "Crawl", label: "Font size (0 = fit bar)", type: "number", def: 0, min: 0, max: 300, show: crawlShown },
    { key: "position", group: "Crawl", label: "Position", type: "select", def: "bottom",
        options: [option("top", "Top"), option("middle", "Middle"), option("bottom", "Bottom"), option("custom", "Custom")], show: crawlShown },
    { key: "y", group: "Crawl", label: "Bar top (% of height)", type: "number", def: 80, min: 0, max: 100, step: 0.5,
        show: (s) => crawlShown(s) && s.position === "custom" },
    { key: "barHeight", group: "Crawl", label: "Bar height (px)", type: "number", def: 72, min: 16, max: 600, show: crawlShown },
    { key: "speed", group: "Crawl", label: "Speed (px/s)", type: "number", def: 180, min: 30, max: 600, step: 10 },
    { key: "color", group: "Crawl", label: "Colour", type: "select", def: "auto",
        options: [option("auto", "By severity (WebDEC)"), option("custom", "Custom")], show: crawlShown },
    { key: "barColor", group: "Crawl", label: "Bar colour", type: "color", def: "#000000", show: crawlShown },
    { key: "textColor", group: "Crawl", label: "Text colour", type: "color", def: "#FFFFFF", show: (s) => crawlShown(s) && s.color === "custom" },
    { key: "loop", group: "Crawl", label: "Repeat", type: "select", def: "forever",
        options: [option("forever", "Until the next alert"), option("count", "A set number of times")] },
    { key: "repeats", group: "Crawl", label: "Times", type: "number", def: 3, min: 1, max: 50, show: (s) => s.loop === "count" },
    { key: "pause", group: "Crawl", label: "Gap between passes (ms)", type: "number", def: 1000, min: 0, max: 60000, step: 250 },
    { key: "vds", group: "Crawl", label: "VDS mode (whole glyphs)", type: "select", def: "auto",
        options: [option("auto", "As the font"), option("on", "On"), option("off", "Off")] },
    { key: "inset", group: "Crawl", label: "Edge inset (px)", type: "number", def: 0, min: 0, max: 800, show: crawlShown },
    { key: "uppercase", group: "Crawl", label: "Uppercase", type: "bool", def: false },
    { key: "textSource", group: "Crawl", label: "Wording", type: "select", def: "auto",
        options: [option("auto", "As the screen (else server)"), option("server", "Server ENDEC mode"), option("das2plus", "DASDEC (DAS2PLUS)"),
            option("gorman", "Gorman-Redlich"), option("easycap", "Trilithic EASyCAP")] },
    { key: "capText", group: "Crawl", label: "Add CAP description", type: "bool", def: true },

    { key: "pageSeconds", group: "Screen", label: "DASDEC page time (s)", type: "number", def: 4, min: 1, max: 60, step: 0.5,
        show: (s) => s.mode !== "crawl" && s.preset.startsWith("dasdec") },
    { key: "easycapTitle", group: "Screen", label: "EASyCAP title", type: "text", def: "Emergency Alert System", show: easycapShown },
    { key: "easycapShowEvent", group: "Screen", label: "EASyCAP event line", type: "bool", def: true, show: easycapShown },
    { key: "easycapPageNumbersBottom", group: "Screen", label: "Page numbers at the bottom", type: "bool", def: true, show: easycapShown },
    { key: "easycapFont", group: "Screen", label: "EASyCAP font", type: "select", def: "sans",
        options: [option("sans", "Sans"), option("serif", "Serif"), option("mono", "Monospace")], show: easycapShown },
    { key: "easycapBackground", group: "Screen", label: "EASyCAP background", type: "color", def: "#1010C8", show: easycapShown },
    { key: "easycapSpeed", group: "Screen", label: "Characters per second", type: "number", def: 12, min: 1, max: 99,
        show: (s) => s.mode !== "crawl" && s.preset === "easycap" },
    { key: "easycapDisplayMode", group: "Screen", label: "SDI display mode", type: "select", def: "1080i",
        options: [option("480i", "480i (640x480)"), option("720p", "720p (1280x720)"), option("1080i", "1080i (1920x1080)")], show: sdiShown },
    { key: "easycapCrawl", group: "Screen", label: "SDI crawl", type: "bool", def: false, show: sdiShown },
    { key: "easycapPosition", group: "Screen", label: "SDI crawl row (1-12)", type: "number", def: 2, min: 1, max: 12, show: sdiShown },
    { key: "easycapSdiSpeed", group: "Screen", label: "SDI speed (1-10)", type: "number", def: 4, min: 1, max: 10, show: sdiShown },
    { key: "preroll", group: "Screen", label: "Pre-roll screen", type: "bool", def: true, show: greenShown },
    { key: "prerollSeconds", group: "Screen", label: "Pre-roll length (s)", type: "number", def: 9, min: 0, max: 60, step: 0.5, show: greenShown },
    { key: "prerollTitle", group: "Screen", label: "Pre-roll title", type: "text", def: "Community Announcement", show: greenShown },
    { key: "prerollMessage", group: "Screen", label: "Pre-roll message", type: "text", def: "Please standby for the audio portion of this message", show: greenShown },

    { key: "idleText", group: "Alerts", label: "Idle text", type: "text", def: "EAS DETAILS CHANNEL" },
    { key: "hideIdle", group: "Alerts", label: "Blank when idle", type: "bool", def: false },
    { key: "tz", group: "Alerts", label: "Time zone (server, local or IANA)", type: "text", def: "server" },

    { key: "bg", group: "Background", label: "Background", type: "select", def: "solid",
        options: [option("solid", "Solid colour"), option("transparent", "Transparent"), option("chroma", "Chroma key")] },
    { key: "bgColor", group: "Background", label: "Colour", type: "color", def: "#000000", show: (s) => s.bg === "solid" },
    { key: "chroma", group: "Background", label: "Key colour", type: "color", def: "#00FF00", show: (s) => s.bg === "chroma" },

    { key: "audio", group: "Audio", label: "Alert audio", type: "select", def: "recording",
        options: [option("recording", "Each alert's recording"), option("stream", "Live alert stream"), option("off", "Off")] },
    { key: "streamUrl", group: "Audio", label: "Stream URL (blank = server's)", type: "text", def: "", show: (s) => s.audio === "stream" },
    { key: "volume", group: "Audio", label: "Volume (%)", type: "number", def: 100, min: 0, max: 100 },

    { key: "media", group: "CG Media", label: "Media URL", type: "text", def: "" },
    { key: "mediaVolume", group: "CG Media", label: "Volume (%)", type: "number", def: 100, min: 0, max: 100 },
    { key: "duck", group: "CG Media", label: "Ducked to (%)", type: "number", def: 20, min: 0, max: 100 },
    { key: "mediaLoop", group: "CG Media", label: "Loop", type: "bool", def: true },
    { key: "mediaVideo", group: "CG Media", label: "Show video behind the CG", type: "bool", def: true },
    { key: "mediaFit", group: "CG Media", label: "Video fit", type: "select", def: "cover",
        options: [option("cover", "Fill"), option("contain", "Fit")], show: (s) => s.mediaVideo },
];

const BY_KEY = new Map(SCHEMA.map((field) => [field.key, field]));

function crawlShown(s) {
    return s.mode !== "screen";
}

function easycapShown(s) {
    return s.mode !== "crawl" && s.preset.startsWith("easycap");
}

function sdiShown(s) {
    return s.mode !== "crawl" && s.preset === "easycap_sdi";
}

function greenShown(s) {
    return s.mode !== "crawl" && s.preset === "easyplus_green";
}

export function defaults() {
    const out = {};
    for (const field of SCHEMA) out[field.key] = field.def;
    return out;
}

export function coerce(field, raw) {
    if (raw === undefined || raw === null) return undefined;
    switch (field.type) {
        case "bool": {
            if (typeof raw === "boolean") return raw;
            const text = String(raw).trim().toLowerCase();
            if (["1", "true", "yes", "on"].includes(text)) return true;
            if (["0", "false", "no", "off"].includes(text)) return false;
            return undefined;
        }
        case "number": {
            const value = Number(raw);
            if (raw === "" || !Number.isFinite(value)) return undefined;
            return clamp(value, field.min ?? -Infinity, field.max ?? Infinity);
        }
        case "color":
            return hexColor(raw, undefined);
        case "select": {
            const text = String(raw).trim();
            const lower = text.toLowerCase();
            if (field.aliases && field.aliases[lower]) return field.aliases[lower];
            const match = field.options.find((entry) => entry.value.toLowerCase() === lower);
            return match ? match.value : undefined;
        }
        default:
            return String(raw).slice(0, 500);
    }
}

function readStored() {
    try {
        const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_err) {
        return {};
    }
}

export function loadSettings(search = window.location.search) {
    const settings = defaults();
    const stored = readStored();
    for (const field of SCHEMA) {
        const value = coerce(field, stored[field.key]);
        if (value !== undefined) settings[field.key] = value;
    }
    const params = new URLSearchParams(search);
    const fromUrl = new Set();
    for (const [name, raw] of params) {
        const field = BY_KEY.get(name);
        if (!field) continue;
        const value = coerce(field, raw);
        if (value !== undefined) {
            settings[field.key] = value;
            fromUrl.add(field.key);
        }
    }
    // Read from the URL only, never stored: a stored `controls=0` would leave no way back in.
    const controls = params.get("controls");
    const flags = {
        controls: controls === null ? true : !["0", "false", "no", "off"].includes(controls.toLowerCase()),
        demo: params.has("demo") && !["0", "false", "no", "off"].includes((params.get("demo") || "1").toLowerCase())
            ? (params.get("demo") || "1").toUpperCase()
            : "",
    };
    return { settings, fromUrl, flags };
}

export function saveSettings(settings) {
    const out = {};
    for (const field of SCHEMA) {
        if (settings[field.key] !== field.def) out[field.key] = settings[field.key];
    }
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
    } catch (_err) {
        /* storage full or blocked: settings still apply for this load */
    }
}

export function clearSettings() {
    try {
        window.localStorage.removeItem(STORAGE_KEY);
    } catch (_err) {
        /* ignore */
    }
}

export function shareUrl(settings, extra = {}) {
    const params = new URLSearchParams();
    for (const field of SCHEMA) {
        const value = settings[field.key];
        if (value === field.def) continue;
        params.set(field.key, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
    }
    for (const [key, value] of Object.entries(extra)) params.set(key, value);
    const query = params.toString();
    return `${window.location.origin}${window.location.pathname}${query ? `?${query}` : ""}`;
}
