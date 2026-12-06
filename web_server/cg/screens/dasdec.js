import { das2plus } from "../e2t.js";
import { face } from "../fonts.js";
import { fontString } from "../util.js";

// EAS Tools crawl-bundle.js DASDEC_STYLES, formatDasdec/formatDasdecPages and
// generateDasdecScreenImage.
const WIDTH = 640;
const HEIGHT = 480;
const SAFE_MARGIN = 16;
const TITLE_LINE = "Emergency Alert System";
const STYLES = Object.freeze({
    dasdec: {
        backgroundImage: "dasdec.png", backgroundColor: "#454563", fontFamily: "Luxi Mono", fontSize: 25,
        wrap: "width", columns: 0, wrapWidth: 576, title: "", bodyLines: 10,
        titleY: 35, bodyY: 79, lineHeight: 34, counterY: 427, textBaseline: "alphabetic",
    },
    dasdec_black: {
        backgroundImage: "", backgroundColor: "#000000", fontFamily: "Luxi Mono", fontSize: 25,
        wrap: "columns", columns: 36, wrapWidth: 0, title: TITLE_LINE, bodyLines: 11,
        titleY: 77, bodyY: 112, lineHeight: 30, counterY: 450, textBaseline: "middle",
    },
    dasdec_blue: {
        backgroundImage: "", backgroundColor: "#0000FF", fontFamily: "Arial Bold", fontSize: 25,
        wrap: "width", columns: 0, wrapWidth: 576, title: TITLE_LINE, bodyLines: 12,
        titleY: 33, bodyY: 77, lineHeight: 31, counterY: 453, textBaseline: "middle",
    },
});
const DASDEC_RE = /^(.*?)\s+has issued\s+(.*?)\s+for the following counties or areas:\s*([\s\S]*?)\s+at\s+(\d{1,2}:\d{2}\s*[AP]M)\s+on\s+([A-Za-z]{3}\s+\d{1,2},\s+\d{4})\s+Effective until\s+(\d{1,2}:\d{2}\s*[AP]M)(?:\s+[A-Za-z]{3}\s+\d{1,2},\s+\d{4})?\.\s*Message from\s+([^.\n]+)\.?$/i;

let backgroundImage = null;

function loadBackground() {
    if (!backgroundImage) {
        backgroundImage = new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => resolve(null);
            img.src = new URL("../../assets/screens/dasdec.png", import.meta.url).href;
        });
    }
    return backgroundImage;
}

// The DAS2PLUS sentence re-flowed onto the lines a DASDEC screen breaks it into.
export function dasdecText(alert, timeZone) {
    const formatted = das2plus(alert, timeZone);
    const match = formatted.replace(/\s+/g, " ").trim().match(DASDEC_RE);
    if (!match) return formatted;
    const issuer = match[1].trim();
    const event = match[2].trim().replace(/^(?:A|AN)\s+/i, "").toUpperCase();
    const article = /^[AEIOU]/.test(event) ? "AN" : "A";
    const fips = match[3].trim().replace(/\s*;\s*/g, "; ").replace(/\s+/g, " ");
    const start = match[4].trim().toUpperCase();
    const date = match[5].trim().toUpperCase();
    const end = match[6].trim().toUpperCase();
    const sender = match[7].trim();
    return `${issuer} has issued ${article} ${event} for the following counties or areas:\n${fips}\nat ${start}\non ${date}\nEffective until ${end}.\nMessage from ${sender}.`;
}

function formatPages(rawText, fits, bodyLines, title) {
    const formatted = [];
    String(rawText ?? "").replace(/; /g, ";\n").split("\n").forEach((line) => {
        let current = "";
        line.split(" ").forEach((word) => {
            const candidate = current ? `${current} ${word}` : word;
            if (!current || fits(candidate)) {
                current = candidate;
            } else {
                formatted.push(current);
                current = word;
            }
        });
        if (current) formatted.push(current);
    });
    const pages = [];
    const total = Math.ceil(formatted.length / bodyLines);
    for (let i = 0; i < formatted.length; i += bodyLines) {
        const page = formatted.slice(i, i + bodyLines);
        while (page.length < bodyLines) page.push("");
        if (title) page.unshift(title);
        page.push(`${pages.length + 1}/${total}`);
        pages.push(page);
    }
    return pages;
}

function make(id, label) {
    const style = STYLES[id];
    return {
        id,
        label,
        textSource: "das2plus",
        size: () => ({ width: WIDTH, height: HEIGHT }),
        fonts: () => [style.fontFamily],
        async build(alert, settings, env) {
            const background = style.backgroundImage ? await loadBackground() : null;
            const fontFace = face(style.fontFamily);
            const ctx = env.measure;
            ctx.font = fontString(fontFace, style.fontSize);
            const fits = style.wrap === "width"
                ? (line) => ctx.measureText(line).width <= style.wrapWidth
                : (line) => line.length <= style.columns;
            const pages = formatPages(dasdecText(alert, env.timeZone), fits, style.bodyLines, style.title);

            const paints = pages.map((lines) => {
                const title = style.title && lines.length > 1 ? lines[0] : "";
                const body = lines.slice(style.title ? 1 : 0, Math.max(0, lines.length - 1));
                const counter = lines.length ? lines[lines.length - 1] : "";
                let fontSize = style.fontSize;
                ctx.font = fontString(fontFace, fontSize);
                const widest = lines.reduce((max, line) => Math.max(max, ctx.measureText(line).width), 0);
                const safeWidth = WIDTH - SAFE_MARGIN * 2;
                if (widest > safeWidth) fontSize = Math.max(8, Math.floor(fontSize * (safeWidth / widest) * 100) / 100);
                const font = fontString(fontFace, fontSize);
                return (g) => {
                    g.fillStyle = style.backgroundColor;
                    g.fillRect(0, 0, WIDTH, HEIGHT);
                    if (background) g.drawImage(background, 0, 0, WIDTH, HEIGHT);
                    g.font = font;
                    g.fillStyle = "#FFFFFF";
                    g.textAlign = "center";
                    g.textBaseline = style.textBaseline;
                    if (title) g.fillText(title, WIDTH / 2, style.titleY);
                    body.forEach((line, index) => {
                        if (line) g.fillText(line, WIDTH / 2, style.bodyY + index * style.lineHeight);
                    });
                    g.fillText(counter, WIDTH / 2, style.counterY);
                };
            });
            const delay = Math.round(settings.pageSeconds * 1000);
            return { width: WIDTH, height: HEIGHT, pages: paints, delays: paints.map(() => delay) };
        },
    };
}

export const DASDEC = make("dasdec", "DASDEC");
export const DASDEC_BLACK = make("dasdec_black", "DASDEC (black)");
export const DASDEC_BLUE = make("dasdec_blue", "DASDEC (blue)");
