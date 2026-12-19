use crate::{
  constants::CONVERSION_PROGRESS_EVENT,
  models::{CropRequest, GifCensorRequest, JobUpdate},
  tools::{append_stderr_tail, tool_command},
};
use std::{
  fs::OpenOptions,
  io::{BufReader, Read, Seek, SeekFrom, Write},
  path::Path,
};
use tauri_plugin_shell::process::CommandEvent;
use uuid::Uuid;

const MAX_SVG_INPUT_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) async fn run_gif_censor_image_magick(
  app: &tauri::AppHandle,
  input: &Path,
  output: &Path,
  request: &GifCensorRequest,
  job_id: &str,
) -> Result<(), String> {
  let parent = output
    .parent()
    .ok_or_else(|| crate::t!("paths.invalid_output"))?;
  let temporary = parent.join(format!(".buvexa-{}.gif", Uuid::new_v4()));
  let input_path = input.to_path_buf();
  let temporary_path = temporary.clone();
  let request = request.clone();
  let app = app.clone();
  let job_id = job_id.to_owned();
  let result = tauri::async_runtime::spawn_blocking(move || {
      censor_gif_frames(&input_path, &temporary_path, &request, |progress| {
        crate::models::emit_job_update(
          &app,
          CONVERSION_PROGRESS_EVENT,
          JobUpdate {
            id: job_id.clone(), status: "running".into(), progress,
            output_path: None, error: None,
          },
        );
      })
    }).await.map_err(|error| error.to_string())?;
  let result = result.and_then(|()| copy_gif_output(&temporary, output));
  let _ = std::fs::remove_file(temporary);
  result
}

fn copy_gif_output(temporary: &Path, output: &Path) -> Result<(), String> {
  let mut output_created = false;
  let result = (|| {
    let mut source = std::fs::File::open(temporary)
      .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?;
    let mut destination = OpenOptions::new().write(true).create_new(true).open(output)
      .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?;
    output_created = true;
    std::io::copy(&mut source, &mut destination)
      .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?;
    destination.sync_all()
      .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))
  })();
  if result.is_err() && output_created { let _ = std::fs::remove_file(output); }
  result
}

pub fn gif_frame_count(path: &Path) -> Result<u32, String> {
  let mut reader = BufReader::new(std::fs::File::open(path)
    .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?);
  let mut header = [0u8; 13];
  reader.read_exact(&mut header)
    .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?;
  if &header[..6] != b"GIF87a" && &header[..6] != b"GIF89a" {
    return Err(crate::t!("images.convert_failed", diagnostics = "Input is not a GIF"));
  }
  if header[10] & 0x80 != 0 {
    reader.seek(SeekFrom::Current(3 * (1i64 << (u32::from(header[10] & 7) + 1))))
      .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?;
  }
  let mut frames = 0u32;
  loop {
    let mut marker = [0u8; 1];
    reader.read_exact(&mut marker)
      .map_err(|error| crate::t!("images.convert_failed", diagnostics = error.to_string()))?;
    match marker[0] {
      0x3b => break,
      0x21 => { let mut label = [0u8; 1]; reader.read_exact(&mut label).map_err(|e| e.to_string())?; skip_gif_sub_blocks(&mut reader)?; }
      0x2c => {
        let mut descriptor = [0u8; 9]; reader.read_exact(&mut descriptor).map_err(|e| e.to_string())?;
        if descriptor[8] & 0x80 != 0 {
          reader.seek(SeekFrom::Current(3 * (1i64 << (u32::from(descriptor[8] & 7) + 1))))
            .map_err(|error| error.to_string())?;
        }
        let mut code_size = [0u8; 1]; reader.read_exact(&mut code_size).map_err(|e| e.to_string())?;
        skip_gif_sub_blocks(&mut reader)?;
        frames = frames.saturating_add(1);
      }
      _ => return Err(crate::t!("images.convert_failed", diagnostics = "Invalid GIF block")),
    }
  }
  if frames == 0 { return Err(crate::t!("images.convert_failed", diagnostics = "GIF has no frames")); }
  Ok(frames)
}

fn skip_gif_sub_blocks(reader: &mut impl Read) -> Result<(), String> {
  loop {
    let mut length = [0u8; 1]; reader.read_exact(&mut length).map_err(|e| e.to_string())?;
    if length[0] == 0 { return Ok(()); }
    std::io::copy(&mut reader.take(u64::from(length[0])), &mut std::io::sink()).map_err(|e| e.to_string())?;
  }
}

