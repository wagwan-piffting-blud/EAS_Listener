import { Crawl } from "./crawl.js";
import { das2plus, gorman } from "./e2t.js";
import { crawlFont, ensureFonts, face } from "./fonts.js";
import { easycapMessage, easycapPlainText } from "./screens/easycap.js";
import { screenPreset } from "./screens/index.js";
import { fontString, readableTextColor } from "./util.js";

// How long a screen with nothing moving on it counts as one showing, for rotating between alerts.
const STATIC_CYCLE_MS = 10000;

export function crawlText(alert, source, settings, timeZone) {
    let text;
    if (source === "das2plus") text = das2plus(alert, timeZone);
    else if (source === "gorman") text = gorman(alert, timeZone);
    else if (source === "easycap") text = easycapPlainText(easycapMessage(alert, timeZone));
    else text = alert.text || das2plus(alert, timeZone);
    if (settings.capText && alert.capFeed && alert.description && !text.includes(alert.description)) {
        text = `${text}   ${alert.description}`;
    }
    return settings.uppercase ? text.toUpperCase() : text;
}

function crawlFamily(settings) {
    const font = crawlFont(settings.font);
    return { family: font.id === "custom" ? settings.fontFamily : font.family, vds: font.vds };
}

function vdsEnabled(settings, fontVds) {
    return settings.vds === "on" || (settings.vds === "auto" && fontVds);
}

export function barGeometry(view, settings) {
    const height = Math.min(settings.barHeight, view.height);
    let y;
    if (settings.position === "top") y = 0;
    else if (settings.position === "middle") y = (view.height - height) / 2;
    else if (settings.position === "custom") y = (settings.y / 100) * view.height;
    else y = view.height - height;
    return { y, height };
}

function frameRect(view, width, height, fit) {
    if (fit === "stretch") return { x: 0, y: 0, w: view.width, h: view.height };
    const scale = Math.min(view.width / width, view.height / height);
    const w = width * scale;
    const h = height * scale;
    return { x: (view.width - w) / 2, y: (view.height - h) / 2, w, h };
}

function idleTextColor(settings) {
    if (settings.bg === "solid") return readableTextColor(settings.bgColor);
    return "#FFFFFF";
}

// What is on screen for one alert (or for no alert): its screen pages, the crawls over them, and
// a count of completed showings the rotation uses to decide when to move on.
export class Presentation {
    constructor({ alert, settings, timeZone, measure }) {
        this.alert = alert;
        this.settings = settings;
        this.timeZone = timeZone;
        this.measure = measure;
        this.screen = null;
        this.nativeCrawl = null;
        this.crawl = null;
        this.elapsedMs = 0;
        this.introLeftMs = 0;
        this.pageIndex = 0;
        this.pageElapsedMs = 0;
        this.rounds = 0;
        this.ready = false;
    }

    async prepare() {
        const { settings, alert } = this;
        const mode = settings.mode;
        const preset = screenPreset(settings.preset);
        const { family, vds } = crawlFamily(settings);
        const families = [family];
        if (alert && mode !== "crawl") families.push(...preset.fonts(settings));
        await ensureFonts(families);

        const crawlFace = face(family);
        this.crawlFace = crawlFace;
        const barHeight = settings.barHeight;
        const fontSize = settings.fontSize > 0 ? settings.fontSize : Math.round(barHeight * 0.62);
        const generic = (text) => new Crawl({
            text,
            face: crawlFace,
            fontSize,
            color: "#FFFFFF",
            vds: vdsEnabled(settings, vds),
            pxPerSec: settings.speed,
            pauseMs: settings.pause,
            inset: settings.inset,
        });

        if (!alert) {
            if (!settings.hideIdle && mode !== "screen") this.crawl = generic(settings.uppercase ? settings.idleText.toUpperCase() : settings.idleText);
            this.ready = true;
            return;
        }

        if (mode !== "crawl") {
            this.screen = await preset.build(alert, settings, { timeZone: this.timeZone, measure: this.measure, cgCrawl: mode === "screencrawl" });
            if (this.screen.intro) this.introLeftMs = this.screen.intro.ms;
            const own = this.screen.crawl;
            if (mode === "screen" && own) {
                const source = settings.textSource === "auto" ? preset.textSource : settings.textSource;
                this.nativeCrawl = new Crawl({
                    text: crawlText(alert, source, settings, this.timeZone),
                    face: own.face,
                    fontSize: own.fontSize,
                    color: own.color,
                    outline: own.outline || null,
                    shadow: own.shadow || null,
                    scaleX: own.scaleX || 1,
                    vds: settings.vds === "on",
                    pxPerSec: own.pxPerSec || settings.speed,
                    pauseMs: settings.pause,
                });
                this.nativeCrawl.fixedSpeed = Boolean(own.pxPerSec);
            }
        }
        if (mode !== "screen") {
            const source = settings.textSource === "auto" ? (mode === "crawl" ? "server" : preset.textSource) : settings.textSource;
            this.crawl = generic(crawlText(alert, source, settings, this.timeZone));
        }
        this.ready = true;
    }

