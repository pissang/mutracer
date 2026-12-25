use super::*;
use std::{thread::JoinHandle, time::Instant};

/// Lossless PNG compression. The default is Balanced.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PngCompression {
    /// Fast encoding with compression.
    Fast,
    /// Balance encoding time and download size.
    #[default]
    Balanced,
    /// Spend more CPU time to reduce file size.
    High,
    /// Store the pixels without compression.
    None,
}

/// Pending PNG encoding. Owns the readback and can outlive the render and display.
pub struct PngEncoding {
    job: JoinHandle<Result<PngResult>>,
}

/// Encoded image and timings measured by the background worker.
pub struct PngResult {
    /// Complete PNG file.
    pub bytes: Vec<u8>,
    /// Time waiting for GPU work and reading the staged pixels, in milliseconds.
    /// Zero when the input pixels were already in CPU memory.
    pub gpu_wait_ms: f64,
    /// CPU conversion and lossless PNG encoding time, in milliseconds.
    pub encode_ms: f64,
}

impl PngEncoding {
    /// Whether encoding is complete without waiting.
    pub fn is_finished(&self) -> bool {
        self.job.is_finished()
    }
    /// Wait for the CPU encoding result, consuming the job.
    pub fn wait(self) -> Result<Vec<u8>> {
        Ok(self.wait_with_timing()?.bytes)
    }

    /// Wait for the PNG and the background worker's timings.
    pub fn wait_with_timing(self) -> Result<PngResult> {
        self.job
            .join()
            .map_err(|_| error(Status::Error, "PNG encoding worker failed"))?
    }
    /// Encode owned top-row-first straight-alpha RGBA8 pixels on a CPU worker.
    /// Returns immediately after handing off the pixels. Keep the number of
    /// outstanding jobs bounded to control memory and CPU usage.
    pub fn from_rgba8(
        width: u32,
        height: u32,
        rgba: Vec<u8>,
        compression: PngCompression,
    ) -> Result<Self> {
        Self::spawn(move || timed_encode(0., || encode(width, height, &rgba, compression)))
    }
    /// Encode a completed display-linear RGBA image, with sRGB conversion,
    /// on a CPU worker. Takes ownership of the image.
    pub fn from_linear_image(
        image: crate::api::Image,
        compression: PngCompression,
    ) -> Result<Self> {
        if u64::from(image.width)
            .checked_mul(u64::from(image.height))
            .and_then(|n| n.checked_mul(4))
            != Some(image.data.len() as u64)
        {
            return Err(error(
                Status::InvalidArgument,
                "Incomplete linear RGBA image",
            ));
        }
        Self::spawn(move || {
            timed_encode(0., || {
                encode(
                    image.width,
                    image.height,
                    &linear_rgba8(&image),
                    compression,
                )
            })
        })
    }

    pub(super) fn spawn(
        encode_image: impl FnOnce() -> Result<PngResult> + Send + 'static,
    ) -> Result<Self> {
        let job = std::thread::Builder::new()
            .name("mutracer-png".into())
            .spawn(encode_image)
            .map_err(|e| error(Status::Error, format!("Start PNG encoding: {e}")))?;
        Ok(Self { job })
    }
}

pub(super) fn timed_encode(
    gpu_wait_ms: f64,
    encode: impl FnOnce() -> Result<Vec<u8>>,
) -> Result<PngResult> {
    let started = Instant::now();
    let bytes = encode()?;
    Ok(PngResult {
        bytes,
        gpu_wait_ms,
        encode_ms: started.elapsed().as_secs_f64() * 1000.,
    })
}

pub(super) fn encode(
    width: u32,
    height: u32,
    rgba: &[u8],
    compression: PngCompression,
) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(match compression {
        PngCompression::Fast => png::Compression::Fast,
        PngCompression::Balanced => png::Compression::Balanced,
        PngCompression::High => png::Compression::High,
        PngCompression::None => png::Compression::NoCompression,
    });
    encoder
        .write_header()
        .and_then(|mut writer| writer.write_image_data(rgba))
        .map_err(|e| error(Status::Error, format!("PNG encoding failed: {e}")))?;
    Ok(bytes)
}

pub(crate) fn linear_rgba8(image: &crate::api::Image) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(image.data.len());
    for p in image.data.chunks_exact(4) {
        for &v in &p[..3] {
            let s = if v <= 0.0031308 {
                12.92 * v
            } else {
                1.055 * v.powf(1. / 2.4) - 0.055
            };
            bytes.push((s.clamp(0., 1.) * 255.).round() as u8);
        }
        bytes.push((p[3].clamp(0., 1.) * 255.).round() as u8);
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_png_compressions_are_lossless() {
        let rgba: Vec<u8> = (0..64).map(|n| (n * 37) as u8).collect();
        for compression in [
            PngCompression::Fast,
            PngCompression::Balanced,
            PngCompression::High,
            PngCompression::None,
        ] {
            let result = PngEncoding::from_rgba8(4, 4, rgba.clone(), compression)
                .unwrap()
                .wait_with_timing()
                .unwrap();
            assert_eq!(
                image::load_from_memory(&result.bytes)
                    .unwrap()
                    .into_rgba8()
                    .into_raw(),
                rgba
            );
            assert_eq!(result.gpu_wait_ms, 0.);
        }
    }
}