fn censor_gif_frames<F>(input: &Path, output: &Path, request: &GifCensorRequest, mut progress: F) -> Result<(), String>
where F: FnMut(u8) {
  use image::{AnimationDecoder, codecs::gif::{GifDecoder, GifEncoder}};
  let decoder = GifDecoder::new(BufReader::new(std::fs::File::open(input).map_err(|e| e.to_string())?))
    .map_err(|e| e.to_string())?;
  let total = u64::from(gif_frame_count(input)?).max(1);
  let file = std::fs::File::create(output).map_err(|e| e.to_string())?;
  let mut encoder = GifEncoder::new_with_speed(file, 10);
  encoder.set_repeat(image::codecs::gif::Repeat::Infinite).map_err(|e| e.to_string())?;
  for (index, frame) in decoder.into_frames().enumerate() {
    let mut frame = frame.map_err(|e| e.to_string())?;
    let buffer = frame.buffer_mut();
    for rect in &request.rectangles {
      let right = rect.x.saturating_add(rect.width).min(buffer.width());
      let bottom = rect.y.saturating_add(rect.height).min(buffer.height());
      match request.mode.as_str() {
        "pixel" => {
          let step = u32::from(request.pixel_size).max(1);
          let mut y = rect.y;
          while y < bottom {
            let mut x = rect.x;
            while x < right {
              let sample = *buffer.get_pixel(x, y);
              for py in y..(y + step).min(bottom) {
                for px in x..(x + step).min(right) { buffer.put_pixel(px, py, sample); }
              }
              x += step;
            }
            y += step;
          }
        }
        "solid" => {
          let color = request.solid_color.trim_start_matches('#');
          let red = u8::from_str_radix(&color[0..2], 16).map_err(|e| e.to_string())?;
          let green = u8::from_str_radix(&color[2..4], 16).map_err(|e| e.to_string())?;
          let blue = u8::from_str_radix(&color[4..6], 16).map_err(|e| e.to_string())?;
          for y in rect.y..bottom { for x in rect.x..right { buffer.put_pixel(x, y, image::Rgba([red, green, blue, 255])); } }
        }
        "blur" => {
          let patch = image::imageops::crop_imm(buffer, rect.x, rect.y, right - rect.x, bottom - rect.y).to_image();
          let blurred = image::imageops::blur(&patch, f32::from(request.blur_radius));
          image::imageops::replace(buffer, &blurred, i64::from(rect.x), i64::from(rect.y));
        }
        _ => return Err("Unsupported GIF censor mode".into()),
      }
    }
    progress((((index as u64 + 1) * 99) / total).clamp(1, 99) as u8);
    encoder.encode_frame(frame).map_err(|e| e.to_string())?;
  }
  Ok(())
}

pub(crate) fn save_background_png(output: &Path, bytes: &[u8]) -> Result<(), String> {
  let png_signature = b"\x89PNG\r\n\x1a\n";
  if bytes.get(..8) != Some(png_signature) || bytes.get(12..16) != Some(b"IHDR") || bytes.len() < 24
  {
    return Err(crate::t!("images.invalid_png"));
  }
  let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
  let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
  let pixels = u64::from(width) * u64::from(height);
  if width == 0 || height == 0 || pixels > 100_000_000 {
    return Err(crate::t!("images.png_dimensions_invalid"));
  }

  if output.file_name().is_none() {
    return Err(crate::t!("paths.invalid_output_filename"));
  }
  let temporary = output.with_file_name(format!(".buvexa-{}.tmp", uuid::Uuid::new_v4()));
  let result = (|| {
    let mut file = OpenOptions::new()
      .write(true)
      .create_new(true)
      .open(&temporary)
      .map_err(|error| crate::t!("images.png_temp_create_failed", error = error.to_string()))?;
    file
      .write_all(bytes)
      .map_err(|error| crate::t!("images.png_write_failed", error = error.to_string()))?;
    file
      .sync_all()
      .map_err(|error| crate::t!("images.png_sync_failed", error = error.to_string()))?;
    std::fs::rename(&temporary, output)
      .map_err(|error| crate::t!("images.png_save_failed", error = error.to_string()))
  })();
  if result.is_err() {
    let _ = std::fs::remove_file(&temporary);
  }
  result
}

