//! Bounds for framed payloads, independent of any wire encoding.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameLimit {
    max_bytes: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameTooLarge {
    pub actual: usize,
    pub maximum: usize,
}

impl FrameLimit {
    pub const fn new(max_bytes: usize) -> Self {
        Self { max_bytes }
    }

    pub const fn validate(self, length: usize) -> Result<(), FrameTooLarge> {
        if length <= self.max_bytes {
            Ok(())
        } else {
            Err(FrameTooLarge {
                actual: length,
                maximum: self.max_bytes,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limit_includes_the_maximum() {
        let limit = FrameLimit::new(4);
        assert_eq!(limit.validate(0), Ok(()));
        assert_eq!(limit.validate(4), Ok(()));
        assert_eq!(
            limit.validate(5),
            Err(FrameTooLarge {
                actual: 5,
                maximum: 4
            })
        );
    }
}
