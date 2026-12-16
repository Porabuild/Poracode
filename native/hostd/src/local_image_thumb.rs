//! Cover-sized PNG thumbnail generation for local images over bounded stdin/stdout CLI.

use std::io::{Cursor, Read, Write};

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::png::PngEncoder;
use image::metadata::Orientation;
use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader,
};

const MAX_INPUT_BYTES: usize = 64 * 1024 * 1024;
const THUMB_INPUT_PIXEL_LIMIT: u64 = 64 * 1024 * 1024;
const MAX_TARGET_PX: u32 = 4096;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// CLI entry point for `poracode-hostd --local-image-thumb-v1 --px <1..=4096>`.
///
/// Reads raw PNG or JPEG bytes from stdin and writes a cover-sized PNG
/// thumbnail to stdout.
pub fn serve_cli(args: &[String]) -> Result<(), String> {
    let px = parse_px_arg(args)?;
    let mut bytes = Vec::new();
    std::io::stdin()
        .lock()
        .take((MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("failed to read image input from stdin: {error}"))?;
    if bytes.is_empty() {
        return Err("empty image input".to_owned());
    }
    if bytes.len() > MAX_INPUT_BYTES {
        return Err("image input exceeds size limit".to_owned());
    }
    let png = create_thumbnail(&bytes, px)?;
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(&png)
        .map_err(|error| format!("failed to write PNG thumbnail to stdout: {error}"))?;
    stdout
        .flush()
        .map_err(|error| format!("failed to flush PNG thumbnail to stdout: {error}"))?;
    Ok(())
}

fn parse_px_arg(args: &[String]) -> Result<u32, String> {
    let mut index = usize::from(
        args.first()
            .is_some_and(|arg| arg == "--local-image-thumb-v1"),
    );
    let mut px: Option<u32> = None;
    while index < args.len() {
        let arg = &args[index];
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) => (flag, Some(value)),
            None => (arg.as_str(), None),
        };
        match flag {
            "--px" => {
                if px.is_some() {
                    return Err("--px specified more than once".to_owned());
                }
                let raw = match inline {
                    Some(value) if !value.is_empty() => value,
                    Some(_) => return Err("--px requires a value".to_owned()),
                    None => {
                        index += 1;
                        args.get(index)
                            .map(String::as_str)
                            .filter(|value| !value.is_empty())
                            .ok_or_else(|| "--px requires a value".to_owned())?
                    }
                };
                let parsed: u32 = raw
                    .parse()
                    .map_err(|_| format!("--px must be a positive integer, got {raw}"))?;
                if !(1..=MAX_TARGET_PX).contains(&parsed) {
                    return Err(format!(
                        "--px must be between 1 and {MAX_TARGET_PX}, got {parsed}"
                    ));
                }
                px = Some(parsed);
            }
            other => {
                return Err(format!(
                    "unknown argument for --local-image-thumb-v1: {other}"
                ));
            }
        }
        index += 1;
    }
    px.ok_or_else(|| "--local-image-thumb-v1 requires --px <1..=4096>".to_owned())
}

fn is_animated_png(bytes: &[u8]) -> bool {
    if !bytes.starts_with(PNG_SIGNATURE) {
        return false;
    }
    let mut offset = PNG_SIGNATURE.len();
    while let Some(header_end) = offset.checked_add(12) {
        if header_end > bytes.len() {
            break;
        }
        let length = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let chunk_type = &bytes[offset + 4..offset + 8];
        if chunk_type == b"acTL" {
            return true;
        }
        if chunk_type == b"IDAT" {
            return false;
        }
        let Some(next) = header_end.checked_add(length) else {
            return false;
        };
        offset = next;
    }
    false
}

fn cover_dimensions(width: u32, height: u32, px: u32) -> (u32, u32) {
    if width <= px || height <= px {
        (width, height)
    } else if width >= height {
        let target_width = ((f64::from(width) * f64::from(px)) / f64::from(height))
            .round()
            .max(1.0) as u32;
        (target_width, px)
    } else {
        let target_height = ((f64::from(height) * f64::from(px)) / f64::from(width))
            .round()
            .max(1.0) as u32;
        (px, target_height)
    }
}

