use crate::audio_input::{self, PcmFormat};
use crate::config::Config;
use crate::monitoring::MonitoringHub;
use crate::recording::{self, RecordingState};
use crate::relay::RelayState;
use crate::state::{ActiveAlert, AppState, EasAlertData};
use crate::tone::{NwrToneDetector, ToneSustain};
use crate::webhook::send_alert_webhook;
use anyhow::{anyhow, Context, Result};
use bytes::Bytes;
use chrono::{Local, Utc};
use rubato::{Resampler, SincFixedIn};
use sameold::{Message as SameMessage, SameReceiverBuilder};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Result as IoResult};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::sync::RwLock;
use std::time::Duration;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::{MediaSourceStream, ReadOnlySource};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tokio::fs::OpenOptions;
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast::Receiver as BroadcastReceiver;
use tokio::sync::broadcast::Sender as BroadcastSender;
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::mpsc::Sender as TokioSender;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::{error, info, warn};

const TARGET_SAMPLE_RATE: u32 = 48000;
const CHUNK_SIZE: usize = 2048;
const NWR_TONE_FREQ_HZ: f64 = 1050.0;
const NWR_TONE_MIN_DURATION: Duration = Duration::from_secs(5);
const NWR_TONE_MAX_GAP: Duration = Duration::from_millis(500);
const NWR_TONE_RECORDING_DURATION: Duration = Duration::from_secs(120);
const SAME_TONE_SUPPRESSION_DURATION: Duration = Duration::from_secs(300);

fn stream_inactivity_timeout() -> std::time::Duration {
    std::time::Duration::from_secs(120)
}

fn nwr_tone_header_for_recording(
    current_same_header: Option<&str>,
    julian_timestamp: &str,
) -> String {
    if let Some(header) =
        current_same_header.filter(|header| header.starts_with("ZCZC-") && header.ends_with('-'))
    {
        header.to_string()
    } else {
        format!("ZCZC-WXR-??S-099999+0015-{julian_timestamp}-NOAA1050-")
    }
}

struct ChannelReader {
    rx: crossbeam_channel::Receiver<Bytes>,
    buffer: Bytes,
    pos: usize,
    closed: bool,
}

impl ChannelReader {
    fn new(rx: crossbeam_channel::Receiver<Bytes>) -> Self {
        Self {
            rx,
            buffer: Bytes::new(),
            pos: 0,
            closed: false,
        }
    }
}

struct StreamWorkerHandle {
    stop_signal: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> IoResult<usize> {
        if self.pos >= self.buffer.len() {
            match self.rx.recv() {
                Ok(new_buffer) => {
                    self.buffer = new_buffer;
                    self.pos = 0;
                }
                Err(_) => {
                    self.closed = true;
                    return Ok(0);
                }
            }
        }
        let bytes_to_copy = (self.buffer.len() - self.pos).min(buf.len());
        let end = self.pos + bytes_to_copy;
        buf[..bytes_to_copy].copy_from_slice(&self.buffer[self.pos..end]);
        self.pos = end;
        Ok(bytes_to_copy)
    }
}

struct PcmFeed {
    reader: ChannelReader,
    /// Bytes of samples left in the current segment.
    remaining: u64,
}

/// One WAV file's worth of a capture: a header, then exactly the samples it announces, read from
/// the feed every segment shares so nothing is lost between them.
struct PcmSegment {
    feed: Arc<parking_lot::Mutex<PcmFeed>>,
    header: [u8; 44],
    header_pos: usize,
}

impl PcmSegment {
    fn new(feed: Arc<parking_lot::Mutex<PcmFeed>>, format: PcmFormat, data_len: u32) -> Self {
        feed.lock().remaining = u64::from(data_len);
        Self {
            feed,
            header: audio_input::wav_header(format, data_len),
            header_pos: 0,
        }
    }
}

impl Read for PcmSegment {
    fn read(&mut self, buf: &mut [u8]) -> IoResult<usize> {
        if self.header_pos < self.header.len() {
            let count = (self.header.len() - self.header_pos).min(buf.len());
            buf[..count].copy_from_slice(&self.header[self.header_pos..self.header_pos + count]);
            self.header_pos += count;
            return Ok(count);
        }
        let mut feed = self.feed.lock();
        let wanted = usize::try_from(feed.remaining)
            .unwrap_or(usize::MAX)
            .min(buf.len());
        if wanted == 0 {
            return Ok(0);
        }
        let count = feed.reader.read(&mut buf[..wanted])?;
        feed.remaining -= count as u64;
        Ok(count)
    }
}

/// Raw PCM is framed as WAV so it reaches `process_stream` exactly as a stream would. One WAV data
/// chunk tops out at 4 GiB -- about 12 hours of 48 kHz mono -- so a capture is cut into segments of
/// `segment_len` bytes, each with its own header, decoded back to back off the same channel.
fn decode_pcm_segments(
    reader: ChannelReader,
    format: PcmFormat,
    segment_len: u32,
    stop_signal: &AtomicBool,
    mut decode: impl FnMut(MediaSourceStream) -> Result<()>,
) -> Result<()> {
    let feed = Arc::new(parking_lot::Mutex::new(PcmFeed {
        reader,
        remaining: 0,
    }));
    loop {
        let segment = PcmSegment::new(Arc::clone(&feed), format, segment_len);
        decode(MediaSourceStream::new(
            Box::new(ReadOnlySource::new(segment)),
            Default::default(),
        ))?;
        let feed = feed.lock();
        // Anything short of a finished segment is the capture ending or the worker stopping.
        if stop_signal.load(Ordering::Relaxed) || feed.reader.closed || feed.remaining > 0 {
            return Ok(());
        }
    }
}

