// The parts of E2T-NG (EAS Tools' assets/E2T/EAS2Text-NG.js) the screen presets need in a wording
// other than the server's ENDEC_MODE: the DAS2PLUS and GORMAN templates, and the structured detail
// the Atari and EASyCAP screens lay out themselves. Lookups use the server's own SAME tables.

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_ABBR = MONTH_NAMES.map((month) => month.slice(0, 3));
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const UNRECOGNIZED = { W: "an Unrecognized Warning", A: "an Unrecognized Watch", S: "an Unrecognized Statement", E: "an Unrecognized Emergency" };
const LAND_TERRITORY_STATE_CODES = new Set([60, 66, 69, 72, 78]);
export const CANADIAN_PEP_NAME = "The Canadian Government";

const TEMPLATES = Object.freeze({
    DAS2PLUS: "__ORG__ has issued __EVENTCODE__ for the following counties or areas: __FIPS__ at __START__ Effective until __END__. Message from __SENDER__.",
    GORMAN: "__EVENTCODE__ HAS BEEN ISSUED FOR THE FOLLOWING COUNTIES/AREAS: __FIPS__ AT __START__ EFFECTIVE UNTIL __END__. MESSAGE FROM __SENDER__.",
});

let tables = null;

export async function loadSameTables() {
    try {
        const response = await fetch("/api/same-us", { credentials: "same-origin", headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        tables = await response.json();
    } catch (err) {
        console.warn("Could not load the SAME tables; location names fall back to the server's text.", err);
        tables = null;
    }
    return tables;
}

export function haveTables() {
    return Boolean(tables && tables.SAME);
}

export function withArticle(name) {
    const text = String(name || "").trim();
    return (/^[aeiou]/i.test(text) ? "an " : "a ") + text;
}

export function stripArticle(text) {
    return String(text || "").replace(/^(?:a|an|the)\s+/i, "").replace(/\s+/g, " ").trim();
}

export function eventNameForCode(code) {
    const official = tables?.EVENTS?.[code];
    if (official) return official;
    return UNRECOGNIZED[String(code || "").slice(-1).toUpperCase()] || "an Unrecognized Message";
}

export function knowsEvent(code) {
    return Boolean(tables?.EVENTS?.[code]);
}

export function orgName(code) {
    return tables?.ORGS?.[code] || code;
}

export function subdivisionName(code) {
    return tables?.SUBDIV?.[String(code).slice(0, 1)] ?? "";
}

export function locationName(code) {
    return tables?.SAME?.[String(code).slice(1, 6)] ?? null;
}

export function stateNameForLocation(code) {
    const stateCode = String(code ?? "").slice(1, 3);
    const numeric = Number(stateCode);
    if (!/^\d{2}$/.test(stateCode) || numeric === 0 || (numeric > 56 && !LAND_TERRITORY_STATE_CODES.has(numeric))) {
        return "";
    }
    const name = tables?.SAME?.[`${stateCode}000`];
    if (typeof name !== "string") return "";
    return name.replace(/^(?:State of|The)\s+/i, "").replace(/,\s*[A-Z]{2}$/, "").trim();
}

const partsFormatters = new Map();

function partsFormatter(timeZone) {
    const key = timeZone || "";
    if (!partsFormatters.has(key)) {
        let formatter;
        try {
            formatter = new Intl.DateTimeFormat("en-US", {
                timeZone: timeZone || undefined,
                year: "numeric", month: "2-digit", day: "2-digit",
                hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
            });
        } catch (_err) {
            formatter = partsFormatter("");
        }
        partsFormatters.set(key, formatter);
    }
    return partsFormatters.get(key);
}

export function validTimeZone(timeZone) {
    if (!timeZone) return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone });
        return true;
    } catch (_err) {
        return false;
    }
}