pub(crate) async fn run_crop_image_magick(
  app: &tauri::AppHandle,
  input: &Path,
  output: &Path,
  request: &CropRequest,
) -> Result<(), String> {
  let args = vec![
    input.to_string_lossy().into_owned(),
    "-auto-orient".into(),
    "-crop".into(),
    format!(
      "{}x{}+{}+{}",
      request.width, request.height, request.x, request.y
    ),
    "+repage".into(),
    output.to_string_lossy().into_owned(),
  ];
  if try_run_magick(app, args).await? {
    Ok(())
  } else {
    Err(crate::t!("images.no_converter"))
  }
}

async fn try_run_magick(app: &tauri::AppHandle, args: Vec<String>) -> Result<bool, String> {
  try_run_magick_with_progress(app, args, 1, |_| {}).await
}

const MAX_MONITOR_LINE_BYTES: usize = 1024;

fn parse_magick_progress(line: &[u8], total_frames: u32) -> Option<u8> {
  let line = String::from_utf8_lossy(line);
  if total_frames == 0 || line.starts_with("Load/") || line.starts_with("Save/") {
    return None;
  }
  let (completed, total) = line.split_once(" of ")?;
  let completed = completed
    .rsplit(|character: char| !character.is_ascii_digit())
    .find(|part| !part.is_empty())?
    .parse::<u32>()
    .ok()?;
  let total = total
    .chars()
    .take_while(char::is_ascii_digit)
    .collect::<String>()
    .parse::<u32>()
    .ok()?;
  if total <= 1 || completed == 0 || completed > total {
    return None;
  }
  if total < total_frames { return None; }
  let scaled = u64::from(completed) * u64::from(total_frames);
  let completed_frames = scaled.div_ceil(u64::from(total)).min(u64::from(total_frames));
  Some((completed_frames * 100 / u64::from(total_frames)).clamp(1, 99) as u8)
}

fn consume_magick_progress<F>(
  pending: &mut Vec<u8>,
  bytes: &[u8],
  total_frames: u32,
  on_progress: &mut F,
)
where
  F: FnMut(u8),
{
  pending.extend_from_slice(bytes);
  while let Some(end) = pending
    .iter()
    .position(|byte| matches!(byte, b'\r' | b'\n'))
  {
    let line = pending.drain(..end).collect::<Vec<_>>();
    pending.drain(..1);
    if let Some(progress) = parse_magick_progress(&line, total_frames) {
      on_progress(progress);
    }
  }
  if pending.len() > MAX_MONITOR_LINE_BYTES {
    pending.clear();
  }
}

async fn try_run_magick_with_progress<F>(
  app: &tauri::AppHandle,
  args: Vec<String>,
  total_frames: u32,
  mut on_progress: F,
) -> Result<bool, String>
where
  F: FnMut(u8),
{
  let mut diagnostics = Vec::new();
  match tool_command(app, "magick").args(args).spawn() {
    Ok((mut rx, _child)) => {
      let mut exit_code = None;
      let mut stderr_tail = Vec::new();
      let mut stdout_progress_pending = Vec::new();
      let mut stderr_progress_pending = Vec::new();
      while let Some(event) = rx.recv().await {
        match event {
          CommandEvent::Stdout(bytes) => {
            consume_magick_progress(
              &mut stdout_progress_pending,
              &bytes,
              total_frames,
              &mut on_progress,
            )
          }
          CommandEvent::Stderr(bytes) => {
            append_stderr_tail(&mut stderr_tail, &bytes);
            consume_magick_progress(
              &mut stderr_progress_pending,
              &bytes,
              total_frames,
              &mut on_progress,
            );
          }
          CommandEvent::Terminated(payload) => exit_code = payload.code,
          CommandEvent::Error(error) => diagnostics.push(format!("magick: {error}")),
          _ => {}
        }
      }
      if let Some(progress) = parse_magick_progress(&stdout_progress_pending, total_frames) {
        on_progress(progress);
      }
      if let Some(progress) = parse_magick_progress(&stderr_progress_pending, total_frames) {
        on_progress(progress);
      }
      if exit_code == Some(0) {
        return Ok(true);
      }

      let details = String::from_utf8_lossy(&stderr_tail).trim().to_owned();
      if !details.is_empty() {
        diagnostics.push(format!("magick: {details}"));
      } else if let Some(code) = exit_code {
        diagnostics.push(format!("magick è terminato con codice {code}"));
      }
    }
    Err(error) => diagnostics.push(format!("magick: {error}")),
  }

  if diagnostics.is_empty() {
    Ok(false)
  } else {
    Err(crate::t!(
      "images.convert_failed",
      diagnostics = diagnostics.join("; \n")
    ))
  }
}

