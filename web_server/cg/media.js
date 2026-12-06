const RAMP_MS = 400;
const HLS_RE = /\.m3u8(\?|#|$)/i;

// CG Media: background audio or video from a URL or a playlist of local files, ducked while alert
// audio plays. HLS works only where the browser plays it natively; no player library is bundled.
export class CgMedia {
    constructor({ element, onBlocked, onStatus }) {
        this.el = element;
        this.onBlocked = onBlocked;
        this.onStatus = onStatus;
        this.playlist = [];
        this.index = 0;
        this.url = "";
        this.loop = true;
        this.volume = 1;
        this.duckLevel = 0.2;
        this.duckers = new Set();
        this.showVideo = true;
        this.source = "";
        this.rampTimer = null;
        this.blocked = false;
        this.el.addEventListener("ended", () => this.advance());
        this.el.addEventListener("loadedmetadata", () => this.syncVideo());
        this.el.addEventListener("error", () => {
            if (this.source) this.onStatus(`Could not play ${this.describe()}.`);
        });
    }

    configure({ url, volume, duck, loop, showVideo, fit }) {
        this.volume = Math.max(0, Math.min(1, volume / 100));
        this.duckLevel = Math.max(0, Math.min(1, duck / 100));
        this.loop = loop;
        this.showVideo = showVideo;
        this.el.style.objectFit = fit === "contain" ? "contain" : "cover";
        this.url = String(url || "").trim();
        this.syncVideo();
        this.ramp(true);
        this.load();
    }

    describe() {
        return this.playlist.length ? `"${this.playlist[this.index]?.name || "file"}"` : this.url;
    }

    wanted() {
        if (this.playlist.length) return this.playlist[Math.min(this.index, this.playlist.length - 1)].url;
        return this.url;
    }

    load(force = false) {
        const next = this.wanted();
        this.el.loop = !this.playlist.length && this.loop;
        if (!force && next === this.source) return;
        this.source = next;
        if (!next) {
            this.el.pause();
            this.el.removeAttribute("src");
            this.el.load();
            this.syncVideo();
            this.onStatus("");
            return;
        }
        if (HLS_RE.test(next) && !this.el.canPlayType("application/vnd.apple.mpegurl")) {
            this.onStatus("This browser cannot play HLS (.m3u8) by itself. Use a direct MP3/MP4/WebM/Ogg URL or local files.");
            this.el.removeAttribute("src");
            this.el.load();
            return;
        }
        this.onStatus("");
        this.el.src = next;
        this.play();
    }

    play() {
        this.el.muted = this.blocked;
        this.el.play().catch((err) => {
            if (err && err.name === "NotAllowedError" && !this.el.muted) {
                // Video can still start muted; sound follows the click on the audio prompt.
                this.blocked = true;
                this.onBlocked();
                this.el.muted = true;
                this.el.play().catch(() => {});
            }
        });
    }

    resume() {
        if (!this.blocked) return;
        this.blocked = false;
        this.el.muted = false;
        if (this.source) this.el.play().catch(() => {});
    }

    advance() {
        if (!this.playlist.length) return;
        if (this.index + 1 < this.playlist.length) this.index += 1;
        else if (this.loop) this.index = 0;
        else return;
        this.load(true);
    }

    syncVideo() {
        this.el.hidden = !(this.showVideo && this.source && this.el.videoWidth > 0);
    }

    duck(key, active) {
        if (active) this.duckers.add(key);
        else this.duckers.delete(key);
        this.ramp(false);
    }

    ramp(immediate) {
        const target = this.volume * (this.duckers.size ? this.duckLevel : 1);
        clearInterval(this.rampTimer);
        if (immediate) {
            this.el.volume = target;
            return;
        }
        const from = this.el.volume;
        const started = performance.now();
        this.rampTimer = setInterval(() => {
            const t = Math.min(1, (performance.now() - started) / RAMP_MS);
            this.el.volume = Math.max(0, Math.min(1, from + (target - from) * t));
            if (t >= 1) clearInterval(this.rampTimer);
        }, 30);
    }

    addFiles(files) {
        for (const file of files) {
            if (!/^(audio|video)\//.test(file.type) && !/\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|mp4|m4v|webm|mkv|mov)$/i.test(file.name)) continue;
            this.playlist.push({ name: file.name, url: URL.createObjectURL(file) });
        }
        this.load();
    }

    move(index, delta) {
        const target = index + delta;
        if (target < 0 || target >= this.playlist.length) return;
        const playing = this.playlist[this.index];
        const [entry] = this.playlist.splice(index, 1);
        this.playlist.splice(target, 0, entry);
        this.index = Math.max(0, this.playlist.indexOf(playing));
    }

    remove(index) {
        const playing = this.playlist[this.index];
        const [entry] = this.playlist.splice(index, 1);
        if (entry) URL.revokeObjectURL(entry.url);
        const kept = this.playlist.indexOf(playing);
        this.index = kept >= 0 ? kept : Math.min(index, Math.max(0, this.playlist.length - 1));
        this.load(kept < 0);
    }

    clear() {
        this.playlist.forEach((entry) => URL.revokeObjectURL(entry.url));
        this.playlist = [];
        this.index = 0;
        this.load(true);
    }

    playAt(index) {
        if (index < 0 || index >= this.playlist.length) return;
        this.index = index;
        this.load(true);
    }
}