/// Where a session's bytes come from.
enum ChunkSource {
    Http(reqwest::Response),
    Device(audio_input::Capture),
}

impl ChunkSource {
    /// The next piece of the stream, or why there is none.
    async fn next_chunk(&mut self) -> std::result::Result<Bytes, String> {
        match self {
            ChunkSource::Http(response) => match response.chunk().await {
                Ok(Some(chunk)) => Ok(chunk),
                Ok(None) => Err("EOF from server".to_string()),
                Err(e) => Err(format!("chunk read error: {e}")),
            },
            ChunkSource::Device(capture) => capture
                .next_chunk()
                .await
                .map_err(|e| format!("capture error: {e:#}")),
        }
    }
}

struct Session {
    source: ChunkSource,
    content_type: Option<String>,
    /// Set for a device, whose bytes are raw samples in this format.
    pcm: Option<PcmFormat>,
}

struct OpenFailure {
    /// What the dashboard shows as the stream's last error.
    status: String,
    log: String,
}

async fn open_http(
    client: &reqwest::Client,
    stream_url: &str,
) -> std::result::Result<Session, OpenFailure> {
    let response = client
        .get(stream_url)
        .header(
            reqwest::header::ACCEPT,
            "audio/*,application/ogg;q=0.9,*/*;q=0.1",
        )
        .header(reqwest::header::CONNECTION, "keep-alive")
        .send()
        .await
        .map_err(|e| OpenFailure {
            status: format!("connect error: {e}"),
            log: format!("Failed to connect to Icecast stream: {e}"),
        })?;
    if !response.status().is_success() {
        return Err(OpenFailure {
            status: format!("unexpected status: {}", response.status()),
            log: format!("Received non-success status code {}", response.status()),
        });
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    Ok(Session {
        source: ChunkSource::Http(response),
        content_type,
        pcm: None,
    })
}

async fn open_device(entry: &str) -> std::result::Result<Session, OpenFailure> {
    match audio_input::Capture::start(entry).await {
        Ok(capture) => {
            let format = capture.format();
            info!(
                stream = %entry,
                "Capturing with {} at {} Hz, {} channel(s)",
                capture.description(),
                format.rate,
                format.channels
            );
            Ok(Session {
                source: ChunkSource::Device(capture),
                content_type: None,
                pcm: Some(format),
            })
        }
        Err(e) => {
            // The log line adds its own full stop.
            let reason = format!("{e:#}");
            let reason = reason.trim_end_matches('.');
            Err(OpenFailure {
                status: format!("device error: {reason}"),
                log: format!("Could not open local audio device: {reason}"),
            })
        }
    }
}

/// Moves a session's bytes to the decoder, ending the session when the source does.
fn spawn_pump(
    mut source: ChunkSource,
    byte_tx: crossbeam_channel::Sender<Bytes>,
    stream: String,
    monitoring: MonitoringHub,
    stop_signal: Arc<AtomicBool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut last_warn = std::time::Instant::now();

        loop {
            if stop_signal.load(Ordering::Relaxed) {
                break;
            }

            match tokio::time::timeout(stream_inactivity_timeout(), source.next_chunk()).await {
                // Every chunk of a device is whole frames, so dropping one keeps the rest aligned.
                Ok(Ok(chunk)) => match byte_tx.try_send(chunk) {
                    Ok(_) => {
                        monitoring.note_activity(&stream);
                    }
                    Err(crossbeam_channel::TrySendError::Full(_)) => {
                        if last_warn.elapsed() > std::time::Duration::from_secs(30) {
                            warn!(stream = %stream, "Decoder backpressure: dropping audio chunks to keep socket draining");
                            last_warn = std::time::Instant::now();
                        }
                    }
                    Err(crossbeam_channel::TrySendError::Disconnected(_)) => {
                        break;
                    }
                },
                Ok(Err(reason)) => {
                    if matches!(source, ChunkSource::Device(_)) {
                        warn!(stream = %stream, "Local audio capture ended: {reason}");
                    }
                    monitoring.note_error(&stream, reason);
                    break;
                }
                Err(_) => {
                    warn!(stream = %stream, "Audio stream stalled; reconnecting");
                    monitoring.note_error(&stream, "stream stalled".to_string());
                    break;
                }
            }
        }
    })
}

