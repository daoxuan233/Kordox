use serde::{de::Error as _, Deserialize, Deserializer, Serialize, Serializer};

const MAX: i64 = (1 << 53) - 1;
const OUT_OF_RANGE: &str = "expected a JavaScript safe integer";

fn integer<E: serde::de::Error>(n: serde_json::Number, min: i64) -> Result<i64, E> {
    // JSON.parse has one numeric type: 2, 2.0 and 2e0 have identical wire meaning.
    let n = n.as_f64().ok_or_else(|| E::custom(OUT_OF_RANGE))?;
    if n.fract() == 0.0 && (min as f64..=MAX as f64).contains(&n) {
        Ok(n as i64)
    } else {
        Err(E::custom(OUT_OF_RANGE))
    }
}

macro_rules! safe_integer {
    ($module:ident, $ty:ty, $min:expr) => {
        pub(crate) mod $module {
            use super::*;
            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<$ty, D::Error> {
                integer(serde_json::Number::deserialize(d)?, $min).map(|n| n as $ty)
            }
            pub fn serialize<S: Serializer>(v: &$ty, s: S) -> Result<S::Ok, S::Error> {
                if (i128::from($min)..=i128::from(MAX)).contains(&i128::from(*v)) {
                    v.serialize(s)
                } else {
                    Err(serde::ser::Error::custom(OUT_OF_RANGE))
                }
            }
        }
    };
}
safe_integer!(signed, i64, -MAX);
safe_integer!(unsigned, u64, 0);

pub(crate) mod nullable_signed {
    use super::*;
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
        Option::<serde_json::Number>::deserialize(d)?
            .map(|n| integer(n, -MAX))
            .transpose()
    }
    pub fn serialize<S: Serializer>(v: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(n) => signed::serialize(n, s),
            None => s.serialize_none(),
        }
    }
}

pub(crate) mod nullable_unsigned {
    pub use super::optional_unsigned::serialize;
    use super::*;
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        Option::<serde_json::Number>::deserialize(d)?
            .map(|n| integer(n, 0).map(|n| n as u64))
            .transpose()
    }
}

pub(crate) mod optional_unsigned {
    use super::*;
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        unsigned::deserialize(d).map(Some)
    }
    pub fn serialize<S: Serializer>(v: &Option<u64>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(n) => unsigned::serialize(n, s),
            None => s.serialize_none(),
        }
    }
}

pub(crate) fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

// Unlike a defaulted Option, a nullable field still requires the key to be present.
pub(crate) fn nullable<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

macro_rules! checked_field {
    ($name:ident, $owned:ty, $view:ty, $valid:expr, $msg:literal) => {
        pub(crate) mod $name {
            use super::*;
            fn valid(v: &$view) -> bool {
                ($valid)(v)
            }

            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<$owned, D::Error> {
                let v = <$owned>::deserialize(d)?;
                if valid(&v) {
                    Ok(v)
                } else {
                    Err(D::Error::custom($msg))
                }
            }
            pub fn serialize<S: Serializer>(v: &$view, s: S) -> Result<S::Ok, S::Error> {
                if valid(v) {
                    v.serialize(s)
                } else {
                    Err(serde::ser::Error::custom($msg))
                }
            }
        }
    };
}
checked_field!(
    id,
    String,
    str,
    |s: &str| s.chars().count() <= 64,
    "id exceeds 64 characters"
);
checked_field!(
    error_id,
    Option<String>,
    Option<String>,
    |s: &Option<String>| s.as_ref().is_none_or(|id| id.chars().count() <= 64),
    "id exceeds 64 characters"
);
checked_field!(
    request_id,
    String,
    str,
    |s: &str| (1..=128).contains(&s.chars().count()),
    "invalid requestId length"
);
checked_field!(
    prompt,
    String,
    str,
    |s: &str| s.len() <= 32 * 1024,
    "prompt exceeds 32 KiB"
);
checked_field!(
    refs,
    Vec<String>,
    [String],
    |v: &[String]| v.len() <= 20,
    "more than 20 references"
);
checked_field!(
    query,
    String,
    str,
    |s: &str| s.chars().count() <= 128,
    "query exceeds 128 characters"
);
checked_field!(limit, u32, u32, |n: &u32| *n <= 50, "limit exceeds 50");
checked_field!(
    seats,
    Vec<crate::wire::RaceSeat>,
    [crate::wire::RaceSeat],
    |v: &[crate::wire::RaceSeat]| (2..=4).contains(&v.len()),
    "race requires two to four seats"
);
checked_field!(
    disabled,
    bool,
    bool,
    |v: &bool| !v,
    "feature not available in CCP v1"
);
checked_field!(
    enabled,
    bool,
    bool,
    |v: &bool| *v,
    "WebAuthn required for tier two"
);
checked_field!(
    endpoint,
    String,
    str,
    |s: &str| s.starts_with("https://") && s.len() > 8 && s.len() <= 2048,
    "expected HTTPS push endpoint"
);
checked_field!(
    supported,
    [u8; 1],
    [u8; 1],
    |v: &[u8; 1]| *v == [1],
    "expected CCP version one"
);
checked_field!(
    code_length,
    u8,
    u8,
    |n: &u8| *n == 4,
    "confirmation code length must be four"
);
