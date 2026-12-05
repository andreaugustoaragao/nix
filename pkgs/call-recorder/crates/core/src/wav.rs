//! Minimal, allocation-conscious 16 kHz mono 16-bit PCM WAV utilities,
//! atomic writes, and SHA-256 helpers matching V1's fragment contracts.

use crate::error::{CoreError, Result};
use crate::manifest::FragmentRecord;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use tempfile::NamedTempFile;

pub const SAMPLE_RATE: u32 = 16_000;
pub const CHANNELS: u16 = 1;
pub const BITS_PER_SAMPLE: u16 = 16;
pub const BYTES_PER_SAMPLE: usize = 2;

/// Compute lowercase hex SHA-256 of bytes.
pub fn sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// Compute lowercase hex SHA-256 of a file by streaming 64 KiB chunks.
pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Atomically write bytes to `path` via a temp file in the same directory + fsync + rename.
pub fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| CoreError::InvalidInput(format!("path has no parent: {}", path.display())))?;
    fs::create_dir_all(parent)?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// Metadata parsed from a standard PCM RIFF/WAVE file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WavSpec {
    pub channels: u16,
    pub sample_rate: u32,
    pub bits_per_sample: u16,
    pub data_offset: u64,
    pub data_bytes: u32,
}

impl WavSpec {
    pub fn is_canonical_16k_mono(&self) -> bool {
        self.channels == CHANNELS
            && self.sample_rate == SAMPLE_RATE
            && self.bits_per_sample == BITS_PER_SAMPLE
    }

    pub fn num_frames(&self) -> usize {
        self.data_bytes as usize / (self.channels as usize * (self.bits_per_sample as usize / 8))
    }

    pub fn duration_secs(&self) -> f64 {
        self.num_frames() as f64 / self.sample_rate as f64
    }
}

/// Parse RIFF/WAVE header chunks (`fmt ` and `data`) without reading audio data.
pub fn inspect_wav(path: &Path) -> Result<WavSpec> {
    let mut f = File::open(path)?;
    let mut header = [0u8; 12];
    f.read_exact(&mut header)?;
    if &header[0..4] != b"RIFF" || &header[8..12] != b"WAVE" {
        return Err(CoreError::InvalidInput("not a RIFF/WAVE file".into()));
    }
    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    let mut data_loc: Option<(u64, u32)> = None;
    loop {
        let mut chunk_hdr = [0u8; 8];
        if let Err(e) = f.read_exact(&mut chunk_hdr) {
            if e.kind() == std::io::ErrorKind::UnexpectedEof {
                break;
            }
            return Err(e.into());
        }
        let id = &chunk_hdr[0..4];
        let size = u32::from_le_bytes(chunk_hdr[4..8].try_into().unwrap());
        let payload_start = f.stream_position()?;
        if id == b"fmt " {
            if size < 16 {
                return Err(CoreError::InvalidInput("truncated WAV fmt chunk".into()));
            }
            let mut fmt_buf = [0u8; 16];
            f.read_exact(&mut fmt_buf)?;
            let audio_fmt = u16::from_le_bytes([fmt_buf[0], fmt_buf[1]]);
            let channels = u16::from_le_bytes([fmt_buf[2], fmt_buf[3]]);
            let sample_rate = u32::from_le_bytes(fmt_buf[4..8].try_into().unwrap());
            let bits = u16::from_le_bytes([fmt_buf[14], fmt_buf[15]]);
            fmt = Some((audio_fmt, channels, sample_rate, bits));
            if size > 16 {
                f.seek(SeekFrom::Start(payload_start + u64::from(size)))?;
            }
        } else if id == b"data" {
            data_loc = Some((payload_start, size));
            break;
        } else {
            f.seek(SeekFrom::Start(payload_start + u64::from(size)))?;
        }
        if size % 2 == 1 {
            f.seek(SeekFrom::Current(1))?;
        }
    }
    let (audio_fmt, channels, sample_rate, bits_per_sample) =
        fmt.ok_or_else(|| CoreError::InvalidInput("WAV missing fmt chunk".into()))?;
    if audio_fmt != 1 {
        return Err(CoreError::InvalidInput(format!(
            "unsupported WAV format tag {audio_fmt} (expected PCM=1)"
        )));
    }
    let (data_offset, data_bytes) =
        data_loc.ok_or_else(|| CoreError::InvalidInput("WAV missing data chunk".into()))?;
    Ok(WavSpec {
        channels,
        sample_rate,
        bits_per_sample,
        data_offset,
        data_bytes,
    })
}

