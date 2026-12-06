const PLAYED_KEY = "cgen.played.v2";
const PLAYED_MAX = 500;
const PLAYED_MAX_AGE_MS = 14 * 86400000;
const RETRY_MS = 3000;
const GIVE_UP_MS = 15 * 60000;
const NOT_FOUND_RETRIES = 5;
const STREAM_DUCK_MS = 120000;

function readPlayed() {
    try {
        const parsed = JSON.parse(window.localStorage.getItem(PLAYED_KEY) || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_err) {
        return {};
    }
}

function writePlayed(map) {
    const now = Date.now();
    const entries = Object.entries(map)
        .filter(([, at]) => now - at < PLAYED_MAX_AGE_MS)
        .sort((a, b) => b[1] - a[1])
        .slice(0, PLAYED_MAX);
    try {
        window.localStorage.setItem(PLAYED_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch (_err) {
        /* ignore */
    }
}

export function hasPlayed(key) {
    return Object.prototype.hasOwnProperty.call(readPlayed(), key);
}

function markPlayed(key) {
    const map = readPlayed();
    map[key] = Date.now();
    writePlayed(map);
}

function blockedByAutoplay(err) {
    return err && err.name === "NotAllowedError";
}

// Plays each alert's own recording once, in arrival order, or the live alert stream. A browser
// that refuses autoplay gets one call to onBlocked instead of a retry loop; resume() is what the
// click on the resulting prompt runs.
export class AlertAudio {
    constructor({ element, onStart, onEnd, onBlocked }) {
        this.el = element;
        this.onStart = onStart;
        this.onEnd = onEnd;
        this.onBlocked = onBlocked;
        this.queue = [];
        this.current = null;
        this.alerts = new Map();
        this.mode = "off";
        this.streamUrl = "";
        this.blocked = false;
        this.streamTimer = null;
        this.streamDuckTimer = null;
        this.el.addEventListener("playing", () => {
            if (this.current && !this.current.started) {
                this.current.started = true;
                markPlayed(this.current.key);
                this.onStart(this.current.key);
            }
        });
        this.el.addEventListener("ended", () => {
            if (this.mode === "stream") this.recoverStream();
            else this.finish();
        });
        this.el.addEventListener("error", () => {
            if (this.mode === "stream") this.recoverStream();
            else if (this.current) this.finish();
        });
        this.el.addEventListener("stalled", () => {
            if (this.mode === "stream") this.recoverStream();
        });
    }

    configure({ mode, streamUrl, volume }) {
        this.el.volume = Math.max(0, Math.min(1, volume / 100));
        if (mode === this.mode && streamUrl === this.streamUrl) return;
        this.stop();
        this.mode = mode;
        this.streamUrl = streamUrl;
        if (mode === "stream") this.startStream();
    }

    stop() {
        if (this.current) {
            const key = this.current.key;
            const started = this.current.started;
            this.current = null;
            if (started) this.onEnd(key);
        }
        this.queue = [];
        clearTimeout(this.streamTimer);
        this.el.pause();
        this.el.removeAttribute("src");
        this.el.load();
    }

    // The latest copy of every active alert, so a waiting item sees its recording become ready.
    update(alerts) {
        this.alerts = new Map(alerts.map((alert) => [alert.key, alert]));
        this.queue = this.queue.filter((item) => this.alerts.has(item.key));
    }

    enqueue(alert) {
        if (this.mode === "stream" && !alert.demo) {
            this.onStart(alert.key);
            clearTimeout(this.streamDuckTimer);
            this.streamDuckTimer = setTimeout(() => this.onEnd(alert.key), STREAM_DUCK_MS);
            return;
        }
        if (this.mode !== "recording" || alert.demo || hasPlayed(alert.key)) return;
        if (this.queue.some((item) => item.key === alert.key) || this.current?.key === alert.key) return;
        this.queue.push({ key: alert.key, since: Date.now(), notFound: 0, started: false });
        if (!this.current) this.next();
    }

    next() {
        if (this.current || !this.queue.length || this.mode !== "recording") return;
        this.current = this.queue.shift();
        this.attempt(this.current);
    }

    finish() {
        const item = this.current;
        this.current = null;
        if (item && item.started) this.onEnd(item.key);
        this.next();
    }

    drop(item) {
        if (this.current === item) {
            this.current = null;
            this.next();
        }
    }

    retry(item) {
        setTimeout(() => {
            if (this.current === item) this.attempt(item);
        }, RETRY_MS);
    }

    async attempt(item) {
        const alert = this.alerts.get(item.key);
        if (!alert || Date.now() - item.since > GIVE_UP_MS) {
            this.drop(item);
            return;
        }
        if (alert.recordingState === "missing") {
            this.drop(item);
            return;
        }
        if (!alert.recordingFile || alert.recordingState !== "ready") {
            this.retry(item);
            return;
        }
        const url = `/api/recordings?name=${encodeURIComponent(alert.recordingFile)}`;
        let status = 0;
        try {
            const response = await fetch(url, { method: "HEAD", credentials: "same-origin", cache: "no-store" });
            status = response.status;
        } catch (_err) {
            status = 0;
        }
        if (this.current !== item) return;
        if (status === 425 || status === 0) {
            this.retry(item);
            return;
        }
        if (status === 404 && ++item.notFound < NOT_FOUND_RETRIES) {
            this.retry(item);
            return;
        }
        if (status < 200 || status >= 300) {
            this.drop(item);
            return;
        }
        this.el.src = url;
        this.play(item);
    }

    play(item) {
        this.el.play().catch((err) => {
            if (this.current !== item && this.mode !== "stream") return;
            if (blockedByAutoplay(err)) {
                this.blocked = true;
                this.onBlocked();
            } else if (this.mode !== "stream") {
                this.finish();
            }
        });
    }

    resume() {
        if (!this.blocked) return;
        this.blocked = false;
        if (this.mode === "stream" || this.current) this.play(this.current);
    }

    startStream() {
        if (!this.streamUrl) return;
        this.el.src = this.streamUrl;
        this.play(null);
    }

    recoverStream() {
        clearTimeout(this.streamTimer);
        this.streamTimer = setTimeout(() => {
            if (this.mode === "stream" && !this.blocked) this.startStream();
        }, 3000);
    }
}
