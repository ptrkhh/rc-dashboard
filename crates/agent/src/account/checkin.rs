//! One check-in: ask the account service which of the sign-ins behind the open
//! sessions have ended, and whether this computer is still on the account.
//! Only a definite answer changes anything; the caller acts on `Removed`.

use super::service::ServiceError;
use super::state::LinkState;
use super::Account;

#[derive(Debug)]
pub enum CheckOutcome {
    /// Still linked. `dropped` live sessions ended with their sign-in or before
    /// "sign out everywhere"; their connections are the caller's to close.
    Kept { dropped: usize },
    /// The owner removed this computer: nothing here is linked any more.
    Removed,
}

pub async fn check_in_once(a: &Account, st: &LinkState) -> Result<CheckOutcome, ServiceError> {
    let answer = a
        .service
        .check_in(&st.host_secret, &a.sessions.signins())
        .await?;
    if !answer.linked {
        return Ok(CheckOutcome::Removed);
    }
    Ok(CheckOutcome::Kept {
        dropped: a
            .sessions
            .drop_ended(&answer.ended, answer.sessions_valid_from),
    })
}
