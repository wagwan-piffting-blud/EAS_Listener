import {
    CANADIAN_PEP_NAME, das2plus, eventNameForCode, haveTables, knowsEvent, locationName, orgName, stripArticle, subdivisionName, withArticle,
} from "./e2t.js";

const HEADER_RE = /^ZCZC-([A-Z]{3})-([A-Z?]{3})-((?:\d{6}-?){1,31})\+(\d{4})-(\d{7})-([^-]{1,8})-?$/;
const CAP_SENDERS = new Set(["IPAWSCAP", "IPAWSWEA", "NAADSCAP"]);
const STATUS_POLL_MS = 60000;

export function parseHeader(raw) {
    const match = HEADER_RE.exec(String(raw || "").trim());
    if (!match) return null;
    const [, originator, eventCode, fips, duration, issued, sender] = match;
    const day = Number(issued.slice(0, 3));
    const start = new Date(Date.UTC(new Date().getUTCFullYear(), 0, day, Number(issued.slice(3, 5)), Number(issued.slice(5, 7))));
    return {
        originator,
        eventCode,
        fips: fips.split("-").filter(Boolean),
        hours: Number(duration.slice(0, 2)),
        minutes: Number(duration.slice(2, 4)),
        start,
        sender: sender.trim(),
    };
}

// EAS Tools' screenSeverity: the three bands the Atari and PSC-902 screens colour by.
export function screenSeverity(text, eventCode) {
    const value = String(text || "");
    if (/(Warning|Emergency|Immediate)/i.test(value) && !/Demo/i.test(value)) return "warning";
    if (/Watch/i.test(value)) return "watch";
    if (/(Advisory|Statement)/i.test(value)) return "advisory";
    if (/^(BLU|MEP)$/.test(String(eventCode || "").toUpperCase())) return "warning";
    return "advisory";
}

// WebDEC's crawl colours, matched against the event name in this order.
export function webdecColor(eventName) {
    const title = String(eventName || "");
    if (/action|center/i.test(title)) return "#000000";
    if (/demo|test|advisory|statement|administrative|practice|transmitter|network/i.test(title)) return "#FFCC00";
    if (/watch/i.test(title)) return "#FF9900";
    if (/warning|emergency|alert|evacuation|notification/i.test(title)) return "#FF0000";
    return "#797979";
}

export function alertKey(raw) {
    return `${raw?.received_at ?? ""}:${raw?.raw_header ?? ""}`;
}

export function normalizeAlert(raw) {
    const data = raw?.data || {};
    const header = parseHeader(raw?.raw_header) || {};
    const parsed = data.parsed_header || {};
    const originator = parsed.originator || header.originator || "";
    const eventCode = (data.event_code || parsed.event_code || header.eventCode || "").toUpperCase();
    const sender = String(parsed.sender_id || header.sender || "").trim();
    const capFeed = CAP_SENDERS.has(sender);
    const canadian = sender === "NAADSCAP";
    const eventText = String(data.event_text || "").trim();

    // A CAP-CP code is only the nearest SAME analog, so its name is always the issuer's own.
    let eventName;
    if (canadian && eventText) eventName = withArticle(eventText);
    else if (knowsEvent(eventCode)) eventName = eventNameForCode(eventCode);
    else if (eventText) eventName = withArticle(eventText);
    else eventName = eventNameForCode(eventCode);

    const start = parsed.start_time_utc ? new Date(parsed.start_time_utc) : (header.start || new Date((raw?.received_at || 0) * 1000));
    const hours = Number.isFinite(parsed.duration_hours) ? parsed.duration_hours : (header.hours || 0);
    const minutes = Number.isFinite(parsed.duration_minutes) ? parsed.duration_minutes : (header.minutes || 0);
    const end = new Date(start.getTime() + hours * 3600000 + minutes * 60000);

    const codes = [...new Set(Array.isArray(data.fips) && data.fips.length ? data.fips : (parsed.fips_codes || header.fips || []))];
    let locationNames = [];
    if (!canadian && haveTables()) {
        locationNames = codes.map((code) => ({
            code,
            subdivision: subdivisionName(code),
            name: locationName(code) ?? `FIPS Code ${code}`,
        }));
    }
    if (!locationNames.length && String(data.locations || "").trim()) {
        locationNames = [{ code: "", subdivision: "", name: String(data.locations).trim() }];
    }

    let originatorName = orgName(originator);
    if (canadian && originator === "WXR") originatorName = "Environment Canada";
    else if (canadian && originator === "PEP") originatorName = CANADIAN_PEP_NAME;
    else if (originatorName === originator && data.originator) originatorName = data.originator;

    const eventPlain = stripArticle(eventName);
    return {
        key: alertKey(raw),
        rawHeader: String(raw?.raw_header || ""),
        receivedAt: Number(raw?.received_at || 0) * 1000,
        expiresAt: Number(raw?.expires_at || 0) * 1000,
        originator,
        originatorName,
        eventCode,
        eventName,
        eventPlain,
        canadian,
        capFeed,
        codes,
        locationNames,
        locationsText: String(data.locations || ""),
        start,
        end,
        indefinite: hours === 0 && minutes === 0,
        sender,
        text: String(data.eas_text || "").trim(),
        description: String(data.description || "").trim(),
        severity: screenSeverity(eventName, eventCode),
        color: webdecColor(eventPlain),
        recordingFile: raw?.recording_file_name || "",
        recordingState: raw?.recording_state || "pending",
        demo: Boolean(raw?.demo),
    };
}

