//! Which push endpoints the server calls.
//!
//! An endpoint is a URL handed in by a signed-in account, and the server
//! then POSTs to it. So it must be an `https` URL without credentials, and
//! every address its host resolves to must be a public one (see
//! [`crate::public_address`]). The address check is made on the addresses
//! the connection is opened to ([`GuardedResolver`] is the HTTP client's
//! resolver), so a name that resolves differently later gains nothing.
//! Redirects are never followed.

use std::net::{IpAddr, SocketAddr};

use reqwest::Url;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use thiserror::Error;

use crate::public_address::classify;

/// The longest endpoint taken, in bytes. Real ones are a few hundred.
pub const MAX_ENDPOINT_LEN: usize = 2048;

/// Why an endpoint is refused. The messages name no address: they go
/// back to the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum EndpointError {
    #[error("the endpoint is not a valid URL")]
    Invalid,
    #[error("the endpoint is too long")]
    TooLong,
    #[error("the endpoint must be an https URL")]
    Scheme,
    #[error("the endpoint must not contain a user name or password")]
    Credentials,
    #[error("the endpoint is not at a public address")]
    NotPublic,
    #[error("the endpoint's host does not resolve")]
    Unresolvable,
}

/// The rules for endpoints. `allow_private` is the tests' escape hatch
/// (`web_push.allow_private_endpoints`): it also lets `http` through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EndpointPolicy {
    pub allow_private: bool,
}

/// The host of a URL if it is an address rather than a name. The parser
/// has already normalised the spellings of IPv4 addresses (`127.1`,
/// `0x7f.0.0.1`, `2130706433`).
fn address_host(url: &Url) -> Option<IpAddr> {
    let host = url.host_str()?;
    host.strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host)
        .parse()
        .ok()
}

impl EndpointPolicy {
    fn allows(&self, address: IpAddr) -> bool {
        self.allow_private || classify(address).is_public()
    }

    /// Checks what can be checked without resolving names: the form, the
    /// scheme, and the address if the host is one. Made before every
    /// push too, since an address in the URL never meets the resolver.
    pub fn check(&self, endpoint: &str) -> Result<Url, EndpointError> {
        if endpoint.len() > MAX_ENDPOINT_LEN {
            return Err(EndpointError::TooLong);
        }
        let url = Url::parse(endpoint).map_err(|_| EndpointError::Invalid)?;
        match url.scheme() {
            "https" => {}
            "http" if self.allow_private => {}
            _ => return Err(EndpointError::Scheme),
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(EndpointError::Credentials);
        }
        if url.host_str().is_none_or(str::is_empty) {
            return Err(EndpointError::Invalid);
        }
        if let Some(address) = address_host(&url)
            && !self.allows(address)
        {
            return Err(EndpointError::NotPublic);
        }
        Ok(url)
    }

    fn check_resolved(&self, addresses: &[SocketAddr]) -> Result<(), EndpointError> {
        if addresses.is_empty() {
            return Err(EndpointError::Unresolvable);
        }
        if addresses.iter().all(|address| self.allows(address.ip())) {
            Ok(())
        } else {
            Err(EndpointError::NotPublic)
        }
    }

    /// [`EndpointPolicy::check`], and resolves the host and checks its
    /// addresses: what adding a subscription does, to refuse early. The
    /// check that counts is made again when connecting.
    pub async fn check_resolving(&self, endpoint: &str) -> Result<Url, EndpointError> {
        let url = self.check(endpoint)?;
        if address_host(&url).is_none() {
            let host = url.host_str().unwrap_or_default();
            let port = url.port_or_known_default().unwrap_or(443);
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
                .await
                .map_err(|_| EndpointError::Unresolvable)?
                .collect();
            self.check_resolved(&addresses)?;
        }
        Ok(url)
    }
}

