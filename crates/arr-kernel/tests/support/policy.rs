// Shared by integration fixtures only. Exercise the same two submissions as the desktop.
use arr_kernel::{
    error::{AppError, ErrorCode},
    ipc::dto::{PolicyProfile, PolicyUpdateReq},
    storage::Storage,
};

pub(crate) trait PolicyFixture {
    async fn confirm_policy(&self, req: PolicyUpdateReq) -> Result<PolicyProfile, AppError>;
}

impl PolicyFixture for Storage {
    async fn confirm_policy(&self, mut req: PolicyUpdateReq) -> Result<PolicyProfile, AppError> {
        let err = match self.update_policy(req.clone()).await {
            Err(e) if e.code == ErrorCode::ConfirmationRequired => e,
            Err(e) => return Err(e),
            Ok(_) => panic!("policy changed without confirmation"),
        };
        req.confirm = Some(
            serde_json::from_value(err.detail.unwrap_or_default()).map_err(|_| {
                AppError::new(ErrorCode::InvalidArgument, "Invalid policy challenge")
            })?,
        );
        self.update_policy(req).await
    }
}