function julian(date) {
    const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 1);
    const day = Math.floor((date.getTime() - startOfYear) / 86400000) + 1;
    return `${String(day).padStart(3, "0")}${String(date.getUTCHours()).padStart(2, "0")}${String(date.getUTCMinutes()).padStart(2, "0")}`;
}

const DEMO_EVENTS = {
    TOR: { originator: "WXR", fips: ["031055", "031153", "031177"], duration: "0045" },
    SVR: { originator: "WXR", fips: ["031055", "031153"], duration: "0100" },
    FFA: { originator: "WXR", fips: ["019155", "031055"], duration: "0600" },
    RWT: { originator: "WXR", fips: ["031055"], duration: "0015" },
    CAE: { originator: "CIV", fips: ["031000"], duration: "0300" },
    EAN: { originator: "PEP", fips: ["000000"], duration: "0000" },
};

export function demoAlert(code, timeZone) {
    const eventCode = DEMO_EVENTS[code] ? code : "TOR";
    const spec = DEMO_EVENTS[eventCode];
    const now = new Date();
    now.setUTCSeconds(0, 0);
    const header = `ZCZC-${spec.originator}-${eventCode}-${spec.fips.join("-")}+${spec.duration}-${julian(now)}-KOAX/NWS-`;
    const receivedAt = Math.floor(Date.now() / 1000);
    const raw = {
        demo: true,
        raw_header: header,
        received_at: receivedAt,
        expires_at: receivedAt + 3600,
        recording_state: "missing",
        data: {
            eas_text: "",
            event_text: stripArticle(eventNameForCode(eventCode)),
            event_code: eventCode,
            fips: spec.fips,
            locations: "Douglas County, NE; Sarpy County, NE; Washington County, NE",
            originator: orgName(spec.originator),
            parsed_header: {
                originator: spec.originator,
                event_code: eventCode,
                fips_codes: spec.fips,
                locations: spec.fips,
                duration_hours: Number(spec.duration.slice(0, 2)),
                duration_minutes: Number(spec.duration.slice(2, 4)),
                start_time_utc: now.toISOString(),
                sender_id: "KOAX/NWS",
            },
        },
    };
    const alert = normalizeAlert(raw);
    raw.data.eas_text = das2plus(alert, timeZone);
    return normalizeAlert(raw);
}

// Active alerts from the WebSocket, with /api/status as a slow safety net. A failed poll keeps
// what is already on screen rather than blanking it.
export class AlertFeed {
    constructor(onChange) {
        this.onChange = onChange;
        this.raw = [];
        this.ws = null;
        this.reconnectDelay = 2000;
        this.reconnectTimer = null;
    }

    start() {
        this.poll().finally(() => this.connect());
        setInterval(() => this.poll(), STATUS_POLL_MS);
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && (!this.ws || this.ws.readyState === WebSocket.CLOSED)) {
                this.reconnectDelay = 2000;
                this.connect();
            }
        });
    }

    apply(list) {
        this.raw = Array.isArray(list) ? list : [];
        this.onChange(this.raw);
    }

    async poll() {
        try {
            const response = await fetch("/api/status", { credentials: "same-origin", headers: { Accept: "application/json" }, cache: "no-store" });
            if (response.status === 401) {
                window.location.href = `/login.html?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
                return;
            }
            if (!response.ok) return;
            const payload = await response.json();
            if (Array.isArray(payload?.active_alerts)) this.apply(payload.active_alerts);
        } catch (_err) {
            // Keep the last known alerts on screen.
        }
    }

    connect() {
        const protocol = window.location.protocol === "https:" ? "wss" : "ws";
        let ws;
        try {
            ws = new WebSocket(`${protocol}://${window.location.host}/ws`);
        } catch (_err) {
            this.scheduleReconnect();
            return;
        }
        this.ws = ws;
        ws.addEventListener("open", () => {
            this.reconnectDelay = 2000;
        });
        ws.addEventListener("message", (event) => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch (_err) {
                return;
            }
            if (message?.type === "Snapshot") this.apply(message.payload?.active_alerts || []);
            else if (message?.type === "Alerts" && Array.isArray(message.payload)) this.apply(message.payload);
        });
        ws.addEventListener("close", () => this.scheduleReconnect());
        ws.addEventListener("error", () => {
            try {
                ws.close();
            } catch (_err) {
                /* ignore */
            }
        });
    }

    scheduleReconnect() {
        if (this.reconnectTimer !== null) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, this.reconnectDelay);
        this.reconnectDelay = Math.min(Math.round(this.reconnectDelay * 1.8), 30000);
    }
}