    get cycles() {
        if (!this.alert) return 0;
        if (this.settings.mode !== "screen") return this.crawl ? this.crawl.passes : 0;
        if (this.nativeCrawl) return this.nativeCrawl.passes;
        if (this.screen?.delays) return this.rounds;
        return Math.floor(Math.max(0, this.elapsedMs - (this.screen?.intro?.ms || 0)) / STATIC_CYCLE_MS);
    }

    frame(ctx, dt, view) {
        if (!this.ready) return;
        const dtMs = dt * 1000;
        this.elapsedMs += dtMs;
        if (this.screen) this.drawScreen(ctx, dt, dtMs, view);
        else if (!this.alert && this.settings.mode === "screen" && !this.settings.hideIdle) this.drawIdleCard(ctx, view);
        if (this.crawl) this.drawBar(ctx, dt, view);
    }

    drawScreen(ctx, dt, dtMs, view) {
        const screen = this.screen;
        const rect = frameRect(view, screen.width, screen.height, this.settings.fit);
        const sx = rect.w / screen.width;
        const sy = rect.h / screen.height;
        ctx.save();
        ctx.beginPath();
        ctx.rect(rect.x, rect.y, rect.w, rect.h);
        ctx.clip();
        ctx.translate(rect.x, rect.y);
        ctx.scale(sx, sy);

        if (this.introLeftMs > 0) {
            screen.intro.paint(ctx);
            this.introLeftMs -= dtMs;
            ctx.restore();
            return;
        }

        if (screen.flashMs) {
            this.pageIndex = Math.floor(this.elapsedMs / screen.flashMs) % screen.pages.length;
        } else if (screen.delays) {
            this.pageElapsedMs += dtMs;
            while (this.pageElapsedMs >= screen.delays[this.pageIndex]) {
                this.pageElapsedMs -= screen.delays[this.pageIndex];
                this.pageIndex += 1;
                if (this.pageIndex >= screen.pages.length) {
                    this.pageIndex = 0;
                    this.rounds += 1;
                }
            }
        }
        screen.pages[this.pageIndex](ctx);

        if (this.nativeCrawl) {
            const own = screen.crawl;
            if (!this.nativeCrawl.fixedSpeed) this.nativeCrawl.pxPerSec = this.settings.speed / sx;
            this.nativeCrawl.frame(ctx, dt, 0, screen.width, own.top + (own.fontSize + 10) / 2);
        }
        ctx.restore();
    }

    drawBar(ctx, dt, view) {
        const { settings, alert } = this;
        const bar = barGeometry(view, settings);
        const barColor = alert && settings.color === "auto" ? alert.color : settings.barColor;
        this.crawl.color = settings.color === "custom" ? settings.textColor : readableTextColor(barColor);
        ctx.fillStyle = barColor;
        ctx.fillRect(0, bar.y, view.width, bar.height);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, bar.y, view.width, bar.height);
        ctx.clip();
        this.crawl.frame(ctx, dt, 0, view.width, bar.y + bar.height / 2);
        ctx.restore();
    }

    drawIdleCard(ctx, view) {
        const text = this.settings.uppercase ? this.settings.idleText.toUpperCase() : this.settings.idleText;
        if (!text) return;
        let size = Math.max(12, view.height * 0.07);
        ctx.font = fontString(this.crawlFace, size);
        const width = ctx.measureText(text).width;
        if (width > view.width * 0.9) {
            size *= (view.width * 0.9) / width;
            ctx.font = fontString(this.crawlFace, size);
        }
        ctx.fillStyle = idleTextColor(this.settings);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(text, view.width / 2, view.height / 2);
    }
}
