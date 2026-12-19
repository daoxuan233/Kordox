use serde_json::{Number, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JcsError;

impl std::fmt::Display for JcsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("invalid canonical JSON payload")
    }
}
impl std::error::Error for JcsError {}

// Kept in lockstep with arr-kernel's approval::confirm until the shared JCS move.
pub fn canonical_json(value: &Value) -> Result<String, JcsError> {
    let mut out = String::new();
    write_jcs(value, &mut out)?;
    Ok(out)
}

fn write_jcs(value: &Value, out: &mut String) -> Result<(), JcsError> {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, (key, value)) in entries.into_iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).map_err(|_| invalid_payload())?);
                out.push(':');
                write_jcs(value, out)?;
            }
            out.push('}');
        }
        Value::Array(values) => {
            out.push('[');
            for (i, value) in values.iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                write_jcs(value, out)?;
            }
            out.push(']');
        }
        Value::Number(number) => write_number(number, out)?,
        other => out.push_str(&other.to_string()),
    }
    Ok(())
}

// JCS uses IEEE-754 numbers and ECMAScript's fixed/scientific notation thresholds.
fn write_number(number: &Number, out: &mut String) -> Result<(), JcsError> {
    let n = number.as_f64().ok_or_else(invalid_payload)?;
    if n == 0.0 {
        out.push('0');
        return Ok(());
    }
    let shortest = Number::from_f64(n.abs())
        .ok_or_else(invalid_payload)?
        .to_string();
    let (mantissa, exponent) = match shortest.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<i32>().map_err(|_| invalid_payload())?),
        None => (shortest.as_str(), 0),
    };
    let digits = mantissa.replace('.', "");
    let significant = digits.trim_start_matches('0');
    let point = mantissa.find('.').unwrap_or(mantissa.len()) as i32 + exponent
        - (digits.len() - significant.len()) as i32;
    let digits = significant.trim_end_matches('0');
    if n < 0.0 {
        out.push('-');
    }
    if !(-5..=21).contains(&point) {
        let (first, rest) = digits.split_at(1);
        out.push_str(first);
        if !rest.is_empty() {
            out.push('.');
            out.push_str(rest);
        }
        out.push_str(&format!("e{:+}", point - 1));
    } else if point <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-point) as usize));
        out.push_str(digits);
    } else if point as usize >= digits.len() {
        out.push_str(digits);
        out.extend(std::iter::repeat_n('0', point as usize - digits.len()));
    } else {
        let (left, right) = digits.split_at(point as usize);
        out.push_str(left);
        out.push('.');
        out.push_str(right);
    }
    Ok(())
}

fn invalid_payload() -> JcsError {
    JcsError
}
