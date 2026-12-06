import { AlertAudio } from "./audio.js";
import { AlertFeed, demoAlert, normalizeAlert } from "./alerts.js";
import { buildControls } from "./controls.js";
import { loadSameTables, validTimeZone } from "./e2t.js";
import { CgMedia } from "./media.js";
import { Presentation } from "./presentation.js";
import { clearSettings, defaults, loadSettings, saveSettings, shareUrl } from "./settings.js";

const { settings, fromUrl, flags } = loadSettings();
const canvas = document.getElementById("cgCanvas");
const ctx = canvas.getContext("2d");
const measure = document.createElement("canvas").getContext("2d");
const ui = document.getElementById("cgUi");
const prompt = document.getElementById("cgAudioPrompt");

const state = {
    serverTimeZone: "",
    serverStreamUrl: "",
    raw: [],
    alerts: [],
    seen: new Set(),
    finished: new Set(),
    feedLoaded: false,
    demo: null,
    demoCode: flags.demo,
    current: null,
    currentKey: "",
    lastCycles: 0,
    holdKey: "",
    buildToken: 0,
    view: { width: 0, height: 0, dpr: 1 },
    lastFrame: 0,
};

let controls = null;

function timeZone() {
    const tz = String(settings.tz || "").trim();
    if (!tz || tz.toLowerCase() === "server") return validTimeZone(state.serverTimeZone) ? state.serverTimeZone : undefined;
    if (tz.toLowerCase() === "local") return undefined;
    return validTimeZone(tz) ? tz : undefined;
}

const media = new CgMedia({
    element: document.getElementById("cgMedia"),
    onBlocked: () => showPrompt(),
    onStatus: (text) => controls?.setMediaStatus(text),
});

const audio = new AlertAudio({
    element: document.getElementById("cgAlertAudio"),
    onStart(key) {
        media.duck(key, true);
        state.holdKey = key;
        const alert = state.alerts.find((entry) => entry.key === key);
        if (alert && state.currentKey !== key) show(alert);
    },
    onEnd(key) {
        media.duck(key, false);
        if (state.holdKey === key) state.holdKey = "";
    },
    onBlocked: () => showPrompt(),
});

function showPrompt() {
    prompt.hidden = false;
}

function resumeAudio() {
    prompt.hidden = true;
    audio.resume();
    media.resume();
}

prompt.addEventListener("click", resumeAudio);
document.addEventListener("pointerdown", () => {
    if (!prompt.hidden) resumeAudio();
});

function applyBackground() {
    const color = settings.bg === "solid" ? settings.bgColor : settings.bg === "chroma" ? settings.chroma : "transparent";
    document.documentElement.style.background = color;
    document.body.style.background = color;
}

function configureOutputs() {
    applyBackground();
    audio.configure({
        mode: settings.audio,
        streamUrl: settings.streamUrl.trim() || state.serverStreamUrl,
        volume: settings.volume,
    });
    media.configure({
        url: settings.media,
        volume: settings.mediaVolume,
        duck: settings.duck,
        loop: settings.mediaLoop,
        showVideo: settings.mediaVideo,
        fit: settings.mediaFit,
    });
}

function show(alert) {
    const token = ++state.buildToken;
    const presentation = new Presentation({ alert, settings: { ...settings }, timeZone: timeZone(), measure });
    state.currentKey = alert ? alert.key : "";
    presentation.prepare().then(() => {
        if (token !== state.buildToken) return;
        state.current = presentation;
        state.lastCycles = 0;
    }).catch((err) => {
        console.error("Could not build the character generator page:", err);
    });
}

function nextAlert() {
    const list = state.alerts;
    if (!list.length) return null;
    const start = list.findIndex((alert) => alert.key === state.currentKey);
    for (let step = 1; step <= list.length; step++) {
        const candidate = list[(start + step + list.length) % list.length];
        if (settings.loop !== "count" || !state.finished.has(candidate.key)) return candidate;
    }
    return null;
}

function advance() {
    show(nextAlert());
}

