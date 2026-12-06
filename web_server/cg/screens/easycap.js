import { stateNameForLocation, zoneShortName } from "../e2t.js";
import { face } from "../fonts.js";
import { fontString } from "../util.js";

// EAS Tools assets/js/easycap-screen.js and crawl-bundle.js formatEasycap /
// renderEasycapScreens: the Trilithic EASyCAP's analog and SDI video outputs.
const NBSP = " ";
const FONTS = Object.freeze({ sans: "Bitstream Vera Sans", serif: "Bitstream Vera Serif", mono: "Bitstream Vera Sans Mono" });
const DISPLAY_MODES = Object.freeze({
    "480i": { width: 640, height: 480 },
    "720p": { width: 1280, height: 720 },
    "1080i": { width: 1920, height: 1080 },
});
const REFERENCE = Object.freeze({
    height: 480, margin: 14, titleSize: 39, bodySize: 35, firstBaseline: 48, titlePitch: 44,
    bodyGap: 52, bodyPitch: 40, counterBaseline: 440, sdiCpsPerLevel: 3, averageAdvanceEm: 0.6,
});
const STATEWIDE_CODE = /^\d{3}000$/;
const NATIONAL_NAME = /^All of The United States$/i;
const STATE_SUFFIX = /,\s*([A-Z]{2})$/;

function dimensions(source, settings) {
    return source === "easycap_sdi" ? { ...DISPLAY_MODES[settings.easycapDisplayMode] || DISPLAY_MODES["1080i"] } : { ...DISPLAY_MODES["480i"] };
}

function charsPerSecond(source, settings) {
    return source === "easycap_sdi" ? settings.easycapSdiSpeed * REFERENCE.sdiCpsPerLevel : settings.easycapSpeed;
}

function geometry(width, height) {
    const scale = height / REFERENCE.height;
    const at = (value) => value * scale;
    const margin = at(REFERENCE.margin);
    return {
        width, height, scale, margin,
        wrapWidth: Math.max(1, width - margin * 2),
        titleSize: at(REFERENCE.titleSize),
        bodySize: at(REFERENCE.bodySize),
        firstBaseline: at(REFERENCE.firstBaseline),
        titlePitch: at(REFERENCE.titlePitch),
        bodyGap: at(REFERENCE.bodyGap),
        bodyPitch: at(REFERENCE.bodyPitch),
        counterBaseline: at(REFERENCE.counterBaseline),
    };
}

function unbreakable(text) {
    return String(text).trim().replace(/\s+/g, NBSP);
}

