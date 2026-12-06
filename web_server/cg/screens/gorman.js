import { gorman } from "../e2t.js";
import { face } from "../fonts.js";
import { createTextRenderer, fontString } from "../util.js";

// EAS Tools crawl-bundle.js formatEas1cg / formatEas1cgLines / generateEas1cgScreenImage.
const WIDTH = 640;
const HEIGHT = 480;
const COLUMNS = 31;
const ROWS = 8;
const SAFE_AREA_RATIO = 0.1;
const FONT = "EAS-1CG Neue";
const HEADER_LINE = "***EMERGENCY DETAILS Page 1***";

function formatLines(rawText) {
    const lines = [];
    String(rawText ?? "").replace(/\r/g, "").split("\n").forEach((sourceLine) => {
        let current = "";
        sourceLine.split(/\s+/).filter(Boolean).forEach((word) => {
            let remaining = word;
            while (remaining.length > COLUMNS) {
                if (current) {
                    lines.push(current);
                    current = "";
                }
                lines.push(remaining.slice(0, COLUMNS));
                remaining = remaining.slice(COLUMNS);
            }
            if (!remaining) return;
            if (!current) current = remaining;
            else if (current.length + remaining.length + 1 <= COLUMNS) current += ` ${remaining}`;
            else {
                lines.push(current);
                current = remaining;
            }
        });
        if (current) lines.push(current);
    });
    return lines;
}

export const EAS_1CG = {
    id: "eas_1cg",
    label: "Gorman-Redlich EAS-1CG",
    textSource: "gorman",
    size: () => ({ width: WIDTH, height: HEIGHT }),
    fonts: () => [FONT],
    async build(alert, _settings, env) {
        const lines = [HEADER_LINE].concat(formatLines(gorman(alert, env.timeZone)));
        const safeLeft = WIDTH * SAFE_AREA_RATIO;
        const safeTop = HEIGHT * SAFE_AREA_RATIO;
        const safeWidth = WIDTH - safeLeft * 2;
        const safeHeight = HEIGHT - safeTop * 2;
        const fitScale = lines.length > ROWS ? ROWS / lines.length : 1;
        const fontFace = face(FONT);
        const ctx = env.measure;
        ctx.font = fontString(fontFace, 100);
        const probeWidth = ctx.measureText("M".repeat(COLUMNS)).width;
        const columnFontSize = probeWidth > 0 ? 100 * (safeWidth / probeWidth) : safeWidth / (COLUMNS * 0.625);
        const font = fontString(fontFace, Math.max(6, columnFontSize * fitScale));
        const lineHeight = (safeHeight / ROWS) * fitScale;
        const paint = (g) => {
            g.fillStyle = "#545454";
            g.fillRect(0, 0, WIDTH, HEIGHT);
            g.font = font;
            g.textBaseline = "middle";
            g.textAlign = "left";
            g.lineJoin = "round";
            g.fillStyle = "#FFFFFF";
            const render = createTextRenderer(g, { outlineColor: "#000000", outlineWidth: 2 });
            lines.forEach((line, index) => render(line, safeLeft, safeTop + lineHeight * (index + 0.5)));
        };
        return { width: WIDTH, height: HEIGHT, pages: [paint], delays: null };
    },
};
