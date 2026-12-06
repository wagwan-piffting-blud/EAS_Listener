import { orgName } from "../e2t.js";
import { face } from "../fonts.js";
import { createTextRenderer, fontString, splitTextIntoLines, wrapToColumns } from "../util.js";
import { spanishEventName, stripDiacritics } from "./spanish.js";

// EAS Tools crawl-bundle.js generateEasyPlusBackgroundImage (mode1 / mode2), the EASyPLUS Green
// STV5730A screen and pre-roll, and the crawl positions in PREMADE_BACKGROUND_LAYOUTS.
const FONT = "VCREAS_4.5";
const FONT_SIZE = 84;
const MODES = Object.freeze({
    easyplus: {
        background: "#000000", textColor: "#ABABAB", outline: null,
        offsets: { headline: -173, originator: -70, issued: -3, linesStart: 60 }, lineSpacing: 120,
        crawl: () => ({ top: 175, color: "#ABABAB", outline: null }),
    },
    easyplus_gray: {
        background: "#ABABAB", textColor: "#FFFFFF", outline: { color: "#000000", width: 5 },
        offsets: { headline: -173, originator: -100, issued: -30, linesStart: 40 }, lineSpacing: 120,
        crawl: (twoPlus) => ({ top: twoPlus ? 820 : 720, color: "#FFFFFF", outline: { color: "#000000", width: 5, join: "miter" } }),
    },
});

function originatorText(alert) {
    const source = alert.canadian ? alert.originatorName : orgName(alert.originator);
    return String(source || "").replace(/^(A|An|The) /gi, "").replace(/rity$/gi, "rities").replace(/A Primary/gi, "Primary").trim();
}

function makeClassic(id, label) {
    const mode = MODES[id];
    return {
        id,
        label,
        textSource: "server",
        size: () => ({ width: 1920, height: 1080 }),
        fonts: () => [FONT],
        async build(alert, _settings, env) {
            const fontFace = face(FONT);
            const font = fontString(fontFace, FONT_SIZE);
            const ctx = env.measure;
            ctx.font = font;
            const eventName = alert.eventPlain;
            const eventLines = splitTextIntoLines(eventName.trim(), 1920 / 2 + 150, ctx);
            const article = /^[AEIOU]/i.test(eventName) ? " an " : " a ";
            const headline = alert.eventCode === "EAN" || alert.eventCode === "EAT" ? "NATIONAL ALERT" : "EMERGENCY ALERT SYSTEM";
            const originator = originatorText(alert);
            const scale = FONT_SIZE / 36;
            const centerY = 1080 / 2;
            const paint = (g) => {
                g.fillStyle = mode.background;
                g.fillRect(0, 0, 1920, 1080);
                g.font = font;
                g.textBaseline = "middle";
                g.textAlign = "center";
                g.fillStyle = mode.textColor;
                g.lineJoin = "miter";
                const render = createTextRenderer(g, { outlineColor: mode.outline?.color, outlineWidth: mode.outline?.width || 0 });
                render(headline, 960, centerY + mode.offsets.headline * scale);
                render(originator, 960, centerY + mode.offsets.originator * scale);
                render(`Issued${article}`.trim(), 960, centerY + mode.offsets.issued * scale);
                eventLines.forEach((line, index) => {
                    render(line, 960, centerY + mode.offsets.linesStart * scale + index * mode.lineSpacing);
                });
            };
            const crawl = mode.crawl(eventLines.length > 1);
            return {
                width: 1920,
                height: 1080,
                pages: [paint],
                delays: null,
                crawl: { ...crawl, face: fontFace, fontSize: FONT_SIZE, pxPerSec: null },
            };
        },
    };
}

export const EASYPLUS = makeClassic("easyplus", "EASyPLUS");
export const EASYPLUS_GRAY = makeClassic("easyplus_gray", "EASyPLUS Gray");

const GREEN_FONT = "STV5730A";
const DOT = Object.freeze({ width: 1.737, titleWidth: 1.80, height: 1.95, columns: 12, rows: 18 });
const GREEN = Object.freeze({
    screen: "#005600", text: "#F3F4F2", border: "#000000",
    prerollScreen: "#00078D", prerollTitle: "#CB9F32", prerollBand: "#000000",
});
const LAYOUT = Object.freeze({ centerX: 323.5, titleTop: 31, eventTop: 124, lineStep: 41.5, blockGap: 93, columns: 22, crawlFontSize: 16, crawlTextWidth: 85 });
const PREROLL = Object.freeze({ titleTop: 144, titleCenterX: 344, bandTop: 324, messageTop: 350, messageCenterX: 331.5, columns: 28 });

