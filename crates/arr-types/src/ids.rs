use uuid::Uuid;

pub type ProjectId = String;
pub type SessionId = String;
pub type TurnId = String;
pub type SpanId = String;
pub type ProviderId = String;
pub type AliasId = String;
pub type ExecutableId = String;
pub type NodeId = String;

pub fn new_id() -> String {
    Uuid::now_v7().to_string()
}
