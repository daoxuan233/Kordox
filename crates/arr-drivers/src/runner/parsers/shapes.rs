use serde_json::Value;

use crate::runner::contract::ShapeType;
pub use arr_kernel_api::exec::{ParserCapabilities, AGY_WRITE_TOOL_NAMES};

pub(super) fn agy_tool(name: &str, parameters: &Value) -> (ShapeType, Option<String>) {
    // Both observed write tools report their target as Path.
    let shape = if AGY_WRITE_TOOL_NAMES.contains(&name) {
        ShapeType::File
    } else {
        ShapeType::Tool
    };
    let key = if name == "run_command" {
        "CommandLine"
    } else {
        "Path"
    };
    (shape, super::nonempty(&parameters[key]).map(str::to_owned))
}
