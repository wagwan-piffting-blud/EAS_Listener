import { quoteFamily } from "./util.js";

// Fonts shipped in assets/fonts, keyed by the family name EAS Tools gives them.
const BUNDLED = Object.freeze({
    "Luxi Mono": "luximb.ttf",
    "VCREAS_4.5": "VCREAS_4.5.ttf",
    "VCR EAS": "VCREAS.ttf",
    "EAS-1CG Neue": "eas-1cg-neue.otf",
    "Atari 800XL": "atari-800xl.ttf",
    "STV5730A": "stv5730a.ttf",
    "Texscan PSC-902": "texscan-psc902.ttf",
    "Texscan": "texscan.ttf",
    "VDSwiss V1.2": "vdswiss-v1.ttf",
    "XBOB-4 8x13": "BDF-8x13.ttf",
    "PJF CharGen": "pjf-chargen.ttf",
    "Bitstream Vera Sans": "VeraBd.ttf",
    "Bitstream Vera Sans Mono": "VeraMoBd.ttf",
    "Bitstream Vera Serif": "VeraSeBd.ttf",
});

// Commercial faces EAS Tools bundles but this project cannot redistribute: drawn with the closest
// installed system font instead.
const SYSTEM = Object.freeze({
    "Arial Bold": { css: 'Arial, Helvetica, "Liberation Sans", "Nimbus Sans", "Helvetica Neue", sans-serif', weight: "bold" },
    "Akzidenz": { css: '"Akzidenz-Grotesk", "Helvetica Neue", Helvetica, "Nimbus Sans", Arial, "Liberation Sans", sans-serif', weight: "normal" },
});

export const CRAWL_FONTS = Object.freeze([
    { id: "vds", label: "VDS (VDSwiss, VDS mode)", family: "VDSwiss V1.2", vds: true },
    { id: "texscan", label: "Texscan", family: "Texscan", vds: false },
    { id: "xbob4", label: "XBOB-4 (8x13 bitmap)", family: "XBOB-4 8x13", vds: false },
    { id: "ross_mc1", label: "Ross MC1 (PJF CharGen)", family: "PJF CharGen", vds: false },
    { id: "bevelled", label: "Bevelled (Arial Bold)", family: "Arial Bold", vds: false },
    { id: "verizon", label: "Verizon (Helvetica-like)", family: "Akzidenz", vds: false },
    { id: "luxi", label: "DASDEC (Luxi Mono)", family: "Luxi Mono", vds: false },
    { id: "vcr", label: "EASyPLUS (VCR EAS 4.5)", family: "VCREAS_4.5", vds: false },
    { id: "vcr_classic", label: "VCR EAS (original)", family: "VCR EAS", vds: false },
    { id: "custom", label: "Custom family", family: "", vds: false },
]);

const loading = new Map();
const fontBase = new URL("../assets/fonts/", import.meta.url);

export function face(family) {
    if (SYSTEM[family]) return SYSTEM[family];
    if (BUNDLED[family]) return { css: quoteFamily(family), weight: "normal" };
    // A custom family typed by the user, possibly already a CSS list.
    const css = /[,"']/.test(family) ? family : quoteFamily(family || "sans-serif");
    return { css: `${css}, sans-serif`, weight: "normal" };
}

export function ensureFonts(families) {
    const jobs = [];
    for (const family of families) {
        const file = BUNDLED[family];
        if (!file) continue;
        if (!loading.has(family)) {
            const font = new FontFace(family, `url("${new URL(file, fontBase).href}")`);
            loading.set(family, font.load().then((loaded) => {
                document.fonts.add(loaded);
                return true;
            }).catch((err) => {
                console.error(`Could not load the ${family} font:`, err);
                return false;
            }));
        }
        jobs.push(loading.get(family));
    }
    return Promise.all(jobs);
}

export function crawlFont(id) {
    return CRAWL_FONTS.find((entry) => entry.id === id) || CRAWL_FONTS[0];
}
