//! Prints what the locked Unicode crates know about each character that matters
//! for a domain name: its mapping, its canonical decomposition and its classes.
#![allow(deprecated)]
use icu_normalizer::properties::{CanonicalCombiningClassMap, CanonicalComposition, CanonicalDecomposition, Decomposed};
use icu_normalizer::uts46::Uts46Mapper;
use icu_properties::CodePointMapData;
use icu_properties::props::{BidiClass, GeneralCategory, JoiningType};
use std::io::Write;

fn main() -> std::io::Result<()> {
    let mapper = Uts46Mapper::new();
    let (split, join, order) = (CanonicalDecomposition::new(), CanonicalComposition::new(), CanonicalCombiningClassMap::new());
    let category = CodePointMapData::<GeneralCategory>::new();
    let bidi = CodePointMapData::<BidiClass>::new();
    let joining = CodePointMapData::<JoiningType>::new();
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    for c in '\0'..=char::MAX {
        let mapped: Vec<String> = mapper.map_normalize(std::iter::once(c)).map(|c| format!("{:x}", u32::from(c))).collect();
        let hangul = ('\u{ac00}'..='\u{d7a3}').contains(&c);
        let parts = match split.decompose(c) {
            _ if hangul => String::new(),
            Decomposed::Default => String::new(),
            Decomposed::Singleton(a) => format!("{:x}", u32::from(a)),
            Decomposed::Expansion(a, b) => {
                format!("{:x} {:x}{}", u32::from(a), u32::from(b), if join.compose(a, b) == Some(c) { " =" } else { "" })
            }
        };
        let mark = matches!(category.get(c), GeneralCategory::NonspacingMark | GeneralCategory::SpacingMark | GeneralCategory::EnclosingMark);
        writeln!(out, "{:x};{};{};{};{};{};{}", u32::from(c), mapped.join(" "), parts, order.get_u8(c),
            bidi.get(c).to_icu4c_value(), joining.get(c).to_icu4c_value(), u8::from(mark))?;
    }
    out.flush()
}
