//! Ranked file and folder search.

use super::*;
use unicode_normalization::UnicodeNormalization as _;
use unicode_normalization::char::is_combining_mark;

pub(super) struct SearchCaches {
    pub(super) tree: Mutex<SearchIndexCache<ProjectTreeEntry>>,
    pub(super) files: Mutex<SearchIndexCache<FileEntry>>,
}

impl SearchCaches {
    pub(super) fn new() -> Self {
        Self {
            tree: Mutex::new(SearchIndexCache::new(TREE_SEARCH_CACHE_TTL)),
            files: Mutex::new(SearchIndexCache::new(FILE_SEARCH_CACHE_TTL)),
        }
    }

    pub(super) fn invalidate_prefix(&self, prefix: &str) {
        self.tree
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate_prefix(prefix);
        self.files
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate_prefix(prefix);
    }
}

pub(super) struct CachedSearchEntry<T> {
    pub(super) created_at: Instant,
    pub(super) entries: Arc<[T]>,
}

pub(super) struct SearchIndexCache<T> {
    pub(super) ttl: Duration,
    pub(super) order: VecDeque<String>,
    pub(super) slots: HashMap<String, CachedSearchEntry<T>>,
    pub(super) in_flight: HashMap<String, Weak<OnceLock<Arc<[T]>>>>,
}

impl<T> SearchIndexCache<T> {
    pub(super) fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            order: VecDeque::new(),
            slots: HashMap::new(),
            in_flight: HashMap::new(),
        }
    }

    pub(super) fn get_or_build(
        cache: &Mutex<Self>,
        key: String,
        build: impl FnOnce() -> Vec<T>,
    ) -> Arc<[T]> {
        let flight = {
            let mut index = cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = index.get(&key) {
                return hit;
            }
            index
                .in_flight
                .retain(|_, flight| flight.strong_count() > 0);
            index
                .in_flight
                .get(&key)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| {
                    let flight = Arc::new(OnceLock::new());
                    index.in_flight.insert(key.clone(), Arc::downgrade(&flight));
                    flight
                })
        };
        let entries = Arc::clone(flight.get_or_init(|| build().into()));
        let mut index = cache.lock().unwrap_or_else(|p| p.into_inner());
        // A filesystem event during the scan must not repopulate stale results.
        if index
            .in_flight
            .get(&key)
            .is_some_and(|current| current.ptr_eq(&Arc::downgrade(&flight)))
        {
            index.in_flight.remove(&key);
            index.insert(key, Arc::clone(&entries));
        }
        entries
    }

    pub(super) fn get(&mut self, key: &str) -> Option<Arc<[T]>> {
        let now = Instant::now();
        let valid = self
            .slots
            .get(key)
            .is_some_and(|e| now.duration_since(e.created_at) < self.ttl);
        if !valid {
            self.slots.remove(key);
            self.order.retain(|k| k != key);
            return None;
        }
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_owned());
        self.slots.get(key).map(|e| e.entries.clone())
    }

    pub(super) fn insert(&mut self, key: String, entries: Arc<[T]>) {
        if self.slots.contains_key(&key) {
            self.order.retain(|k| k != &key);
        } else if self.slots.len() >= MAX_SEARCH_CACHE_ENTRIES
            && let Some(oldest) = self.order.pop_front()
        {
            self.slots.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.slots.insert(
            key,
            CachedSearchEntry {
                created_at: Instant::now(),
                entries,
            },
        );
    }

    pub(super) fn invalidate_prefix(&mut self, prefix: &str) {
        self.in_flight.retain(|k, _| !k.starts_with(prefix));
        self.slots.retain(|k, _| !k.starts_with(prefix));
        self.order.retain(|k| !k.starts_with(prefix));
    }
}

pub(super) fn git_search_paths(raw: &str) -> impl Iterator<Item = &str> {
    // Git uses slash separators. A literal backslash in a Unix filename
    // would resolve to a different file through normalize_project_relative_path.
    let mut previous = None;
    raw.split('\0').filter(move |path| {
        // Unmerged index stages emit the same path consecutively.
        let duplicate = previous == Some(*path);
        previous = Some(*path);
        !duplicate && !path.is_empty() && !path.contains('\\')
    })
}

pub(super) fn collect_search_directories(path: &str, directories: &mut HashSet<String>) {
    for (index, _) in path.match_indices('/') {
        let directory = &path[..index];
        if !directories.contains(directory) {
            directories.insert(directory.to_owned());
        }
    }
}

