//! Local audio devices as monitored sources.
//!
//! A device is a stream entry like any other, written `input://<backend>/<device name>`, so
//! nicknames, NOAA Weather Radio marks, filters, recordings and the dashboard all key on that
//! string unchanged. `audio::run_stream_task` opens one with [`Capture::start`] in place of an HTTP
//! request. A capture yields 16-bit little-endian PCM in its [`PcmFormat`], which `audio` frames as
//! WAV ([`wav_header`]) so the same symphonia pipeline decodes it.
//!
//! - `pulse`: Linux, PulseAudio or PipeWire source names, `<sink>.monitor` for an output. Captured
//!   with `parec`, else `pw-record`, else ffmpeg's `pulse` input; listed with `pactl`, else
//!   `ffmpeg -sources pulse`.
//! - `avfoundation`: macOS inputs, through ffmpeg. An output is recorded through a loopback driver
//!   such as BlackHole, which shows up as an input.
//! - `wasapi` / `wasapi-loopback`: Windows inputs and outputs, through cpal.

use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};
use tokio::task::JoinHandle;

pub const SCHEME: &str = "input://";

/// What the command-line backends are asked for, so `process_stream` has nothing to resample.
const CAPTURE_RATE: u32 = 48_000;
const CLIENT_NAME: &str = "EAS Listener";
const LIST_TIMEOUT: Duration = Duration::from_secs(5);
/// A device that is missing makes the capture tool exit before it delivers anything, so a capture
/// only counts as open once audio has arrived.
const FIRST_AUDIO_TIMEOUT: Duration = Duration::from_secs(10);
const READ_SIZE: usize = 8192;
/// Without these, PipeWire's Pulse server quietly records the default source in place of a device
/// that is missing or gets unplugged. PulseAudio itself ignores them and fails on its own.
const PIPEWIRE_NO_FALLBACK: &str = "node.dont-fallback=true node.dont-reconnect=true";

pub const DOCKER_REASON: &str = "Local audio input is not supported in Docker: the container has \
     no access to the host's sound devices. Run the standalone listener on the machine the device \
     is attached to, or send the audio to the container as a stream.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    Pulse,
    AvFoundation,
    Wasapi,
    WasapiLoopback,
}

impl Backend {
    const ALL: [Backend; 4] = [
        Backend::Pulse,
        Backend::AvFoundation,
        Backend::Wasapi,
        Backend::WasapiLoopback,
    ];

    pub fn tag(self) -> &'static str {
        match self {
            Backend::Pulse => "pulse",
            Backend::AvFoundation => "avfoundation",
            Backend::Wasapi => "wasapi",
            Backend::WasapiLoopback => "wasapi-loopback",
        }
    }

    /// The operating system the backend exists on, as `std::env::consts::OS` names it.
    fn os(self) -> &'static str {
        match self {
            Backend::Pulse => "linux",
            Backend::AvFoundation => "macos",
            Backend::Wasapi | Backend::WasapiLoopback => "windows",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRef {
    pub backend: Backend,
    pub name: String,
}

impl DeviceRef {
    pub fn entry(&self) -> String {
        format!("{SCHEME}{}/{}", self.backend.tag(), self.name)
    }
}

pub fn is_input_entry(entry: &str) -> bool {
    entry
        .get(..SCHEME.len())
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case(SCHEME))
}

/// The device name is everything after the backend, verbatim: spaces, brackets and further
/// slashes are part of it.
pub fn parse(entry: &str) -> Result<DeviceRef> {
    if !is_input_entry(entry) {
        bail!("{entry} is not an {SCHEME} entry");
    }
    let rest = &entry[SCHEME.len()..];
    let (tag, name) = rest.split_once('/').unwrap_or((rest, ""));
    let backend = Backend::ALL
        .into_iter()
        .find(|backend| backend.tag().eq_ignore_ascii_case(tag))
        .ok_or_else(|| {
            anyhow!(
                "{entry}: unknown audio backend \"{tag}\"; use pulse, avfoundation, wasapi or \
                 wasapi-loopback"
            )
        })?;
    if name.trim().is_empty() {
        bail!(
            "{entry}: the device name is missing; write {SCHEME}{}/<device name>",
            backend.tag()
        );
    }
    Ok(DeviceRef {
        backend,
        name: name.to_string(),
    })
}

fn in_image() -> bool {
    std::env::var_os("EAS_IMAGE_VARIANT").is_some()
}

/// Why capture cannot run here -- from `backend`, or at all when `backend` is `None`.
fn refusal(backend: Option<Backend>, in_image: bool, os: &str) -> Option<String> {
    if in_image {
        return Some(DOCKER_REASON.to_string());
    }
    if !matches!(os, "linux" | "macos" | "windows") {
        return Some(format!("Local audio input is not supported on {os}."));
    }
    let backend = backend?;
    (backend.os() != os).then(|| {
        format!(
            "{} devices exist only on {}, and this listener runs on {os}.",
            backend.tag(),
            backend.os()
        )
    })
}

// ----- listing -----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Input,
    Output,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Device {
    pub name: String,
    pub kind: DeviceKind,
    /// The exact string to add to the stream list.
    pub entry: String,
}