pub async fn run_audio_processor(
    config: Config,
    tx: TokioSender<(String, String, String, String, Duration, String)>,
    recording_state: Arc<Mutex<HashMap<String, RecordingState>>>,
    nnnn_tx: BroadcastSender<String>,
    monitoring: MonitoringHub,
    app_state: Arc<Mutex<AppState>>,
    mut reload_rx: BroadcastReceiver<Config>,
) -> Result<()> {
    let client = reqwest::Client::builder()
        .http1_only()
        .tcp_keepalive(Some(Duration::from_secs(30)))
        .pool_idle_timeout(Duration::from_secs(90))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .context("build reqwest client")?;

    let current_config = Arc::new(RwLock::new(config.clone()));
    let mut stream_tasks: HashMap<String, StreamWorkerHandle> = HashMap::new();
    for stream_url in config.icecast_stream_urls.clone() {
        if stream_tasks.contains_key(&stream_url) {
            warn!(
                stream = %stream_url,
                "Duplicate stream URL in ICECAST_STREAM_URL_ARRAY; only one worker will run for this URL."
            );
            continue;
        }

        let handle = spawn_stream_worker(
            current_config.clone(),
            stream_url.clone(),
            client.clone(),
            tx.clone(),
            recording_state.clone(),
            nnnn_tx.clone(),
            monitoring.clone(),
            app_state.clone(),
        );
        stream_tasks.insert(stream_url, handle);
    }

    let mut reload_enabled = true;
    while reload_enabled {
        match reload_rx.recv().await {
            Ok(new_config) => {
                let old_stream_urls = current_config
                    .read()
                    .expect("audio config lock poisoned")
                    .icecast_stream_urls
                    .clone();

                let old_stream_set: HashSet<String> = old_stream_urls.into_iter().collect();
                let mut new_stream_set: HashSet<String> = HashSet::new();
                for stream_url in &new_config.icecast_stream_urls {
                    if !new_stream_set.insert(stream_url.clone()) {
                        warn!(
                            stream = %stream_url,
                            "Duplicate stream URL in ICECAST_STREAM_URL_ARRAY; only one worker will run for this URL."
                        );
                    }
                }

                *current_config.write().expect("audio config lock poisoned") = new_config;

                let mut removed_count = 0usize;
                for stream_url in old_stream_set.difference(&new_stream_set) {
                    if let Some(handle) = stream_tasks.remove(stream_url) {
                        let mut handle = handle;
                        handle.stop_signal.store(true, Ordering::Relaxed);
                        match tokio::time::timeout(Duration::from_secs(5), &mut handle.task).await {
                            Ok(join_result) => {
                                if let Err(join_err) = join_result {
                                    if !join_err.is_cancelled() {
                                        warn!(
                                            stream = %stream_url,
                                            "Stream worker ended with join error while stopping: {}",
                                            join_err
                                        );
                                    }
                                }
                            }
                            Err(_) => {
                                handle.task.abort();
                                if let Err(join_err) = handle.task.await {
                                    if !join_err.is_cancelled() {
                                        warn!(
                                            stream = %stream_url,
                                            "Stream worker did not stop cleanly after timeout: {}",
                                            join_err
                                        );
                                    }
                                }
                            }
                        }
                        monitoring.remove_stream(stream_url);
                        info!(
                            stream = %stream_url,
                            "Stopped Icecast stream worker after configuration reload."
                        );
                        removed_count += 1;
                    } else {
                        monitoring.remove_stream(stream_url);
                    }
                }

                let mut added_count = 0usize;
                for stream_url in new_stream_set.difference(&old_stream_set) {
                    if stream_tasks.contains_key(stream_url) {
                        continue;
                    }
                    let handle = spawn_stream_worker(
                        current_config.clone(),
                        stream_url.clone(),
                        client.clone(),
                        tx.clone(),
                        recording_state.clone(),
                        nnnn_tx.clone(),
                        monitoring.clone(),
                        app_state.clone(),
                    );
                    stream_tasks.insert(stream_url.clone(), handle);
                    info!(
                        stream = %stream_url,
                        "Started Icecast stream worker after configuration reload."
                    );
                    added_count += 1;
                }

                if added_count > 0 || removed_count > 0 {
                    info!(
                        "Audio processor applied stream hot reload: {} added, {} removed.",
                        added_count, removed_count
                    );
                }

                info!("Audio processor loaded updated configuration.");
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                warn!(
                    "Audio processor reload channel lagged; skipped {} update(s).",
                    skipped
                );
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                warn!("Audio processor reload channel closed; keeping current configuration.");
                reload_enabled = false;
            }
        }
    }

    std::future::pending::<()>().await;
    #[allow(unreachable_code)]
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "the stream plumbing is passed down spawn_stream_worker -> run_stream_task -> process_stream unchanged"
)]
fn spawn_stream_worker(
    config: Arc<RwLock<Config>>,
    stream_url: String,
    client: reqwest::Client,
    tx: TokioSender<(String, String, String, String, Duration, String)>,
    recording_state: Arc<Mutex<HashMap<String, RecordingState>>>,
    nnnn_tx: BroadcastSender<String>,
    monitoring: MonitoringHub,
    app_state: Arc<Mutex<AppState>>,
) -> StreamWorkerHandle {
    let stop_signal = Arc::new(AtomicBool::new(false));
    let stop_signal_for_worker = Arc::clone(&stop_signal);

    let task = tokio::spawn(async move {
        let stream_for_log = stream_url.clone();
        if let Err(e) = run_stream_task(
            config,
            stream_url,
            client,
            tx,
            recording_state,
            nnnn_tx,
            monitoring,
            app_state,
            stop_signal_for_worker,
        )
        .await
        {
            error!(stream = %stream_for_log, "Stream task terminated: {e:?}");
        }
    });

    StreamWorkerHandle { stop_signal, task }
}

