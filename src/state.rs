use crate::config::CapEndpoint;
use crate::e2t_ng::ParsedEasSerialized;
use crate::filter::{self, FilterRule};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct EasAlertData {
    pub eas_text: String,
    pub event_text: String,
    pub event_code: String,
    pub fips: Vec<String>,
    pub locations: String,
    pub originator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parsed_header: Option<ParsedEasSerialized>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[derive(Default)]
pub enum AlertRecordingState {
    #[default]
    Pending,
    Recording,
    Ready,
    Missing,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub struct ActiveAlert {
    pub data: EasAlertData,
    pub raw_header: String,
    #[serde(with = "chrono::serde::ts_seconds")]
    pub received_at: DateTime<Utc>,
    #[serde(with = "chrono::serde::ts_seconds")]
    pub expires_at: DateTime<Utc>,
    pub purge_time: Duration,
    #[serde(default)]
    pub recording_state: AlertRecordingState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording_file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_stream_url: Option<String>,
    /// Originated from this dashboard rather than received, so everything that shows or sends it
    /// says so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub originated: bool,
}

impl ActiveAlert {
    pub fn new(data: EasAlertData, raw_header: String, purge_time: Duration) -> Self {
        let received_at = Utc::now();
        let expires_at = received_at + purge_time;
        Self {
            data,
            raw_header,
            received_at,
            expires_at,
            purge_time,
            recording_state: AlertRecordingState::Pending,
            recording_file_name: None,
            source_stream_url: None,
            originated: false,
        }
    }

    pub fn with_source_stream_url(mut self, source_stream_url: impl Into<String>) -> Self {
        self.source_stream_url = Some(source_stream_url.into());
        self
    }

    pub fn with_originated(mut self, originated: bool) -> Self {
        self.originated = originated;
        self
    }

    pub fn update_recording_metadata(
        &mut self,
        recording_state: AlertRecordingState,
        recording_file_name: Option<String>,
    ) -> bool {
        let changed = self.recording_state != recording_state
            || self.recording_file_name != recording_file_name;
        if changed {
            self.recording_state = recording_state;
            self.recording_file_name = recording_file_name;
        }
        changed
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct CapRuntimeStatus {
    /// Either feed is on; the panel shows whenever this is true.
    pub enabled: bool,
    pub ipaws_enabled: bool,
    pub endpoint_count: usize,
    pub endpoints: Vec<CapEndpoint>,
    pub capcp_enabled: bool,
    pub capcp_endpoints: Vec<String>,
    #[serde(with = "chrono::serde::ts_seconds_option")]
    pub last_poll_at: Option<DateTime<Utc>>,
    #[serde(with = "chrono::serde::ts_seconds_option")]
    pub last_successful_poll_at: Option<DateTime<Utc>>,
    pub last_poll_error: Option<String>,
    #[serde(with = "chrono::serde::ts_seconds_option")]
    pub last_alert_received_at: Option<DateTime<Utc>>,
    pub last_alert_event_code: Option<String>,
    pub last_alert_source: Option<String>,
    pub polls_attempted: u64,
    pub polls_failed: u64,
    pub alerts_processed: u64,
}

pub struct AppState {
    pub active_alerts: Vec<ActiveAlert>,
    pub cap_status: CapRuntimeStatus,
    filters: Vec<FilterRule>,
}

impl AppState {
    pub fn new(filters: Vec<FilterRule>) -> Self {
        filter::install_filters(filters.clone());
        Self {
            active_alerts: Vec::new(),
            cap_status: CapRuntimeStatus::default(),
            filters,
        }
    }

    pub fn cloned_filters(&self) -> Vec<FilterRule> {
        self.filters.clone()
    }

    pub fn update_filters(&mut self, filters: Vec<FilterRule>) {
        filter::install_filters(filters.clone());
        self.filters = filters;
    }

    pub fn update_alert_recording_metadata(
        &mut self,
        raw_header: &str,
        recording_state: AlertRecordingState,
        recording_file_name: Option<String>,
    ) -> bool {
        let Some(alert) = self
            .active_alerts
            .iter_mut()
            .find(|alert| alert.raw_header == raw_header)
        else {
            return false;
        };
        alert.update_recording_metadata(recording_state, recording_file_name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_data() -> EasAlertData {
        EasAlertData {
            eas_text: "Sample text".to_string(),
            event_text: "Sample Event".to_string(),
            event_code: "TOR".to_string(),
            fips: vec!["031055".to_string()],
            locations: "Douglas County".to_string(),
            originator: "WXR".to_string(),
            description: None,
            instructions: None,
            parsed_header: None,
        }
    }

    #[test]
    fn active_alert_new_sets_expiration_from_purge_time() {
        let purge = Duration::from_secs(180);
        let alert = ActiveAlert::new(sample_data(), "ZCZC-test".to_string(), purge);
        assert_eq!(alert.purge_time, purge);
        assert!(alert.expires_at > alert.received_at);
        let delta = alert.expires_at - alert.received_at;
        assert!(delta.num_seconds() >= 179 && delta.num_seconds() <= 181);
    }

    #[test]
    fn cap_instructions_survive_the_websocket_payload_roundtrip() {
        let mut data = sample_data();
        data.description = Some("A tornado is on the ground.".to_string());
        data.instructions = Some("Take shelter now.".to_string());
        let alert = ActiveAlert::new(data, "ZCZC-test".to_string(), Duration::from_secs(120));

        let serialized = serde_json::to_value(&alert).expect("alert serializes");
        assert_eq!(
            serialized["data"]["instructions"],
            json!("Take shelter now.")
        );

        let without = ActiveAlert::new(
            sample_data(),
            "ZCZC-test".to_string(),
            Duration::from_secs(120),
        );
        let serialized = serde_json::to_value(&without).expect("alert serializes");
        assert!(serialized["data"].get("instructions").is_none());
    }

    #[test]
    fn app_state_update_filters_refreshes_global_filters() {
        let _guard = filter::GLOBAL_FILTER_TEST_LOCK
            .lock()
            .expect("global filter lock");
        let initial_filters = filter::parse_filters(
            &json!({
                "FILTERS": [
                    { "name": "Initial", "event_codes": ["*"], "action": "relay" }
                ]
            }),
            None,
        );
        let mut state = AppState::new(initial_filters);
        assert_eq!(filter::determine_filter_name("TOR"), "Initial");

        let updated = filter::parse_filters(
            &json!({
                "FILTERS": [
                    { "name": "Block TOR", "event_codes": ["TOR"], "action": "ignore" },
                    { "name": "Fallback", "event_codes": ["*"], "action": "relay" }
                ]
            }),
            None,
        );
        state.update_filters(updated.clone());

        let cloned = state.cloned_filters();
        assert_eq!(cloned.len(), updated.len());
        assert_eq!(filter::determine_filter_name("TOR"), "Block TOR");
    }

    #[test]
    fn app_state_updates_alert_recording_metadata() {
        let _guard = filter::GLOBAL_FILTER_TEST_LOCK
            .lock()
            .expect("global filter lock");
        let mut state = AppState::new(Vec::new());
        let alert = ActiveAlert::new(
            sample_data(),
            "ZCZC-WXR-TOR-031055+0030-1231645-KWO35-".to_string(),
            Duration::from_secs(120),
        );
        state.active_alerts.push(alert);

        let changed = state.update_alert_recording_metadata(
            "ZCZC-WXR-TOR-031055+0030-1231645-KWO35-",
            AlertRecordingState::Ready,
            Some("EAS_Recording_foo.wav".to_string()),
        );
        assert!(changed);
        assert!(matches!(
            state.active_alerts[0].recording_state,
            AlertRecordingState::Ready
        ));
        assert_eq!(
            state.active_alerts[0].recording_file_name.as_deref(),
            Some("EAS_Recording_foo.wav")
        );
    }
}