/// Parse RIFF/WAVE headers directly from an in-memory buffer without disk I/O.
/// Also verifies the declared `data` payload is fully present in `data`.
pub fn inspect_wav_bytes(data: &[u8]) -> Result<WavSpec> {
    if data.len() < 12 || &data[0..4] != b"RIFF" || &data[8..12] != b"WAVE" {
        return Err(CoreError::InvalidInput("not a RIFF/WAVE file".into()));
    }
    let mut cursor = 12usize;
    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    let mut data_loc: Option<(u64, u32)> = None;
    while cursor + 8 <= data.len() {
        let id = &data[cursor..cursor + 4];
        let size = u32::from_le_bytes(data[cursor + 4..cursor + 8].try_into().unwrap());
        let payload_start = cursor + 8;
        let payload_end = payload_start.saturating_add(size as usize);
        if id == b"fmt " {
            if size < 16 || payload_start + 16 > data.len() {
                return Err(CoreError::InvalidInput("truncated WAV fmt chunk".into()));
            }
            let fmt_buf = &data[payload_start..payload_start + 16];
            let audio_fmt = u16::from_le_bytes([fmt_buf[0], fmt_buf[1]]);
            let channels = u16::from_le_bytes([fmt_buf[2], fmt_buf[3]]);
            let sample_rate = u32::from_le_bytes(fmt_buf[4..8].try_into().unwrap());
            let bits = u16::from_le_bytes([fmt_buf[14], fmt_buf[15]]);
            fmt = Some((audio_fmt, channels, sample_rate, bits));
        } else if id == b"data" {
            if payload_end > data.len() {
                return Err(CoreError::InvalidInput("truncated WAV data chunk".into()));
            }
            data_loc = Some((payload_start as u64, size));
            break;
        }
        cursor = payload_end.saturating_add((size as usize) % 2);
    }
    let (audio_fmt, channels, sample_rate, bits_per_sample) =
        fmt.ok_or_else(|| CoreError::InvalidInput("WAV missing fmt chunk".into()))?;
    if audio_fmt != 1 {
        return Err(CoreError::InvalidInput(format!(
            "unsupported WAV format tag {audio_fmt} (expected PCM=1)"
        )));
    }
    let (data_offset, data_bytes) =
        data_loc.ok_or_else(|| CoreError::InvalidInput("WAV missing data chunk".into()))?;
    Ok(WavSpec {
        channels,
        sample_rate,
        bits_per_sample,
        data_offset,
        data_bytes,
    })
}

/// Zero-allocation 1 kHz downsampled RMS + peak activity check on an in-memory 16 kHz mono WAV.
/// Exact parity with V1 `has_audio_activity`: `rms >= 30.0 && active_ratio >= 0.0005`.
pub fn has_audio_activity_bytes(wav_bytes: &[u8]) -> Result<bool> {
    let spec = inspect_wav_bytes(wav_bytes)?;
    if !spec.is_canonical_16k_mono() {
        return Err(CoreError::contract(
            "capture",
            "invalid_audio",
            false,
            "expected 16kHz mono s16le WAV",
        ));
    }
    let start = spec.data_offset as usize;
    let end = start + spec.data_bytes as usize;
    let pcm = &wav_bytes[start..end];
    let step = (spec.sample_rate as usize / 1000).max(1);
    let mut count = 0usize;
    let mut sum_sq = 0.0_f64;
    let mut active = 0usize;
    for (idx, pair) in pcm.as_chunks::<2>().0.iter().enumerate() {
        if idx % step != 0 {
            continue;
        }
        let sample = i16::from_le_bytes(*pair);
        let f = f64::from(sample);
        sum_sq += f * f;
        if sample.unsigned_abs() >= 200 {
            active += 1;
        }
        count += 1;
    }
    if count == 0 {
        return Ok(false);
    }
    let rms = (sum_sq / count as f64).sqrt();
    let active_ratio = active as f64 / count as f64;
    Ok(rms >= 30.0 && active_ratio >= 0.0005)
}

/// Read all PCM i16 samples from a canonical 16 kHz mono WAV file.
pub fn read_pcm_i16(path: &Path) -> Result<Vec<i16>> {
    let spec = inspect_wav(path)?;
    if !spec.is_canonical_16k_mono() {
        return Err(CoreError::InvalidInput(format!(
            "expected 16kHz mono s16le WAV, got {}ch {}Hz {}bit",
            spec.channels, spec.sample_rate, spec.bits_per_sample
        )));
    }
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(spec.data_offset))?;
    let mut raw = vec![0u8; spec.data_bytes as usize];
    f.read_exact(&mut raw)?;
    let mut samples = Vec::with_capacity(raw.len() / 2);
    for pair in raw.as_chunks::<2>().0 {
        samples.push(i16::from_le_bytes([pair[0], pair[1]]));
    }
    Ok(samples)
}

