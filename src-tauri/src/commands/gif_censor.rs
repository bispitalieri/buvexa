use crate::{
  constants::CONVERSION_PROGRESS_EVENT,
  formats::get_file_ext,
  images::run_gif_censor_image_magick,
  models::{self, GifCensorRequest, JobUpdate, QueueState},
  paths::{canonical_existing_file, validate_output},
};
use tauri::{Emitter, State};
use uuid::Uuid;

const MAX_REGIONS: usize = 100;
const MAX_PIXELS: u64 = 100_000_000;
const MAX_BLUR_RADIUS: u8 = 30;
const MIN_PIXEL_SIZE: u8 = 2;
const MAX_PIXEL_SIZE: u8 = 64;

fn is_hex_color(value: &str) -> bool {
  value.len() == 7
    && value.starts_with('#')
    && value[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[tauri::command]
pub(crate) async fn enqueue_gif_censor(
  app: tauri::AppHandle,
  state: State<'_, QueueState>,
  request: GifCensorRequest,
) -> Result<String, String> {
  let input = canonical_existing_file(&request.input_path)?;
  if get_file_ext(&input) != "gif" {
    return Err(crate::t!("gif_censor.gif_only"));
  }
  if request.rectangles.is_empty() {
    return Err(crate::t!("gif_censor.no_regions"));
  }
  if request.rectangles.len() > MAX_REGIONS {
    return Err(crate::t!(
      "gif_censor.too_many_regions",
      count = MAX_REGIONS.to_string()
    ));
  }
  if !matches!(request.mode.as_str(), "blur" | "pixel" | "solid") {
    return Err(crate::t!("gif_censor.invalid_mode"));
  }
  if request.blur_radius == 0 || request.blur_radius > MAX_BLUR_RADIUS {
    return Err(crate::t!("gif_censor.invalid_blur_radius"));
  }
  if !(MIN_PIXEL_SIZE..=MAX_PIXEL_SIZE).contains(&request.pixel_size) {
    return Err(crate::t!("gif_censor.invalid_pixel_size"));
  }
  if !is_hex_color(&request.solid_color) {
    return Err(crate::t!("gif_censor.invalid_solid_color"));
  }

  let (width, height) = image::ImageReader::open(&input)
    .map_err(|error| crate::t!("gif_censor.image_read_failed", error = error.to_string()))?
    .with_guessed_format()
    .map_err(|error| crate::t!("gif_censor.image_read_failed", error = error.to_string()))?
    .into_dimensions()
    .map_err(|error| crate::t!("gif_censor.image_read_failed", error = error.to_string()))?;
  if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
    return Err(crate::t!("gif_censor.dimensions_invalid"));
  }
  for rect in &request.rectangles {
    let Some(right) = rect.x.checked_add(rect.width) else {
      return Err(crate::t!("gif_censor.invalid_region"));
    };
    let Some(bottom) = rect.y.checked_add(rect.height) else {
      return Err(crate::t!("gif_censor.invalid_region"));
    };
    if rect.width == 0 || rect.height == 0 || right > width || bottom > height {
      return Err(crate::t!("gif_censor.invalid_region"));
    }
  }

  let output = validate_output(&request.output_path, "gif", request.auto_rename_outputs)?;
  let _queue_permit = state.queue_limit.clone().try_acquire_owned().map_err(|_| {
    crate::t!(
      "conversion.queue_full",
      count = crate::constants::MAX_QUEUE_SIZE.to_string()
    )
  })?;
  let id = Uuid::new_v4().to_string();
  let semaphore = state.slots.clone();
  let task_id = id.clone();
  tauri::async_runtime::spawn(async move {
    let _permit = match semaphore.acquire_owned().await {
      Ok(permit) => permit,
      Err(_) => return,
    };
    let _ = app.emit(
      CONVERSION_PROGRESS_EVENT,
      JobUpdate {
        id: task_id.clone(),
        status: "running".into(),
        progress: 0,
        output_path: None,
        error: None,
      },
    );
    let result = run_gif_censor_image_magick(&app, &input, &output, &request, &task_id).await;
    let update = match result {
      Ok(()) => JobUpdate {
        id: task_id,
        status: "completed".into(),
        progress: 100,
        output_path: Some(output.to_string_lossy().into_owned()),
        error: None,
      },
      Err(error) => JobUpdate {
        id: task_id,
        status: "failed".into(),
        progress: 0,
        output_path: None,
        error: Some(error),
      },
    };
    models::emit_job_update(&app, CONVERSION_PROGRESS_EVENT, update);
  });
  Ok(id)
}

#[cfg(test)]
mod tests {
  use super::is_hex_color;

  #[test]
  fn accepts_only_six_digit_hex_colors() {
    assert!(is_hex_color("#000000"));
    assert!(is_hex_color("#e52B50"));
    assert!(!is_hex_color("#12345"));
    assert!(!is_hex_color("#1234567"));
    assert!(!is_hex_color("123456"));
    assert!(!is_hex_color("#12GG56"));
  }
}
