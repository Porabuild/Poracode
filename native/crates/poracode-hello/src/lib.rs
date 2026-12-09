//! Shared handshake fields, without imposing a serialization format.

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Hello<'a> {
    pub helper_version: &'a str,
    pub protocol_version: u32,
}

impl Hello<'_> {
    pub const fn supports_protocol(&self, version: u32) -> bool {
        self.protocol_version == version
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_compatibility_is_exact() {
        let hello = Hello {
            helper_version: "1.0.0",
            protocol_version: 2,
        };
        assert!(hello.supports_protocol(2));
        assert!(!hello.supports_protocol(1));
        assert!(!hello.supports_protocol(3));
    }
}
