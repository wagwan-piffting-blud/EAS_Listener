import { ATARI_800XL } from "./atari.js";
import { DASDEC, DASDEC_BLACK, DASDEC_BLUE } from "./dasdec.js";
import { EASYCAP, EASYCAP_SDI } from "./easycap.js";
import { EASYPLUS, EASYPLUS_GRAY, EASYPLUS_GREEN } from "./easyplus.js";
import { EAS_1CG } from "./gorman.js";
import { PSC_902 } from "./psc902.js";

// Each preset: id, label, its native size, the fonts it needs, the wording its own crawl uses, and
// build(alert, settings, env) returning the pages it shows (painted in native pixels), how long
// each stays up, and its own crawl if the real unit has one.
export const SCREEN_PRESETS = Object.freeze([
    DASDEC,
    DASDEC_BLACK,
    DASDEC_BLUE,
    EASYPLUS,
    EASYPLUS_GRAY,
    EASYPLUS_GREEN,
    EAS_1CG,
    PSC_902,
    EASYCAP,
    EASYCAP_SDI,
    ATARI_800XL,
]);

export function screenPreset(id) {
    return SCREEN_PRESETS.find((preset) => preset.id === id) || SCREEN_PRESETS[0];
}
