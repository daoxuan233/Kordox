use snow::Builder;

pub(super) fn inject<'a>(builder: Builder<'a>, ephemeral: &'a [u8; 32]) -> Builder<'a> {
    builder.fixed_ephemeral_key_for_testing_only(ephemeral)
}