impl Device {
    fn new(backend: Backend, id: &str, name: &str, kind: DeviceKind) -> Self {
        Self {
            name: name.to_string(),
            kind,
            entry: DeviceRef {
                backend,
                name: id.to_string(),
            }
            .entry(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub platform: &'static str,
    /// What captures on this machine: a program, or Windows' audio API.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture: Option<String>,
    pub devices: Vec<Device>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Listing {
    fn unavailable(reason: String) -> Self {
        Self {
            available: false,
            reason: Some(reason),
            platform: std::env::consts::OS,
            capture: None,
            devices: Vec::new(),
            note: None,
        }
    }
}

/// Every device this machine can capture from, for `GET /api/audio-devices`.
pub async fn list() -> Listing {
    let os = std::env::consts::OS;
    if let Some(reason) = refusal(None, in_image(), os) {
        return Listing::unavailable(reason);
    }
    let (devices, capture, note) = match os {
        "linux" => (
            list_pulse().await,
            PulseTool::detect().name().to_string(),
            "An output is captured through its monitor source.",
        ),
        "macos" => (
            list_avfoundation().await,
            "ffmpeg (avfoundation)".to_string(),
            "macOS cannot capture an output directly. Install a loopback driver such as \
             BlackHole, send the output to it, and add it here as an input.",
        ),
        _ => (
            list_wasapi().await,
            "WASAPI".to_string(),
            "An output is captured in loopback: what plays through it is what is monitored.",
        ),
    };
    match devices {
        Ok(mut devices) => {
            devices.sort_by_key(|device| device.kind == DeviceKind::Output);
            Listing {
                available: true,
                reason: None,
                platform: os,
                capture: Some(capture),
                devices,
                note: Some(note.to_string()),
            }
        }
        Err(err) => Listing::unavailable(format!("Could not list audio devices: {err:#}")),
    }
}

async fn list_pulse() -> Result<Vec<Device>> {
    if let Some(pactl) = on_path("pactl") {
        // `-f json` arrived in pactl 16; older ones reject it and get the short listing.
        if let Ok(output) = run_for_output(&pactl, &["-f", "json", "list", "sources"], true).await {
            if output.status.success() {
                if let Some(devices) = parse_pactl_json(&output.stdout) {
                    return Ok(devices);
                }
            }
        }
        let output = run_for_output(&pactl, &["list", "short", "sources"], true).await?;
        if !output.status.success() {
            bail!(
                "pactl could not list sources: {}",
                first_lines(&output.stderr)
            );
        }
        return Ok(parse_pactl_short(&String::from_utf8_lossy(&output.stdout)));
    }

    let ffmpeg = crate::components::ffmpeg();
    let output = run_for_output(&ffmpeg, &["-hide_banner", "-sources", "pulse"], true).await?;
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let devices = parse_ffmpeg_pulse_sources(&text);
    if devices.is_empty() && !output.status.success() {
        bail!(
            "pactl is not installed and {} could not list sources: {}",
            ffmpeg.display(),
            first_lines(&output.stderr)
        );
    }
    Ok(devices)
}

fn pulse_kind(name: &str, class: Option<&str>) -> DeviceKind {
    if class == Some("monitor") || name.ends_with(".monitor") {
        DeviceKind::Output
    } else {
        DeviceKind::Input
    }
}

fn parse_pactl_json(stdout: &[u8]) -> Option<Vec<Device>> {
    let sources: Vec<Value> = serde_json::from_slice(stdout).ok()?;
    Some(
        sources
            .iter()
            .filter_map(|source| {
                let name = source.get("name")?.as_str()?;
                let description = source
                    .get("description")
                    .and_then(Value::as_str)
                    .filter(|text| !text.trim().is_empty())
                    .unwrap_or(name);
                let class = source
                    .pointer("/properties/device.class")
                    .and_then(Value::as_str);
                Some(Device::new(
                    Backend::Pulse,
                    name,
                    description,
                    pulse_kind(name, class),
                ))
            })
            .collect(),
    )
}

fn parse_pactl_short(text: &str) -> Vec<Device> {
    text.lines()
        .filter_map(|line| line.split('\t').nth(1))
        .filter(|name| !name.is_empty())
        .map(|name| Device::new(Backend::Pulse, name, name, pulse_kind(name, None)))
        .collect()
}

/// `* <name> [<description>] (<media types>)`, the `*` marking the default.
fn parse_ffmpeg_pulse_sources(text: &str) -> Vec<Device> {
    text.lines()
        .filter_map(|line| {
            let line = line
                .strip_prefix("* ")
                .or_else(|| line.strip_prefix("  "))?;
            let (name, rest) = line.split_once(" [")?;
            let description = rest.rsplit_once("] (").map_or(rest, |(text, _)| text);
            (!name.is_empty() && !name.contains(char::is_whitespace))
                .then(|| Device::new(Backend::Pulse, name, description, pulse_kind(name, None)))
        })
        .collect()
}

async fn list_avfoundation() -> Result<Vec<Device>> {
    let ffmpeg = crate::components::ffmpeg();
    // ffmpeg lists the devices and then fails, having been given no input to open.
    let output = run_for_output(
        &ffmpeg,
        &[
            "-hide_banner",
            "-f",
            "avfoundation",
            "-list_devices",
            "true",
            "-i",
            "",
        ],
        false,
    )
    .await?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    let devices = parse_avfoundation_devices(&stderr);
    if devices.is_empty() && stderr.contains("Unknown input format") {
        bail!(
            "{} was built without avfoundation; Homebrew's ffmpeg has it",
            ffmpeg.display()
        );
    }
    Ok(devices)
}

/// The lines after `AVFoundation audio devices:`, each `[AVFoundation indev @ 0x...] [<n>] <name>`.
fn parse_avfoundation_devices(stderr: &str) -> Vec<Device> {
    let mut audio = false;
    let mut devices = Vec::new();
    for line in stderr.lines() {
        if line.contains("AVFoundation audio devices:") {
            audio = true;
            continue;
        }
        if line.contains("AVFoundation video devices:") {
            audio = false;
            continue;
        }
        if !audio {
            continue;
        }
        let Some((index, name)) = line
            .split_once("] [")
            .and_then(|(_, rest)| rest.split_once("] "))
        else {
            continue;
        };
        if index.parse::<u32>().is_ok() && !name.trim().is_empty() {
            devices.push(Device::new(
                Backend::AvFoundation,
                name,
                name,
                DeviceKind::Input,
            ));
        }
    }
    devices
}

#[cfg(windows)]
async fn list_wasapi() -> Result<Vec<Device>> {
    tokio::task::spawn_blocking(wasapi::list)
        .await
        .context("the WASAPI listing task failed")?
}

#[cfg(not(windows))]
async fn list_wasapi() -> Result<Vec<Device>> {
    bail!("WASAPI exists only on Windows")
}

fn on_path(name: &str) -> Option<PathBuf> {
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(&file))
        .find(|path| path.is_file())
}

/// A system service has no `XDG_RUNTIME_DIR`, which is how the Pulse tools find the account's
/// sound server; the account's runtime directory is where that server listens.
#[cfg(unix)]
fn runtime_dir_env() -> Option<(&'static str, String)> {
    if std::env::var_os("XDG_RUNTIME_DIR").is_some() {
        return None;
    }
    // SAFETY: geteuid has no preconditions and cannot fail.
    let dir = format!("/run/user/{}", unsafe { libc::geteuid() });
    Path::new(&dir).is_dir().then_some(("XDG_RUNTIME_DIR", dir))
}

#[cfg(not(unix))]
fn runtime_dir_env() -> Option<(&'static str, String)> {
    None
}

async fn run_for_output(
    program: &Path,
    args: &[&str],
    pulse: bool,
) -> Result<std::process::Output> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if pulse {
        command.envs(runtime_dir_env());
    }
    tokio::time::timeout(LIST_TIMEOUT, command.output())
        .await
        .map_err(|_| anyhow!("{} did not answer within 5 s", program.display()))?
        .with_context(|| format!("could not run {}", program.display()))
}

fn first_lines(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let joined = lines[lines.len().saturating_sub(3)..].join(" / ");
    if joined.is_empty() {
        "no output".to_string()
    } else {
        joined.chars().take(400).collect()
    }
}

// ----- capture -----

/// Interleaved signed 16-bit little-endian samples.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PcmFormat {
    pub rate: u32,
    pub channels: u16,
}

impl PcmFormat {
    pub fn frame_bytes(self) -> usize {
        usize::from(self.channels) * 2
    }

