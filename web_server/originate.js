(function () {
    const form = document.getElementById("originateForm");
    const eventSelect = document.getElementById("originateEvent");
    const locationsInput = document.getElementById("originateLocations");
    const locationsHelp = document.getElementById("originateLocationsHelp");
    const durationSelect = document.getElementById("originateDuration");
    const messageInput = document.getElementById("originateMessage");
    const messageCount = document.getElementById("originateMessageCount");
    const relayNote = document.getElementById("originateRelay");
    const previewButton = document.getElementById("previewButton");
    const previewSection = document.getElementById("previewSection");
    const previewEvent = document.getElementById("previewEvent");
    const previewHeader = document.getElementById("previewHeader");
    const previewText = document.getElementById("previewText");
    const previewScript = document.getElementById("previewScript");
    const confirmBox = document.getElementById("originateConfirm");
    const sendButton = document.getElementById("sendButton");
    const statusBox = document.getElementById("originateStatus");

    const TIER_LABELS = {
        1: "Tests and administrative messages",
        2: "Statements",
    };

    let messageMax = 1000;
    // The request the current preview was built from; sending is only possible for exactly that.
    let previewedRequest = null;

    function show(kind, text) {
        statusBox.hidden = false;
        statusBox.className = `originate-status originate-status-${kind}`;
        statusBox.textContent = text;
    }

    function clearStatus() {
        statusBox.hidden = true;
        statusBox.textContent = "";
    }

    function formatDuration(hhmm) {
        return `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
    }

    function currentRequest() {
        return {
            event: eventSelect.value,
            locations: locationsInput.value.split(/[\s,;]+/).filter(Boolean),
            duration: durationSelect.value,
            message: messageInput.value,
        };
    }

    function updateMessageCount() {
        const used = messageInput.value.length;
        messageCount.textContent = `${used} / ${messageMax} characters`;
    }

    function invalidatePreview() {
        previewedRequest = null;
        confirmBox.checked = false;
        sendButton.disabled = true;
        previewSection.hidden = true;
    }

    function updateSendButton() {
        sendButton.disabled = !(previewedRequest && confirmBox.checked);
    }

    async function readError(response) {
        try {
            const body = await response.json();
            if (body && body.error) return body.error;
        } catch (err) {
            // Not JSON; fall through to the status line.
        }
        return `The listener answered ${response.status}.`;
    }

    async function post(dryRun, request) {
        const response = await window.apiFetch(`/api/originate${dryRun ? "?dry_run=true" : ""}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
        });
        if (response.status === 401) {
            window.location.href = "/login.html?redirect=/originate.html";
            return null;
        }
        if (!response.ok) {
            throw new Error(await readError(response));
        }
        return response.json();
    }

    function renderPreview(preview) {
        previewEvent.textContent = `${preview.event_code} - ${preview.event_name}`;
        previewHeader.textContent = preview.header;
        previewText.textContent = preview.eas_text;
        previewScript.textContent = preview.script;
        previewSection.hidden = false;
    }

    async function loadOptions() {
        const response = await window.apiFetch("/api/originate/options");
        if (response.status === 401) {
            window.location.href = "/login.html?redirect=/originate.html";
            return;
        }
        if (!response.ok) {
            show("error", `Could not load the origination options: ${await readError(response)}`);
            previewButton.disabled = true;
            return;
        }
        const options = await response.json();

        eventSelect.innerHTML = "";
        for (const tier of [1, 2]) {
            const group = document.createElement("optgroup");
            group.label = TIER_LABELS[tier];
            for (const event of options.events.filter((item) => item.tier === tier)) {
                const option = document.createElement("option");
                option.value = event.code;
                option.textContent = `${event.code} - ${event.name}`;
                group.appendChild(option);
            }
            eventSelect.appendChild(group);
        }
        if (options.default_event) {
            eventSelect.value = options.default_event;
        }

        durationSelect.innerHTML = "";
        for (const duration of options.durations) {
            const option = document.createElement("option");
            option.value = duration;
            option.textContent = formatDuration(duration);
            durationSelect.appendChild(option);
        }

        locationsInput.value = options.default_locations.join(" ");
        locationsHelp.textContent =
            `Six-digit SAME codes, separated by spaces or commas; up to ${options.max_locations}. `
            + "Prefilled with the locations this listener watches. 000000 (all of the United "
            + "States) is monitor-only; 099999 is the Test Location.";

        messageMax = options.message_max_chars;
        messageInput.maxLength = messageMax;
        updateMessageCount();

        relayNote.textContent = options.relay_allowed
            ? "Relay destinations: ON. Originated alerts are also relayed (ORIGINATION_ALLOW_RELAY)."
            : "Relay destinations: off for originated alerts. They play on the alert stream and go to notifications only.";
    }

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        clearStatus();
        invalidatePreview();
        const request = currentRequest();
        previewButton.disabled = true;
        try {
            const result = await post(true, request);
            if (!result) return;
            previewedRequest = request;
            renderPreview(result.preview);
        } catch (err) {
            show("error", err.message);
        } finally {
            previewButton.disabled = false;
        }
    });

    for (const input of [eventSelect, locationsInput, durationSelect, messageInput]) {
        input.addEventListener("input", () => {
            if (input === messageInput) updateMessageCount();
            if (previewedRequest) {
                invalidatePreview();
                show("info", "The alert changed; preview it again before sending.");
            }
        });
    }

    confirmBox.addEventListener("change", updateSendButton);

    sendButton.addEventListener("click", async () => {
        if (!previewedRequest || !confirmBox.checked) return;
        sendButton.disabled = true;
        clearStatus();
        try {
            const result = await post(false, previewedRequest);
            if (!result) return;
            renderPreview(result.preview);
            show("ok", `Originated ${result.preview.header}. It is on the dashboard now; its narration follows.`);
            confirmBox.checked = false;
        } catch (err) {
            show("error", err.message);
        } finally {
            updateSendButton();
        }
    });

    const logoutLink = document.getElementById("logoutLink");
    if (logoutLink) {
        logoutLink.addEventListener("click", async (event) => {
            event.preventDefault();
            try {
                await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
            } catch (err) {
                console.warn("Logout request failed:", err);
            }
            window.location.href = "/login.html";
        });
    }

    loadOptions().catch((err) => show("error", `Could not load the origination options: ${err.message}`));
})();