pub(crate) async fn run_convert_image_magick(
  app: &tauri::AppHandle,
  input: &Path,
  output: &Path,
  out_ext: &str,
  quality: u8,
  preserve_metadata: bool,
) -> Result<(), String> {
  let input_text = input.to_string_lossy().into_owned();
  let output_text = output.to_string_lossy().into_owned();
  if out_ext == "ico" {
    let temporary_png = temporary_image_path(output, "png")?;
    let temporary_ico = temporary_image_path(output, "ico")?;

    let result = async {
      if is_svg_input(input) {
        let input_path = input.to_path_buf();
        let png_path = temporary_png.clone();
        tauri::async_runtime::spawn_blocking(move || rasterize_svg_for_ico(&input_path, &png_path))
          .await
          .map_err(|error| image_conversion_error(error.to_string()))??;
      } else {
        let args = image_magick_conversion_args(
          &input_text,
          &temporary_png.to_string_lossy(),
          out_ext,
          quality,
          preserve_metadata,
        );
        if !try_run_magick(app, args).await? {
          return Err(crate::t!("images.no_converter"));
        }
      }
      write_ico_from_png(&temporary_png, &temporary_ico)?;
      std::fs::hard_link(&temporary_ico, output)
        .map_err(|error| image_conversion_error(error.to_string()))?;
      Ok(())
    }
    .await;

    let _ = std::fs::remove_file(temporary_png);
    let _ = std::fs::remove_file(temporary_ico);
    return result;
  }

  let args = image_magick_conversion_args(
    &input_text,
    &output_text,
    out_ext,
    quality,
    preserve_metadata,
  );

  if try_run_magick(app, args).await? {
    return Ok(());
  }
  Err(crate::t!("images.no_converter"))
}

fn image_magick_conversion_args(
  input_text: &str,
  output_text: &str,
  out_ext: &str,
  quality: u8,
  preserve_metadata: bool,
) -> Vec<String> {
  let q = quality.clamp(1, 100);

  // Try ImageMagick first for all image-like formats (especially RAW, HEIC, etc.)
  let mut args = Vec::new();
  if is_svg_input(Path::new(input_text)) {
    // SVG rendering options must be set before ImageMagick reads the vector input.
    args.extend([
      "-background".into(),
      "none".into(),
      "-density".into(),
      "96".into(),
    ]);
  }
  args.push(input_text.into());
  if out_ext == "ico" {
    args.extend(["-resize".into(), "256x256>".into()]);
  }
  if !preserve_metadata {
    args.push("-strip".into());
  }
  // Quality setting varies by format
  match out_ext {
    "jpg" | "jpeg" => args.extend(["-quality".into(), q.to_string()]),
    "webp" => args.extend(["-quality".into(), q.to_string()]),
    "avif" => args.extend(["-quality".into(), q.to_string()]),
    "png" => {
      // For PNG, use compression level
      let comp = ((100 - q) * 9 / 100).min(9);
      args.extend(["-quality".into(), format!("{}00", comp)]);
    }
    "tif" | "tiff" => args.extend(["-compress".into(), "lzw".into()]),
    "ico" => {}
    _ => args.extend(["-quality".into(), q.to_string()]),
  }
  args.push(output_text.into());
  args
}

fn is_svg_input(input: &Path) -> bool {
  input
    .extension()
    .and_then(|extension| extension.to_str())
    .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"))
}

fn temporary_image_path(output: &Path, extension: &str) -> Result<std::path::PathBuf, String> {
  let parent = output
    .parent()
    .ok_or_else(|| crate::t!("paths.invalid_output"))?;
  Ok(parent.join(format!(".buvexa-{}.{}", Uuid::new_v4(), extension)))
}