/// Read all PCM i16 samples from an in-memory canonical 16 kHz mono WAV buffer.
pub fn read_wav_pcm_bytes(wav_bytes: &[u8]) -> Result<Vec<i16>> {
    let spec = inspect_wav_bytes(wav_bytes)?;
    if !spec.is_canonical_16k_mono() {
        return Err(CoreError::InvalidInput(format!(
            "expected 16kHz mono s16le WAV, got {}ch {}Hz {}bit",
            spec.channels, spec.sample_rate, spec.bits_per_sample
        )));
    }
    let start = spec.data_offset as usize;
    let end = start.saturating_add(spec.data_bytes as usize).min(wav_bytes.len());
    let raw = &wav_bytes[start..end];
    let mut samples = Vec::with_capacity(raw.len() / 2);
    for pair in raw.as_chunks::<2>().0 {
        samples.push(i16::from_le_bytes([pair[0], pair[1]]));
    }
    Ok(samples)
}

/// Encode PCM i16 samples into an in-memory canonical 16 kHz mono WAV buffer.
pub fn pcm_to_wav_bytes(samples: &[i16]) -> Vec<u8> {
    let mut pcm_bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        pcm_bytes.extend_from_slice(&s.to_le_bytes());
    }
    encode_pcm_bytes_wav(&pcm_bytes).unwrap_or_default()
}

/// Write raw little-endian 16-bit PCM bytes into a canonical 16 kHz mono WAV file.
pub fn write_pcm_bytes_wav(path: &Path, pcm_bytes: &[u8]) -> Result<()> {
    let data_len: u32 = pcm_bytes
        .len()
        .try_into()
        .map_err(|_| CoreError::InvalidInput("WAV exceeds 4 GiB RIFF limit".into()))?;
    let mut out = File::create(path)?;
    write_wav_header(&mut out, data_len)?;
    out.write_all(pcm_bytes)?;
    Ok(())
}

/// Encode raw little-endian 16-bit PCM bytes into an in-memory WAV byte buffer.
pub fn encode_pcm_bytes_wav(pcm_bytes: &[u8]) -> Result<Vec<u8>> {
    let data_len: u32 = pcm_bytes
        .len()
        .try_into()
        .map_err(|_| CoreError::InvalidInput("WAV exceeds 4 GiB RIFF limit".into()))?;
    let mut buf = Vec::with_capacity(44 + pcm_bytes.len());
    write_wav_header(&mut buf, data_len)?;
    buf.extend_from_slice(pcm_bytes);
    Ok(buf)
}

/// Write PCM i16 samples to a canonical 16 kHz mono WAV file.
pub fn write_pcm_i16_wav(path: &Path, samples: &[i16]) -> Result<()> {
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    write_pcm_bytes_wav(path, &bytes)
}

fn write_wav_header<W: Write>(w: &mut W, data_bytes: u32) -> Result<()> {
    let riff_size = 36u32.saturating_add(data_bytes);
    let byte_rate = SAMPLE_RATE * u32::from(CHANNELS) * u32::from(BITS_PER_SAMPLE / 8);
    let block_align = CHANNELS * (BITS_PER_SAMPLE / 8);
    w.write_all(b"RIFF")?;
    w.write_all(&riff_size.to_le_bytes())?;
    w.write_all(b"WAVE")?;
    w.write_all(b"fmt ")?;
    w.write_all(&16u32.to_le_bytes())?;
    w.write_all(&1u16.to_le_bytes())?; // PCM
    w.write_all(&CHANNELS.to_le_bytes())?;
    w.write_all(&SAMPLE_RATE.to_le_bytes())?;
    w.write_all(&byte_rate.to_le_bytes())?;
    w.write_all(&block_align.to_le_bytes())?;
    w.write_all(&BITS_PER_SAMPLE.to_le_bytes())?;
    w.write_all(b"data")?;
    w.write_all(&data_bytes.to_le_bytes())?;
    Ok(())
}

/// Extract a `[start_sec, end_sec]` slice from a canonical 16 kHz mono WAV into an in-memory WAV buffer.
pub fn slice_wav_to_bytes(path: &Path, spec: WavSpec, start_sec: f64, end_sec: f64) -> Result<Vec<u8>> {
    if !spec.is_canonical_16k_mono() {
        return Err(CoreError::InvalidInput("invalid refinement audio".into()));
    }
    let start_frame = (start_sec * f64::from(SAMPLE_RATE)).round().max(0.0) as usize;
    let count_frames = ((end_sec - start_sec) * f64::from(SAMPLE_RATE)).round().max(0.0) as usize;
    let available = spec.num_frames().saturating_sub(start_frame);
    let to_read = count_frames.min(available);
    let byte_len = to_read * BYTES_PER_SAMPLE;
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(
        spec.data_offset + (start_frame * BYTES_PER_SAMPLE) as u64,
    ))?;
    let mut pcm = vec![0u8; byte_len];
    f.read_exact(&mut pcm)?;
    encode_pcm_bytes_wav(&pcm)
}