#[allow(
    clippy::too_many_arguments,
    reason = "see spawn_stream_worker: same argument list, one hop further down"
)]
async fn run_stream_task(
    config: Arc<RwLock<Config>>,
    stream_url: String,
    client: reqwest::Client,
    tx: TokioSender<(String, String, String, String, Duration, String)>,
    recording_state: Arc<Mutex<HashMap<String, RecordingState>>>,
    nnnn_tx: BroadcastSender<String>,
    monitoring: MonitoringHub,
    app_state: Arc<Mutex<AppState>>,
    stop_signal: Arc<AtomicBool>,
) -> Result<()> {
    let mut last_log_time = Instant::now() - Duration::from_secs(61);
    let mut last_connect_error_log = Instant::now() - Duration::from_secs(61);
    let mut connect_retry_attempt: u32 = 0;
    let mut suppressed_connect_errors: u32 = 0;
    let mut last_decode_error_log = Instant::now() - Duration::from_secs(61);
    let mut suppressed_decode_errors: u32 = 0;
    // A 200 alone proves nothing: servers that answer but never yield decodable audio would
    // otherwise reconnect (and log) every second forever.
    const HEALTHY_SESSION: Duration = Duration::from_secs(30);
    let device = audio_input::is_input_entry(&stream_url);

    loop {
        if stop_signal.load(Ordering::Relaxed) {
            break;
        }

        monitoring.note_connecting(&stream_url);
        if last_log_time.elapsed() > Duration::from_secs(60) {
            if device {
                info!(stream = %stream_url, "Opening local audio device");
            } else {
                info!(stream = %stream_url, "Connecting to Icecast stream");
            }
            last_log_time = Instant::now();
        }

        let opened = if device {
            open_device(&stream_url).await
        } else {
            open_http(&client, &stream_url).await
        };
        if stop_signal.load(Ordering::Relaxed) {
            break;
        }
        let session = match opened {
            Ok(session) => session,
            Err(failure) => {
                connect_retry_attempt = connect_retry_attempt.saturating_add(1);
                let retry_delay_secs = (1u64 << connect_retry_attempt.min(6)).min(60);
                if last_connect_error_log.elapsed() > Duration::from_secs(60) {
                    error!(
                        stream = %stream_url,
                        retry_in_secs = retry_delay_secs,
                        attempt = connect_retry_attempt,
                        suppressed_errors = suppressed_connect_errors,
                        "{}. Retrying with exponential backoff.",
                        failure.log
                    );
                    last_connect_error_log = Instant::now();
                    suppressed_connect_errors = 0;
                } else {
                    suppressed_connect_errors = suppressed_connect_errors.saturating_add(1);
                }
                monitoring.note_error(&stream_url, failure.status);
                tokio::time::sleep(Duration::from_secs(retry_delay_secs)).await;
                continue;
            }
        };

        let session_started = Instant::now();
        monitoring.note_connected(&stream_url);
        let Session {
            source,
            content_type,
            pcm,
        } = session;

        let (byte_tx, byte_rx) = crossbeam_channel::bounded::<Bytes>(256);
        let pump = spawn_pump(
            source,
            byte_tx,
            stream_url.clone(),
            monitoring.clone(),
            Arc::clone(&stop_signal),
        );

        let tx_clone = tx.clone();
        let recording_state_clone = recording_state.clone();
        let nnnn_tx_clone = nnnn_tx.clone();
        let config_for_decode = config.clone();
        let stream_for_decode = stream_url.clone();
        let stop_signal_for_decode = Arc::clone(&stop_signal);
        let app_state_for_decode = app_state.clone();
        let monitoring_for_decode = monitoring.clone();
        let decoding_task = tokio::task::spawn_blocking(move || {
            let reader = ChannelReader::new(byte_rx);
            let decode = |mss: MediaSourceStream| {
                process_stream(
                    mss,
                    content_type.clone(),
                    &config_for_decode,
                    &tx_clone,
                    &recording_state_clone,
                    &nnnn_tx_clone,
                    &stream_for_decode,
                    &stop_signal_for_decode,
                    &app_state_for_decode,
                    &monitoring_for_decode,
                )
            };
            match pcm {
                Some(format) => decode_pcm_segments(
                    reader,
                    format,
                    format.max_wav_data_len(),
                    &stop_signal_for_decode,
                    decode,
                ),
                None => decode(MediaSourceStream::new(
                    Box::new(ReadOnlySource::new(reader)),
                    Default::default(),
                )),
            }
        });
        let decode_result = decoding_task.await;
        // Ends a capture now rather than at its next chunk, and closes a socket left open.
        pump.abort();
        let decode_result = decode_result?;
        if stop_signal.load(Ordering::Relaxed) {
            break;
        }
        let healthy = session_started.elapsed() >= HEALTHY_SESSION;
        if healthy {
            connect_retry_attempt = 0;
            suppressed_connect_errors = 0;
            last_connect_error_log = Instant::now() - Duration::from_secs(61);
        } else {
            connect_retry_attempt = connect_retry_attempt.saturating_add(1);
        }
        let retry_delay_secs = if healthy {
            1
        } else {
            (1u64 << connect_retry_attempt.min(6)).min(60)
        };
        if let Err(e) = decode_result {
            monitoring.note_error(&stream_url, format!("decode error: {e}"));
            if last_decode_error_log.elapsed() > Duration::from_secs(60) {
                error!(
                    stream = %stream_url,
                    retry_in_secs = retry_delay_secs,
                    attempt = connect_retry_attempt,
                    suppressed_errors = suppressed_decode_errors,
                    "Error processing audio stream: {}. Reconnecting...",
                    e
                );
                last_decode_error_log = Instant::now();
                suppressed_decode_errors = 0;
            } else {
                suppressed_decode_errors = suppressed_decode_errors.saturating_add(1);
            }
        }
        monitoring.note_disconnected(&stream_url);
        tokio::time::sleep(Duration::from_secs(retry_delay_secs)).await;
    }

    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "see spawn_stream_worker: same argument list, borrowed rather than owned"
)]
fn process_stream(
    mss: MediaSourceStream,
    content_type: Option<String>,
    config: &Arc<RwLock<Config>>,
    tx: &TokioSender<(String, String, String, String, Duration, String)>,
    recording_state: &Arc<Mutex<HashMap<String, RecordingState>>>,
    nnnn_tx: &BroadcastSender<String>,
    stream_label: &str,
    stop_signal: &Arc<AtomicBool>,
    app_state: &Arc<Mutex<AppState>>,
    monitoring: &MonitoringHub,
) -> Result<()> {
    let runtime = tokio::runtime::Handle::current();

    let mut hint = Hint::new();
    if let Some(ct) = content_type {
        if ct.contains("audio/mpeg") {
            hint.with_extension("mp3");
        }
    }
    let fmt_opts = FormatOptions {
        enable_gapless: true,
        ..Default::default()
    };
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &fmt_opts, &MetadataOptions::default())
        .context("Unsupported format")?;
    let mut format = probed.format;

    let track = format
        .default_track()
        .ok_or_else(|| anyhow!("No default track found"))?;
    let mut track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .context("Failed to make decoder")?;

    let mut same_receiver = SameReceiverBuilder::new(TARGET_SAMPLE_RATE).build();
    let mut resampler: Option<SincFixedIn<f32>> = None;
    let mut current_input_rate: Option<u32> = None;
    let mut audio_buffer: Vec<f32> = Vec::new();
    let mut tone_detector = NwrToneDetector::new(f64::from(TARGET_SAMPLE_RATE), NWR_TONE_FREQ_HZ);
    let mut tone_sustain =
        ToneSustain::new(TARGET_SAMPLE_RATE, NWR_TONE_MIN_DURATION, NWR_TONE_MAX_GAP);
    let mut tone_rearm_until: Option<std::time::Instant> = None;
    if config
        .read()
        .expect("audio config lock poisoned")
        .stream_is_nwr(stream_label)
    {
        info!(stream = %stream_label, "Watching for the 1050 Hz NOAA Weather Radio tone");
    } else {
        info!(
            stream = %stream_label,
            "Not marked as NOAA Weather Radio, so the 1050 Hz tone is ignored on this stream"
        );
    }
    let mut same_tone_suppression_until: Option<std::time::Instant> = None;
    let mut current_same_header: Option<String> = None;
    const MAX_CONSECUTIVE_DECODE_ERRORS: u32 = 8;
    let mut consecutive_decode_errors: u32 = 0;

    loop {
        if stop_signal.load(Ordering::Relaxed) {
            break;
        }

        let packet = match format.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::ResetRequired) => {
                if let Some(new_track) = format.default_track() {
                    track_id = new_track.id;
                    decoder = symphonia::default::get_codecs()
                        .make(&new_track.codec_params, &DecoderOptions::default())
                        .context("Failed to rebuild decoder after ResetRequired")?;
                }
                current_input_rate = None;
                resampler = None;
                audio_buffer.clear();
                continue;
            }
            Err(SymphoniaError::IoError(_)) => break,
            Err(e) => return Err(anyhow!("Packet error: {e}")),
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded) => {
                consecutive_decode_errors = 0;

                if decoded.frames() == 0 {
                    continue;
                }
                let spec = *decoded.spec();

                if current_input_rate != Some(spec.rate) {
                    current_input_rate = Some(spec.rate);
                    use rubato::{
                        SincInterpolationParameters, SincInterpolationType, WindowFunction,
                    };
                    if current_input_rate.unwrap() == TARGET_SAMPLE_RATE {
                        resampler = Some(
                            SincFixedIn::new(
                                TARGET_SAMPLE_RATE as f64 / spec.rate as f64,
                                2.0,
                                SincInterpolationParameters {
                                    sinc_len: 256,
                                    f_cutoff: 0.95,
                                    interpolation: SincInterpolationType::Linear,
                                    oversampling_factor: 256,
                                    window: WindowFunction::BlackmanHarris2,
                                },
                                CHUNK_SIZE,
                                1,
                            )
                            .expect("failed to create resampler"),
                        );
                    } else {
                        info!(
                            stream = %stream_label,
                            "Stream detected with sample rate {}. Resampling to {}.",
                            spec.rate,
                            TARGET_SAMPLE_RATE
                        );
                        resampler = Some(
                            SincFixedIn::new(
                                TARGET_SAMPLE_RATE as f64 / spec.rate as f64,
                                2.0,
                                SincInterpolationParameters {
                                    sinc_len: 256,
                                    f_cutoff: 0.95,
                                    interpolation: SincInterpolationType::Linear,
                                    oversampling_factor: 256,
                                    window: WindowFunction::BlackmanHarris2,
                                },
                                CHUNK_SIZE,
                                1,
                            )
                            .expect("failed to create resampler"),
                        );
                    }
                }
                let rs = resampler
                    .as_mut()
                    .expect("resampler must be initialized when decoding begins");

                let mut mono_samples = vec![0.0f32; decoded.frames()];
                let mut sample_buf = SampleBuffer::<f32>::new(decoded.frames() as u64, spec);
                sample_buf.copy_interleaved_ref(decoded);
                for (i, frame) in sample_buf
                    .samples()
                    .chunks_exact(spec.channels.count())
                    .enumerate()
                {
                    mono_samples[i] = frame.iter().sum::<f32>() / frame.len() as f32;
                }
                audio_buffer.extend_from_slice(&mono_samples);

                while audio_buffer.len() >= CHUNK_SIZE {
                    if stop_signal.load(Ordering::Relaxed) {
                        break;
                    }

                    let chunk_to_process = audio_buffer[..CHUNK_SIZE].to_vec();
                    let resampled = rs.process(&[chunk_to_process], None)?;
                    let samples_f32 = resampled[0].clone();
                    // Read per chunk rather than once: a stream keeps running across a reload, so
                    // this is what makes a stream marked or unmarked take effect without one.
                    let nwr_stream = config
                        .read()
                        .expect("audio config lock poisoned")
                        .stream_is_nwr(stream_label);
                    let tone_present = nwr_stream && tone_detector.process(&samples_f32);

                    if let Some(audio_tx) = {
                        let recorder = recording_state.blocking_lock();
                        recorder
                            .get(stream_label)
                            .map(|state| state.audio_tx.clone())
                    } {
                        if let Err(TrySendError::Closed(_)) = audio_tx.try_send(samples_f32.clone())
                        {
                            warn!(
                                stream = %stream_label,
                                "Recording task channel closed unexpectedly."
                            );
                        }
                    }

                    let now = std::time::Instant::now();
                    for msg in same_receiver.iter_messages(samples_f32.iter().copied()) {
                        match msg {
                            SameMessage::StartOfMessage(header) => {
                                same_tone_suppression_until =
                                    Some(now + SAME_TONE_SUPPRESSION_DURATION);
                                let event = header.event_str().to_string();
                                let locations =
                                    header.location_str_iter().collect::<Vec<_>>().join(", ");
                                let originator = header.originator_str().to_string();
                                let raw_header = header.as_str().to_string();
                                current_same_header = Some(raw_header.clone());
                                let purge_time = header.valid_duration();
                                let std_purge_time =
                                    Duration::from_secs(purge_time.num_seconds().max(0) as u64);
                                if let Err(e) = runtime.block_on(tx.send((
                                    event,
                                    locations,
                                    originator,
                                    raw_header,
                                    std_purge_time,
                                    stream_label.to_string(),
                                ))) {
                                    error!(stream = %stream_label, "Failed to send decoded data: {}", e);
                                }
                            }
                            SameMessage::EndOfMessage => {
                                same_tone_suppression_until = None;
                                current_same_header = None;
                                info!(stream = %stream_label, "NNNN (End of Message) detected");
                                if let Err(e) = nnnn_tx.send(stream_label.to_string()) {
                                    error!(stream = %stream_label, "Failed to broadcast NNNN signal: {}", e);
                                }
                            }
                        }
                    }

                    let same_suppression_active = match same_tone_suppression_until {
                        Some(deadline) if now < deadline => true,
                        Some(_) => {
                            same_tone_suppression_until = None;
                            false
                        }
                        None => false,
                    };
                    let tone_rearm_ready = match tone_rearm_until {
                        Some(ready_at) => now >= ready_at,
                        None => true,
                    };
                    if same_suppression_active || !tone_rearm_ready || !nwr_stream {
                        tone_sustain.reset();
                    } else {
                        tone_sustain.update(tone_present, samples_f32.len());
                    }

                    if nwr_stream
                        && !same_suppression_active
                        && tone_rearm_ready
                        && tone_sustain.is_satisfied()
                    {
                        let tone_recording = {
                            let mut recorder = recording_state.blocking_lock();
                            if !recorder.contains_key(stream_label) {
                                let julian_timestamp = Utc::now().format("%j%H%M").to_string();
                                let full_timestamp =
                                    Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
                                let config_snapshot =
                                    config.read().expect("audio config lock poisoned").clone();
                                let tone_header = nwr_tone_header_for_recording(
                                    current_same_header.as_deref(),
                                    &julian_timestamp,
                                );
                                match recording::start_encoding_task_with_timestamp(
                                    &config_snapshot,
                                    &tone_header,
                                    stream_label,
                                    Some(&full_timestamp),
                                ) {
                                    Ok((handle, new_state)) => {
                                        let output_path = new_state.output_path.clone();
                                        recorder.insert(stream_label.to_string(), new_state);
                                        Some((handle, output_path))
                                    }
                                    Err(e) => {
                                        warn!(
                                            stream = %stream_label,
                                            "Failed to start 1050 Hz tone recording: {}",
                                            e
                                        );
                                        None
                                    }
                                }
                            } else {
                                None
                            }
                        };

                        if let Some((handle, output_path)) = tone_recording {
                            tone_sustain.reset();
                            tone_rearm_until = Some(now + NWR_TONE_RECORDING_DURATION);
                            info!(
                                stream = %stream_label,
                                "Detected 1050 Hz tone. Recording for {} seconds.",
                                NWR_TONE_RECORDING_DURATION.as_secs()
                            );

                            let recording_state_for_timeout = Arc::clone(recording_state);
                            let stream_for_timeout = stream_label.to_string();
                            let (config_for_relay, filters_for_relay) = {
                                let config_snapshot =
                                    config.read().expect("audio config lock poisoned").clone();
                                let filters = config_snapshot.filters.clone();
                                (config_snapshot, filters)
                            };
                            let same_header_for_relay = current_same_header.clone();
                            let app_state_for_tone = Arc::clone(app_state);
                            let monitoring_for_tone = monitoring.clone();
                            runtime.spawn(async move {
                                tokio::time::sleep(NWR_TONE_RECORDING_DURATION).await;

                                let stopped = {
                                    let mut recorder = recording_state_for_timeout.lock().await;
                                    if recorder
                                        .get(&stream_for_timeout)
                                        .is_some_and(|state| state.output_path == output_path)
                                    {
                                        if let Some(RecordingState { audio_tx, .. }) = recorder
                                            .remove(&stream_for_timeout)
                                        {
                                            drop(audio_tx);
                                            true
                                        } else {
                                            false
                                        }
                                    } else {
                                        false
                                    }
                                };

                                if stopped {
                                    info!(
                                        stream = %stream_for_timeout,
                                        "1050 Hz tone recording window ended after {} seconds.",
                                        NWR_TONE_RECORDING_DURATION.as_secs()
                                    );
                                }

                                match handle.await {
                                    Ok(Ok(())) => {}
                                    Ok(Err(e)) => warn!(
                                        stream = %stream_for_timeout,
                                        "1050 Hz recording task failed: {}",
                                        e
                                    ),
                                    Err(e) => warn!(
                                        stream = %stream_for_timeout,
                                        "1050 Hz recording task join error: {}",
                                        e
                                    ),
                                }

                                let julian_timestamp = Utc::now().format("%j%H%M").to_string();

                                let raw_header = nwr_tone_header_for_recording(
                                    same_header_for_relay.as_deref(),
                                    &julian_timestamp,
                                );

                                let parsed_header =
                                    crate::e2t_ng::parse_header_json(&raw_header)
                                    .ok()
                                    .and_then(|json| {
                                        serde_json::from_str::<crate::e2t_ng::ParsedEasSerialized>(
                                            &json,
                                        )
                                        .ok()
                                    });
                                let tone_event_code = parsed_header
                                    .as_ref()
                                    .map(|parsed| parsed.event_code.clone())
                                    .unwrap_or_else(|| "??W".to_string());
                                let tone_details = format!(
                                    "Detected 1050 Hz NOAA Weather Radio tone on stream {}.",
                                    stream_for_timeout
                                );
                                let tone_alert = ActiveAlert::new(
                                    EasAlertData {
                                        eas_text: tone_details.clone(),
                                        event_text: "1050".to_string(),
                                        event_code: tone_event_code,
                                        fips: vec!["000000".to_string()],
                                        locations: "Unknown".to_string(),
                                        originator: "WXR".to_string(),
                                        description: None,
                                        instructions: None,
                                        parsed_header,
                                    },
                                    raw_header.clone(),
                                    Duration::from_secs(15 * 60),
                                )
                                .with_source_stream_url(stream_for_timeout.clone());

                                send_alert_webhook(
                                    &stream_for_timeout,
                                    &tone_alert,
                                    &tone_details,
                                    Some(&raw_header),
                                    Some(output_path.clone()),
                                )
                                .await;

                                crate::alert_stream::enqueue_alert_audio(output_path.clone());

                                {
                                    let active_snapshot = {
                                        let mut app_state_guard =
                                            app_state_for_tone.lock().await;
                                        let now_utc = Utc::now();
                                        app_state_guard.active_alerts.retain(|existing| {
                                            existing.expires_at > now_utc
                                                && existing.raw_header != raw_header
                                        });
                                        app_state_guard.active_alerts.push(tone_alert.clone());

                                        if let Err(e) = crate::alerts::update_alert_files(
                                            &config_for_relay.shared_state_dir,
                                            &app_state_guard,
                                        )
                                        .await
                                        {
                                            error!(
                                                stream = %stream_for_timeout,
                                                "Failed to update alert files for 1050 Hz tone: {}",
                                                e
                                            );
                                        }

                                        app_state_guard.active_alerts.clone()
                                    };
                                    monitoring_for_tone.broadcast_alerts(
                                        active_snapshot,
                                        Some(stream_for_timeout.as_str()),
                                        Some(tone_alert.data.event_code.as_str()),
                                    );
                                }

                                {
                                    let received_at = Utc::now();
                                    let local_time = received_at.with_timezone(&config_for_relay.timezone);
                                    let timestamp = local_time.format("%Y-%m-%d %l:%M:%S %p");
                                    let log_line = format!(
                                        "{}: {} (Received @ {})\n\n",
                                        raw_header, tone_details, timestamp
                                    );

                                    match OpenOptions::new()
                                        .create(true)
                                        .append(true)
                                        .open(&config_for_relay.dedicated_alert_log_file)
                                        .await
                                    {
                                        Ok(mut file) => {
                                            if let Err(e) = file.write_all(log_line.as_bytes()).await {
                                                warn!(
                                                    stream = %stream_for_timeout,
                                                    "Failed to write 1050 Hz tone to dedicated alert log: {}",
                                                    e
                                                );
                                            }
                                        }
                                        Err(e) => {
                                            warn!(
                                                stream = %stream_for_timeout,
                                                "Failed to open dedicated alert log for 1050 Hz tone: {}",
                                                e
                                            );
                                        }
                                    }
                                }

                                if config_for_relay.should_relay
                                    && (config_for_relay.should_relay_icecast
                                        || config_for_relay.should_relay_dasdec)
                                {
                                    let relay_state =
                                        match RelayState::new(config_for_relay).await {
                                            Ok(state) => state,
                                            Err(err) => {
                                                warn!(
                                                    stream = %stream_for_timeout,
                                                    "Skipping 1050 Hz relay due to configuration error: {:?}",
                                                    err
                                                );
                                                return;
                                            }
                                        };

                                    if let Err(err) = relay_state
                                        .start_relay(
                                            "??W",
                                            filters_for_relay.as_slice(),
                                            &output_path,
                                            Some(stream_for_timeout.as_str()),
                                            &raw_header,
                                        )
                                        .await
                                    {
                                        warn!(
                                            stream = %stream_for_timeout,
                                            "1050 Hz relay failed: {:?}",
                                            err
                                        );
                                    }
                                }
                            });
                        }
                    }
                    audio_buffer.drain(..CHUNK_SIZE);
                }
            }
            Err(e) => {
                consecutive_decode_errors = consecutive_decode_errors.saturating_add(1);
                if consecutive_decode_errors >= MAX_CONSECUTIVE_DECODE_ERRORS {
                    return Err(anyhow!(
                        "Too many consecutive decode errors ({}). Dropping stream for reconnect. Last decode error: {}",
                        consecutive_decode_errors,
                        e
                    ));
                }
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm_bytes(samples: &[i16]) -> Vec<u8> {
        samples
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect()
    }

    fn decode_all(mss: MediaSourceStream) -> Vec<i16> {
        let probed = symphonia::default::get_probe()
            .format(
                &Hint::new(),
                mss,
                &FormatOptions::default(),
                &MetadataOptions::default(),
            )
            .expect("a segment probes as WAV");
        let mut format = probed.format;
        let track = format.default_track().expect("track");
        let mut decoder = symphonia::default::get_codecs()
            .make(&track.codec_params, &DecoderOptions::default())
            .expect("decoder");
        let mut samples = Vec::new();
        while let Ok(packet) = format.next_packet() {
            let decoded = decoder.decode(&packet).expect("decode");
            let mut buffer = SampleBuffer::<i16>::new(decoded.capacity() as u64, *decoded.spec());
            buffer.copy_interleaved_ref(decoded);
            samples.extend_from_slice(buffer.samples());
        }
        samples
    }

    #[test]
    fn pcm_segments_hand_on_every_sample_across_their_boundaries() {
        let format = PcmFormat {
            rate: 48_000,
            channels: 2,
        };
        let frames_per_segment = 7_000usize;
        let samples: Vec<i16> = (0..frames_per_segment * 4 * 2)
            .map(|i| (i % 65_536) as u16 as i16)
            .collect();
        let (byte_tx, byte_rx) = crossbeam_channel::unbounded();
        // Chunk edges that fall mid-sample and mid-frame.
        for chunk in pcm_bytes(&samples).chunks(1_237) {
            byte_tx.send(Bytes::copy_from_slice(chunk)).expect("send");
        }
        drop(byte_tx);

        let stop = AtomicBool::new(false);
        let mut decoded = Vec::new();
        let mut segments = 0;
        decode_pcm_segments(
            ChannelReader::new(byte_rx),
            format,
            (frames_per_segment * format.frame_bytes()) as u32,
            &stop,
            |mss| {
                segments += 1;
                decoded.extend(decode_all(mss));
                Ok(())
            },
        )
        .expect("segments decode");

        assert_eq!(decoded.len(), samples.len());
        assert!(decoded == samples, "a sample was lost or moved");
        // Four full segments, then one that finds the capture over.
        assert_eq!(segments, 5);
    }

    #[test]
    fn a_stopped_worker_starts_no_further_segment() {
        let format = PcmFormat {
            rate: 48_000,
            channels: 1,
        };
        let (byte_tx, byte_rx) = crossbeam_channel::unbounded();
        byte_tx
            .send(Bytes::from(pcm_bytes(&[1i16; 400])))
            .expect("send");
        let stop = AtomicBool::new(true);
        let mut segments = 0;
        decode_pcm_segments(ChannelReader::new(byte_rx), format, 200, &stop, |mss| {
            segments += 1;
            decode_all(mss);
            Ok(())
        })
        .expect("segments decode");
        assert_eq!(segments, 1);
    }

    /// What a device capture feeds `process_stream`: raw 48 kHz mono PCM framed by
    /// `decode_pcm_segments`. The SAME header in it has to come out the other end.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_same_header_in_captured_pcm_is_decoded() {
        let header = "ZCZC-WXR-RWT-031055+0015-1231645-KWO35-";
        let mut samples = crate::header::generate_silence_for_duration(48_000, 0.5);
        samples.extend(
            crate::header::generate_same_header_samples(header, 48_000, 0.8).expect("header"),
        );
        samples.extend(crate::header::generate_silence_for_duration(48_000, 1.0));

        let (byte_tx, byte_rx) = crossbeam_channel::unbounded();
        for chunk in pcm_bytes(&samples).chunks(4_096) {
            byte_tx.send(Bytes::copy_from_slice(chunk)).expect("send");
        }
        drop(byte_tx);

        let app_state = {
            let _guard = crate::filter::GLOBAL_FILTER_TEST_LOCK
                .lock()
                .expect("global filter lock");
            Arc::new(Mutex::new(AppState::new(Vec::new())))
        };
        let config = Arc::new(RwLock::new(Config::safe_internal_defaults()));
        let (alert_tx, mut alert_rx) = tokio::sync::mpsc::channel(4);
        let recording_state = Arc::new(Mutex::new(HashMap::new()));
        let (nnnn_tx, _nnnn_rx) = tokio::sync::broadcast::channel(4);
        let monitoring = MonitoringHub::new(16, Duration::from_secs(120));
        let stop = Arc::new(AtomicBool::new(false));
        let label = "input://pulse/test_sink.monitor";

        let format = PcmFormat {
            rate: 48_000,
            channels: 1,
        };
        tokio::task::spawn_blocking(move || {
            decode_pcm_segments(
                ChannelReader::new(byte_rx),
                format,
                format.max_wav_data_len(),
                &stop,
                |mss| {
                    process_stream(
                        mss,
                        None,
                        &config,
                        &alert_tx,
                        &recording_state,
                        &nnnn_tx,
                        label,
                        &stop,
                        &app_state,
                        &monitoring,
                    )
                },
            )
        })
        .await
        .expect("decode task")
        .expect("decode");

        let (event, _, originator, raw_header, _, stream) =
            alert_rx.try_recv().expect("the header was decoded");
        assert_eq!(event, "RWT");
        assert_eq!(originator, "WXR");
        assert!(
            raw_header.starts_with("ZCZC-WXR-RWT-031055+0015-"),
            "{raw_header}"
        );
        assert_eq!(stream, label);
    }
}
