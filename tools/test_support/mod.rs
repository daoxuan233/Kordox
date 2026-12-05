//! Assertions for fallible test fixtures.

pub trait AssertValue<T>: Sized {
    #[track_caller]
    fn assert_value(self) -> T {
        self.assert_value_with("fixture did not produce a value")
    }

    #[track_caller]
    fn assert_value_with(self, message: &str) -> T;
}

impl<T> AssertValue<T> for Option<T> {
    #[track_caller]
    fn assert_value_with(self, message: &str) -> T {
        match self {
            Some(value) => value,
            None => panic!("{message}"),
        }
    }
}

impl<T, E: std::fmt::Debug> AssertValue<T> for Result<T, E> {
    #[track_caller]
    fn assert_value_with(self, message: &str) -> T {
        match self {
            Ok(value) => value,
            Err(error) => panic!("{message}: {error:?}"),
        }
    }
}