/// Concatenate verified `call_*.wav` fragments into a single timeline-aligned 16 kHz mono WAV,
/// zero-padding any capture gaps exactly like V1's `concatCallPy`.
pub fn concat_fragments(
    chunks_dir: &Path,
    fragments: &[FragmentRecord],
    destination: &Path,
    verify_hashes: bool,
) -> Result<WavSpec> {
    if fragments.is_empty() {
        return Err(CoreError::InvalidInput("no call fragments found".into()));
    }
    let mut ordered: Vec<&FragmentRecord> = fragments.iter().collect();
    ordered.sort_by(|a, b| a.start_ms.total_cmp(&b.start_ms));

    let mut out = File::create(destination)?;
    write_wav_header(&mut out, 0)?;

    let mut cursor_frames: usize = 0;
    let zero_block = vec![0u8; 65_536 * BYTES_PER_SAMPLE];

    for frag in ordered {
        if !frag.start_ms.is_finite()
            || !frag.end_ms.is_finite()
            || frag.start_ms < 0.0
            || frag.end_ms <= frag.start_ms
        {
            return Err(CoreError::InvalidInput("invalid fragment timestamps".into()));
        }
        let mut path = Path::new(&frag.path).to_path_buf();
        if !path.is_file()
            && let Some(name) = path.file_name()
        {
            path = chunks_dir.join(name);
        }
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() {
            return Err(CoreError::contract(
                "recovery",
                "audio_changed",
                false,
                format!("fragment is a symlink: {}", path.display()),
            ));
        }
        // Read once, hash the exact copied bytes, and parse header from the same buffer.
        let raw = fs::read(&path)?;
        if verify_hashes && sha256_bytes(&raw) != frag.sha256 {
            return Err(CoreError::contract(
                "recovery",
                "audio_changed",
                false,
                format!("fragment sha256 changed: {}", path.display()),
            ));
        }
        let spec = inspect_wav_bytes(&raw)?;
        if !spec.is_canonical_16k_mono() {
            return Err(CoreError::InvalidInput(format!(
                "invalid fragment format: {}",
                path.display()
            )));
        }
        let pos_frames = (frag.start_ms * 16.0).round() as usize;
        while cursor_frames < pos_frames {
            let pad = (pos_frames - cursor_frames).min(65_536);
            out.write_all(&zero_block[..pad * BYTES_PER_SAMPLE])?;
            cursor_frames += pad;
        }
        let skip = cursor_frames.saturating_sub(pos_frames);
        let nframes = spec.num_frames();
        if skip < nframes {
            let start_off = spec.data_offset as usize + skip * BYTES_PER_SAMPLE;
            let to_copy = (nframes - skip) * BYTES_PER_SAMPLE;
            let end_off = start_off + to_copy;
            if end_off > raw.len() {
                return Err(CoreError::InvalidInput(format!(
                    "truncated fragment PCM: {}",
                    path.display()
                )));
            }
            out.write_all(&raw[start_off..end_off])?;
            cursor_frames += nframes - skip;
        }
    }

    let data_bytes: u32 = (cursor_frames * BYTES_PER_SAMPLE)
        .try_into()
        .map_err(|_| CoreError::InvalidInput("concatenated WAV exceeds 4 GiB".into()))?;
    out.seek(SeekFrom::Start(0))?;
    write_wav_header(&mut out, data_bytes)?;
    out.flush()?;
    Ok(WavSpec {
        channels: CHANNELS,
        sample_rate: SAMPLE_RATE,
        bits_per_sample: BITS_PER_SAMPLE,
        data_offset: 44,
        data_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn roundtrip_and_slice_canonical_wav() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("tone.wav");
        let samples: Vec<i16> = (0..16_000).map(|i| (i % 1000) as i16).collect();
        write_pcm_i16_wav(&path, &samples).unwrap();
        let spec = inspect_wav(&path).unwrap();
        assert!(spec.is_canonical_16k_mono());
        assert_eq!(spec.num_frames(), 16_000);
        assert!((spec.duration_secs() - 1.0).abs() < 1e-6);

        let slice = slice_wav_to_bytes(&path, spec, 0.25, 0.75).unwrap();
        assert_eq!(slice.len(), 44 + 8_000 * 2);
        let read_back = read_pcm_i16(&path).unwrap();
        assert_eq!(read_back, samples);
    }
}
