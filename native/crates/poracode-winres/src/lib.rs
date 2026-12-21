//! Windows executable resources for Poracode's Rust binaries.
//!
//! A binary crate calls [`embed`] from its build script. For a Windows MSVC
//! target it writes a compiled resource file (`.res`) with the Poracode icon
//! and a version block, and passes it to the linker, so process lists show
//! the Poracode icon and a readable name instead of a bare executable name.
//! The `.res` bytes are produced here, so no Windows SDK resource compiler is
//! needed. Other targets link nothing.

use std::env;
use std::error::Error;
use std::fs;
use std::io;
use std::path::PathBuf;

/// A copy of `build/icon.ico`, kept inside `native/` so helper build caches
/// keyed on the native tree see it.
const ICON: &[u8] = include_bytes!("../assets/poracode.ico");
/// A copy of `build/icon-nightly.ico`, embedded for Windows Nightly builds.
const NIGHTLY_ICON: &[u8] = include_bytes!("../assets/poracode-nightly.ico");

const COMPANY_NAME: &str = "Porabuild";
const PRODUCT_NAME: &str = "Poracode";
const NIGHTLY_PRODUCT_NAME: &str = "Poracode Nightly";

const RT_ICON: u16 = 3;
const RT_GROUP_ICON: u16 = 14;
const RT_VERSION: u16 = 16;
const ICON_GROUP_ID: u16 = 1;
const VERSION_ID: u16 = 1;
const LANGUAGE_EN_US: u16 = 0x0409;
const CODE_PAGE_UTF16: u16 = 0x04B0;

const MOVEABLE: u16 = 0x0010;
const PURE: u16 = 0x0020;
const DISCARDABLE: u16 = 0x1000;

const ICON_DIRECTORY_SIZE: usize = 6;
const ICON_ENTRY_SIZE: usize = 16;
/// The leading `ICONDIRENTRY` fields that `GRPICONDIRENTRY` repeats: size,
/// colors, planes, bit count, and byte count (the file offset is dropped).
const ICON_ENTRY_SHARED_SIZE: usize = 12;
const FIXED_FILE_INFO_SIZE: u16 = 52;

/// What one binary's version block says.
struct VersionInfo<'a> {
    /// Shown as the process name in Task Manager and similar tools.
    description: &'a str,
    /// The Cargo binary name.
    internal_name: &'a str,
    version: &'a str,
    product_name: &'a str,
    /// Major, minor, patch, build.
    numeric_version: [u16; 4],
}

fn is_nightly_channel_value(raw: Option<&str>) -> bool {
    raw.map(str::trim)
        .is_some_and(|v| v.eq_ignore_ascii_case("nightly"))
}

fn channel_assets(
    release_channel: Option<&str>,
    legacy_channel: Option<&str>,
) -> (&'static [u8], &'static str) {
    let nightly = if release_channel.is_some_and(|v| !v.trim().is_empty()) {
        is_nightly_channel_value(release_channel)
    } else {
        is_nightly_channel_value(legacy_channel)
    };
    if nightly {
        (NIGHTLY_ICON, NIGHTLY_PRODUCT_NAME)
    } else {
        (ICON, PRODUCT_NAME)
    }
}

/// Links the Poracode icon and a version block whose description is
/// `description` into everything the calling package links: its binaries,
/// and its test executables, which do not ship.
pub fn embed(description: &str) -> io::Result<()> {
    embed_bin(None, description)
}