fn rasterize_svg_for_ico(input: &Path, output: &Path) -> Result<(), String> {
  let file =
    std::fs::File::open(input).map_err(|error| image_conversion_error(error.to_string()))?;
  if file
    .metadata()
    .map_err(|error| image_conversion_error(error.to_string()))?
    .len()
    > MAX_SVG_INPUT_BYTES
  {
    return Err(svg_input_too_large_error());
  }
  let mut data = Vec::new();
  file
    .take(MAX_SVG_INPUT_BYTES + 1)
    .read_to_end(&mut data)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  if data.len() as u64 > MAX_SVG_INPUT_BYTES {
    return Err(svg_input_too_large_error());
  }

  let options = resvg::usvg::Options::default();
  let font_resolver = resvg::usvg::FontdbResolver::system();
  let resolvers = resvg::usvg::Resolvers {
    image_href: resvg::usvg::ImageHrefResolver {
      resolve_data: resvg::usvg::ImageHrefResolver::default_data_resolver(),
      resolve_string: Box::new(|_, _, _| None),
    },
    font: &font_resolver,
  };
  let tree = resvg::usvg::Tree::from_data_nested(&data, &options, &resolvers)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  let size = tree.size();
  let width = size.width();
  let height = size.height();
  if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
    return Err(image_conversion_error("SVG dimensions are invalid".into()));
  }

  let scale = (256.0 / width).min(256.0 / height).min(1.0);
  let output_width = (width * scale).ceil().clamp(1.0, 256.0) as u32;
  let output_height = (height * scale).ceil().clamp(1.0, 256.0) as u32;
  let mut pixmap = resvg::tiny_skia::Pixmap::new(output_width, output_height)
    .ok_or_else(|| image_conversion_error("Unable to allocate SVG raster image".into()))?;
  resvg::render(
    &tree,
    resvg::tiny_skia::Transform::from_scale(scale, scale),
    &mut pixmap.as_mut(),
  );
  let png = pixmap
    .encode_png()
    .map_err(|error| image_conversion_error(error.to_string()))?;
  let mut file = OpenOptions::new()
    .write(true)
    .create_new(true)
    .open(output)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  file
    .write_all(&png)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  file
    .sync_all()
    .map_err(|error| image_conversion_error(error.to_string()))
}

fn write_ico_from_png(input: &Path, output: &Path) -> Result<(), String> {
  let image = image::open(input)
    .map_err(|error| image_conversion_error(error.to_string()))?
    .to_rgba8();
  if image.width() > 256 || image.height() > 256 {
    return Err(image_conversion_error(
      "ICO source dimensions exceed 256x256".into(),
    ));
  }

  let icon_image = ico::IconImage::from_rgba_data(image.width(), image.height(), image.into_raw());
  let entry = ico::IconDirEntry::encode(&icon_image)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  let mut icon = ico::IconDir::new(ico::ResourceType::Icon);
  icon.add_entry(entry);

  let mut file = OpenOptions::new()
    .write(true)
    .create_new(true)
    .open(output)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  icon
    .write(&mut file)
    .map_err(|error| image_conversion_error(error.to_string()))?;
  file
    .sync_all()
    .map_err(|error| image_conversion_error(error.to_string()))
}

fn image_conversion_error(diagnostics: String) -> String {
  crate::t!("images.convert_failed", diagnostics = diagnostics)
}

fn svg_input_too_large_error() -> String {
  image_conversion_error(crate::t!("images.svg_input_too_large"))
}

#[cfg(test)]
mod tests {
  use super::{
    censor_gif_frames, image_magick_conversion_args,
    rasterize_svg_for_ico, write_ico_from_png,
  };
  use std::fs;
  use tempfile::TempDir;