    /// The longest data chunk one WAV header can describe, in whole frames.
    pub fn max_wav_data_len(self) -> u32 {
        let frame = self.frame_bytes() as u32;
        (u32::MAX - 36) / frame * frame
    }
}

/// A canonical 44-byte PCM WAV header for `data_len` bytes of samples.
pub fn wav_header(format: PcmFormat, data_len: u32) -> [u8; 44] {
    let block_align = format.channels * 2;
    let byte_rate = format.rate * u32::from(block_align);
    let mut header = [0u8; 44];
    header[0..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&data_len.saturating_add(36).to_le_bytes());
    header[8..12].copy_from_slice(b"WAVE");
    header[12..16].copy_from_slice(b"fmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes());
    header[22..24].copy_from_slice(&format.channels.to_le_bytes());
    header[24..28].copy_from_slice(&format.rate.to_le_bytes());
    header[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    header[32..34].copy_from_slice(&block_align.to_le_bytes());
    header[34..36].copy_from_slice(&16u16.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&data_len.to_le_bytes());
    header
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PulseTool {
    Parec,
    PwRecord,
    Ffmpeg,
}

impl PulseTool {
    fn detect() -> Self {
        if on_path("parec").is_some() {
            PulseTool::Parec
        } else if on_path("pw-record").is_some() {
            PulseTool::PwRecord
        } else {
            PulseTool::Ffmpeg
        }
    }

    fn name(self) -> &'static str {
        match self {
            PulseTool::Parec => "parec",
            PulseTool::PwRecord => "pw-record",
            PulseTool::Ffmpeg => "ffmpeg",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CaptureCommand {
    tool: &'static str,
    program: PathBuf,
    args: Vec<String>,
    env: Vec<(&'static str, String)>,
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| arg.to_string()).collect()
}

fn pulse_command(source: &str, tool: PulseTool, program: PathBuf) -> CaptureCommand {
    let rate = CAPTURE_RATE.to_string();
    let (args, env) = match tool {
        PulseTool::Parec => {
            let mut args = vec![
                format!("--device={source}"),
                "--format=s16le".to_string(),
                format!("--rate={rate}"),
                "--channels=1".to_string(),
                "--raw".to_string(),
                // The default buffers for seconds and then delivers in bursts.
                "--latency-msec=100".to_string(),
                format!("--client-name={CLIENT_NAME}"),
                format!("--stream-name={source}"),
            ];
            args.extend(
                PIPEWIRE_NO_FALLBACK
                    .split(' ')
                    .map(|property| format!("--property={property}")),
            );
            (args, Vec::new())
        }
        PulseTool::PwRecord => {
            // PipeWire has no node for a monitor: it records the sink itself.
            let (target, properties) = match source.strip_suffix(".monitor") {
                Some(sink) => (
                    sink,
                    format!("{PIPEWIRE_NO_FALLBACK} stream.capture.sink=true"),
                ),
                None => (source, PIPEWIRE_NO_FALLBACK.to_string()),
            };
            let args = strings(&[
                "--target",
                target,
                "-P",
                &properties,
                "--rate",
                &rate,
                "--channels",
                "1",
                "--format",
                "s16",
                "--raw",
                "-",
            ]);
            (args, Vec::new())
        }
        PulseTool::Ffmpeg => {
            let args = strings(&[
                "-hide_banner",
                "-nostdin",
                "-nostats",
                "-loglevel",
                "error",
                "-f",
                "pulse",
                "-name",
                CLIENT_NAME,
                "-sample_rate",
                &rate,
                "-channels",
                "1",
                "-i",
                source,
                "-ac",
                "1",
                "-ar",
                &rate,
                "-f",
                "s16le",
                "-",
            ]);
            // ffmpeg cannot set stream properties; pipewire-pulse applies client ones to them.
            (args, vec![("PULSE_PROP", PIPEWIRE_NO_FALLBACK.to_string())])
        }
    };
    let mut env = env;
    env.extend(runtime_dir_env());
    CaptureCommand {
        tool: tool.name(),
        program,
        args,
        env,
    }
}

fn avfoundation_command(device: &str, ffmpeg: PathBuf) -> CaptureCommand {
    let rate = CAPTURE_RATE.to_string();
    CaptureCommand {
        tool: "ffmpeg",
        program: ffmpeg,
        args: strings(&[
            "-hide_banner",
            "-nostdin",
            "-nostats",
            "-loglevel",
            "error",
            "-f",
            "avfoundation",
            "-i",
            &format!(":{device}"),
            "-ac",
            "1",
            "-ar",
            &rate,
            "-f",
            "s16le",
            "-",
        ]),
        env: Vec::new(),
    }
}

/// An open device. Dropping it stops the capture: the tool is killed, or the WASAPI stream closed.
pub struct Capture {
    format: PcmFormat,
    description: String,
    source: Source,
    pending: Option<Bytes>,
}

enum Source {
    Process(Box<ProcessCapture>),
    #[cfg(windows)]
    Wasapi(wasapi::Capture),
}

impl Capture {
    /// Opens the device an `input://` entry names, and returns once it has delivered audio.
    pub async fn start(entry: &str) -> Result<Self> {
        let device = parse(entry)?;
        if let Some(reason) = refusal(Some(device.backend), in_image(), std::env::consts::OS) {
            bail!(reason);
        }
        let mono = PcmFormat {
            rate: CAPTURE_RATE,
            channels: 1,
        };
        let mut capture = match device.backend {
            Backend::Pulse => {
                let tool = PulseTool::detect();
                let program = match tool {
                    PulseTool::Ffmpeg => crate::components::ffmpeg(),
                    _ => on_path(tool.name()).unwrap_or_else(|| PathBuf::from(tool.name())),
                };
                Self::process(pulse_command(&device.name, tool, program), mono)?
            }
            Backend::AvFoundation => Self::process(
                avfoundation_command(&device.name, crate::components::ffmpeg()),
                mono,
            )?,
            Backend::Wasapi | Backend::WasapiLoopback => Self::wasapi(&device).await?,
        };

        let first = tokio::time::timeout(FIRST_AUDIO_TIMEOUT, capture.read_chunk())
            .await
            .map_err(|_| {
                anyhow!(
                    "{} delivered no audio within {} s",
                    capture.description,
                    FIRST_AUDIO_TIMEOUT.as_secs()
                )
            })??;
        capture.pending = Some(first);
        Ok(capture)
    }

    fn process(command: CaptureCommand, format: PcmFormat) -> Result<Self> {
        Ok(Self {
            format,
            description: command.tool.to_string(),
            source: Source::Process(Box::new(ProcessCapture::spawn(
                command,
                format.frame_bytes(),
            )?)),
            pending: None,
        })
    }

    #[cfg(windows)]
    async fn wasapi(device: &DeviceRef) -> Result<Self> {
        let device = device.clone();
        let loopback = device.backend == Backend::WasapiLoopback;
        let capture = tokio::task::spawn_blocking(move || wasapi::Capture::start(&device))
            .await
            .context("the WASAPI capture task failed")??;
        Ok(Self {
            format: capture.format(),
            description: if loopback {
                "WASAPI loopback"
            } else {
                "WASAPI"
            }
            .to_string(),
            source: Source::Wasapi(capture),
            pending: None,
        })
    }

    #[cfg(not(windows))]
    async fn wasapi(_device: &DeviceRef) -> Result<Self> {
        bail!("WASAPI exists only on Windows")
    }

    pub fn format(&self) -> PcmFormat {
        self.format
    }

    /// The tool or API capturing, for the log.
    pub fn description(&self) -> &str {
        &self.description
    }

    /// The next run of whole frames. A capture never ends on its own, so every end is an error.
    pub async fn next_chunk(&mut self) -> Result<Bytes> {
        match self.pending.take() {
            Some(chunk) => Ok(chunk),
            None => self.read_chunk().await,
        }
    }

    async fn read_chunk(&mut self) -> Result<Bytes> {
        match &mut self.source {
            Source::Process(process) => process.read_chunk().await,
            #[cfg(windows)]
            Source::Wasapi(capture) => capture.read_chunk().await,
        }
    }
}

struct ProcessCapture {
    tool: &'static str,
    child: Child,
    stdout: ChildStdout,
    stderr: Option<JoinHandle<String>>,
    frame_bytes: usize,
    buffer: Vec<u8>,
    carry: Vec<u8>,
}

impl ProcessCapture {
    fn spawn(command: CaptureCommand, frame_bytes: usize) -> Result<Self> {
        let mut child = Command::new(&command.program)
            .args(&command.args)
            .envs(command.env.clone())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .with_context(|| {
                format!(
                    "could not start {} ({})",
                    command.tool,
                    command.program.display()
                )
            })?;
        let stdout = child.stdout.take().context("the capture has no stdout")?;
        let stderr = child.stderr.take().context("the capture has no stderr")?;
        // Drained all along, or a chatty tool would fill the pipe and stall.
        let stderr = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            let mut tail: Vec<String> = Vec::new();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    tail.push(line.trim().to_string());
                    if tail.len() > 3 {
                        tail.remove(0);
                    }
                }
            }
            tail.join(" / ")
        });
        Ok(Self {
            tool: command.tool,
            child,
            stdout,
            stderr: Some(stderr),
            frame_bytes,
            buffer: vec![0u8; READ_SIZE],
            carry: Vec::new(),
        })
    }

    async fn read_chunk(&mut self) -> Result<Bytes> {
        loop {
            let read = self
                .stdout
                .read(&mut self.buffer)
                .await
                .with_context(|| format!("reading from {} failed", self.tool))?;
            if read == 0 {
                return Err(self.ended().await);
            }
            self.carry.extend_from_slice(&self.buffer[..read]);
            // A sample split across reads would shift every one after it.
            let whole = self.carry.len() - self.carry.len() % self.frame_bytes;
            if whole > 0 {
                let rest = self.carry.split_off(whole);
                return Ok(Bytes::from(std::mem::replace(&mut self.carry, rest)));
            }
        }
    }

    async fn ended(&mut self) -> anyhow::Error {
        let status = match tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await {
            Ok(Ok(status)) => status.to_string(),
            _ => "output closed".to_string(),
        };
        let stderr = match self.stderr.take() {
            Some(task) => tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default(),
            None => String::new(),
        };
        if stderr.is_empty() {
            anyhow!("{} stopped ({status})", self.tool)
        } else {
            anyhow!("{} stopped ({status}): {stderr}", self.tool)
        }
    }
}

#[cfg(windows)]
mod wasapi {
    use super::{Backend, Device, DeviceKind, DeviceRef, PcmFormat};
    use anyhow::{anyhow, bail, Context, Result};
    use bytes::Bytes;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{ErrorKind, FromSample, Sample, SampleFormat, SizedSample};
    use std::time::Duration;
    use tokio::sync::mpsc;

    /// Loopback delivers nothing while the output is silent, which is not a dead device.
    const LOOPBACK_IDLE_FILL: Duration = Duration::from_millis(250);

    fn device_name(device: &cpal::Device) -> String {
        device
            .description()
            .map(|description| description.name().to_string())
            .unwrap_or_else(|_| device.to_string())
    }

    fn devices(host: &cpal::Host, loopback: bool) -> Result<Vec<cpal::Device>> {
        Ok(if loopback {
            host.output_devices()
                .context("could not list WASAPI output devices")?
                .collect()
        } else {
            host.input_devices()
                .context("could not list WASAPI input devices")?
                .collect()
        })
    }

    pub fn list() -> Result<Vec<Device>> {
        let host = cpal::default_host();
        let mut listed = Vec::new();
        for (loopback, backend, kind) in [
            (false, Backend::Wasapi, DeviceKind::Input),
            (true, Backend::WasapiLoopback, DeviceKind::Output),
        ] {
            for device in devices(&host, loopback)? {
                let name = device_name(&device);
                listed.push(Device::new(backend, &name, &name, kind));
            }
        }
        Ok(listed)
    }

    pub struct Capture {
        format: PcmFormat,
        data: mpsc::Receiver<std::result::Result<Bytes, String>>,
        idle_fill: Option<Duration>,
        /// Dropping it ends the thread that owns the stream.
        _stop: std::sync::mpsc::Sender<()>,
    }

    impl Capture {
        /// Blocking: builds the stream on a thread of its own, which keeps it until the capture
        /// is dropped.
        pub fn start(device: &DeviceRef) -> Result<Self> {
            let loopback = device.backend == Backend::WasapiLoopback;
            let name = device.name.clone();
            let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<PcmFormat>>();
            let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
            let (data_tx, data_rx) = mpsc::channel(256);
            std::thread::Builder::new()
                .name("wasapi-capture".to_string())
                .spawn(move || match open(&name, loopback, data_tx) {
                    Ok((stream, format)) => {
                        let _ = ready_tx.send(Ok(format));
                        let _ = stop_rx.recv();
                        drop(stream);
                    }
                    Err(err) => {
                        let _ = ready_tx.send(Err(err));
                    }
                })
                .context("could not start the WASAPI capture thread")?;
            let format = ready_rx
                .recv()
                .map_err(|_| anyhow!("the WASAPI capture thread ended before it started"))??;
            Ok(Self {
                format,
                data: data_rx,
                idle_fill: loopback.then_some(LOOPBACK_IDLE_FILL),
                _stop: stop_tx,
            })
        }

        pub fn format(&self) -> PcmFormat {
            self.format
        }

        pub async fn read_chunk(&mut self) -> Result<Bytes> {
            let received = match self.idle_fill {
                Some(gap) => match tokio::time::timeout(gap, self.data.recv()).await {
                    Ok(received) => received,
                    Err(_) => {
                        let frames =
                            (u128::from(self.format.rate) * gap.as_millis() / 1000) as usize;
                        return Ok(Bytes::from(vec![0u8; frames * self.format.frame_bytes()]));
                    }
                },
                None => self.data.recv().await,
            };
            match received {
                Some(Ok(chunk)) => Ok(chunk),
                Some(Err(message)) => Err(anyhow!(message)),
                None => Err(anyhow!("the WASAPI stream stopped")),
            }
        }
    }

    fn open(
        name: &str,
        loopback: bool,
        data: mpsc::Sender<std::result::Result<Bytes, String>>,
    ) -> Result<(cpal::Stream, PcmFormat)> {
        let host = cpal::default_host();
        let candidates = devices(&host, loopback)?;
        let names: Vec<String> = candidates.iter().map(device_name).collect();
        let index = names
            .iter()
            .position(|candidate| candidate == name)
            .or_else(|| {
                names
                    .iter()
                    .position(|candidate| candidate.eq_ignore_ascii_case(name))
            })
            .ok_or_else(|| {
                anyhow!(
                    "no WASAPI {} device named \"{name}\" (found: {})",
                    if loopback { "output" } else { "input" },
                    if names.is_empty() {
                        "none".to_string()
                    } else {
                        names.join(", ")
                    }
                )
            })?;
        let device = &candidates[index];
        let supported = if loopback {
            device.default_output_config()
        } else {
            device.default_input_config()
        }
        .map_err(|err| anyhow!("{name}: {err}"))?;
        let config = supported.config();
        let format = PcmFormat {
            rate: config.sample_rate,
            channels: config.channels,
        };
        let stream = match supported.sample_format() {
            SampleFormat::F32 => build::<f32>(device, config, data),
            SampleFormat::F64 => build::<f64>(device, config, data),
            SampleFormat::I16 => build::<i16>(device, config, data),
            SampleFormat::I32 => build::<i32>(device, config, data),
            SampleFormat::U8 => build::<u8>(device, config, data),
            SampleFormat::U16 => build::<u16>(device, config, data),
            other => bail!("{name} delivers {other} samples, which cannot be converted"),
        }
        .map_err(|err| anyhow!("{name}: {err}"))?;
        stream.play().map_err(|err| anyhow!("{name}: {err}"))?;
        Ok((stream, format))
    }

    fn build<T>(
        device: &cpal::Device,
        config: cpal::StreamConfig,
        data: mpsc::Sender<std::result::Result<Bytes, String>>,
    ) -> std::result::Result<cpal::Stream, cpal::Error>
    where
        T: SizedSample,
        i16: FromSample<T>,
    {
        let errors = data.clone();
        device.build_input_stream::<T, _, _>(
            config,
            move |samples: &[T], _: &cpal::InputCallbackInfo| {
                let mut pcm = Vec::with_capacity(samples.len() * 2);
                for &sample in samples {
                    pcm.extend_from_slice(&i16::from_sample(sample).to_le_bytes());
                }
                // Each callback is whole frames, so dropping one under backpressure keeps the
                // rest aligned.
                let _ = data.try_send(Ok(Bytes::from(pcm)));
            },
            move |err: cpal::Error| {
                if !matches!(
                    err.kind(),
                    ErrorKind::Xrun | ErrorKind::RealtimeDenied | ErrorKind::DeviceChanged
                ) {
                    let _ = errors.blocking_send(Err(err.to_string()));
                }
            },
            None,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_parse_into_a_backend_and_a_verbatim_device_name() {
        let device = parse("input://pulse/alsa_output.pci-0000_00_1f.3.analog-stereo.monitor")
            .expect("pulse entry");
        assert_eq!(device.backend, Backend::Pulse);
        assert_eq!(
            device.name,
            "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor"
        );

        let device =
            parse("INPUT://WASAPI-Loopback/Speakers (Realtek(R) Audio)").expect("loopback");
        assert_eq!(device.backend, Backend::WasapiLoopback);
        assert_eq!(device.name, "Speakers (Realtek(R) Audio)");

        let device = parse("input://avfoundation/Line In/Out 1").expect("slash in name");
        assert_eq!(device.name, "Line In/Out 1");

        assert_eq!(
            parse("input://wasapi/Microphone (USB)")
                .expect("wasapi")
                .entry(),
            "input://wasapi/Microphone (USB)"
        );
    }

    #[test]
    fn malformed_entries_say_what_is_wrong() {
        let unknown = parse("input://alsa/hw:0").expect_err("unknown backend");
        assert!(unknown
            .to_string()
            .contains("unknown audio backend \"alsa\""));

        for missing in ["input://pulse", "input://pulse/", "input://pulse/   "] {
            let err = parse(missing).expect_err(missing);
            assert!(err.to_string().contains("device name is missing"), "{err}");
        }

        assert!(parse("https://example.com/stream").is_err());
        assert!(!is_input_entry("https://example.com/stream"));
        assert!(!is_input_entry("input:/"));
        assert!(is_input_entry("Input://pulse/x"));
    }

    #[test]
    fn capture_is_refused_in_the_image_and_for_another_os() {
        assert_eq!(
            refusal(Some(Backend::Pulse), true, "linux").as_deref(),
            Some(DOCKER_REASON)
        );
        assert_eq!(refusal(None, true, "linux").as_deref(), Some(DOCKER_REASON));
        assert!(refusal(Some(Backend::Pulse), false, "linux").is_none());
        assert!(refusal(None, false, "macos").is_none());
        assert!(refusal(Some(Backend::Wasapi), false, "windows").is_none());
        assert!(refusal(Some(Backend::WasapiLoopback), false, "linux")
            .expect("wrong os")
            .contains("only on windows"));
        assert!(refusal(None, false, "freebsd")
            .expect("unsupported os")
            .contains("freebsd"));
    }

    #[test]
    fn pactl_json_lists_monitors_as_outputs() {
        let json = br#"[
            {"index": 1, "name": "alsa_input.usb-Line_In-00.analog-stereo",
             "description": "USB Line In", "properties": {"device.class": "sound"}},
            {"index": 2, "name": "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor",
             "description": "Monitor of Built-in Audio", "properties": {"device.class": "monitor"}},
            {"index": 3, "name": "virtual_source", "description": "", "properties": {}}
        ]"#;
        let devices = parse_pactl_json(json).expect("json");
        assert_eq!(
            devices,
            vec![
                Device {
                    name: "USB Line In".to_string(),
                    kind: DeviceKind::Input,
                    entry: "input://pulse/alsa_input.usb-Line_In-00.analog-stereo".to_string(),
                },
                Device {
                    name: "Monitor of Built-in Audio".to_string(),
                    kind: DeviceKind::Output,
                    entry: "input://pulse/alsa_output.pci-0000_00_1f.3.analog-stereo.monitor"
                        .to_string(),
                },
                Device {
                    name: "virtual_source".to_string(),
                    kind: DeviceKind::Input,
                    entry: "input://pulse/virtual_source".to_string(),
                },
            ]
        );
        assert!(parse_pactl_json(b"Unknown option -f").is_none());
    }

    #[test]
    fn pactl_short_and_ffmpeg_sources_are_read_too() {
        let short = "1\talsa_input.usb-Line_In-00.analog-stereo\tPipeWire\ts16le 2ch 48000Hz\tSUSPENDED\n\
                     2\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\tPipeWire\ts32le 2ch 48000Hz\tIDLE\n";
        let devices = parse_pactl_short(short);
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].kind, DeviceKind::Input);
        assert_eq!(devices[1].kind, DeviceKind::Output);
        assert_eq!(
            devices[1].name,
            "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor"
        );

        let ffmpeg = "Auto-detected sources for pulse:\n\
                      * alsa_input.usb-Line_In-00.analog-stereo [USB Line In] (none)\n  \
                      alsa_output.pci-0000_00_1f.3.analog-stereo.monitor [Monitor of Built-in [HDMI]] (none)\n";
        let devices = parse_ffmpeg_pulse_sources(ffmpeg);
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].name, "USB Line In");
        assert_eq!(devices[1].name, "Monitor of Built-in [HDMI]");
        assert_eq!(devices[1].kind, DeviceKind::Output);
        assert_eq!(
            devices[1].entry,
            "input://pulse/alsa_output.pci-0000_00_1f.3.analog-stereo.monitor"
        );
    }

    #[test]
    fn avfoundation_lists_only_audio_devices() {
        let stderr = "[AVFoundation indev @ 0x7f8b8c004c00] AVFoundation video devices:\n\
                      [AVFoundation indev @ 0x7f8b8c004c00] [0] FaceTime HD Camera\n\
                      [AVFoundation indev @ 0x7f8b8c004c00] [1] Capture screen 0\n\
                      [AVFoundation indev @ 0x7f8b8c004c00] AVFoundation audio devices:\n\
                      [AVFoundation indev @ 0x7f8b8c004c00] [0] MacBook Pro Microphone\n\
                      [AVFoundation indev @ 0x7f8b8c004c00] [1] BlackHole 2ch\n\
                      [in#0 @ 0x600003d0c000] Error opening input: Input/output error\n\
                      Error opening input file .\n";
        let devices = parse_avfoundation_devices(stderr);
        assert_eq!(
            devices
                .iter()
                .map(|device| device.entry.as_str())
                .collect::<Vec<_>>(),
            vec![
                "input://avfoundation/MacBook Pro Microphone",
                "input://avfoundation/BlackHole 2ch"
            ]
        );
        assert!(devices
            .iter()
            .all(|device| device.kind == DeviceKind::Input));
    }

    #[test]
    fn pulse_capture_commands_refuse_to_fall_back_to_another_device() {
        let monitor = "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor";

        let parec = pulse_command(monitor, PulseTool::Parec, PathBuf::from("parec"));
        assert!(parec.args.contains(&format!("--device={monitor}")));
        assert!(parec
            .args
            .contains(&"--property=node.dont-fallback=true".to_string()));
        assert!(parec.args.contains(&"--channels=1".to_string()));
        assert!(parec.args.contains(&"--rate=48000".to_string()));

        let pw = pulse_command(monitor, PulseTool::PwRecord, PathBuf::from("pw-record"));
        let target = pw
            .args
            .iter()
            .position(|arg| arg == "--target")
            .expect("target");
        assert_eq!(
            pw.args[target + 1],
            "alsa_output.pci-0000_00_1f.3.analog-stereo"
        );
        let properties = pw.args.iter().position(|arg| arg == "-P").expect("props");
        assert!(pw.args[properties + 1].contains("stream.capture.sink=true"));
        assert!(pw.args[properties + 1].contains("node.dont-fallback=true"));

        let source = pulse_command("alsa_input.usb", PulseTool::PwRecord, PathBuf::from("pw"));
        assert!(source.args.contains(&"alsa_input.usb".to_string()));
        assert!(!source.args.iter().any(|arg| arg.contains("capture.sink")));

        let ffmpeg = pulse_command(monitor, PulseTool::Ffmpeg, PathBuf::from("ffmpeg"));
        assert!(ffmpeg
            .env
            .iter()
            .any(|(key, value)| *key == "PULSE_PROP" && value.contains("node.dont-fallback")));
        let input = ffmpeg
            .args
            .iter()
            .position(|arg| arg == "-i")
            .expect("input");
        assert_eq!(ffmpeg.args[input + 1], monitor);
        assert_eq!(ffmpeg.args.last().map(String::as_str), Some("-"));

        let mac = avfoundation_command("MacBook Pro Microphone", PathBuf::from("ffmpeg"));
        assert!(mac.args.contains(&":MacBook Pro Microphone".to_string()));
    }

    #[test]
    fn the_wav_header_describes_the_pcm_that_follows() {
        let format = PcmFormat {
            rate: 48_000,
            channels: 2,
        };
        let header = wav_header(format, 1000);
        assert_eq!(&header[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(header[4..8].try_into().unwrap()), 1036);
        assert_eq!(&header[8..16], b"WAVEfmt ");
        assert_eq!(u16::from_le_bytes([header[22], header[23]]), 2);
        assert_eq!(
            u32::from_le_bytes(header[24..28].try_into().unwrap()),
            48_000
        );
        assert_eq!(
            u32::from_le_bytes(header[28..32].try_into().unwrap()),
            192_000
        );
        assert_eq!(u16::from_le_bytes([header[32], header[33]]), 4);
        assert_eq!(&header[36..40], b"data");
        assert_eq!(u32::from_le_bytes(header[40..44].try_into().unwrap()), 1000);

        let longest = format.max_wav_data_len();
        assert_eq!(longest % 4, 0);
        assert!(u64::from(longest) + 36 <= u64::from(u32::MAX));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_capture_tool_yields_whole_frames_and_says_why_it_stopped() {
        let command = CaptureCommand {
            tool: "sh",
            program: PathBuf::from("sh"),
            args: strings(&[
                "-c",
                "printf abc; sleep 0.2; printf d; echo 'Stream error: No such entity' >&2; exit 3",
            ]),
            env: Vec::new(),
        };
        let mut capture = ProcessCapture::spawn(command, 2).expect("spawn");
        assert_eq!(&capture.read_chunk().await.expect("first")[..], b"ab");
        assert_eq!(&capture.read_chunk().await.expect("second")[..], b"cd");
        let err = capture.read_chunk().await.expect_err("ended").to_string();
        assert!(err.contains("sh stopped"), "{err}");
        assert!(err.contains("3"), "{err}");
        assert!(err.contains("No such entity"), "{err}");
    }
}