/// Give one binary in a multi-binary crate its own process identity.
pub fn embed_bin(binary: Option<&str>, description: &str) -> io::Result<()> {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-env-changed=PORACODE_RELEASE_CHANNEL");
    println!("cargo::rerun-if-env-changed=PORACODE_CHANNEL");
    if build_env("CARGO_CFG_TARGET_OS")? != "windows"
        || build_env("CARGO_CFG_TARGET_ENV")? != "msvc"
    {
        return Ok(());
    }
    let package = build_env("CARGO_PKG_NAME")?;
    let name = binary.unwrap_or(&package);
    let version = build_env("CARGO_PKG_VERSION")?;
    let release_ch = env::var("PORACODE_RELEASE_CHANNEL").ok();
    let legacy_ch = env::var("PORACODE_CHANNEL").ok();
    let (icon, product_name) = channel_assets(release_ch.as_deref(), legacy_ch.as_deref());
    let numeric_version = [
        version_part("CARGO_PKG_VERSION_MAJOR")?,
        version_part("CARGO_PKG_VERSION_MINOR")?,
        version_part("CARGO_PKG_VERSION_PATCH")?,
        0,
    ];
    let resource = resource_file(
        icon,
        &VersionInfo {
            description,
            internal_name: name,
            version: &version,
            product_name,
            numeric_version,
        },
    )?;
    let path = PathBuf::from(build_env("OUT_DIR")?).join(format!("{name}.res"));
    fs::write(&path, resource)?;
    // link.exe and lld-link take a .res file as a link input directly.
    if let Some(binary) = binary {
        println!("cargo::rustc-link-arg-bin={binary}={}", path.display());
    } else {
        println!("cargo::rustc-link-arg={}", path.display());
    }
    Ok(())
}

/// The bytes of a `.res` file holding `icon` (an `.ico` file) and `version`.
fn resource_file(icon: &[u8], version: &VersionInfo<'_>) -> io::Result<Vec<u8>> {
    let images = icon_images(icon)?;
    let mut out = Vec::new();
    // Every .res file starts with an empty entry that marks its format.
    resource_entry(&mut out, 0, 0, 0, 0, &[])?;
    let mut group = Vec::new();
    push_u16(&mut group, 0);
    push_u16(&mut group, 1);
    push_u16(&mut group, count_u16(images.len())?);
    for (index, image) in images.iter().enumerate() {
        let id = count_u16(index + 1)?;
        resource_entry(
            &mut out,
            RT_ICON,
            id,
            MOVEABLE | DISCARDABLE,
            LANGUAGE_EN_US,
            image.data,
        )?;
        group.extend_from_slice(image.shared_fields);
        push_u16(&mut group, id);
    }
    resource_entry(
        &mut out,
        RT_GROUP_ICON,
        ICON_GROUP_ID,
        MOVEABLE | PURE | DISCARDABLE,
        LANGUAGE_EN_US,
        &group,
    )?;
    resource_entry(
        &mut out,
        RT_VERSION,
        VERSION_ID,
        MOVEABLE | PURE,
        LANGUAGE_EN_US,
        &version_block(version)?,
    )?;
    Ok(out)
}

struct IconImage<'a> {
    shared_fields: &'a [u8],
    data: &'a [u8],
}

fn icon_images(icon: &[u8]) -> io::Result<Vec<IconImage<'_>>> {
    let header = icon
        .get(..ICON_DIRECTORY_SIZE)
        .ok_or_else(|| invalid("icon is shorter than its header"))?;
    if read_u16(header, 0) != 0 || read_u16(header, 2) != 1 {
        return Err(invalid("icon does not start with an ICO header"));
    }
    let count = usize::from(read_u16(header, 4));
    if count == 0 {
        return Err(invalid("icon has no images"));
    }
    (0..count)
        .map(|index| {
            let start = ICON_DIRECTORY_SIZE + index * ICON_ENTRY_SIZE;
            let entry = icon
                .get(start..start + ICON_ENTRY_SIZE)
                .ok_or_else(|| invalid("icon directory is truncated"))?;
            let size = usize_from(read_u32(entry, 8))?;
            let offset = usize_from(read_u32(entry, 12))?;
            let data = offset
                .checked_add(size)
                .and_then(|end| icon.get(offset..end))
                .filter(|data| !data.is_empty())
                .ok_or_else(|| invalid("icon image lies outside the file"))?;
            Ok(IconImage {
                shared_fields: &entry[..ICON_ENTRY_SHARED_SIZE],
                data,
            })
        })
        .collect()
}

