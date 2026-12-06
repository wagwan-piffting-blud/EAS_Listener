import { face } from "../fonts.js";
import { fontString, wrapMonospaceLines } from "../util.js";
import { GENERIC_AREA, INDEFINITE, screenAreaText, screenEventText, screenUntilText } from "./common.js";

// EAS Tools crawl-bundle.js formatAtari / generateAtariScreenImage. A fan-made mock of an Atari
// 800XL override program, not real equipment: the event line flashes every 500 ms.
const WIDTH = 640;
const HEIGHT = 480;
const FONT = "Atari 800XL";
const HEADER_LINE = "EMERGENCY ALERT SYSTEM";
const COLUMNS = 24;
const SAFE_WIDTH_RATIO = 0.85;
const LINE_SPACING_RATIO = 0.0684;
const EAS_LINE_Y_RATIO = 0.1175;
const EVENT_CENTER_Y_RATIO = 0.3867;
const LOCATION_CENTER_Y_RATIO = 0.6433;
const SENDER_Y_RATIO = 0.8339;
const BROWN = "#A57E42";
const WHITE = "#FFFFFF";
const EVENT_COLORS = Object.freeze({ warning: "#FF2A10", watch: "#FF8000", advisory: "#02D306" });
const FLASH_MS = 500;

export const ATARI_800XL = {
    id: "atari_800xl",
    label: "Atari 800XL Override (fan mock)",
    textSource: "server",
    size: () => ({ width: WIDTH, height: HEIGHT }),
    fonts: () => [FONT],
    async build(alert, _settings, env) {
        const model = {
            eventText: screenEventText(alert.eventName),
            severity: alert.severity,
            areaText: screenAreaText(alert.locationNames),
            untilText: screenUntilText(alert, env.timeZone),
            senderText: String(alert.sender || "").toUpperCase(),
        };
        const fontFace = face(FONT);
        const ctx = env.measure;
        ctx.font = fontString(fontFace, 100);
        const probeWidth = ctx.measureText("M".repeat(COLUMNS)).width;
        const safeWidth = WIDTH * SAFE_WIDTH_RATIO;
        const font = fontString(fontFace, probeWidth > 0 ? 100 * (safeWidth / probeWidth) : safeWidth / COLUMNS);
        const spacing = HEIGHT * LINE_SPACING_RATIO;
        const eventLines = wrapMonospaceLines(model.eventText, COLUMNS);
        const areaLines = wrapMonospaceLines(`FOR ${model.areaText || GENERIC_AREA}`, COLUMNS);
        const untilValue = model.untilText || INDEFINITE;

        const frame = (showEvent) => (g) => {
            g.fillStyle = "#000000";
            g.fillRect(0, 0, WIDTH, HEIGHT);
            g.font = font;
            g.textBaseline = "middle";
            g.textAlign = "left";
            const drawSegments = (segments, y) => {
                const widths = segments.map((segment) => g.measureText(segment.text).width);
                let x = WIDTH / 2 - widths.reduce((sum, width) => sum + width, 0) / 2;
                segments.forEach((segment, index) => {
                    g.fillStyle = segment.color;
                    g.fillText(segment.text, x, y);
                    x += widths[index];
                });
            };
            const drawBlock = (lines, centerY, color) => {
                const top = centerY - ((lines.length - 1) * spacing) / 2;
                lines.forEach((line, index) => drawSegments([{ text: line, color }], top + index * spacing));
            };
            drawSegments([{ text: HEADER_LINE, color: BROWN }], HEIGHT * EAS_LINE_Y_RATIO);
            if (showEvent && eventLines.length) {
                drawBlock(eventLines, HEIGHT * EVENT_CENTER_Y_RATIO, EVENT_COLORS[model.severity] || EVENT_COLORS.advisory);
            }
            const blockTop = HEIGHT * LOCATION_CENTER_Y_RATIO - (areaLines.length * spacing) / 2;
            areaLines.forEach((line, index) => drawSegments([{ text: line, color: WHITE }], blockTop + index * spacing));
            drawSegments([{ text: "UNTIL ", color: WHITE }, { text: `${untilValue}.`, color: BROWN }], blockTop + areaLines.length * spacing);
            if (model.senderText) drawSegments([{ text: model.senderText, color: BROWN }], HEIGHT * SENDER_Y_RATIO);
        };

        return { width: WIDTH, height: HEIGHT, pages: [frame(true), frame(false)], delays: null, flashMs: FLASH_MS };
    },
};