function drawGreenLine(g, text, top, centerX, color, dotWidth = DOT.width) {
    const fontSize = (DOT.rows * DOT.height) / 2.25;
    const stretch = (DOT.columns * dotWidth) / (1.5 * fontSize);
    const width = text.length * DOT.columns * dotWidth;
    g.font = fontString(face(GREEN_FONT), fontSize);
    g.textAlign = "left";
    g.textBaseline = "alphabetic";
    g.save();
    g.translate(centerX - width / 2, top + DOT.rows * DOT.height);
    g.scale(stretch, 1);
    g.fillStyle = GREEN.border;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (dx || dy) g.fillText(text, (dx * dotWidth) / stretch, dy * DOT.height);
        }
    }
    g.fillStyle = color;
    g.fillText(text, 0, 0);
    g.restore();
}

export const EASYPLUS_GREEN = {
    id: "easyplus_green",
    label: "EASyPLUS Green (4:3, English/Spanish)",
    textSource: "server",
    size: () => ({ width: 640, height: 480 }),
    fonts: () => [GREEN_FONT],
    async build(alert, settings) {
        const english = wrapToColumns(alert.eventPlain, LAYOUT.columns);
        // A CAP-CP event code is only the nearest SAME analog, so it has no Spanish name to look up.
        const spanish = alert.canadian ? [] : wrapToColumns(stripDiacritics(spanishEventName(alert.eventCode)), LAYOUT.columns);
        const paint = (g) => {
            g.fillStyle = GREEN.screen;
            g.fillRect(0, 0, 640, 480);
            drawGreenLine(g, "Emergency Alert System", LAYOUT.titleTop, LAYOUT.centerX, GREEN.text);
            let top = LAYOUT.eventTop;
            english.forEach((line, index) => drawGreenLine(g, line, top + index * LAYOUT.lineStep, LAYOUT.centerX, GREEN.text));
            if (english.length) top += (english.length - 1) * LAYOUT.lineStep + LAYOUT.blockGap;
            spanish.forEach((line, index) => drawGreenLine(g, line, top + index * LAYOUT.lineStep, LAYOUT.centerX, GREEN.text));
        };

        let intro = null;
        if (settings.preroll && settings.prerollSeconds > 0) {
            const titleLines = wrapToColumns(settings.prerollTitle, PREROLL.columns).slice(0, 3);
            const messageLines = wrapToColumns(settings.prerollMessage, PREROLL.columns).slice(0, 3);
            intro = {
                ms: Math.round(settings.prerollSeconds * 1000),
                paint: (g) => {
                    g.fillStyle = GREEN.prerollScreen;
                    g.fillRect(0, 0, 640, PREROLL.bandTop);
                    g.fillStyle = GREEN.prerollBand;
                    g.fillRect(0, PREROLL.bandTop, 640, 480 - PREROLL.bandTop);
                    const firstTop = PREROLL.titleTop - ((titleLines.length - 1) * LAYOUT.lineStep) / 2;
                    titleLines.forEach((line, index) => {
                        drawGreenLine(g, line, firstTop + index * LAYOUT.lineStep, PREROLL.titleCenterX, GREEN.prerollTitle, DOT.titleWidth);
                    });
                    messageLines.forEach((line, index) => {
                        drawGreenLine(g, line, PREROLL.messageTop + index * LAYOUT.lineStep, PREROLL.messageCenterX, GREEN.text);
                    });
                },
            };
        }

        return {
            width: 640,
            height: 480,
            pages: [paint],
            delays: null,
            intro,
            crawl: {
                top: 453,
                face: face(GREEN_FONT),
                fontSize: LAYOUT.crawlFontSize,
                color: GREEN.text,
                outline: { color: GREEN.border, width: 4, join: "miter" },
                scaleX: LAYOUT.crawlTextWidth / 100,
                // EAS Tools' preset runs this crawl at 1 px per 60 fps frame.
                pxPerSec: 60,
            },
        };
    },
};