pub(super) const MAX_FILE_SEARCH_RESULTS: usize = 200;

// Keep case-equivalent paths in Git order even after partitioning the index.
#[derive(Eq, PartialEq)]
pub(super) struct NaturalPath<'a>(pub(super) &'a str, pub(super) usize);

impl Ord for NaturalPath<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        natural_cmp_ignore_case(self.0, other.0)
            .then_with(|| self.1.cmp(&other.1))
            .then_with(|| self.0.cmp(other.0))
    }
}

impl PartialOrd for NaturalPath<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

pub(super) fn rank_file_entries<'a>(
    entries: &'a [FileEntry],
    query: &str,
    limit: usize,
) -> Vec<&'a FileEntry> {
    let query = query.to_lowercase();
    let mut best = std::collections::BinaryHeap::with_capacity(limit);
    let mut folded = String::new();
    for (index, entry) in entries.iter().enumerate() {
        let path = &entry.path;
        let ascii = path.is_ascii();
        let name = if ascii {
            folded.clear();
            folded.push_str(path);
            folded.make_ascii_lowercase();
            &folded[entry.name_start..]
        } else {
            &path[entry.name_start..].to_lowercase()
        };
        let rank = if name.starts_with(&query) {
            0
        } else if name.contains(&query) {
            1
        } else {
            let path_matches = if ascii {
                folded.contains(&query)
            } else {
                path.to_lowercase().contains(&query)
            };
            if !path_matches {
                continue;
            }
            2
        };
        // Compare paths only for ties after JavaScript string length.
        let len = if ascii {
            path.len()
        } else {
            path.encode_utf16().count()
        };
        let key = (
            rank,
            entry.is_dir,
            len,
            NaturalPath(&entry.path, entry.ordinal as usize),
            index,
        );
        if best.len() < limit {
            best.push(key);
        } else if let Some(mut worst) = best.peek_mut()
            && key < *worst
        {
            *worst = key;
        }
    }
    best.into_sorted_vec()
        .into_iter()
        .map(|(_, _, _, _, i)| &entries[i])
        .collect()
}

pub(super) fn select_ranked<T>(
    scored: &mut Vec<T>,
    limit: usize,
    compare: impl Fn(&T, &T) -> std::cmp::Ordering,
) {
    if scored.len() > limit {
        scored.select_nth_unstable_by(limit, &compare);
        scored.truncate(limit);
    }
    scored.sort_by(compare);
}

pub(super) fn natural_cmp_ignore_case(a: &str, b: &str) -> std::cmp::Ordering {
    // Compare digit runs in place. Sorting a project otherwise allocates two
    // strings per numeric component for every pair of entries compared.
    fn digits(input: &str) -> (&str, &str) {
        let len = input.bytes().take_while(u8::is_ascii_digit).count();
        input.split_at(len)
    }
    let (mut a, mut b) = (a, b);
    while let (Some(&ca), Some(&cb)) = (a.as_bytes().first(), b.as_bytes().first()) {
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let (na, rest_a) = digits(a);
            let (nb, rest_b) = digits(b);
            let trimmed_a = na.trim_start_matches('0');
            let trimmed_b = nb.trim_start_matches('0');
            let ord = trimmed_a
                .len()
                .cmp(&trimmed_b.len())
                .then_with(|| trimmed_a.cmp(trimmed_b))
                .then_with(|| nb.len().cmp(&na.len()));
            if !ord.is_eq() {
                return ord;
            }
            (a, b) = (rest_a, rest_b);
        } else if ca.is_ascii() && cb.is_ascii() {
            let ord = ca.to_ascii_lowercase().cmp(&cb.to_ascii_lowercase());
            if !ord.is_eq() {
                return ord;
            }
            (a, b) = (&a[1..], &b[1..]);
        } else {
            let (Some(ca), Some(cb)) = (a.chars().next(), b.chars().next()) else {
                break;
            };
            let ord = ca.to_lowercase().next().cmp(&cb.to_lowercase().next());
            if !ord.is_eq() {
                return ord;
            }
            (a, b) = (&a[ca.len_utf8()..], &b[cb.len_utf8()..]);
        }
    }
    a.len().cmp(&b.len())
}