function refreshAlerts(initial = false) {
    const now = Date.now();
    const alerts = state.raw.map(normalizeAlert).filter((alert) => !alert.expiresAt || alert.expiresAt > now);
    if (state.demo && state.demo.expiresAt > now) alerts.push(state.demo);
    alerts.sort((a, b) => b.receivedAt - a.receivedAt);
    state.alerts = alerts;
    audio.update(alerts);

    const fresh = alerts.filter((alert) => !state.seen.has(alert.key));
    fresh.forEach((alert) => state.seen.add(alert.key));
    // Alerts already active when the page opened are not all read out at once: only the newest.
    if (initial) {
        const newest = fresh.find((alert) => !alert.demo);
        if (newest) audio.enqueue(newest);
    } else {
        fresh.slice().reverse().forEach((alert) => audio.enqueue(alert));
    }

    // A new arrival takes the screen, unless what is showing is newer still (the demo alert, or
    // the first snapshot arriving after it).
    const showing = alerts.find((alert) => alert.key === state.currentKey);
    if (fresh.length && (!showing || fresh[0].receivedAt >= showing.receivedAt)) {
        show(fresh[0]);
        return;
    }
    if (state.currentKey && !alerts.some((alert) => alert.key === state.currentKey)) {
        advance();
        return;
    }
    if (!state.currentKey && !state.current?.alert && alerts.length) {
        const candidate = nextAlert();
        if (candidate) show(candidate);
    }
}

function setDemo(active) {
    state.demo = active ? demoAlert(state.demoCode || "TOR", timeZone()) : null;
    refreshAlerts();
}

let rebuildTimer = null;

function onSettingChange(key) {
    saveSettings(settings);
    if (["mode", "loop", "repeats"].includes(key)) state.finished.clear();
    configureOutputs();
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
        const alert = state.alerts.find((entry) => entry.key === state.currentKey) || null;
        show(alert || (settings.loop === "count" ? null : nextAlert()));
    }, 150);
}

function checkCycles() {
    const presentation = state.current;
    if (!presentation || !presentation.alert || presentation.alert.key !== state.currentKey) return;
    const cycles = presentation.cycles;
    if (cycles <= state.lastCycles) return;
    state.lastCycles = cycles;
    if (state.holdKey === presentation.alert.key) return;
    if (settings.loop === "count") {
        if (cycles >= settings.repeats) {
            state.finished.add(presentation.alert.key);
            advance();
        }
    } else if (state.alerts.length > 1) {
        advance();
    }
}

function resize() {
    const dpr = window.devicePixelRatio || 1;
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (width === state.view.width && height === state.view.height && dpr === state.view.dpr) return;
    state.view = { width, height, dpr };
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
}

function loop(timestamp) {
    const dt = state.lastFrame ? Math.min(0.25, Math.max(0, (timestamp - state.lastFrame) / 1000)) : 0;
    state.lastFrame = timestamp;
    resize();
    ctx.setTransform(state.view.dpr, 0, 0, state.view.dpr, 0, 0);
    ctx.clearRect(0, 0, state.view.width, state.view.height);
    if (state.current) state.current.frame(ctx, dt, state.view);
    checkCycles();
    window.requestAnimationFrame(loop);
}

async function loadDashboardConfig() {
    try {
        const response = await fetch("/api/dashboard-config", { credentials: "same-origin", headers: { Accept: "application/json" } });
        if (response.status === 401) {
            window.location.href = `/login.html?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
            return;
        }
        if (!response.ok) return;
        const config = await response.json();
        state.serverTimeZone = String(config.timezone || "");
        if (config.icecast_alert_stream_enabled && config.icecast_alert_public_url) {
            state.serverStreamUrl = String(config.icecast_alert_public_url);
        }
    } catch (err) {
        console.warn("Could not load the dashboard configuration:", err);
    }
}

async function start() {
    applyBackground();
    await Promise.all([loadDashboardConfig(), loadSameTables()]);

    if (flags.controls) {
        controls = buildControls({
            root: ui,
            settings,
            fromUrl,
            onChange: onSettingChange,
            media,
            actions: {
                demoActive: () => Boolean(state.demo),
                toggleDemo: () => setDemo(!state.demo),
                shareUrl: () => shareUrl(settings, { controls: "0" }),
                reset: () => {
                    clearSettings();
                    Object.assign(settings, defaults());
                    onSettingChange("mode");
                },
            },
        });
    } else {
        ui.remove();
    }

    configureOutputs();
    show(null);
    if (state.demoCode) setDemo(true);
    new AlertFeed((list) => {
        state.raw = list;
        refreshAlerts(!state.feedLoaded);
        state.feedLoaded = true;
    }).start();
    setInterval(refreshAlerts, 1000);
    window.requestAnimationFrame(loop);
}

start();
