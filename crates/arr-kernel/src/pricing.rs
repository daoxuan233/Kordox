//! Append-only budget rate cards. Freeze a version per run; never fall back to
//! a different model, alias or revision. Rates are USD nanounits per token.

pub const CURRENT_VERSION: &str = "v1";
pub const NANOS_PER_MICRO: u64 = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Price {
    pub input_nanos: u32,
    pub output_nanos: u32,
    pub cached_nanos: Option<u32>,
}

// Standard short-context text rates, 2026-12-15. These are budget estimates,
// not invoices for other processing tiers, cache writes or tools.
// https://developers.openai.com/api/docs/pricing/
// https://developers.openai.com/api/docs/models/gpt-6.2-astra
const V1: &[(&str, Price)] = &[
    (
        "gpt-6.2-sol",
        Price {
            input_nanos: 2_000,
            output_nanos: 10_000,
            cached_nanos: Some(100),
        },
    ),
    (
        "gpt-6.2-astra",
        Price {
            input_nanos: 8_000,
            output_nanos: 40_000,
            cached_nanos: Some(400),
        },
    ),
];

pub fn lookup(version: &str, model: &str) -> Option<&'static Price> {
    let table = match version {
        "v1" => V1,
        _ => return None,
    };
    table
        .iter()
        .find(|(id, _)| *id == model)
        .map(|(_, rate)| rate)
}

/// Cached tokens are a subset of input for these models. Bill them separately
/// (omit only that component without a cached rate). No per-span rounding.
/// Missing prices and inconsistent counts are unknown, never free.
pub fn cost_nanos(
    version: &str,
    model: &str,
    input: u64,
    output: u64,
    cached: u64,
) -> Option<u128> {
    let rate = lookup(version, model)?;
    let uncached = input.checked_sub(cached)?;
    // Three u64 * u32 products, including their sum, fit in u128.
    Some(
        u128::from(uncached) * u128::from(rate.input_nanos)
            + u128::from(output) * u128::from(rate.output_nanos)
            + u128::from(cached) * u128::from(rate.cached_nanos.unwrap_or(0)),
    )
}
