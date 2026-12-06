export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function hexColor(value, fallback) {
    const text = String(value ?? "").trim();
    if (/^#[0-9a-f]{6}$/i.test(text)) return text.toUpperCase();
    if (/^[0-9a-f]{6}$/i.test(text)) return `#${text.toUpperCase()}`;
    return fallback;
}

export function quoteFamily(family) {
    return /^[a-zA-Z0-9_-]+$/.test(family) ? family : `"${family.replace(/(["\\])/g, "\\$1")}"`;
}

export function fontString(face, size) {
    const px = Math.max(1, Math.round(size * 100) / 100);
    return `${face.weight || "normal"} ${px}px ${face.css}`;
}

// Canvas text drawn with an optional outline, drop shadow and horizontal stretch, the same three
// effects EAS Tools' createTextRenderer layers in the same order.
export function createTextRenderer(ctx, { outlineColor = "", outlineWidth = 0, scaleX = 1, shadow = null } = {}) {
    const hasOutline = Boolean(outlineColor) && outlineWidth > 0;
    const sx = Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1;
    const shadowOffset = shadow && shadow.offset > 0 ? shadow.offset : 0;
    if (hasOutline) {
        ctx.strokeStyle = outlineColor;
        ctx.lineWidth = outlineWidth;
    }
    const paintText = hasOutline
        ? (text, x, y) => { ctx.strokeText(text, x, y); ctx.fillText(text, x, y); }
        : (text, x, y) => { ctx.fillText(text, x, y); };
    const paint = shadowOffset
        ? (text, x, y) => {
            const fill = ctx.fillStyle;
            ctx.fillStyle = shadow.color;
            ctx.fillText(text, x + shadowOffset / sx, y + shadowOffset);
            ctx.fillStyle = fill;
            paintText(text, x, y);
        }
        : paintText;
    return (text, x, y) => {
        if (text === undefined || text === null || text === "") return;
        const value = String(text);
        if (sx === 1) {
            paint(value, x, y);
            return;
        }
        ctx.save();
        ctx.translate(x, 0);
        ctx.scale(sx, 1);
        paint(value, 0, y);
        ctx.restore();
    };
}

export function splitTextIntoLines(text, maxWidth, ctx) {
    const lines = [];
    let current = "";
    String(text).split(" ").forEach((word) => {
        const candidate = current + (current ? " " : "") + word;
        if (ctx.measureText(candidate).width > maxWidth) {
            lines.push(current);
            current = word;
        } else {
            current = candidate;
        }
    });
    if (current) lines.push(current);
    return lines;
}

export function wrapToColumns(text, columns) {
    const lines = [];
    String(text || "").split(/\s+/).filter(Boolean).forEach((word) => {
        const last = lines[lines.length - 1];
        if (last !== undefined && last.length + 1 + word.length <= columns) {
            lines[lines.length - 1] = `${last} ${word}`;
        } else {
            lines.push(word);
        }
    });
    return lines;
}

// Hard-breaks words longer than a row, as a character-cell generator does.
export function wrapMonospaceLines(text, columns) {
    const source = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!source) return [];
    const lines = [];
    let current = "";
    source.split(" ").forEach((word) => {
        let remaining = word;
        while (remaining.length > columns) {
            if (current) {
                lines.push(current);
                current = "";
            }
            lines.push(remaining.slice(0, columns));
            remaining = remaining.slice(columns);
        }
        if (!remaining) return;
        if (!current) {
            current = remaining;
        } else if (current.length + remaining.length + 1 <= columns) {
            current += ` ${remaining}`;
        } else {
            lines.push(current);
            current = remaining;
        }
    });
    if (current) lines.push(current);
    return lines;
}

export function readableTextColor(background) {
    const hex = hexColor(background, "#000000").slice(1);
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum > 0.55 ? "#000000" : "#FFFFFF";
}
