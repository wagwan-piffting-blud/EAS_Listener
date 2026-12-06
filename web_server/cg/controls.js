import { SCHEMA, coerce } from "./settings.js";

const IDLE_HIDE_MS = 3000;

function element(tag, attrs = {}, text = "") {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
        if (value === false || value === null || value === undefined) continue;
        node.setAttribute(name, value === true ? "" : String(value));
    }
    if (text) node.textContent = text;
    return node;
}

function inputFor(field, value) {
    const id = `cg-${field.key}`;
    if (field.type === "select") {
        const select = element("select", { id, name: field.key });
        field.options.forEach((entry) => select.add(new Option(entry.label, entry.value)));
        select.value = value;
        return select;
    }
    if (field.type === "bool") {
        const box = element("input", { id, name: field.key, type: "checkbox" });
        box.checked = Boolean(value);
        return box;
    }
    if (field.type === "number") {
        return element("input", { id, name: field.key, type: "number", min: field.min, max: field.max, step: field.step || 1, value });
    }
    if (field.type === "color") return element("input", { id, name: field.key, type: "color", value });
    return element("input", { id, name: field.key, type: "text", value, spellcheck: "false" });
}

function readInput(field, input) {
    return field.type === "bool" ? input.checked : input.value;
}

// The options panel: built from the settings schema, hidden after a few seconds without the
// pointer so it never ends up in a capture, and absent entirely with ?controls=0.
export function buildControls({ root, settings, fromUrl, onChange, actions, media }) {
    const panel = root.querySelector("#cgPanel");
    const toggle = root.querySelector("#cgToggle");
    const status = root.querySelector("#cgStatus");
    const rows = new Map();
    const groups = new Map();

    for (const field of SCHEMA) {
        if (!groups.has(field.group)) {
            const fieldset = element("fieldset");
            fieldset.appendChild(element("legend", {}, field.group));
            groups.set(field.group, fieldset);
            panel.appendChild(fieldset);
        }
        const row = element("div", { class: "cg-row" });
        const input = inputFor(field, settings[field.key]);
        const label = element("label", { for: input.id }, field.label);
        if (fromUrl.has(field.key)) {
            label.classList.add("cg-from-url");
            label.title = "Set by the page URL, which wins over saved settings on every load.";
        }
        row.append(label, input);
        groups.get(field.group).appendChild(row);
        rows.set(field.key, { field, row, input });
        const commit = () => {
            const value = coerce(field, readInput(field, input));
            if (value === undefined || value === settings[field.key]) return;
            settings[field.key] = value;
            refresh();
            onChange(field.key);
        };
        input.addEventListener("change", commit);
        if (field.type === "color") input.addEventListener("input", commit);
    }

    const mediaGroup = groups.get("CG Media");
    const mediaStatus = element("p", { class: "cg-note", id: "cgMediaStatus" });
    const files = element("input", { type: "file", id: "cgMediaFiles", multiple: true, accept: "audio/*,video/*" });
    const filesLabel = element("label", { for: "cgMediaFiles" }, "Local files");
    const playlist = element("ol", { id: "cgPlaylist" });
    const clear = element("button", { type: "button", id: "cgPlaylistClear" }, "Clear playlist");
    const fileRow = element("div", { class: "cg-row" });
    fileRow.append(filesLabel, files);
    mediaGroup.append(fileRow, playlist, clear, mediaStatus);
    files.addEventListener("change", () => {
        media.addFiles(Array.from(files.files || []));
        files.value = "";
        renderPlaylist();
    });
    clear.addEventListener("click", () => {
        media.clear();
        renderPlaylist();
    });

    function renderPlaylist() {
        playlist.replaceChildren();
        media.playlist.forEach((entry, index) => {
            const item = element("li", { class: index === media.index ? "cg-playing" : "" });
            const name = element("button", { type: "button", class: "cg-link", title: "Play this one now" }, entry.name);
            name.addEventListener("click", () => {
                media.playAt(index);
                renderPlaylist();
            });
            const buttons = [["Up", () => media.move(index, -1)], ["Down", () => media.move(index, 1)], ["Remove", () => media.remove(index)]]
                .map(([text, run]) => {
                    const button = element("button", { type: "button" }, text);
                    button.addEventListener("click", () => {
                        run();
                        renderPlaylist();
                    });
                    return button;
                });
            item.append(name, ...buttons);
            playlist.appendChild(item);
        });
        clear.hidden = !media.playlist.length;
    }
    media.el.addEventListener("play", renderPlaylist);

    const actionsBox = element("div", { class: "cg-actions" });
    const demo = element("button", { type: "button", id: "cgDemo" });
    const copy = element("button", { type: "button", id: "cgCopyUrl" }, "Copy OBS URL");
    const reset = element("button", { type: "button", id: "cgReset" }, "Reset settings");
    const urlBox = element("input", { type: "text", id: "cgUrl", readonly: true, "aria-label": "OBS browser source URL" });
    actionsBox.append(demo, copy, reset, urlBox);
    panel.appendChild(actionsBox);
    demo.addEventListener("click", () => {
        actions.toggleDemo();
        refresh();
    });
    copy.addEventListener("click", async () => {
        urlBox.value = actions.shareUrl();
        try {
            await navigator.clipboard.writeText(urlBox.value);
            copy.textContent = "Copied";
        } catch (_err) {
            urlBox.select();
            copy.textContent = "Select and copy below";
        }
        setTimeout(() => {
            copy.textContent = "Copy OBS URL";
        }, 2000);
    });
    reset.addEventListener("click", () => {
        actions.reset();
        for (const { field, input } of rows.values()) {
            if (field.type === "bool") input.checked = Boolean(settings[field.key]);
            else input.value = settings[field.key];
        }
        refresh();
    });

    function refresh() {
        for (const { field, row } of rows.values()) row.hidden = field.show ? !field.show(settings) : false;
        demo.textContent = actions.demoActive() ? "Remove demo alert" : "Show demo alert";
        urlBox.value = actions.shareUrl();
        renderPlaylist();
    }

    toggle.addEventListener("click", () => {
        panel.hidden = !panel.hidden;
        toggle.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
    });

    let idleTimer = null;
    const wake = () => {
        root.classList.remove("cg-asleep");
        document.body.classList.remove("cg-no-cursor");
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            if (root.contains(document.activeElement) && document.activeElement !== document.body && !panel.hidden) return;
            if (root.matches(":hover")) return;
            root.classList.add("cg-asleep");
            document.body.classList.add("cg-no-cursor");
        }, IDLE_HIDE_MS);
    };
    ["pointermove", "pointerdown", "keydown"].forEach((name) => document.addEventListener(name, wake, { passive: true }));
    root.addEventListener("focusout", wake);
    // Asleep from the start, so a capture that never sees a pointer never shows the controls.
    root.classList.add("cg-asleep");
    document.body.classList.add("cg-no-cursor");
    refresh();

    return {
        refresh,
        setStatus(text) {
            status.textContent = text;
        },
        setMediaStatus(text) {
            mediaStatus.textContent = text;
        },
    };
}
