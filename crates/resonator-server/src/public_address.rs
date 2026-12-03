//! Which IP addresses are public ones.
//!
//! The server sometimes calls a URL that a user supplied (a robot, a Web
//! Push endpoint). Unchecked, that is a way to reach what only the server
//! can reach: its loopback interface, the cloud metadata service, the
//! private network or tailnet it sits in (server-side request forgery).
//! Callers refuse every address that [`classify`] does not call public.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// What kind of address an IP address is, as far as calling it goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressClass {
    /// Routable on the public internet.
    Public,
    /// `127.0.0.0/8`, `::1`.
    Loopback,
    /// `0.0.0.0/8`, `::`.
    Unspecified,
    /// `10/8`, `172.16/12`, `192.168/16`, `fc00::/7`.
    Private,
    /// `169.254/16` (which has the cloud metadata services), `fe80::/10`.
    LinkLocal,
    /// `100.64.0.0/10`: carrier-grade NAT, which is where tailnet
    /// addresses are.
    SharedAddressSpace,
    /// Multicast and broadcast.
    Multicast,
    /// Documentation, benchmarking, protocol assignments and other
    /// ranges nothing public lives in.
    Reserved,
}

impl AddressClass {
    pub fn is_public(self) -> bool {
        self == AddressClass::Public
    }
}

fn classify_v4(ip: Ipv4Addr) -> AddressClass {
    let [a, b, c, _] = ip.octets();
    match (a, b, c) {
        (0, _, _) => AddressClass::Unspecified,
        (127, _, _) => AddressClass::Loopback,
        (10, _, _) => AddressClass::Private,
        (172, 16..=31, _) => AddressClass::Private,
        (192, 168, _) => AddressClass::Private,
        (169, 254, _) => AddressClass::LinkLocal,
        (100, 64..=127, _) => AddressClass::SharedAddressSpace,
        (224..=239, _, _) => AddressClass::Multicast,
        (255, 255, 255) => AddressClass::Multicast,
        // IETF protocol assignments, the documentation networks,
        // 6to4 relay anycast, benchmarking, and the former class E.
        (192, 0, 0) | (192, 0, 2) | (198, 51, 100) | (203, 0, 113) | (192, 88, 99) => {
            AddressClass::Reserved
        }
        (198, 18..=19, _) => AddressClass::Reserved,
        (240..=255, _, _) => AddressClass::Reserved,
        _ => AddressClass::Public,
    }
}

fn classify_v6(ip: Ipv6Addr) -> AddressClass {
    if ip.is_unspecified() {
        return AddressClass::Unspecified;
    }
    if ip.is_loopback() {
        return AddressClass::Loopback;
    }
    let segments = ip.segments();
    let embedded = |high: u16, low: u16| {
        Ipv4Addr::new((high >> 8) as u8, high as u8, (low >> 8) as u8, low as u8)
    };
    // Addresses that carry an IPv4 address are as good as that address:
    // IPv4-mapped (::ffff:a.b.c.d), the deprecated IPv4-compatible
    // (::a.b.c.d), NAT64 (64:ff9b::/96 and the local-use 64:ff9b:1::/48)
    // and 6to4 (2002:a.b:c.d::/48).
    if segments[..5] == [0; 5] && (segments[5] == 0xffff || segments[5] == 0) {
        return match classify_v4(embedded(segments[6], segments[7])) {
            // The compatible form of a public address is still nothing
            // one should be calling.
            AddressClass::Public if segments[5] == 0 => AddressClass::Reserved,
            class => class,
        };
    }
    if segments[0] == 0x64 && segments[1] == 0xff9b {
        if segments[2] == 1 {
            return AddressClass::Reserved;
        }
        if segments[2..6] == [0; 4] {
            return classify_v4(embedded(segments[6], segments[7]));
        }
        return AddressClass::Reserved;
    }
    if segments[0] == 0x2002 {
        return match classify_v4(embedded(segments[1], segments[2])) {
            AddressClass::Public => AddressClass::Public,
            class => class,
        };
    }
    match segments[0] {
        s if s & 0xfe00 == 0xfc00 => AddressClass::Private,
        s if s & 0xffc0 == 0xfe80 => AddressClass::LinkLocal,
        // Deprecated site-local addresses.
        s if s & 0xffc0 == 0xfec0 => AddressClass::Private,
        s if s & 0xff00 == 0xff00 => AddressClass::Multicast,
        // Teredo, benchmarking, ORCHID, documentation, discard-only.
        0x2001 if segments[1] == 0 => AddressClass::Reserved,
        0x2001 if segments[1] == 2 && segments[2] == 0 => AddressClass::Reserved,
        0x2001 if segments[1] & 0xfff0 == 0x10 || segments[1] & 0xfff0 == 0x20 => {
            AddressClass::Reserved
        }
        0x2001 if segments[1] == 0xdb8 => AddressClass::Reserved,
        0x3fff if segments[1] & 0xf000 == 0 => AddressClass::Reserved,
        0x100 if segments[1..4] == [0; 3] => AddressClass::Reserved,
        // Global unicast is 2000::/3; everything else is unassigned.
        s if s & 0xe000 == 0x2000 => AddressClass::Public,
        _ => AddressClass::Reserved,
    }
}

/// Classifies an address.
pub fn classify(ip: IpAddr) -> AddressClass {
    match ip {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}
