use anyhow::{Context, Result, ensure};
use image::{ImageDecoder, ImageReader, imageops::FilterType};
use ort::{session::Session, value::Tensor};
use std::{
    env,
    io::{self, Cursor, Read, Write},
    path::PathBuf,
};
use tokenizers::Tokenizer;

const SIDE: usize = 224;
const PLANE: usize = SIDE * SIDE;
const MEAN: [f32; 3] = [0.48145466, 0.4578275, 0.40821073];
const STD: [f32; 3] = [0.26862954, 0.2613026, 0.2757771];

fn extra_format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.get(4..8) == Some(b"ftyp")
        && matches!(
            bytes.get(8..12),
            Some(b"heic" | b"heix" | b"mif1" | b"msf1" | b"hevc" | b"hevx")
        )
    {
        Some("HEIC:-[0]")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("WEBP:-[0]")
    } else if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        Some("TIFF:-[0]")
    } else if bytes.starts_with(b"BM") {
        Some("BMP:-[0]")
    } else {
        None
    }
}

fn extra_rgb(bytes: &[u8], input: &str) -> Result<image::RgbImage> {
    use std::process::{Command, Stdio};
    let decode = |dimensions: bool| -> Result<Vec<u8>> {
        let mut cmd = Command::new(env::var_os("PUA_RASTER").context("decoder")?);
        cmd.env("MAGICK_TEMPORARY_PATH", "/dev/shm");
        if dimensions {
            cmd.arg("identify");
        }
        cmd.args([
            "-limit", "thread", "1", "-limit", "memory", "192MiB", "-limit", "disk", "0", "-limit",
            "map", "0", "-limit", "width", "40000", "-limit", "height", "40000", "-limit", "time",
            "20",
        ]);
        if dimensions {
            cmd.args(["-ping", "-format", "%w %h", input]);
        } else {
            cmd.args([
                input,
                "-auto-orient",
                "-thumbnail",
                "224x224^",
                "-gravity",
                "center",
                "-extent",
                "224x224",
                "-depth",
                "8",
                "rgb:-",
            ]);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let written = child.stdin.take().context("raster pipe")?.write_all(bytes);
        let out = child.wait_with_output()?;
        ensure!(out.status.success());
        if let Err(e) = written {
            ensure!(e.kind() == io::ErrorKind::BrokenPipe)
        }
        Ok(out.stdout)
    };
    let size = String::from_utf8(decode(true)?)?;
    let (w, h) = size.split_once(' ').context("dimensions")?;
    ensure!(
        (1..=40_000_000).contains(&(u64::from(w.parse::<u32>()?) * u64::from(h.parse::<u32>()?)))
    );
    let raw = decode(false)?;
    ensure!(raw.len() == 3 * PLANE);
    image::RgbImage::from_raw(SIDE as u32, SIDE as u32, raw).context("rgb")
}

fn rgb(bytes: &[u8]) -> Result<image::RgbImage> {
    if let Some(input) = extra_format(bytes) {
        return extra_rgb(bytes, input);
    }

    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(192 << 20);
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    let (w, h) = decoder.dimensions();
    ensure!(
        w > 0
            && h > 0
            && u64::from(w) * u64::from(h) <= 40_000_000
            && decoder.total_bytes() <= 160 << 20
    );
    let orientation = decoder.orientation()?;
    let mut img = image::DynamicImage::from_decoder(decoder)?;
    img.apply_orientation(orientation);
    let n = w.min(h);
    let crop = img.crop_imm((img.width() - n) / 2, (img.height() - n) / 2, n, n);
    drop(img);
    Ok(crop
        .resize_exact(SIDE as u32, SIDE as u32, FilterType::CatmullRom)
        .to_rgb8())
}
fn pixels(bytes: &[u8]) -> Result<Vec<f32>> {
    let rgb = rgb(bytes)?;
    let mut data = vec![0f32; 3 * PLANE];
    for (i, p) in rgb.pixels().enumerate() {
        for c in 0..3 {
            data[c * PLANE + i] = (p[c] as f32 / 255.0 - MEAN[c]) / STD[c];
        }
    }
    Ok(data)
}

fn vector(values: &[f32]) -> Result<[u8; 512]> {
    ensure!(values.len() == 512 && values.iter().all(|x| x.is_finite()));
    let scale = values.iter().map(|x| x.abs()).fold(0.0f32, f32::max);
    ensure!(scale > 0.);
    Ok(std::array::from_fn(|i| {
        ((values[i] / scale * 127.).round() as i8) as u8
    }))
}

fn run() -> Result<()> {
    let root = PathBuf::from(env::var_os("PUA_CLIP_MODELS").context("models")?);
    let mode = env::args().nth(1).context("mode")?;
    ensure!(matches!(mode.as_str(), "vision" | "text"));
    let mut session = Session::builder()?
        .with_intra_threads(1)?
        .with_inter_threads(1)?
        .commit_from_file(root.join(format!("{mode}_model_quantized.onnx")))?;
    let tokenizer = if mode == "text" {
        Some(
            Tokenizer::from_file(root.join("tokenizer.json"))
                .map_err(|_| anyhow::anyhow!("tokenizer"))?,
        )
    } else {
        None
    };
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    loop {
        let mut size = [0u8; 4];
        if stdin.read(&mut size[..1])? == 0 {
            return Ok(());
        }
        stdin.read_exact(&mut size[1..])?;
        let size = u32::from_le_bytes(size) as usize;
        ensure!((1..=18 << 20).contains(&size));
        let mut bytes = vec![0u8; size];
        stdin.read_exact(&mut bytes)?;
        let output = if let Some(tok) = &tokenizer {
            ensure!(size <= 2048);
            let tokens = tok
                .encode(std::str::from_utf8(&bytes)?, true)
                .map_err(|_| anyhow::anyhow!("text"))?;
            let mut ids: Vec<i64> = tokens
                .get_ids()
                .iter()
                .take(77)
                .map(|&id| id.into())
                .collect();
            ensure!(ids.first() == Some(&49406) && ids.len() >= 2);
            *ids.last_mut().unwrap() = 49407;
            let len = ids.len();
            let input = Tensor::from_array(([1usize, len], ids))?;
            session.run(ort::inputs!["input_ids"=>input])?
        } else {
            let Ok(input) = pixels(&bytes) else {
                stdout.write_all(&[0; 512])?;
                stdout.flush()?;
                continue;
            };
            session.run(
                ort::inputs!["pixel_values"=>Tensor::from_array(([1usize,3,SIDE,SIDE],input))?],
            )?
        };
        let (_, values) = output[0].try_extract_tensor::<f32>()?;
        stdout.write_all(&vector(values)?)?;
        stdout.flush()?;
    }
}
fn main() -> Result<()> {
    run()
}
#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageBuffer, Rgb};
    fn png(img: DynamicImage) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        buf.into_inner()
    }
    #[test]
    fn center_square_and_channel_order() {
        let img = ImageBuffer::from_fn(448, 224, |x, _| {
            if (112..336).contains(&x) {
                Rgb([100, 150, 200])
            } else {
                Rgb([0, 0, 0])
            }
        });
        let input = pixels(&png(DynamicImage::ImageRgb8(img))).unwrap();
        assert_eq!(input.len(), 3 * PLANE);
        for (c, v) in [100., 150., 200.].iter().enumerate() {
            let expected = (v / 255. - MEAN[c]) / STD[c];
            assert!(
                input[c * PLANE..(c + 1) * PLANE]
                    .iter()
                    .all(|v| (v - expected).abs() < 1e-4)
            )
        }
    }
    #[test]
    fn allowed_raster_formats() {
        assert_eq!(extra_format(b"0000ftypheic"), Some("HEIC:-[0]"));
        assert_eq!(extra_format(b"RIFF0000WEBP"), Some("WEBP:-[0]"));
        assert_eq!(extra_format(b"II*\0"), Some("TIFF:-[0]"));
        assert_eq!(extra_format(b"<svg>"), None);
        assert_eq!(extra_format(b"0000ftypmp42"), None);
    }
    #[test]
    fn malformed_input_cannot_produce_an_embedding() {
        assert!(pixels(&[0; 16]).is_err());
        for v in [0., f32::NAN, f32::INFINITY] {
            assert!(vector(&[v; 512]).is_err())
        }
        assert!(vector(&[1.; 511]).is_err());
        assert_eq!(vector(&[-2.; 512]).unwrap(), [(-127i8) as u8; 512]);
    }
}
