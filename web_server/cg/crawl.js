import { createTextRenderer, fontString } from "./util.js";

const CHUNK_CHARS = 48;

// One line of text moving right to left across a track. Long text is drawn in word-aligned
// chunks so a frame only paints what is on screen; VDS mode instead tracks every glyph and paints
// one only while it sits wholly inside the track, the way a VDS character generator pops glyphs in
// and out at the edges.
export class Crawl {
    constructor(options) {
        this.text = String(options.text || "").replace(/\s+/g, " ").trim();
        this.face = options.face;
        this.fontSize = options.fontSize;
        this.color = options.color || "#FFFFFF";
        this.outline = options.outline || null;
        this.shadow = options.shadow || null;
        this.scaleX = options.scaleX || 1;
        this.vds = Boolean(options.vds);
        this.pxPerSec = Math.max(1, options.pxPerSec || 120);
        this.pauseMs = Math.max(0, options.pauseMs ?? 1000);
        this.inset = Math.max(0, options.inset || 0);
        this.x = null;
        this.waitMs = 0;
        this.passes = 0;
        this.layoutDone = false;
    }

    font() {
        return fontString(this.face, this.fontSize);
    }

    layout(ctx) {
        ctx.font = this.font();
        const scale = this.scaleX;
        if (this.vds) {
            this.glyphs = [];
            let cursor = 0;
            for (const char of Array.from(this.text)) {
                const width = ctx.measureText(char === "" ? " " : char).width * scale;
                this.glyphs.push({ char, offset: cursor, width });
                cursor += width;
            }
            this.width = cursor;
        } else {
            this.chunks = [];
            const words = this.text.split(" ");
            let cursor = 0;
            let buffer = "";
            const flush = () => {
                if (!buffer) return;
                const width = ctx.measureText(buffer).width * scale;
                this.chunks.push({ text: buffer, offset: cursor, width });
                cursor += width;
                buffer = "";
            };
            words.forEach((word, index) => {
                buffer += index < words.length - 1 ? `${word} ` : word;
                if (buffer.length >= CHUNK_CHARS) flush();
            });
            flush();
            this.width = cursor;
        }
        this.layoutDone = true;
    }

    // Advances by dt seconds and paints the line centred on centerY between left and right.
    frame(ctx, dtSeconds, left, right, centerY) {
        if (!this.text) return;
        if (!this.layoutDone) this.layout(ctx);
        const trackWidth = right - left;
        if (this.x === null) this.x = trackWidth;

        if (this.waitMs > 0) {
            this.waitMs -= dtSeconds * 1000;
            if (this.waitMs <= 0) {
                this.waitMs = 0;
                this.x = trackWidth;
            }
            return;
        }

        this.paint(ctx, left, right, centerY);
        this.x -= this.pxPerSec * dtSeconds;
        if (this.x + this.width < 0) {
            this.passes += 1;
            if (this.pauseMs > 0) {
                this.waitMs = this.pauseMs;
            } else {
                this.x = trackWidth;
            }
        }
    }

    paint(ctx, left, right, centerY) {
        ctx.save();
        ctx.font = this.font();
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = this.color;
        if (this.outline) ctx.lineJoin = this.outline.join || "round";
        const render = createTextRenderer(ctx, {
            outlineColor: this.outline?.color,
            outlineWidth: this.outline?.width || 0,
            scaleX: this.scaleX,
            shadow: this.shadow,
        });
        const viewLeft = left + this.inset;
        const viewRight = right - this.inset;
        const origin = left + this.x;

        if (this.vds) {
            for (const glyph of this.glyphs) {
                const glyphLeft = origin + glyph.offset;
                if (glyphLeft >= viewRight) break;
                if (glyphLeft >= viewLeft - 1e-6 && glyphLeft + glyph.width <= viewRight + 1e-6) {
                    render(glyph.char, glyphLeft, centerY);
                }
            }
        } else {
            if (this.inset > 0 && viewRight > viewLeft) {
                ctx.beginPath();
                ctx.rect(viewLeft, -1e5, viewRight - viewLeft, 2e5);
                ctx.clip();
            }
            const pad = this.fontSize;
            for (const chunk of this.chunks) {
                const chunkLeft = origin + chunk.offset;
                if (chunkLeft > viewRight + pad) break;
                if (chunkLeft + chunk.width < viewLeft - pad) continue;
                render(chunk.text, chunkLeft, centerY);
            }
        }
        ctx.restore();
    }
}
