//! Alerts an operator originates from the dashboard.
//!
//! Deliberately narrow: the originator is always `EAS`, the sender always `EASLSTNR`, and only
//! tests, administrative messages and statements can be sent -- nothing that tells anyone to act.
//! Every originated alert says what it is: in its audio, its text, the dashboard, notifications
//! and the archive.

use crate::config::Config;
use chrono::{DateTime, Datelike, Timelike, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::Duration;

/// The stream label originated alerts travel the pipeline under. Like the test alert's, it is a
/// label rather than a monitored stream.
pub const STREAM_ID: &str = "EAS Listener Origination";
pub const ORIGINATOR: &str = "EAS";
pub const SENDER: &str = "EASLSTNR";
pub const MARKER: &str = "[ORIGINATED BY EAS LISTENER - NOT AN OFFICIAL ALERT]";
pub const OPENING_DISCLAIMER: &str =
    "The following message was originated by E A S Listener. It is not an official emergency alert.";
pub const CLOSING_DISCLAIMER: &str =
    "This message was originated by E A S Listener and is not an official emergency alert.";
pub const MESSAGE_MAX_CHARS: usize = 1_000;
pub const MAX_LOCATIONS: usize = 31;
/// All of the United States: something to monitor for, never to originate to.
pub const NATIONAL_LOCATION: &str = "000000";
/// same-us.json names it "Test Location"; used when no watched code can be originated to.
pub const TEST_LOCATION: &str = "099999";
pub const DEFAULT_EVENT: &str = "DMO";
/// The database's `source_type` for an originated alert.
pub const SOURCE_TYPE: &str = "originated";

/// Tier 1 is tests and administrative messages, tier 2 statements.
pub const ALLOWED_EVENTS: &[(&str, u8)] = &[
    ("RWT", 1),
    ("RMT", 1),
    ("DMO", 1),
    ("ADR", 1),
    ("SPS", 2),
    ("SVS", 2),
    ("FLS", 2),
    ("FFS", 2),
    ("HLS", 2),
    ("POS", 2),
    ("SCS", 2),
];

/// SAME durations: 15-minute steps up to an hour, 30-minute steps up to six.
pub fn valid_durations() -> Vec<String> {
    (1..=4)
        .map(|step| step * 15)
        .chain((3..=12).map(|step| step * 30))
        .map(|minutes| format!("{:02}{:02}", minutes / 60, minutes % 60))
        .collect()
}

pub fn is_originated_stream(stream_id: &str) -> bool {
    stream_id == STREAM_ID
}

/// Whether an alert may go on to the external relay destinations. The built-in alert stream and
/// notifications are not gated by this.
pub fn relay_allowed(config: &Config, originated: bool) -> bool {
    !originated || config.origination_allow_relay
}

pub fn mark(text: &str) -> String {
    format!("{MARKER} {}", text.trim_start())
}

/// The E2T text an alert from `stream_id` is stored and shown with.
pub fn eas_text_for_stream(stream_id: &str, eas_text: String) -> String {
    if is_originated_stream(stream_id) {
        mark(&eas_text)
    } else {
        eas_text
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct OriginationRequest {
    pub event: String,
    #[serde(default)]
    pub locations: Vec<String>,
    pub duration: String,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Origination {
    pub event_code: String,
    pub locations: Vec<String>,
    /// `HHMM`, one of [`valid_durations`].
    pub duration: String,
    pub message: Option<String>,
}

/// An origination with its header fixed at the moment it was asked for, so the preview the
/// dashboard shows and the alert that goes out carry the same issuance time.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub origination: Origination,
    pub header: String,
}

impl OriginationRequest {
    pub fn validate(&self) -> Result<Origination, String> {
        let event_code = self.event.trim().to_ascii_uppercase();
        if !ALLOWED_EVENTS.iter().any(|(code, _)| *code == event_code) {
            let allowed = ALLOWED_EVENTS
                .iter()
                .map(|(code, _)| *code)
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!(
                "{} cannot be originated from EAS Listener. Allowed events: {allowed}.",
                if event_code.is_empty() {
                    "An empty event code"
                } else {
                    event_code.as_str()
                }
            ));
        }

        let mut seen = HashSet::new();
        let mut locations = Vec::new();
        for raw in &self.locations {
            let code = raw.trim();
            if code.is_empty() {
                continue;
            }
            if code.len() != 6 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(format!(
                    "\"{code}\" is not a location code: each must be exactly six digits."
                ));
            }
            if code == NATIONAL_LOCATION {
                return Err(format!(
                    "{NATIONAL_LOCATION} (all of the United States) can be monitored but not \
                     originated to. Use your own location codes, or {TEST_LOCATION} (Test \
                     Location)."
                ));
            }
            if seen.insert(code.to_string()) {
                locations.push(code.to_string());
            }
        }
        if locations.is_empty() {
            return Err("At least one location code is required.".to_string());
        }
        if locations.len() > MAX_LOCATIONS {
            return Err(format!(
                "A SAME header carries at most {MAX_LOCATIONS} location codes; {} were given.",
                locations.len()
            ));
        }

        let duration = self.duration.trim().replace(':', "");
        if !valid_durations().contains(&duration) {
            return Err(format!(
                "\"{}\" is not a valid SAME duration: use 15-minute steps up to 01:00, then \
                 30-minute steps up to 06:00.",
                self.duration.trim()
            ));
        }

        let message = match self.message.as_deref() {
            Some(raw) => clean_message(raw)?,
            None => None,
        };

        Ok(Origination {
            event_code,
            locations,
            duration,
            message,
        })
    }
}

fn clean_message(raw: &str) -> Result<Option<String>, String> {
    let cleaned = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>();
    if cleaned.is_empty() {
        return Ok(None);
    }
    let count = cleaned.chars().count();
    if count > MESSAGE_MAX_CHARS {
        return Err(format!(
            "The message is {count} characters; the limit is {MESSAGE_MAX_CHARS}."
        ));
    }
    Ok(Some(cleaned))
}

impl Origination {
    pub fn header_at(&self, issued: DateTime<Utc>) -> String {
        format!(
            "ZCZC-{ORIGINATOR}-{}-{}+{}-{:03}{:02}{:02}-{SENDER}-",
            self.event_code,
            self.locations.join("-"),
            self.duration,
            issued.ordinal(),
            issued.hour(),
            issued.minute()
        )
    }

    pub fn prepare(self, issued: DateTime<Utc>) -> Prepared {
        let header = self.header_at(issued);
        Prepared {
            origination: self,
            header,
        }
    }

    pub fn purge_time(&self) -> Duration {
        let hours: u64 = self.duration[..2].parse().unwrap_or(0);
        let minutes: u64 = self.duration[2..].parse().unwrap_or(15);
        Duration::from_secs(hours * 3_600 + minutes * 60)
    }
}

fn e2t_text(config: &Config, header: &str) -> String {
    crate::e2t_ng::E2T(
        header,
        &config.endec_mode,
        false,
        Some(config.timezone.to_string().as_str()),
    )
}

/// The opening disclaimer, the E2T sentence, the operator's message, the closing disclaimer.
pub fn narration_script(spoken_e2t: &str, message: Option<&str>) -> String {
    [
        OPENING_DISCLAIMER,
        spoken_e2t.trim(),
        message.unwrap_or_default().trim(),
        CLOSING_DISCLAIMER,
    ]
    .iter()
    .filter(|part| !part.is_empty())
    .copied()
    .collect::<Vec<_>>()
    .join(" ")
}

pub fn spoken_script(config: &Config, prepared: &Prepared) -> String {
    let sentence = crate::cap::speakable_e2t_sentence(
        config,
        &e2t_text(config, &prepared.header),
        &prepared.header,
    );
    narration_script(&sentence, prepared.origination.message.as_deref())
}

#[derive(Debug, Serialize)]
pub struct Preview {
    pub header: String,
    pub event_code: String,
    pub event_name: String,
    pub locations: Vec<String>,
    pub duration: String,
    pub eas_text: String,
    pub script: String,
    pub relay_allowed: bool,
}

pub fn preview(config: &Config, prepared: &Prepared) -> Preview {
    let origination = &prepared.origination;
    Preview {
        header: prepared.header.clone(),
        event_code: origination.event_code.clone(),
        event_name: crate::webhook::determine_event_title(&origination.event_code),
        locations: origination.locations.clone(),
        duration: origination.duration.clone(),
        eas_text: mark(&e2t_text(config, &prepared.header)),
        script: spoken_script(config, prepared),
        relay_allowed: relays(config),
    }
}

/// Whether an originated alert would actually reach a relay destination right now.
fn relays(config: &Config) -> bool {
    config.should_relay
        && config.origination_allow_relay
        && (config.should_relay_icecast || config.should_relay_dasdec)
}

#[derive(Debug, Serialize)]
pub struct EventOption {
    pub code: &'static str,
    pub name: String,
    pub tier: u8,
}

#[derive(Debug, Serialize)]
pub struct Options {
    pub originator: &'static str,
    pub sender: &'static str,
    pub events: Vec<EventOption>,
    pub durations: Vec<String>,
    pub max_locations: usize,
    pub message_max_chars: usize,
    pub default_locations: Vec<String>,
    pub default_event: &'static str,
    pub relay_allowed: bool,
    pub marker: &'static str,
}

/// The watched codes an alert from EAS Listener goes to by default, which the test alert always
/// uses. 000000 is left out, and when nothing is left, the Test Location stands in.
pub fn default_locations(watched_fips: &HashSet<String>) -> Vec<String> {
    let mut locations = watched_fips
        .iter()
        .filter(|code| code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit()))
        .filter(|code| code.as_str() != NATIONAL_LOCATION)
        .cloned()
        .collect::<Vec<_>>();
    locations.sort_unstable();
    locations.truncate(MAX_LOCATIONS);
    if locations.is_empty() {
        locations.push(TEST_LOCATION.to_string());
    }
    locations
}