export function zonedParts(date, timeZone) {
    const out = { year: 0, month: 0, day: 0, hour24: 0, minute: 0, weekday: 0 };
    for (const part of partsFormatter(timeZone).formatToParts(date)) {
        if (part.type === "year") out.year = Number(part.value);
        else if (part.type === "month") out.month = Number(part.value);
        else if (part.type === "day") out.day = Number(part.value);
        else if (part.type === "hour") out.hour24 = Number(part.value) % 24;
        else if (part.type === "minute") out.minute = Number(part.value);
        else if (part.type === "weekday") out.weekday = WEEKDAYS[part.value] ?? 0;
    }
    out.monthIndex = out.month - 1;
    out.dateKey = `${out.year}-${pad2(out.month)}-${pad2(out.day)}`;
    return out;
}

function pad2(number) {
    return String(number).padStart(2, "0");
}

export function formatTime12(date, timeZone, { padHour = true, lowerMeridiem = false } = {}) {
    const { hour24, minute } = zonedParts(date, timeZone);
    const hour12 = hour24 % 12 || 12;
    const meridiem = hour24 >= 12 ? "PM" : "AM";
    return `${padHour ? pad2(hour12) : String(hour12)}:${pad2(minute)} ${lowerMeridiem ? meridiem.toLowerCase() : meridiem}`;
}

export function formatMonDayYear(date, timeZone, { upperMonth = false, shortMonth = false, includeYear = true } = {}) {
    const { monthIndex, day, year } = zonedParts(date, timeZone);
    let month = shortMonth ? MONTH_ABBR[monthIndex] : MONTH_NAMES[monthIndex];
    if (upperMonth) month = month.toUpperCase();
    return includeYear ? `${month} ${pad2(day)}, ${year}` : `${month} ${pad2(day)}`;
}

export function isSameLocalDay(start, end, timeZone) {
    return zonedParts(start, timeZone).dateKey === zonedParts(end, timeZone).dateKey;
}

export function zoneShortName(date, timeZone) {
    try {
        const zone = new Intl.DateTimeFormat("en-US", { timeZone: timeZone || undefined, timeZoneName: "short" })
            .formatToParts(date)
            .find((part) => part.type === "timeZoneName");
        return zone ? zone.value : "";
    } catch (_err) {
        return String(timeZone || "").trim();
    }
}

function removeCountyWord(text) {
    return text.includes("County") ? text.replace(/\s*County\b/g, "") : text;
}

// The location list E2T builds from the header's codes. CAP-CP codes are not in the US tables, so
// those alerts use the area names the server already resolved.
function fipsContext(alert) {
    const names = alert.locationNames.map((entry) => `${entry.subdivision ? `${entry.subdivision} ` : ""}${entry.name}`);
    const fipsText = names.map(removeCountyWord);
    const fipsTextWithAnd = fipsText.slice();
    if (fipsTextWithAnd.length > 1) {
        fipsTextWithAnd[fipsTextWithAnd.length - 1] = `and ${fipsTextWithAnd[fipsTextWithAnd.length - 1]}`;
    }
    return { fipsText, fipsTextWithAnd, strFips: `${fipsTextWithAnd.join("; ")};` };
}

function splitLocationState(text) {
    const parts = text.split(", ").filter(Boolean);
    if (parts.length <= 1) return { location: parts[0] || text, state: "" };
    return { location: parts.slice(0, -1).join(", "), state: parts[parts.length - 1] };
}

function filterGormanLocation(text) {
    let result = text;
    if (result.startsWith("City of")) result = result.replace(/^City of\s*/, "") + " CITY";
    if (result.startsWith("State of")) result = result.replace(/^State of/, "ALL");
    if (result.includes(" City of")) result = result.replace(/ City of/g, "") + " CITY";
    if (result.includes(" State of") && !result.includes("All of")) result = result.replace(/ State of/g, "");
    if (result.includes(" County")) result = result.replace(/ County/g, "");
    if (result.startsWith("and ")) result = result.replace(/^and\s+/, "AND ");
    return result;
}

