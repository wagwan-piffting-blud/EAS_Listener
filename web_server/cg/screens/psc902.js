import { face } from "../fonts.js";
import { fontString } from "../util.js";
import { screenEventText } from "./common.js";

// EAS Tools crawl-bundle.js psc902EventLines / generatePsc902ScreenImage and the PSC-902 crawl
// style (Texscan PSC-902 at 80 px with a 3 px drop shadow).
const WIDTH = 640;
const HEIGHT = 480;
const FONT = "Texscan PSC-902";
const BACKGROUND = "#001AC6";
const BAND_COLORS = Object.freeze({ warning: "#F40728", watch: "#FF9100", advisory: "#49D831" });
const CELL = Object.freeze({ width: 32, height: 64, capCenterRow: 26 });
const HEADLINE = Object.freeze({ text: "EMERGENCY ALERT SYSTEM", centerY: 112, scaleX: 0.64, scaleY: 0.55, shadow: 2 });
const EVENT = Object.freeze({ lastLineY: 290, lineSpacing: 65, scaleX: 1.25, scaleY: 1.25, shadow: 3, maxLines: 3, columns: 16 });
const BAND = Object.freeze({ y: 328, height: 61 });

function eventLines(eventText) {
    const lines = String(eventText || "").split(/\s+/).filter(Boolean);
    while (lines.length > EVENT.maxLines) {
        let best = -1;
        for (let i = 0; i < lines.length - 1; i++) {
            const joined = lines[i].length + 1 + lines[i + 1].length;
            if (joined <= EVENT.columns && (best < 0 || joined < lines[best].length + 1 + lines[best + 1].length)) best = i;
        }
        if (best < 0) best = lines.length - 2;
        lines.splice(best, 2, `${lines[best]} ${lines[best + 1]}`);
    }
    return lines;
}

function drawLine(g, text, centerY, style) {
    const fontSize = CELL.height * style.scaleY;
    const stretch = style.scaleX / style.scaleY;
    const fit = Math.min(1, WIDTH / (text.length * CELL.width * style.scaleX));
    const width = text.length * CELL.width * style.scaleX * fit;
    const left = (WIDTH - width) / 2;
    const middle = centerY + (CELL.height / 2 - CELL.capCenterRow) * style.scaleY;
    g.font = fontString(face(FONT), fontSize);
    g.save();
    g.translate(left, 0);
    g.scale(stretch * fit, 1);
    g.fillStyle = "#000000";
    g.fillText(text, style.shadow / (stretch * fit), middle + style.shadow);
    g.fillStyle = "#FFFFFF";
    g.fillText(text, 0, middle);
    g.restore();
}

export const PSC_902 = {
    id: "psc_902",
    label: "Trilithic PSC-902 (Texscan-MSI)",
    textSource: "gorman",
    size: () => ({ width: WIDTH, height: HEIGHT }),
    fonts: () => [FONT],
    async build(alert) {
        const lines = eventLines(screenEventText(alert.eventName));
        const band = BAND_COLORS[alert.severity] || BAND_COLORS.advisory;
        const paint = (g) => {
            g.fillStyle = BACKGROUND;
            g.fillRect(0, 0, WIDTH, HEIGHT);
            g.fillStyle = band;
            g.fillRect(0, BAND.y, WIDTH, BAND.height);
            g.textBaseline = "middle";
            g.textAlign = "left";
            drawLine(g, HEADLINE.text, HEADLINE.centerY, HEADLINE);
            const top = EVENT.lastLineY - (lines.length - 1) * EVENT.lineSpacing;
            lines.forEach((line, index) => drawLine(g, line, top + index * EVENT.lineSpacing, EVENT));
        };
        return {
            width: WIDTH,
            height: HEIGHT,
            pages: [paint],
            delays: null,
            crawl: { top: 318, face: face(FONT), fontSize: 80, color: "#FFFFFF", shadow: { color: "#000000", offset: 3 }, pxPerSec: null },
        };
    },
};
