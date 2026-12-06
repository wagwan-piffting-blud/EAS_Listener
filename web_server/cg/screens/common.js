import { formatMonDayYear, formatTime12, isSameLocalDay } from "../e2t.js";

// EAS Tools crawl-bundle.js atariEventText / atariAreaText / atariUntilText, shared by the Atari
// and PSC-902 screens.
const GENERIC_AREA = "YOUR AREA";
const INDEFINITE = "FURTHER NOTICE";
const AREA_SUFFIXES = Object.freeze({
    county: { one: "COUNTY", many: "COUNTIES" },
    parish: { one: "PARISH", many: "PARISHES" },
    borough: { one: "BOROUGH", many: "BOROUGHS" },
});

export function screenEventText(eventName) {
    return String(eventName || "").replace(/^(?:a|an|the)\s+/i, "").replace(/\s+/g, " ").trim().toUpperCase();
}

export function screenAreaText(locationNames) {
    const seen = new Set();
    const names = [];
    for (const entry of locationNames || []) {
        const code = entry && entry.code ? String(entry.code) : "";
        if (code && seen.has(code)) continue;
        if (code) seen.add(code);
        const base = String(entry?.name || "").replace(/,\s*[A-Za-z]{2}$/, "").trim();
        if (!base) continue;
        if (/^All of The United States$/i.test(base)) return GENERIC_AREA;
        const normalized = base.replace(/^State of\s+/i, "All of ");
        const subdivision = String(entry?.subdivision || "").trim();
        names.push(subdivision ? `${subdivision} ${normalized}` : normalized);
    }
    if (!names.length) return GENERIC_AREA;

    const suffixPattern = /\s(County|Parish|Borough)$/i;
    const suffixKeys = new Set(names.map((name) => {
        const match = name.match(suffixPattern);
        return match ? match[1].toLowerCase() : "";
    }));
    let parts = names;
    let suffix = "";
    if (suffixKeys.size === 1 && !suffixKeys.has("")) {
        const key = Array.from(suffixKeys)[0];
        parts = names.map((name) => name.replace(suffixPattern, ""));
        suffix = names.length > 1 ? AREA_SUFFIXES[key].many : AREA_SUFFIXES[key].one;
    }
    const joined = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} AND ${parts[parts.length - 1]}` : parts[0];
    return (suffix ? `${joined} ${suffix}` : joined).toUpperCase();
}

export function screenUntilText(alert, timeZone) {
    if (alert.indefinite) return INDEFINITE;
    const time = formatTime12(alert.end, timeZone).replace(/^0/, "");
    if (!time) return INDEFINITE;
    if (isSameLocalDay(alert.start, alert.end, timeZone)) return time;
    return `${time} ${formatMonDayYear(alert.end, timeZone, { shortMonth: true, upperMonth: true, includeYear: false })}`;
}

export { GENERIC_AREA, INDEFINITE };