/// Decodes a static PNG or JPEG, applies EXIF orientation, downscales with
/// cover semantics (never enlarging), and encodes the thumbnail as PNG.
pub fn create_thumbnail(bytes: &[u8], px: u32) -> Result<Vec<u8>, String> {
    if !(1..=MAX_TARGET_PX).contains(&px) {
        return Err(format!(
            "px must be between 1 and {MAX_TARGET_PX}, got {px}"
        ));
    }
    if bytes.is_empty() {
        return Err("empty image input".to_owned());
    }
    if bytes.len() > MAX_INPUT_BYTES {
        return Err("image input exceeds size limit".to_owned());
    }
    if is_animated_png(bytes) {
        return Err("animated PNG".to_owned());
    }

    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("failed to probe image format: {error}"))?;
    if !matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::Jpeg)) {
        return Err("unsupported image format".to_owned());
    }

    let mut decoder = reader
        .into_decoder()
        .map_err(|error| format!("failed to decode image header: {error}"))?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || u64::from(width).saturating_mul(u64::from(height)) > THUMB_INPUT_PIXEL_LIMIT
    {
        return Err("image dimensions exceed thumbnail limit".to_owned());
    }

    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("failed to decode image: {error}"))?;
    img.apply_orientation(orientation);

    let (cur_width, cur_height) = (img.width(), img.height());
    let (target_width, target_height) = cover_dimensions(cur_width, cur_height, px);
    if target_width == 0 || target_height == 0 {
        return Err("invalid thumbnail dimensions".to_owned());
    }

    if (target_width, target_height) != (cur_width, cur_height) {
        let rgba = img.to_rgba8();
        let src = ImageRef::new(cur_width, cur_height, rgba.as_raw(), PixelType::U8x4)
            .map_err(|error| format!("failed to create resize source: {error}"))?;
        let mut dst = Image::new(target_width, target_height, PixelType::U8x4);
        let mut resizer = Resizer::new();
        let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
        resizer
            .resize(&src, &mut dst, &options)
            .map_err(|error| format!("failed to resize image: {error}"))?;

        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(
                dst.buffer(),
                target_width,
                target_height,
                ExtendedColorType::Rgba8,
            )
            .map_err(|error| format!("failed to encode PNG thumbnail: {error}"))?;
        return Ok(out);
    }

    let mut out = Vec::new();
    img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|error| format!("failed to encode PNG thumbnail: {error}"))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use image::codecs::jpeg::JpegEncoder;
    use image::{GenericImageView, RgbImage};

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        let img = RgbImage::from_pixel(width, height, image::Rgb([0x10, 0x80, 0x80]));
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .expect("encode test PNG");
        out
    }

    fn make_jpeg_with_exif_orientation(width: u32, height: u32, orientation: u16) -> Vec<u8> {
        let img = RgbImage::from_pixel(width, height, image::Rgb([0xc0, 0x20, 0x20]));
        let mut exif = Vec::with_capacity(22);
        exif.extend_from_slice(b"II\x2a\x00");
        exif.extend_from_slice(&8u32.to_le_bytes());
        exif.extend_from_slice(&1u16.to_le_bytes());
        exif.extend_from_slice(&0x0112u16.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&orientation.to_le_bytes());
        exif.extend_from_slice(&0u16.to_le_bytes());

        let mut out = Vec::new();
        let mut encoder = JpegEncoder::new(&mut out);
        encoder.set_exif_metadata(exif).expect("set EXIF");
        encoder
            .write_image(img.as_raw(), width, height, ExtendedColorType::Rgb8)
            .expect("encode test JPEG");
        out
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xffff_ffff;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xedb8_8320 & mask);
            }
        }
        !crc
    }

    fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        let mut crc_input = Vec::with_capacity(4 + data.len());
        crc_input.extend_from_slice(chunk_type);
        crc_input.extend_from_slice(data);
        out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
    }

    fn make_raw_png(width: u32, height: u32, include_actl: bool) -> Vec<u8> {
        let mut out = Vec::from(*PNG_SIGNATURE);
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB
        push_png_chunk(&mut out, b"IHDR", &ihdr);
        if include_actl {
            let mut actl = Vec::with_capacity(8);
            actl.extend_from_slice(&2u32.to_be_bytes()); // num_frames
            actl.extend_from_slice(&0u32.to_be_bytes()); // num_plays
            push_png_chunk(&mut out, b"acTL", &actl);
        }
        push_png_chunk(&mut out, b"IDAT", &[]);
        push_png_chunk(&mut out, b"IEND", &[]);
        out
    }

    fn decode_png_dimensions(png: &[u8]) -> (u32, u32) {
        let reader = ImageReader::new(Cursor::new(png))
            .with_guessed_format()
            .expect("probe PNG");
        assert_eq!(reader.format(), Some(ImageFormat::Png));
        reader.decode().expect("decode PNG").dimensions()
    }

    #[test]
    fn resizes_landscape_png_with_cover_dimensions() {
        let input = make_png(1600, 1000);
        let thumb = create_thumbnail(&input, 64).expect("create thumbnail");
        assert_eq!(decode_png_dimensions(&thumb), (102, 64));
    }

    #[test]
    fn resizes_portrait_png_with_cover_dimensions() {
        let input = make_png(1000, 1600);
        let thumb = create_thumbnail(&input, 64).expect("create thumbnail");
        assert_eq!(decode_png_dimensions(&thumb), (64, 102));
    }

    #[test]
    fn never_enlarges_smaller_image() {
        let input = make_png(20, 10);
        let thumb = create_thumbnail(&input, 64).expect("create thumbnail");
        assert_eq!(decode_png_dimensions(&thumb), (20, 10));
    }

    #[test]
    fn applies_exif_orientation_before_resizing() {
        let input = make_jpeg_with_exif_orientation(600, 1000, 6);
        let thumb = create_thumbnail(&input, 60).expect("create oriented thumbnail");
        assert_eq!(decode_png_dimensions(&thumb), (100, 60));
    }

    #[test]
    fn rejects_apng_svg_gif_corrupt_and_oversized_pixel_images() {
        let apng = make_raw_png(8, 8, true);
        assert!(create_thumbnail(&apng, 4).is_err());

        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"/>"#;
        assert!(create_thumbnail(svg, 4).is_err());

        let gif = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x00\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;";
        assert!(create_thumbnail(gif, 4).is_err());

        assert!(create_thumbnail(b"not an image", 64).is_err());
        assert!(create_thumbnail(b"", 64).is_err());

        let huge_png = make_raw_png(8193, 8193, false);
        assert!(create_thumbnail(&huge_png, 64).is_err());
    }

    #[test]
    fn parses_px_cli_argument() {
        assert_eq!(
            parse_px_arg(&["--local-image-thumb-v1".into(), "--px".into(), "64".into()]),
            Ok(64)
        );
        assert_eq!(parse_px_arg(&["--px=128".into()]), Ok(128));
        assert!(parse_px_arg(&["--px".into(), "0".into()]).is_err());
        assert!(parse_px_arg(&["--px".into(), "4097".into()]).is_err());
        assert!(parse_px_arg(&[]).is_err());
    }
}