/// The origin of an endpoint, `https://host[:port]`: the audience of the
/// VAPID token.
pub fn audience(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// The resolver of the HTTP client that pushes: the system resolver,
/// refusing names with an address the policy does not allow.
#[derive(Debug, Clone, Copy)]
pub struct GuardedResolver(pub EndpointPolicy);

impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let policy = self.0;
        Box::pin(async move {
            let addresses: Vec<SocketAddr> =
                tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            policy.check_resolved(&addresses)?;
            let addresses: Addrs = Box::new(addresses.into_iter());
            Ok(addresses)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STRICT: EndpointPolicy = EndpointPolicy {
        allow_private: false,
    };
    const LAX: EndpointPolicy = EndpointPolicy {
        allow_private: true,
    };

    #[test]
    fn only_https_urls_at_public_addresses_pass() {
        for good in [
            "https://fcm.googleapis.com/fcm/send/abc:def",
            "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
            "https://web.push.apple.com/QGk",
            "https://8.8.8.8/push",
            "https://[2606:4700::1111]:8443/push",
        ] {
            assert!(STRICT.check(good).is_ok(), "{good}");
        }
        for (bad, why) in [
            ("", EndpointError::Invalid),
            ("fcm.googleapis.com/fcm/send/abc", EndpointError::Invalid),
            ("http://push.example.net/x", EndpointError::Scheme),
            ("ftp://push.example.net/x", EndpointError::Scheme),
            ("file:///etc/passwd", EndpointError::Scheme),
            (
                "https://user:pw@push.example.net/x",
                EndpointError::Credentials,
            ),
            (
                "https://user@push.example.net/x",
                EndpointError::Credentials,
            ),
            ("https://127.0.0.1/x", EndpointError::NotPublic),
            ("https://127.1/x", EndpointError::NotPublic),
            ("https://2130706433/x", EndpointError::NotPublic),
            ("https://0x7f.0.0.1/x", EndpointError::NotPublic),
            ("https://[::1]/x", EndpointError::NotPublic),
            ("https://[::ffff:127.0.0.1]/x", EndpointError::NotPublic),
            ("https://10.0.0.5/x", EndpointError::NotPublic),
            ("https://192.168.1.1/x", EndpointError::NotPublic),
            ("https://172.16.0.1/x", EndpointError::NotPublic),
            (
                "https://169.254.169.254/latest/meta-data",
                EndpointError::NotPublic,
            ),
            ("https://100.127.138.26/x", EndpointError::NotPublic),
            ("https://[fe80::1]/x", EndpointError::NotPublic),
            ("https://[fd00::1]/x", EndpointError::NotPublic),
            ("https://0.0.0.0/x", EndpointError::NotPublic),
        ] {
            assert_eq!(STRICT.check(bad).unwrap_err(), why, "{bad}");
        }
        let long = format!("https://push.example.net/{}", "a".repeat(MAX_ENDPOINT_LEN));
        assert_eq!(STRICT.check(&long).unwrap_err(), EndpointError::TooLong);
    }

    #[test]
    fn the_escape_hatch_lets_local_http_through() {
        assert!(LAX.check("http://127.0.0.1:4000/push/1").is_ok());
        assert!(LAX.check("https://10.0.0.5/x").is_ok());
        assert_eq!(
            LAX.check("ftp://127.0.0.1/x").unwrap_err(),
            EndpointError::Scheme
        );
        assert_eq!(
            LAX.check("http://a:b@127.0.0.1/x").unwrap_err(),
            EndpointError::Credentials
        );
    }

    #[test]
    fn resolved_addresses_must_all_be_public() {
        let at = |ip: &str| SocketAddr::new(ip.parse().unwrap(), 443);
        assert!(
            STRICT
                .check_resolved(&[at("8.8.8.8"), at("2606:4700::1111")])
                .is_ok()
        );
        assert_eq!(
            STRICT.check_resolved(&[at("8.8.8.8"), at("10.0.0.1")]),
            Err(EndpointError::NotPublic)
        );
        assert_eq!(STRICT.check_resolved(&[]), Err(EndpointError::Unresolvable));
        assert!(LAX.check_resolved(&[at("127.0.0.1")]).is_ok());
    }

    #[tokio::test]
    async fn names_that_resolve_to_this_machine_are_refused() {
        assert_eq!(
            STRICT
                .check_resolving("https://localhost/x")
                .await
                .unwrap_err(),
            EndpointError::NotPublic
        );
        assert!(LAX.check_resolving("http://localhost:1/x").await.is_ok());
    }

    #[test]
    fn the_audience_is_the_origin() {
        let url = STRICT
            .check("https://fcm.googleapis.com/fcm/send/abc?x=1")
            .unwrap();
        assert_eq!(audience(&url), "https://fcm.googleapis.com");
        let url = LAX.check("http://127.0.0.1:4000/push/1").unwrap();
        assert_eq!(audience(&url), "http://127.0.0.1:4000");
    }
}
