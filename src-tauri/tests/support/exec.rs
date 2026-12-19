use arr_drivers::{runner::supervisor::ProcessSupervisor, DriversModule};
use arr_kernel::runner::ExecServices;
use std::sync::Arc;

pub fn services() -> ExecServices {
    ExecServices::new(
        Arc::new(ProcessSupervisor::new().unwrap_or_else(|err| panic!("test supervisor: {err}"))),
        Arc::new(DriversModule),
    )
}
