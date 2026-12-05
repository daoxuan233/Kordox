use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_utc_ms() -> i64 {
    let millis = match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(elapsed) => elapsed.as_millis() as i128,
        Err(before_epoch) => -(before_epoch.duration().as_millis() as i128),
    };
    i64::try_from(millis).unwrap_or(if millis < 0 { i64::MIN } else { i64::MAX })
}