function processDasFipsString(strFips, combineSameState) {
    const parts = strFips.split(";").map((part) => part.trim()).filter(Boolean);
    const states = new Map();
    const result = [];
    for (const partRaw of parts) {
        const part = partRaw.replace(/^and\s+/i, "");
        const match = part.match(/^(City of )?(.*?)( County| Parish)?, (\w{2})$/);
        const stateMatch = part.match(/^State of (.+)$/);
        if (match) {
            const [, cityPrefix, name, localityType, state] = match;
            const cleanName = localityType !== " Parish" && cityPrefix ? `${name} (city)` : name;
            if (!states.has(state)) states.set(state, []);
            states.get(state).push(cleanName);
        } else if (stateMatch) {
            result.push(stateMatch[1]);
        } else {
            result.push(part);
        }
    }
    for (const [state, entries] of states) {
        entries.forEach((name, index) => {
            result.push(!combineSameState || index === entries.length - 1 ? `${name}, ${state}` : name);
        });
    }
    let finalResult = result.join("; ").replace(/ and /g, " ");
    finalResult = finalResult.replace(/City of (.*?)( \(city\))?,/g, "$1 (city),");
    if (finalResult === "") {
        finalResult = parts.map((part) => part.replace(/^and\s+/i, "")).join("; ");
    }
    return `${finalResult};`;
}

function applyTemplate(mode, replacements) {
    let template = TEMPLATES[mode];
    for (const [key, value] of Object.entries(replacements)) {
        template = template.replaceAll(`__${key}__`, value ?? "");
    }
    return template;
}

function normalOriginator(alert) {
    if (alert.canadian && alert.originator === "WXR") return "Environment Canada";
    if (alert.canadian && alert.originator === "PEP") return CANADIAN_PEP_NAME;
    return orgName(alert.originator);
}

export function das2plus(alert, timeZone) {
    let org = normalOriginator(alert);
    if (alert.originator === "EAS") org = "A broadcast or cable system";
    else if (alert.originator === "CIV") org = "A civil authority";
    else if (alert.originator === "PEP" && !alert.canadian) org = "THE PRIMARY ENTRY POINT EAS SYSTEM";
    const fips = processDasFipsString(fipsContext(alert).strFips, true).replace(/All of the United States/gi, "United States");
    const time = (date) => formatTime12(date, timeZone, { padHour: false }).toUpperCase();
    const day = (date) => formatMonDayYear(date, timeZone, { shortMonth: true, upperMonth: true });
    const start = `${time(alert.start)} on ${day(alert.start)}`;
    const end = isSameLocalDay(alert.start, alert.end, timeZone) ? time(alert.end) : `${time(alert.end)} ${day(alert.end)}`;
    return applyTemplate("DAS2PLUS", {
        ORG: org,
        EVENTCODE: alert.eventName.toUpperCase(),
        FIPS: fips,
        START: start.replace(/([A-Z]{3}) 0(\d)/, "$1 $2"),
        END: end.replace(/([A-Z]{3}) 0(\d)/, "$1 $2"),
        SENDER: alert.sender,
    });
}

export function gorman(alert, timeZone) {
    const time = (date) => formatTime12(date, timeZone, { padHour: false }).toUpperCase();
    const day = (date) => formatMonDayYear(date, timeZone, { upperMonth: true, shortMonth: true, includeYear: true });
    const start = `${time(alert.start)} ON ${day(alert.start)}`.replace(/([A-Z]{3}) 0(\d)/, "$1 $2");
    const end = isSameLocalDay(alert.start, alert.end, timeZone)
        ? time(alert.end)
        : `${time(alert.end)} ON ${day(alert.end)}`.replace(/([A-Z]{3}) 0(\d)/, "$1 $2");
    const locations = fipsContext(alert).fipsTextWithAnd.map((entry) => {
        const { location, state } = splitLocationState(entry);
        const clean = filterGormanLocation(location).toUpperCase();
        return state ? `${clean} ${state.toUpperCase()}` : clean;
    }).join(", ").replace(", AND ", " AND ").trim();
    return applyTemplate("GORMAN", {
        EVENTCODE: alert.eventName.toUpperCase(),
        FIPS: /All of the United States/i.test(locations) ? "UNITED STATES" : locations,
        START: start,
        END: end,
        SENDER: alert.sender,
    }).toUpperCase();
}