pub(super) fn sort_project_tree_entries(entries: &mut [ProjectTreeEntry]) {
    entries.sort_by(|a, b| {
        if a.entry_type != b.entry_type {
            return if a.entry_type == "directory" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        natural_cmp_ignore_case(&a.name, &b.name)
    });
}

pub(super) fn sort_host_directory_entries(entries: &mut [HostDirectoryEntry]) {
    entries.sort_by(|a, b| {
        if a.entry_type != b.entry_type {
            return if a.entry_type == "directory" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        natural_cmp_ignore_case(&a.name, &b.name)
    });
}

#[derive(Debug, Clone)]
pub(super) enum GlobSegment {
    Literal(String),
    Wildcard(String),
    Globstar,
}

#[derive(Debug, Clone)]
pub(super) struct CompiledGlob {
    pub(super) negated: bool,
    pub(super) match_base: bool,
    pub(super) segments: Vec<GlobSegment>,
    pub(super) dir_only_prefix: Option<Vec<GlobSegment>>,
}

pub(super) fn glob_segment_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if pi < p.len() && p[pi] == '[' {
            if let Some((matched, next_pi)) = match_char_class(&p, pi, t[ti])
                && matched
            {
                pi = next_pi;
                ti += 1;
                continue;
            }
            if let Some(sp) = star_pi {
                pi = sp + 1;
                star_ti += 1;
                ti = star_ti;
            } else {
                return false;
            }
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub(super) fn match_char_class(p: &[char], start: usize, ch: char) -> Option<(bool, usize)> {
    let mut i = start + 1;
    if i >= p.len() {
        return None;
    }
    let negate = p[i] == '!' || p[i] == '^';
    if negate {
        i += 1;
    }
    let mut matched = false;
    let mut first = true;
    while i < p.len() {
        if p[i] == ']' && !first {
            return Some((matched != negate, i + 1));
        }
        first = false;
        if i + 2 < p.len() && p[i + 1] == '-' && p[i + 2] != ']' {
            if ch >= p[i] && ch <= p[i + 2] {
                matched = true;
            }
            i += 3;
        } else {
            if p[i] == ch {
                matched = true;
            }
            i += 1;
        }
    }
    None
}

pub(super) fn match_glob_segments(segs: &[GlobSegment], path_parts: &[&str]) -> bool {
    let n = segs.len();
    let m = path_parts.len();
    let mut dp = vec![vec![false; m + 1]; n + 1];
    dp[0][0] = true;
    for i in 1..=n {
        if matches!(segs[i - 1], GlobSegment::Globstar) {
            dp[i][0] = dp[i - 1][0];
        }
        for j in 1..=m {
            dp[i][j] = match &segs[i - 1] {
                GlobSegment::Globstar => dp[i - 1][j] || dp[i][j - 1],
                GlobSegment::Literal(lit) => dp[i - 1][j - 1] && lit == path_parts[j - 1],
                GlobSegment::Wildcard(pat) => {
                    dp[i - 1][j - 1] && glob_segment_matches(pat, path_parts[j - 1])
                }
            };
        }
    }
    dp[n][m]
}

pub(super) fn parse_glob_segments(glob: &str) -> Vec<GlobSegment> {
    glob.split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| {
            if seg == "**" {
                GlobSegment::Globstar
            } else if !seg.contains(['*', '?', '[']) {
                GlobSegment::Literal(seg.to_owned())
            } else {
                GlobSegment::Wildcard(seg.to_owned())
            }
        })
        .collect()
}

pub(super) fn compile_single_glob(raw: &str, match_base: bool) -> Option<CompiledGlob> {
    if raw.is_empty() {
        return None;
    }
    let mut negated = false;
    let mut s = raw;
    while let Some(rest) = s.strip_prefix('!') {
        if rest.starts_with('(') {
            break;
        }
        negated = !negated;
        s = rest;
    }
    let glob = s.strip_prefix("./").unwrap_or(s);
    let segments = parse_glob_segments(glob);
    if segments.is_empty() {
        return None;
    }
    let dir_only_prefix = glob.strip_suffix("/**").map(parse_glob_segments);
    let has_slash = glob.contains('/');
    Some(CompiledGlob {
        negated,
        match_base: match_base && !has_slash,
        segments,
        dir_only_prefix,
    })
}

impl CompiledGlob {
    pub(super) fn matches_path(&self, path: &str) -> bool {
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if self.match_base
            && let Some(last) = parts.last()
            && match_glob_segments(&self.segments, &[*last])
        {
            return true;
        }
        if match_glob_segments(&self.segments, &parts) {
            return true;
        }
        if let Some(ref prefix) = self.dir_only_prefix {
            return match_glob_segments(prefix, &parts);
        }
        false
    }
}

pub(super) fn compile_glob_matcher(patterns: &[String], match_base: bool) -> impl Fn(&str) -> bool {
    let compiled: Vec<BraceGlob> = patterns
        .iter()
        .filter_map(|p| BraceGlob::compile(p, match_base))
        .collect();
    move |path: &str| compiled.iter().any(|g| g.matches_path(path) != g.negated)
}

pub(super) fn compile_ordered_glob_matcher(patterns: &[String]) -> impl Fn(&str) -> bool {
    let compiled: Vec<BraceGlob> = patterns
        .iter()
        .filter_map(|p| BraceGlob::compile(p, false))
        .collect();
    let all_negated = !compiled.is_empty() && compiled.iter().all(|g| g.negated);
    move |path: &str| {
        let mut matched = all_negated;
        for g in &compiled {
            if g.negated {
                if !g.matches_path(path) {
                    matched = false;
                }
            } else if g.matches_path(path) {
                matched = true;
            }
        }
        matched
    }
}

/// One pattern as written: it matches when any of its brace alternatives does,
/// and a leading `!` negates that as a whole.
struct BraceGlob {
    negated: bool,
    alternatives: Vec<CompiledGlob>,
}

impl BraceGlob {
    fn compile(raw: &str, match_base: bool) -> Option<Self> {
        let alternatives: Vec<CompiledGlob> = expand_braces(raw)
            .iter()
            .filter_map(|p| compile_single_glob(p, match_base))
            .collect();
        Some(Self {
            negated: alternatives.first()?.negated,
            alternatives,
        })
    }

    fn matches_path(&self, path: &str) -> bool {
        self.alternatives.iter().any(|g| g.matches_path(path))
    }
}

/// Far beyond any hand-written pattern; past it the braces stay literal.
const MAX_BRACE_EXPANSIONS: usize = 1024;

/// `{a,b}` and `{1..3}` alternatives, as minimatch expands them.
fn expand_braces(pattern: &str) -> Vec<String> {
    let mut done = Vec::new();
    let mut pending = vec![(pattern.to_owned(), 0usize)];
    while let Some((current, from)) = pending.pop() {
        match first_brace_group(&current, from) {
            Some((open, close, options)) => {
                if done.len() + pending.len() + options.len() > MAX_BRACE_EXPANSIONS {
                    return vec![pattern.to_owned()];
                }
                // Pushed last first, so results keep the written order.
                for option in options.iter().rev() {
                    let next = format!("{}{option}{}", &current[..open], &current[close + 1..]);
                    pending.push((next, open));
                }
            }
            None => done.push(current),
        }
    }
    done
}

/// The first `{...}` at or after `from` that names alternatives: its byte
/// bounds and what each one stands for.
fn first_brace_group(pattern: &str, from: usize) -> Option<(usize, usize, Vec<String>)> {
    let bytes = pattern.as_bytes();
    (from..bytes.len())
        .filter(|&open| {
            bytes[open] == b'{' && (open == 0 || !matches!(bytes[open - 1], b'\\' | b'$'))
        })
        .find_map(|open| {
            let mut depth = 0usize;
            let mut start = open + 1;
            let mut options = Vec::new();
            for (index, byte) in bytes.iter().enumerate().skip(open + 1) {
                match byte {
                    b'{' => depth += 1,
                    b'}' if depth > 0 => depth -= 1,
                    b',' if depth == 0 => {
                        options.push(pattern[start..index].to_owned());
                        start = index + 1;
                    }
                    b'}' => {
                        let last = &pattern[start..index];
                        if options.is_empty() {
                            options = brace_range(last)?;
                        } else {
                            options.push(last.to_owned());
                        }
                        return Some((open, index, options));
                    }
                    _ => {}
                }
            }
            None
        })
}

fn brace_range(body: &str) -> Option<Vec<String>> {
    let (first, last) = body.split_once("..")?;
    let numbers = |a: i64, b: i64| {
        (a.abs_diff(b) < MAX_BRACE_EXPANSIONS as u64)
            .then(|| (a.min(b)..=a.max(b)).map(|n| n.to_string()))
            .map(|range| {
                let mut range: Vec<String> = range.collect();
                if a > b {
                    range.reverse();
                }
                range
            })
    };
    if let (Ok(a), Ok(b)) = (first.parse(), last.parse()) {
        return numbers(a, b);
    }
    let letter = |text: &str| {
        let mut chars = text.chars();
        chars
            .next()
            .filter(|c| c.is_ascii_alphabetic() && chars.next().is_none())
    };
    let (a, b) = (letter(first)?, letter(last)?);
    let mut range: Vec<String> = (a.min(b)..=a.max(b)).map(String::from).collect();
    if a > b {
        range.reverse();
    }
    Some(range)
}

pub(super) fn expand_directory_globs(patterns: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(patterns.len() * 2);
    for p in patterns {
        out.push(p.clone());
        if !p.ends_with('*') {
            out.push(format!("{p}/**"));
        }
    }
    out
}

pub(super) fn partition_exclude_patterns(patterns: &[String]) -> (HashSet<String>, Vec<String>) {
    let mut ignore_names = HashSet::new();
    let mut residual = Vec::new();
    for p in patterns {
        if let Some(inner) = p.strip_prefix("**/") {
            let trimmed = inner.strip_suffix("/**").unwrap_or(inner);
            if !trimmed.is_empty() && !trimmed.contains(['/', '*', '?', '[']) {
                ignore_names.insert(trimmed.to_owned());
                continue;
            }
        }
        residual.push(p.clone());
    }
    (ignore_names, residual)
}

/// Case and accents are ignored, however the accents are encoded.
pub(super) fn fold_search_text(input: &str) -> String {
    if input.is_ascii() {
        return input.to_ascii_lowercase();
    }
    input
        .nfd()
        .filter(|c| !is_combining_mark(*c))
        .collect::<String>()
        .to_lowercase()
}

pub(super) fn match_search_term(text: &str, term: &str, fuzzy: bool) -> Option<f64> {
    if let Some(start) = text.find(term) {
        let boundary = start == 0
            || text[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_alphanumeric());
        let base = if text == term {
            240.0
        } else if start == 0 {
            200.0
        } else if boundary {
            160.0
        } else {
            140.0
        };
        let start_chars = text[..start].chars().count().min(30) as f64;
        return Some(base - start_chars);
    }
    if !fuzzy || term.chars().count() < 2 {
        return None;
    }
    let mut first: Option<usize> = None;
    let mut cursor = 0usize;
    let mut term_len = 0usize;
    for ch in term.chars() {
        term_len += 1;
        let rest = &text[cursor..];
        let rel = rest.find(ch)?;
        let abs_byte = cursor + rel;
        if first.is_none() {
            first = Some(text[..abs_byte].chars().count());
        }
        cursor = abs_byte + ch.len_utf8();
    }
    let first_char = first.unwrap_or(0);
    let end_char = text[..cursor].chars().count();
    let gap = end_char.saturating_sub(first_char).saturating_sub(term_len);
    if gap > 32 {
        return None;
    }
    let bonus = if first_char == 0 { 10.0 } else { 0.0 };
    let penalty = (first_char + gap).min(40) as f64;
    Some(60.0 + bonus - penalty)
}

pub(super) fn score_file_search_entry(
    entry: &ProjectTreeEntry,
    query_text: &str,
    terms: &[&str],
) -> Option<f64> {
    if terms.is_empty() {
        return Some(0.0);
    }
    let name_l = fold_search_text(&entry.name);
    let path_l = fold_search_text(&entry.path);
    let mut total = 0.0f64;
    for &term in terms {
        let mut best = 0.0f64;
        if let Some(s) = match_search_term(&name_l, term, true) {
            best = best.max(s);
        }
        if let Some(s) = match_search_term(&path_l, term, true) {
            best = best.max(s * 0.4);
        }
        if best == 0.0 {
            return None;
        }
        total += best;
    }
    let phrase_bonus = if name_l == query_text {
        200.0
    } else if name_l.starts_with(query_text) {
        60.0
    } else {
        0.0
    };
    Some(total + phrase_bonus)
}

impl GitWorkspaceService {
    pub(super) fn build_tree_search_index(
        &self,
        location: &ProjectLocation,
        use_ignore_files: bool,
        exclude_patterns: &[String],
    ) -> Vec<ProjectTreeEntry> {
        let (ignore_names, residual) = partition_exclude_patterns(exclude_patterns);
        let mut ignore_set = ignore_names;
        ignore_set.insert(".git".to_owned());

        let mut raw_entries = if use_ignore_files {
            self.build_tree_index_from_git(location, &ignore_set)
        } else {
            None
        };
        if raw_entries.is_none() {
            raw_entries = Some(self.build_tree_index_from_walk(location, &ignore_set));
        }
        let entries = raw_entries.unwrap_or_default();
        if residual.is_empty() {
            return entries;
        }
        let expanded = expand_directory_globs(&residual);
        let exclude = compile_glob_matcher(&expanded, false);
        entries.into_iter().filter(|e| !exclude(&e.path)).collect()
    }

    pub(super) fn build_tree_index_from_git(
        &self,
        location: &ProjectLocation,
        ignore_set: &HashSet<String>,
    ) -> Option<Vec<ProjectTreeEntry>> {
        let raw = exec_git(
            location,
            &[
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
            ],
        )
        .ok()?;
        let mut entries = Vec::new();
        let mut dir_set = HashSet::new();
        for fp in git_search_paths(&raw) {
            if fp.split('/').any(|seg| ignore_set.contains(seg)) {
                continue;
            }
            let name = fp.rsplit('/').next().unwrap_or(fp).to_owned();
            collect_search_directories(fp, &mut dir_set);
            entries.push(ProjectTreeEntry {
                path: fp.to_owned(),
                name,
                entry_type: "file".to_owned(),
                has_children: None,
            });
            if entries.len() >= MAX_TREE_SEARCH_INDEX_SIZE {
                break;
            }
        }
        for dp in dir_set {
            let name = dp.rsplit('/').next().unwrap_or(&dp).to_owned();
            entries.push(ProjectTreeEntry {
                path: dp,
                name,
                entry_type: "directory".to_owned(),
                has_children: Some(true),
            });
        }
        Some(entries)
    }

    pub(super) fn build_tree_index_from_walk(
        &self,
        location: &ProjectLocation,
        ignore_set: &HashSet<String>,
    ) -> Vec<ProjectTreeEntry> {
        let root_path = PathBuf::from(location.fs_path());
        let mut stack = vec![String::new()];
        let mut results = Vec::new();
        while let Some(dir_rel) = stack.pop() {
            if results.len() >= MAX_TREE_SEARCH_INDEX_SIZE {
                break;
            }
            let full = if dir_rel.is_empty() {
                root_path.clone()
            } else {
                root_path.join(&dir_rel)
            };
            let Ok(rd) = fs::read_dir(&full) else {
                continue;
            };
            for dirent in rd.filter_map(Result::ok) {
                let name = dirent.file_name().to_string_lossy().into_owned();
                if ignore_set.contains(&name) {
                    continue;
                }
                let rel = if dir_rel.is_empty() {
                    name.clone()
                } else {
                    format!("{dir_rel}/{name}")
                };
                let is_dir = dirent.file_type().is_ok_and(|ft| ft.is_dir());
                if is_dir {
                    results.push(ProjectTreeEntry {
                        path: rel.clone(),
                        name,
                        entry_type: "directory".to_owned(),
                        has_children: Some(true),
                    });
                    stack.push(rel);
                } else {
                    results.push(ProjectTreeEntry {
                        path: rel,
                        name,
                        entry_type: "file".to_owned(),
                        has_children: None,
                    });
                }
                if results.len() >= MAX_TREE_SEARCH_INDEX_SIZE {
                    break;
                }
            }
        }
        results
    }

    pub(super) fn handle_search_project_tree(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_query = payload
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if raw_query.is_empty() {
            return Ok(json!({ "entries": [] }));
        }
        let limit = payload
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 200) as usize;
        let entry_type = payload.get("entryType").and_then(Value::as_str);
        let (use_ignore_files, exclude_patterns) = parse_search_config(payload);

        let mut sorted_excludes = exclude_patterns.clone();
        sorted_excludes.sort();
        let cache_key = format!(
            "{}|{use_ignore_files}|{}",
            location.identity(),
            serde_json::to_string(&sorted_excludes).unwrap_or_default()
        );

        let entries = SearchIndexCache::get_or_build(&self.watcher.search.tree, cache_key, || {
            self.build_tree_search_index(&location, use_ignore_files, &exclude_patterns)
        });

        let folded_query = fold_search_text(raw_query);
        let terms: Vec<&str> = folded_query.split_whitespace().collect();
        let mut scored: Vec<(&ProjectTreeEntry, f64, usize)> = Vec::new();
        for (index, entry) in entries.iter().enumerate() {
            if let Some(et) = entry_type
                && entry.entry_type != et
            {
                continue;
            }
            if let Some(score) = score_file_search_entry(entry, &folded_query, &terms) {
                scored.push((entry, score, index));
            }
        }
        let compare = |a: &(&ProjectTreeEntry, f64, usize), b: &(&ProjectTreeEntry, f64, usize)| {
            b.1.total_cmp(&a.1)
                .then_with(|| {
                    if a.0.entry_type == b.0.entry_type {
                        std::cmp::Ordering::Equal
                    } else if a.0.entry_type == "file" {
                        std::cmp::Ordering::Less
                    } else {
                        std::cmp::Ordering::Greater
                    }
                })
                .then_with(|| {
                    crate::scrollback::utf16_len(&a.0.path)
                        .cmp(&crate::scrollback::utf16_len(&b.0.path))
                })
                .then_with(|| natural_cmp_ignore_case(&a.0.path, &b.0.path))
                .then_with(|| a.2.cmp(&b.2))
        };
        select_ranked(&mut scored, limit, compare);

        let out: Vec<&ProjectTreeEntry> = scored.into_iter().map(|(e, _, _)| e).collect();
        Ok(json!({ "entries": out }))
    }

    pub(super) fn build_file_search_index(
        &self,
        location: &ProjectLocation,
        use_ignore_files: bool,
        exclude_patterns: &[String],
    ) -> Vec<FileEntry> {
        let mut args = vec!["ls-files", "-z", "--cached", "--others"];
        if use_ignore_files {
            args.push("--exclude-standard");
        }
        let Ok(raw) = exec_git(location, &args) else {
            return Vec::new();
        };
        let expanded = expand_directory_globs(exclude_patterns);
        let exclude = compile_ordered_glob_matcher(&expanded);
        let mut seen = HashSet::new();
        let mut dir_set = HashSet::new();
        let mut entries = Vec::new();
        for fp in git_search_paths(&raw) {
            if entries.len() >= MAX_FILE_SEARCH_INDEX_SIZE {
                break;
            }
            if !exclude_patterns.is_empty() && (exclude(fp) || !seen.insert(fp)) {
                continue;
            }
            collect_search_directories(fp, &mut dir_set);
            entries.push(FileEntry::new(fp.to_owned(), false));
        }
        entries.extend(dir_set.into_iter().map(|path| FileEntry::new(path, true)));
        // Only empty queries use a sorted prefix. No caller can request
        // more than this page, so skip sorting the rest of the index.
        for (i, entry) in entries.iter_mut().enumerate() {
            entry.ordinal = i as u32;
        }
        let compare = |a: &FileEntry, b: &FileEntry| {
            natural_cmp_ignore_case(&a.path, &b.path).then_with(|| a.ordinal.cmp(&b.ordinal))
        };
        let keep = entries.len().min(MAX_FILE_SEARCH_RESULTS);
        if keep < entries.len() {
            entries.select_nth_unstable_by(keep, compare);
        }
        entries[..keep].sort_unstable_by(compare);
        entries
    }

    pub(super) fn handle_search_project_files(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
        let limit = payload
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, MAX_FILE_SEARCH_RESULTS as u64) as usize;
        let (use_ignore_files, exclude_patterns) = parse_search_config(payload);
        let cache_key = format!(
            "{}|{use_ignore_files}|{}",
            location.identity(),
            serde_json::to_string(&exclude_patterns).unwrap_or_default()
        );

        let entries = SearchIndexCache::get_or_build(&self.watcher.search.files, cache_key, || {
            self.build_file_search_index(&location, use_ignore_files, &exclude_patterns)
        });
        let total_indexed = entries.len();
        if query.is_empty() {
            let sliced: Vec<&FileEntry> = entries.iter().take(limit).collect();
            return Ok(json!({
                "entries": sliced,
                "totalIndexed": total_indexed,
            }));
        }

        let out = rank_file_entries(&entries, query, limit);
        Ok(json!({
            "entries": out,
            "totalIndexed": total_indexed,
        }))
    }
}

pub(super) fn parse_search_config(payload: &Value) -> (bool, Vec<String>) {
    let Some(cfg) = payload.get("searchConfig").and_then(Value::as_object) else {
        return (true, Vec::new());
    };
    let use_ignore = cfg
        .get("useIgnoreFiles")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let excludes = cfg
        .get("excludePatterns")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    (use_ignore, excludes)
}
