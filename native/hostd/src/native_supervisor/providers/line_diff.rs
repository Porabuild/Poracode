//! A line diff of two whole texts, for agents that report an edit as the old
//! and new file contents.

use std::collections::HashMap;

const CONTEXT: usize = 3;
/// Above this many table cells the diff is split at lines that occur once on
/// each side, and a region without such a line is replaced as a whole.
const MAX_CELLS: usize = 4_000_000;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Op {
    Equal,
    Delete,
    Insert,
}

type Ops<'a> = Vec<(Op, &'a str)>;

fn lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.strip_suffix('\n')
        .unwrap_or(text)
        .split('\n')
        .collect()
}

pub(super) fn ops<'a>(old: &'a str, new: &'a str) -> Ops<'a> {
    let mut ops = Vec::new();
    trimmed(&lines(old), &lines(new), &mut ops);
    ops
}

fn trimmed<'a>(old: &[&'a str], new: &[&'a str], ops: &mut Ops<'a>) {
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    ops.extend(old[..prefix].iter().map(|line| (Op::Equal, *line)));
    core(
        &old[prefix..old.len() - suffix],
        &new[prefix..new.len() - suffix],
        ops,
    );
    ops.extend(
        old[old.len() - suffix..]
            .iter()
            .map(|line| (Op::Equal, *line)),
    );
}

fn core<'a>(old: &[&'a str], new: &[&'a str], ops: &mut Ops<'a>) {
    if !old.is_empty() && !new.is_empty() {
        if (old.len() + 1).saturating_mul(new.len() + 1) <= MAX_CELLS {
            return longest_common(old, new, ops);
        }
        let anchors = unique_anchors(old, new);
        if !anchors.is_empty() {
            let (mut from_old, mut from_new) = (0, 0);
            for (at_old, at_new) in anchors {
                trimmed(&old[from_old..at_old], &new[from_new..at_new], ops);
                ops.push((Op::Equal, old[at_old]));
                (from_old, from_new) = (at_old + 1, at_new + 1);
            }
            return trimmed(&old[from_old..], &new[from_new..], ops);
        }
    }
    ops.extend(old.iter().map(|line| (Op::Delete, *line)));
    ops.extend(new.iter().map(|line| (Op::Insert, *line)));
}

fn longest_common<'a>(old: &[&'a str], new: &[&'a str], ops: &mut Ops<'a>) {
    let width = new.len() + 1;
    let mut length = vec![0u32; (old.len() + 1) * width];
    for i in (0..old.len()).rev() {
        for j in (0..new.len()).rev() {
            length[i * width + j] = if old[i] == new[j] {
                length[(i + 1) * width + j + 1] + 1
            } else {
                length[(i + 1) * width + j].max(length[i * width + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < old.len() && j < new.len() {
        if old[i] == new[j] {
            ops.push((Op::Equal, old[i]));
            i += 1;
            j += 1;
        } else if length[(i + 1) * width + j] >= length[i * width + j + 1] {
            ops.push((Op::Delete, old[i]));
            i += 1;
        } else {
            ops.push((Op::Insert, new[j]));
            j += 1;
        }
    }
    ops.extend(old[i..].iter().map(|line| (Op::Delete, *line)));
    ops.extend(new[j..].iter().map(|line| (Op::Insert, *line)));
}

/// Lines found exactly once on each side, in the longest order both agree on.
fn unique_anchors(old: &[&str], new: &[&str]) -> Vec<(usize, usize)> {
    fn once<'a>(lines: &[&'a str]) -> HashMap<&'a str, Option<usize>> {
        let mut seen = HashMap::new();
        for (index, line) in lines.iter().enumerate() {
            seen.entry(*line)
                .and_modify(|at| *at = None)
                .or_insert(Some(index));
        }
        seen
    }
    let new = once(new);
    let mut pairs: Vec<(usize, usize)> = once(old)
        .into_iter()
        .filter_map(|(line, at)| Some((at?, (*new.get(line)?)?)))
        .collect();
    pairs.sort_unstable();
    let mut tails: Vec<usize> = Vec::new();
    let mut previous = vec![None; pairs.len()];
    for (index, (_, at_new)) in pairs.iter().enumerate() {
        let position = tails.partition_point(|tail| pairs[*tail].1 < *at_new);
        previous[index] = position.checked_sub(1).map(|before| tails[before]);
        if position == tails.len() {
            tails.push(index);
        } else {
            tails[position] = index;
        }
    }
    let mut anchors = Vec::new();
    let mut cursor = tails.last().copied();
    while let Some(index) = cursor {
        anchors.push(pairs[index]);
        cursor = previous[index];
    }
    anchors.reverse();
    anchors
}

/// Added and removed line counts.
pub(super) fn stats(old: &str, new: &str) -> (usize, usize) {
    let ops = ops(old, new);
    let count = |wanted: Op| ops.iter().filter(|(op, _)| *op == wanted).count();
    (count(Op::Insert), count(Op::Delete))
}

/// The last four segments of a path: absolute Windows paths break diff viewers.
fn display_path(path: &str) -> String {
    let normalized = path.trim().replace('\\', "/");
    let bytes = normalized.as_bytes();
    let relative = if bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":/" {
        &normalized[3..]
    } else {
        &normalized
    };
    let segments: Vec<&str> = relative
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    match segments.len() {
        0 => path.trim().to_owned(),
        1..=4 => relative.to_owned(),
        length => segments[length - 4..].join("/"),
    }
}

/// A git-style unified diff with three lines of context.
pub(super) fn unified(path: &str, old: &str, new: &str) -> String {
    let path = display_path(path);
    let mut out = vec![
        format!("diff --git a/{path} b/{path}"),
        if old.is_empty() {
            "--- /dev/null".to_owned()
        } else {
            format!("--- a/{path}")
        },
        if new.is_empty() {
            "+++ /dev/null".to_owned()
        } else {
            format!("+++ b/{path}")
        },
    ];
    let ops = ops(old, new);
    let mut regions: Vec<(usize, usize)> = Vec::new();
    for (index, _) in ops
        .iter()
        .enumerate()
        .filter(|(_, (op, _))| *op != Op::Equal)
    {
        match regions.last_mut() {
            Some((_, end)) if index - *end <= CONTEXT * 2 + 1 => *end = index,
            _ => regions.push((index, index)),
        }
    }
    let (mut at, mut old_before, mut new_before) = (0, 0usize, 0usize);
    for (start, end) in regions {
        let start = start.saturating_sub(CONTEXT);
        let end = (end + CONTEXT + 1).min(ops.len());
        for (op, _) in &ops[at..start] {
            old_before += usize::from(*op != Op::Insert);
            new_before += usize::from(*op != Op::Delete);
        }
        at = start;
        let hunk = &ops[start..end];
        let range =
            |skipped: Op, before: usize| match hunk.iter().filter(|(op, _)| *op != skipped).count()
            {
                0 => "0,0".to_owned(),
                1 => (before + 1).to_string(),
                count => format!("{},{count}", before + 1),
            };
        out.push(format!(
            "@@ -{} +{} @@",
            range(Op::Insert, old_before),
            range(Op::Delete, new_before)
        ));
        out.extend(hunk.iter().map(|(op, line)| {
            let sign = match op {
                Op::Equal => ' ',
                Op::Delete => '-',
                Op::Insert => '+',
            };
            format!("{sign}{line}")
        }));
    }
    out.push(String::new());
    out.join("\n")
}