pub fn options(config: &Config) -> Options {
    Options {
        originator: ORIGINATOR,
        sender: SENDER,
        events: ALLOWED_EVENTS
            .iter()
            .map(|(code, tier)| EventOption {
                code,
                name: crate::webhook::determine_event_title(code),
                tier: *tier,
            })
            .collect(),
        durations: valid_durations(),
        max_locations: MAX_LOCATIONS,
        message_max_chars: MESSAGE_MAX_CHARS,
        default_locations: default_locations(&config.watched_fips),
        default_event: DEFAULT_EVENT,
        relay_allowed: relays(config),
        marker: MARKER,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn request(event: &str, locations: &[&str], duration: &str) -> OriginationRequest {
        OriginationRequest {
            event: event.to_string(),
            locations: locations.iter().map(|code| code.to_string()).collect(),
            duration: duration.to_string(),
            message: None,
        }
    }

    fn issued() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 4, 21, 7, 0)
            .single()
            .expect("a real time")
    }

    #[test]
    fn only_tier_one_and_two_events_can_be_originated() {
        for (code, _) in ALLOWED_EVENTS {
            assert!(
                request(code, &["031055"], "0015").validate().is_ok(),
                "{code}"
            );
        }
        assert_eq!(
            request(" rwt ", &["031055"], "0015")
                .validate()
                .expect("normalized")
                .event_code,
            "RWT"
        );
        for code in [
            "TOR", "SVR", "EAN", "NMN", "NPT", "CEM", "CAE", "EVI", "TOA", "",
        ] {
            let err = request(code, &["031055"], "0015")
                .validate()
                .expect_err(code);
            assert!(err.contains("cannot be originated"), "{code}: {err}");
        }
    }

    #[test]
    fn location_codes_are_six_digits_deduplicated_and_capped() {
        let origination = request("RWT", &["031055", " 031109 ", "031055", ""], "0015")
            .validate()
            .expect("valid");
        assert_eq!(origination.locations, vec!["031055", "031109"]);

        for bad in ["31055", "0310555", "03105A", "03-105"] {
            assert!(request("RWT", &[bad], "0015").validate().is_err(), "{bad}");
        }
        assert!(request("RWT", &[], "0015").validate().is_err());
        assert!(request("RWT", &["", "  "], "0015").validate().is_err());

        let many: Vec<String> = (0..32).map(|n| format!("0310{n:02}")).collect();
        let many: Vec<&str> = many.iter().map(String::as_str).collect();
        assert!(request("RWT", &many, "0015").validate().is_err());
        assert!(request("RWT", &many[..31], "0015").validate().is_ok());
    }

    #[test]
    fn durations_follow_the_same_rules() {
        let durations = valid_durations();
        assert_eq!(durations.first().map(String::as_str), Some("0015"));
        assert_eq!(durations.last().map(String::as_str), Some("0600"));
        for good in [
            "0015", "0030", "0045", "0100", "0130", "0200", "0600", "01:30",
        ] {
            assert!(
                request("RWT", &["031055"], good).validate().is_ok(),
                "{good}"
            );
        }
        for bad in ["0000", "0010", "0115", "0145", "0630", "0700", "15", "abcd"] {
            assert!(
                request("RWT", &["031055"], bad).validate().is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn messages_are_cleaned_and_capped() {
        let mut req = request("ADR", &["031055"], "0030");
        req.message = Some("  Line one.\n\tLine\u{0007} two.  ".to_string());
        assert_eq!(
            req.validate().expect("valid").message.as_deref(),
            Some("Line one. Line two.")
        );

        req.message = Some("   ".to_string());
        assert_eq!(req.validate().expect("valid").message, None);

        req.message = Some("x".repeat(MESSAGE_MAX_CHARS));
        assert!(req.validate().is_ok());
        req.message = Some("x".repeat(MESSAGE_MAX_CHARS + 1));
        assert!(req.validate().is_err());
    }

    #[test]
    fn headers_are_always_eas_from_easlstnr_and_decode() {
        let origination = request("SPS", &["031055", "031109"], "0130")
            .validate()
            .expect("valid");
        let header = origination.header_at(issued());
        assert_eq!(header, "ZCZC-EAS-SPS-031055-031109+0130-3382107-EASLSTNR-");

        let parsed = crate::e2t_ng::parse_header(&header).expect("decodes");
        assert_eq!(parsed.originator, "EAS");
        assert_eq!(parsed.event_code, "SPS");
        assert_eq!(parsed.sender_id, "EASLSTNR");
        assert_eq!(parsed.fips_codes, vec!["031055", "031109"]);
        crate::header::generate_same_header_samples(&header, 44_100, 0.5)
            .expect("SAME audio can be generated");

        assert_eq!(origination.purge_time(), Duration::from_secs(90 * 60));
    }

    #[test]
    fn every_text_surface_carries_the_disclaimer() {
        let mut config = Config::safe_internal_defaults();
        config.endec_mode = "DEFAULT".to_string();
        let mut req = request("RMT", &["031055"], "0100");
        req.message = Some("Monthly test of the system.".to_string());
        let prepared = req.validate().expect("valid").prepare(issued());

        let preview = preview(&config, &prepared);
        assert!(preview.eas_text.starts_with(MARKER), "{}", preview.eas_text);
        assert!(preview.eas_text.contains("Required Monthly Test"));
        assert!(
            preview.script.starts_with(OPENING_DISCLAIMER),
            "{}",
            preview.script
        );
        assert!(
            preview.script.ends_with(CLOSING_DISCLAIMER),
            "{}",
            preview.script
        );
        assert!(preview.script.contains("Monthly test of the system."));
        assert!(preview.script.contains("Required Monthly Test"));
        assert!(!preview.script.contains(MARKER));

        assert_eq!(
            eas_text_for_stream(STREAM_ID, "An EAS Participant has issued".to_string()),
            format!("{MARKER} An EAS Participant has issued")
        );
        assert_eq!(
            eas_text_for_stream("Manual Test Alert", "unchanged".to_string()),
            "unchanged"
        );
    }

    #[test]
    fn relays_only_when_the_operator_opts_in() {
        let mut config = Config::safe_internal_defaults();
        config.origination_allow_relay = false;
        assert!(relay_allowed(&config, false));
        assert!(!relay_allowed(&config, true));
        config.origination_allow_relay = true;
        assert!(relay_allowed(&config, true));

        config.should_relay = true;
        config.should_relay_icecast = true;
        config.origination_allow_relay = false;
        assert!(!options(&config).relay_allowed);
        config.origination_allow_relay = true;
        assert!(options(&config).relay_allowed);
    }

    #[test]
    fn options_list_the_allowlist_with_names() {
        let mut config = Config::safe_internal_defaults();
        config.watched_fips = ["031109", "031055", "bogus"]
            .iter()
            .map(|code| code.to_string())
            .collect();
        let options = options(&config);
        assert_eq!(options.events.len(), ALLOWED_EVENTS.len());
        assert!(options
            .events
            .iter()
            .any(|event| event.code == "RWT" && event.name == "Required Weekly Test"));
        assert_eq!(options.default_locations, vec!["031055", "031109"]);
        assert_eq!(options.default_event, "DMO");
        assert!(ALLOWED_EVENTS
            .iter()
            .any(|(code, _)| *code == DEFAULT_EVENT));
        assert_eq!(options.originator, "EAS");
        assert_eq!(options.sender, "EASLSTNR");
    }

    #[test]
    fn the_national_code_is_monitor_only() {
        let err = request("DMO", &["031055", "000000"], "0015")
            .validate()
            .expect_err("000000 refused");
        assert!(err.contains("000000"), "{err}");
        assert!(request("DMO", &[TEST_LOCATION], "0015").validate().is_ok());
    }

    #[test]
    fn default_locations_fall_back_to_the_test_location() {
        let watched = |codes: &[&str]| {
            codes
                .iter()
                .map(|code| code.to_string())
                .collect::<HashSet<_>>()
        };
        assert_eq!(
            default_locations(&watched(&["000000"])),
            vec![TEST_LOCATION]
        );
        assert_eq!(default_locations(&watched(&[])), vec![TEST_LOCATION]);
        assert_eq!(
            default_locations(&watched(&["000000", "031055"])),
            vec!["031055"]
        );

        let header = request("DMO", &[TEST_LOCATION], "0015")
            .validate()
            .expect("valid")
            .header_at(issued());
        let text = crate::e2t_ng::E2T(&header, "DEFAULT", false, Some("UTC"));
        assert!(text.contains("Test Location"), "{text}");
    }
}