/// A `VS_VERSIONINFO` block with one en-US UTF-16 string table.
fn version_block(info: &VersionInfo<'_>) -> io::Result<Vec<u8>> {
    let original_filename = format!("{}.exe", info.internal_name);
    let strings = [
        ("CompanyName", COMPANY_NAME),
        ("FileDescription", info.description),
        ("FileVersion", info.version),
        ("InternalName", info.internal_name),
        ("OriginalFilename", original_filename.as_str()),
        ("ProductName", info.product_name),
        ("ProductVersion", info.version),
    ]
    .into_iter()
    .map(|(key, value)| {
        let text = utf16_nul(value);
        version_node(key, 1, count_u16(text.len() / 2)?, &text, &[])
    })
    .collect::<io::Result<Vec<_>>>()?;
    let table_key = format!("{LANGUAGE_EN_US:04x}{CODE_PAGE_UTF16:04x}");
    let table = version_node(&table_key, 1, 0, &[], &strings)?;
    let string_info = version_node("StringFileInfo", 1, 0, &[], &[table])?;
    let mut translation = Vec::new();
    push_u16(&mut translation, LANGUAGE_EN_US);
    push_u16(&mut translation, CODE_PAGE_UTF16);
    let translation = version_node("Translation", 0, 4, &translation, &[])?;
    let var_info = version_node("VarFileInfo", 1, 0, &[], &[translation])?;
    version_node(
        "VS_VERSION_INFO",
        0,
        FIXED_FILE_INFO_SIZE,
        &fixed_file_info(info.numeric_version),
        &[string_info, var_info],
    )
}

/// `VS_FIXEDFILEINFO` for an application with no flags.
fn fixed_file_info([major, minor, patch, build]: [u16; 4]) -> Vec<u8> {
    let high = (u32::from(major) << 16) | u32::from(minor);
    let low = (u32::from(patch) << 16) | u32::from(build);
    let mut out = Vec::with_capacity(usize::from(FIXED_FILE_INFO_SIZE));
    for value in [
        0xFEEF_04BD, // signature
        0x0001_0000, // structure version 1.0
        high,        // file version
        low,
        high, // product version
        low,
        0x3F,        // valid flag bits
        0,           // flags
        0x0004_0004, // VOS_NT_WINDOWS32
        1,           // VFT_APP
        0,           // subtype
        0,           // file date
        0,
    ] {
        push_u32(&mut out, value);
    }
    out
}

/// One node of a version block: length, value length, type, key, value, and
/// children, each starting on a 32-bit boundary from the start of the block.
fn version_node(
    key: &str,
    kind: u16,
    value_length: u16,
    value: &[u8],
    children: &[Vec<u8>],
) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    push_u16(&mut out, 0);
    push_u16(&mut out, value_length);
    push_u16(&mut out, kind);
    out.extend_from_slice(&utf16_nul(key));
    pad_to_u32(&mut out);
    out.extend_from_slice(value);
    for child in children {
        pad_to_u32(&mut out);
        out.extend_from_slice(child);
    }
    let length = u16::try_from(out.len()).map_err(|_| invalid("version block is too long"))?;
    out[..2].copy_from_slice(&length.to_le_bytes());
    Ok(out)
}

/// One `.res` entry with ordinal type and name, padded to 32 bits.
fn resource_entry(
    out: &mut Vec<u8>,
    resource_type: u16,
    name: u16,
    memory_flags: u16,
    language: u16,
    data: &[u8],
) -> io::Result<()> {
    let data_size = u32::try_from(data.len()).map_err(|_| invalid("resource is too large"))?;
    push_u32(out, data_size);
    push_u32(out, 32); // header size
    push_u16(out, 0xFFFF);
    push_u16(out, resource_type);
    push_u16(out, 0xFFFF);
    push_u16(out, name);
    push_u32(out, 0); // data version
    push_u16(out, memory_flags);
    push_u16(out, language);
    push_u32(out, 0); // version
    push_u32(out, 0); // characteristics
    out.extend_from_slice(data);
    pad_to_u32(out);
    Ok(())
}

fn build_env(name: &str) -> io::Result<String> {
    env::var(name).map_err(|_| invalid(format!("build script variable {name} is not set")))
}

