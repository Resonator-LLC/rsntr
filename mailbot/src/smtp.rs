//! Sending mail (SMTP).

use anyhow::{Context, Result};
use lettre::transport::smtp::authentication::Credentials;
use lettre::{AsyncSmtpTransport, AsyncTransport, Tokio1Executor};

use crate::config::{Smtp, Tls, secret};

/// Sends a mail through the mailbox's server.
pub async fn send(smtp: &Smtp, message: &lettre::Message) -> Result<()> {
    let builder = match smtp.tls {
        Tls::Implicit => AsyncSmtpTransport::<Tokio1Executor>::relay(&smtp.host),
        Tls::Starttls => AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp.host),
        Tls::None => Ok(AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(
            &smtp.host,
        )),
    }
    .with_context(|| format!("cannot use the mail server {}", smtp.host))?;
    let mut builder = builder
        .port(smtp.port)
        .timeout(Some(std::time::Duration::from_secs(60)));
    if !smtp.user.is_empty() {
        let password = match &smtp.password_file {
            Some(path) => secret(path)?,
            None => String::new(),
        };
        builder = builder.credentials(Credentials::new(smtp.user.clone(), password));
    }
    builder
        .build()
        .send(message.clone())
        .await
        .with_context(|| format!("{} did not take the mail", smtp.host))?;
    Ok(())
}