  #[test]
  fn pixel_censor_preserves_gif_canvas_and_all_frames() {
    use image::{AnimationDecoder, Delay, Frame, ImageBuffer, Rgba, codecs::gif::{GifDecoder, GifEncoder}};
    use std::io::BufReader;
    let directory = TempDir::new().unwrap();
    let input = directory.path().join("source.gif");
    let output = directory.path().join("pixel.gif");
    let frames = (0..3).map(|frame_index| {
      let buffer = ImageBuffer::from_fn(8, 8, |x, y| Rgba([((x * 20) as u8), ((y * 20) as u8), frame_index * 60, 255]));
      Frame::from_parts(buffer, 0, 0, Delay::from_numer_denom_ms(100, 1))
    }).collect::<Vec<_>>();
    GifEncoder::new(std::fs::File::create(&input).unwrap()).encode_frames(frames).unwrap();
    let request = crate::models::GifCensorRequest { input_path: input.to_string_lossy().into_owned(), output_path: output.to_string_lossy().into_owned(), mode: "pixel".into(), blur_radius: 12, pixel_size: 2, solid_color: "#000000".into(), rectangles: vec![crate::models::GifCensorRect { x: 2, y: 2, width: 4, height: 4 }], auto_rename_outputs: true };
    censor_gif_frames(&input, &output, &request, |_| {}).unwrap();
    let decoded = GifDecoder::new(BufReader::new(std::fs::File::open(output).unwrap())).unwrap()
      .into_frames().collect_frames().unwrap();
    assert_eq!(decoded.len(), 3);
    for frame in decoded {
      assert_eq!(frame.buffer().dimensions(), (8, 8));
      assert_eq!(frame.buffer().get_pixel(2, 2), frame.buffer().get_pixel(3, 3));
      assert_eq!(frame.buffer().get_pixel(0, 0), &Rgba([0, 0, frame.buffer().get_pixel(0, 0)[2], 255]));
    }
  }

  #[test]
  fn ico_conversion_limits_dimensions_to_icon_maximum() {
    let args = image_magick_conversion_args("input.png", "output.ico", "ico", 80, false);

    assert_eq!(args.get(1).map(String::as_str), Some("-resize"));
    assert_eq!(args.get(2).map(String::as_str), Some("256x256>"));
    assert!(args.iter().position(|arg| arg == "-strip").unwrap() > 2);
    assert_eq!(args.last().map(String::as_str), Some("output.ico"));
  }

  #[test]
  fn non_ico_conversion_does_not_resize_the_input() {
    let args = image_magick_conversion_args("input.png", "output.png", "png", 80, false);

    assert!(!args.iter().any(|arg| arg == "-resize"));
  }

  #[test]
  fn svg_conversion_sets_raster_options_before_reading_svg() {
    let args = image_magick_conversion_args("icon.svg", "icon.png", "png", 80, false);

    let prefix = args.iter().take(5).map(String::as_str).collect::<Vec<_>>();
    assert_eq!(
      prefix,
      ["-background", "none", "-density", "96", "icon.svg"]
    );
    assert_eq!(args.last().map(String::as_str), Some("icon.png"));
  }

  #[test]
  fn svg_rasterizer_creates_bounded_png_for_ico_conversion() {
    let directory = TempDir::new().expect("temporary directory should be created");
    let svg_path = directory.path().join("icon.svg");
    let png_path = directory.path().join("icon.png");
    fs::write(
      &svg_path,
      r##"<svg xmlns="http://www.w3.org/2000/svg" width="512" height="128"><rect width="512" height="128" fill="#ff0000"/></svg>"##,
    )
    .expect("test SVG should be written");

    rasterize_svg_for_ico(&svg_path, &png_path).expect("SVG should rasterize");

    let raster = image::open(png_path).expect("rasterized PNG should be readable");
    assert_eq!((raster.width(), raster.height()), (256, 64));
    assert!(raster.to_rgba8().pixels().any(|pixel| pixel[3] > 0));
  }

  #[test]
  fn svg_rasterizer_rejects_oversized_input_without_creating_output() {
    let directory = TempDir::new().expect("temporary directory should be created");
    let svg_path = directory.path().join("large.svg");
    let png_path = directory.path().join("large.png");
    fs::File::create(&svg_path)
      .expect("test SVG should be created")
      .set_len(super::MAX_SVG_INPUT_BYTES + 1)
      .expect("test SVG should be oversized");

    assert!(rasterize_svg_for_ico(&svg_path, &png_path).is_err());
    assert!(!png_path.exists());
  }

  #[test]
  fn ico_writer_creates_a_non_empty_icon_file() {
    let directory = TempDir::new().expect("temporary directory should be created");
    let png_path = directory.path().join("source.png");
    let ico_path = directory.path().join("result.ico");
    let source = image::RgbaImage::from_raw(2, 1, vec![255, 0, 0, 255, 0, 255, 0, 255])
      .expect("test image should have valid pixel data");
    source.save(&png_path).expect("test PNG should be written");

    write_ico_from_png(&png_path, &ico_path).expect("ICO should be written");

    let bytes = fs::read(ico_path).expect("ICO should be readable");
    assert!(bytes.len() > 22);
    assert_eq!(&bytes[..4], &[0, 0, 1, 0]);
    assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), 1);
  }
}