fn version_part(name: &str) -> io::Result<u16> {
    build_env(name)?
        .parse()
        .map_err(|_| invalid(format!("{name} does not fit a Windows version field")))
}

fn utf16_nul(text: &str) -> Vec<u8> {
    text.encode_utf16()
        .chain([0])
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn pad_to_u32(out: &mut Vec<u8>) {
    out.resize(out.len().next_multiple_of(4), 0);
}

fn push_u16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

/// Callers pass slices already cut to the structure that holds the field.
fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn usize_from(value: u32) -> io::Result<usize> {
    usize::try_from(value).map_err(|_| invalid("icon offset does not fit in memory"))
}

fn count_u16(value: usize) -> io::Result<u16> {
    u16::try_from(value).map_err(|_| invalid("too many resources"))
}

fn invalid(message: impl Into<Box<dyn Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const INFO: VersionInfo<'static> = VersionInfo {
        description: "Poracode Test Helper",
        internal_name: "poracode-test-helper",
        version: "1.2.3",
        product_name: PRODUCT_NAME,
        numeric_version: [1, 2, 3, 0],
    };

    struct Entry {
        resource_type: u16,
        name: u16,
        language: u16,
        data: Vec<u8>,
    }

    fn entries(file: &[u8]) -> Vec<Entry> {
        let mut entries = Vec::new();
        let mut offset = 0;
        while offset < file.len() {
            assert_eq!(offset % 4, 0, "entries start on a 32-bit boundary");
            let size = read_u32(file, offset) as usize;
            assert_eq!(read_u32(file, offset + 4), 32, "ordinal entry header size");
            assert_eq!(read_u16(file, offset + 8), 0xFFFF);
            assert_eq!(read_u16(file, offset + 12), 0xFFFF);
            let data_start = offset + 32;
            entries.push(Entry {
                resource_type: read_u16(file, offset + 10),
                name: read_u16(file, offset + 14),
                language: read_u16(file, offset + 22),
                data: file[data_start..data_start + size].to_vec(),
            });
            offset = (data_start + size).next_multiple_of(4);
        }
        assert_eq!(offset, file.len(), "no trailing bytes");
        entries
    }

    fn utf16(text: &str) -> Vec<u8> {
        text.encode_utf16().flat_map(u16::to_le_bytes).collect()
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack
            .windows(needle.len())
            .any(|window| window == needle)
    }

    #[test]
    fn starts_with_the_empty_entry() {
        let file = resource_file(ICON, &INFO).unwrap();
        let entries = entries(&file);
        assert_eq!(entries[0].resource_type, 0);
        assert_eq!(entries[0].name, 0);
        assert_eq!(entries[0].language, 0);
        assert!(entries[0].data.is_empty());
    }

    #[test]
    fn icon_group_lists_every_image_of_the_icon() {
        let file = resource_file(ICON, &INFO).unwrap();
        let entries = entries(&file);
        let images: Vec<&Entry> = entries
            .iter()
            .filter(|entry| entry.resource_type == RT_ICON)
            .collect();
        let count = usize::from(read_u16(ICON, 4));
        assert!(count > 0);
        assert_eq!(images.len(), count);

        let groups: Vec<&Entry> = entries
            .iter()
            .filter(|entry| entry.resource_type == RT_GROUP_ICON)
            .collect();
        assert_eq!(groups.len(), 1);
        let group = &groups[0].data;
        assert_eq!(groups[0].name, ICON_GROUP_ID);
        assert_eq!(group.len(), 6 + 14 * count);
        assert_eq!(read_u16(group, 0), 0);
        assert_eq!(read_u16(group, 2), 1);
        assert_eq!(usize::from(read_u16(group, 4)), count);
        for (index, image) in images.iter().enumerate() {
            let source = 6 + 16 * index;
            let entry = 6 + 14 * index;
            assert_eq!(
                group[entry..entry + 12],
                ICON[source..source + 12],
                "group entry {index} repeats the icon directory entry"
            );
            assert_eq!(read_u16(group, entry + 12), image.name);
            let offset = read_u32(ICON, source + 12) as usize;
            assert_eq!(image.data, ICON[offset..offset + image.data.len()]);
            assert_eq!(read_u32(group, entry + 8) as usize, image.data.len());
        }
    }

    #[test]
    fn version_block_carries_the_numbers_and_strings() {
        let file = resource_file(ICON, &INFO).unwrap();
        let entries = entries(&file);
        let version = entries
            .iter()
            .find(|entry| entry.resource_type == RT_VERSION)
            .unwrap();
        assert_eq!(version.name, VERSION_ID);
        assert_eq!(version.language, LANGUAGE_EN_US);
        let block = &version.data;
        assert_eq!(usize::from(read_u16(block, 0)), block.len());
        assert_eq!(read_u16(block, 2), FIXED_FILE_INFO_SIZE);
        // "VS_VERSION_INFO" and its NUL end at byte 38; the value starts at 40.
        assert_eq!(&block[6..38], utf16("VS_VERSION_INFO\0").as_slice());
        assert_eq!(read_u32(block, 40), 0xFEEF_04BD);
        assert_eq!(read_u32(block, 48), 0x0001_0002);
        assert_eq!(read_u32(block, 52), 0x0003_0000);
        for text in [
            "StringFileInfo",
            "040904b0",
            "Poracode Test Helper\0",
            "poracode-test-helper.exe\0",
            "Porabuild\0",
            "1.2.3\0",
            "VarFileInfo",
            "Translation",
        ] {
            assert!(contains(block, &utf16(text)), "missing {text}");
        }
    }

    #[test]
    fn string_values_count_characters_with_their_terminator() {
        let node = version_node("FileDescription", 1, 3, &utf16_nul("ab"), &[]).unwrap();
        assert_eq!(read_u16(&node, 2), 3);
        assert_eq!(usize::from(read_u16(&node, 0)), node.len());
        // 6 header bytes + 32 key bytes ("FileDescription" and NUL) + 2 pad.
        assert_eq!(&node[40..], utf16_nul("ab").as_slice());
    }

    #[test]
    fn rejects_files_that_are_not_icons() {
        assert!(resource_file(b"not an icon", &INFO).is_err());
        assert!(resource_file(&[0, 0, 1, 0, 0, 0], &INFO).is_err());
        let mut truncated = ICON[..ICON_DIRECTORY_SIZE + ICON_ENTRY_SIZE].to_vec();
        truncated[4] = 1;
        truncated[5] = 0;
        assert!(resource_file(&truncated, &INFO).is_err());
    }

    #[test]
    fn icon_matches_the_application_icon() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../build/icon.ico");
        assert_eq!(
            fs::read(path).unwrap(),
            ICON,
            "copy build/icon.ico to native/crates/poracode-winres/assets/poracode.ico"
        );
    }

    #[test]
    fn nightly_icon_matches_application_nightly_icon_and_embeds_nightly_product_name() {
        let nightly_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../build/icon-nightly.ico"
        );
        assert_eq!(
            fs::read(nightly_path).unwrap(),
            NIGHTLY_ICON,
            "copy build/icon-nightly.ico to native/crates/poracode-winres/assets/poracode-nightly.ico"
        );

        let (selected_icon, selected_product) = channel_assets(Some("nightly"), None);
        assert_eq!(selected_icon, NIGHTLY_ICON);
        assert_eq!(selected_product, "Poracode Nightly");

        let (fallback_icon, fallback_product) = channel_assets(None, Some("Nightly"));
        assert_eq!(fallback_icon, NIGHTLY_ICON);
        assert_eq!(fallback_product, "Poracode Nightly");

        let nightly_info = VersionInfo {
            product_name: selected_product,
            ..INFO
        };
        let file = resource_file(selected_icon, &nightly_info).unwrap();
        let entries = entries(&file);
        let version = entries
            .iter()
            .find(|entry| entry.resource_type == RT_VERSION)
            .unwrap();
        assert!(contains(&version.data, &utf16("Poracode Nightly\0")));
    }
}