function joinParts(parts) {
    if (parts.length <= 1) return parts[0] || "";
    return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function countyName(name) {
    let result = String(name).replace(STATE_SUFFIX, "").trim();
    if (/^City of\s+/i.test(result)) result = `${result.replace(/^City of\s+/i, "")} city`;
    return result.replace(/\s+County$/i, "").trim();
}

function areaText(locationNames) {
    const seen = new Set();
    const statewide = [];
    const groups = new Map();
    const others = [];
    for (const entry of locationNames || []) {
        const code = String(entry?.code || "");
        const name = String(entry?.name || "").trim();
        if (!name || (code && seen.has(code))) continue;
        if (code) seen.add(code);
        if (NATIONAL_NAME.test(name)) return "the United States";
        const state = stateNameForLocation(code) || "";
        if ((STATEWIDE_CODE.test(code) && state) || /^State of\s+/i.test(name)) {
            statewide.push(unbreakable(`All of ${state || name.replace(/^State of\s+/i, "").replace(STATE_SUFFIX, "")}`));
            continue;
        }
        if (!state || !STATE_SUFFIX.test(name)) {
            others.push(unbreakable(name));
            continue;
        }
        const subdivision = String(entry?.subdivision || "").trim();
        const county = unbreakable(subdivision ? `${subdivision} ${countyName(name)}` : countyName(name));
        if (!groups.has(state)) groups.set(state, []);
        groups.get(state).push(county);
    }
    const parts = [...statewide];
    groups.forEach((counties, state) => parts.push(`the following ${state} counties: ${counties.join(", ")}`));
    others.forEach((name) => parts.push(name));
    return parts.length ? joinParts(parts) : "your area";
}

function untilText(date, timeZone) {
    const parts = {};
    try {
        new Intl.DateTimeFormat("en-US", {
            timeZone: timeZone || undefined, month: "long", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: true,
        }).formatToParts(date).forEach((part) => {
            parts[part.type] = part.value;
        });
    } catch (_err) {
        return "";
    }
    const text = `${parts.month} ${parts.day}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod || "").toUpperCase()}`;
    const zone = zoneShortName(date, timeZone);
    return zone ? `${text} ${zone}` : text;
}

function eventName(name) {
    return String(name || "").replace(/^(?:a|an|the)\s+/i, "").replace(/\s+/g, " ").trim();
}

export function easycapMessage(alert, timeZone) {
    const civil = alert.originator === "CIV";
    const issuer = civil ? "The Civil Authorities" : (String(alert.originatorName).trim() || "An EAS Participant");
    const event = eventName(alert.eventName);
    const raw = String(alert.eventName).trim();
    const article = /^(?:a|an|the)\s/i.test(raw) ? raw.split(/\s+/)[0] : (/^[AEIOU]/i.test(event) ? "an" : "a");
    const until = untilText(alert.end, timeZone);
    const sender = String(alert.sender || "").trim();
    return `${issuer} ${civil ? "have" : "has"} issued ${article} ${event} for ${areaText(alert.locationNames)}.${until ? ` Effective until ${until}.` : ""}${sender ? ` ${sender}` : ""}`;
}

export function easycapPlainText(text) {
    return String(text ?? "").split(NBSP).join(" ");
}

function wrapWords(words, measure, maxWidth) {
    const lines = [];
    let current = "";
    for (const word of words) {
        if (!word) continue;
        const candidate = current ? `${current} ${word}` : word;
        if (!current || measure(easycapPlainText(candidate)) <= maxWidth) {
            current = candidate;
            continue;
        }
        lines.push(current);
        current = word;
    }
    if (current) lines.push(current);
    return lines;
}

function wrapText(text, measure, maxWidth) {
    const lines = [];
    for (const paragraph of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
        const expanded = [];
        for (const token of paragraph.split(/[ \t]+/).filter(Boolean)) {
            if (token.includes(NBSP) && measure(easycapPlainText(token)) > maxWidth) expanded.push(...token.split(NBSP));
            else expanded.push(token);
        }
        wrapWords(expanded, measure, maxWidth).forEach((line) => lines.push(easycapPlainText(line)));
    }
    return lines;
}

function pageLayout(geo, headerLineCount, counterAtTop = false) {
    const top = geo.firstBaseline + (counterAtTop ? geo.titlePitch : 0);
    const headerBaselines = Array.from({ length: headerLineCount }, (_, index) => top + index * geo.titlePitch);
    const bodyStart = headerLineCount ? headerBaselines[headerLineCount - 1] + geo.bodyGap : top + geo.bodyGap - geo.titlePitch;
    const bodyLimit = counterAtTop ? geo.counterBaseline : geo.counterBaseline - geo.bodyGap;
    const linesPerPage = Math.max(1, Math.floor((bodyLimit - bodyStart) / geo.bodyPitch + 1e-9) + 1);
    return { headerBaselines, bodyStart, linesPerPage, counterBaseline: counterAtTop ? geo.firstBaseline : geo.counterBaseline };
}

function crawlRow(position, height, fontSize) {
    const row = Math.min(12, Math.max(1, Math.round(Number(position) || 2)));
    const center = (row - 0.5) * (height / 12);
    return { row, center, top: Math.round(center - (fontSize + 10) / 2) };
}

function crawlHeaderTop(geo, headerLineCount, row) {
    if (!headerLineCount) return geo.firstBaseline;
    const blockTop = geo.firstBaseline - geo.titleSize;
    const blockBottom = geo.firstBaseline + (headerLineCount - 1) * geo.titlePitch + geo.titleSize * 0.3;
    const rowHalf = geo.height / 24;
    const overlaps = row.center + rowHalf > blockTop && row.center - rowHalf < blockBottom;
    if (!overlaps) return geo.firstBaseline;
    return geo.height / 2 - (blockBottom - blockTop) / 2 + geo.titleSize;
}

function crawlPxPerFrame(cps, fontSize) {
    const pxPerSecond = Math.max(1, cps) * Math.max(1, fontSize) * REFERENCE.averageAdvanceEm;
    return Math.min(20, Math.max(1, Math.round(pxPerSecond / 60)));
}

function make(source, label) {
    return {
        id: source,
        label,
        textSource: "easycap",
        size: (settings) => dimensions(source, settings),
        fonts: (settings) => [FONTS[settings.easycapFont] || FONTS.sans],
        // The SDI output's own crawl replaces its pages, so in Screen + crawl mode only the
        // title is drawn under the CG crawl.
        async build(alert, settings, env) {
            const { width, height } = dimensions(source, settings);
            const geo = geometry(width, height);
            const fontFace = face(FONTS[settings.easycapFont] || FONTS.sans);
            const titleFont = fontString(fontFace, geo.titleSize);
            const bodyFont = fontString(fontFace, geo.bodySize);
            const ctx = env.measure;
            const measureWith = (font) => (text) => {
                ctx.font = font;
                return ctx.measureText(text).width;
            };
            const header = [];
            const title = String(settings.easycapTitle || "").replace(/\s+/g, " ").trim().slice(0, 80);
            if (title) header.push(...wrapText(title, measureWith(titleFont), geo.wrapWidth));
            const event = eventName(alert.eventName);
            if (settings.easycapShowEvent && event) header.push(...wrapText(event, measureWith(titleFont), geo.wrapWidth));
            const background = settings.easycapBackground;

            const draw = (headerBaselines, bodyLines, bodyStart, counter, counterBaseline) => (g) => {
                g.fillStyle = background;
                g.fillRect(0, 0, width, height);
                g.fillStyle = "#FFFFFF";
                g.textAlign = "center";
                g.textBaseline = "alphabetic";
                g.font = titleFont;
                header.forEach((line, index) => g.fillText(line, width / 2, headerBaselines[index]));
                g.font = bodyFont;
                bodyLines.forEach((line, index) => g.fillText(line, width / 2, bodyStart + index * geo.bodyPitch));
                if (counter) g.fillText(counter, width / 2, counterBaseline);
            };

            const cps = charsPerSecond(source, settings);
            const message = easycapMessage(alert, env.timeZone);
            const withCrawl = source === "easycap_sdi" && (settings.easycapCrawl || env.cgCrawl);
            if (withCrawl) {
                const fontSize = Math.round(geo.bodySize);
                const row = crawlRow(settings.easycapPosition, height, fontSize);
                const top = crawlHeaderTop(geo, header.length, row);
                return {
                    width,
                    height,
                    pages: [draw(header.map((_, index) => top + index * geo.titlePitch), [], 0, "", 0)],
                    delays: null,
                    crawl: settings.easycapCrawl ? {
                        top: row.top,
                        face: fontFace,
                        fontSize,
                        color: "#FFFFFF",
                        pxPerSec: crawlPxPerFrame(cps, fontSize) * 60,
                    } : null,
                };
            }

            const bodyLines = wrapText(message, measureWith(bodyFont), geo.wrapWidth);
            const counterAtTop = !settings.easycapPageNumbersBottom;
            let layout = pageLayout(geo, header.length, counterAtTop);
            const perPage = Math.max(1, layout.linesPerPage);
            const pages = [];
            const lines = bodyLines.length ? bodyLines : [""];
            for (let index = 0; index < lines.length; index += perPage) pages.push(lines.slice(index, index + perPage));
            if (pages.length === 1 && counterAtTop) layout = pageLayout(geo, header.length);
            const counter = (index) => (pages.length > 1 ? `- ${index + 1} of ${pages.length} -` : "");
            return {
                width,
                height,
                pages: pages.map((lines, index) => draw(layout.headerBaselines, lines, layout.bodyStart, counter(index), layout.counterBaseline)),
                delays: pages.map((lines) => Math.max(1, Math.round(lines.join(" ").trim().length / Math.max(1, cps))) * 1000),
            };
        },
    };
}

export const EASYCAP = make("easycap", "Trilithic EASyCAP");
export const EASYCAP_SDI = make("easycap_sdi", "Trilithic EASyCAP (SDI)");
