//! Matching a typed query against session text. Pure: no I/O, no regex, so the query is only ever text.

pub const QUERY_MAX_CHARS: usize = 200;
pub const LINE_MAX_CHARS: usize = 160;
/// How many chars of context a cut line keeps before the first hit.
const LINE_LEAD_CHARS: usize = 60;

#[derive(Debug, Clone, PartialEq)]
pub struct Query {
    text: String,
    words: Vec<String>,
}

/// One lowercasing for every comparison, so a match found by `matches` is found by `match_line` too.
fn lower(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).collect()
}

impl Query {
    pub fn parse(raw: &str) -> Option<Query> {
        let cut: String = raw.trim().chars().take(QUERY_MAX_CHARS).collect();
        let text = cut.trim().to_string();
        let mut words: Vec<String> = Vec::new();
        for w in lower(&text).split_whitespace() {
            if !words.iter().any(|x| x == w) {
                words.push(w.to_string());
            }
        }
        (!words.is_empty()).then_some(Query { text, words })
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    /// Every word must be a substring of at least one field; a word never spans two fields.
    pub fn matches<'a>(&self, fields: impl IntoIterator<Item = &'a str>) -> bool {
        let fields: Vec<String> = fields.into_iter().map(lower).collect();
        self.words.iter().all(|w| fields.iter().any(|f| f.contains(w.as_str())))
    }

    /// The line holding the most query words (earliest on a tie), cut to a window around its first hit.
    pub fn match_line<'a>(&self, texts: impl IntoIterator<Item = &'a str>) -> Option<String> {
        let mut best: Option<(usize, &str)> = None;
        for line in texts.into_iter().flat_map(|t| t.split('\n')).map(str::trim) {
            let lowered = lower(line);
            let score = self.words.iter().filter(|w| lowered.contains(w.as_str())).count();
            if score > best.map_or(0, |(s, _)| s) {
                best = Some((score, line));
            }
        }
        best.map(|(_, line)| self.window(line))
    }

    fn window(&self, line: &str) -> String {
        let chars: Vec<char> = line.chars().collect();
        if chars.len() <= LINE_MAX_CHARS {
            return line.to_string();
        }
        // Lowercasing can change the char count, so keep a table from lowercased char index back to the original.
        let (mut lowered, mut origin) = (String::new(), Vec::new());
        for (i, c) in chars.iter().enumerate() {
            for lc in c.to_lowercase() {
                lowered.push(lc);
                origin.push(i);
            }
        }
        let hit = self
            .words
            .iter()
            .filter_map(|w| lowered.find(w.as_str()))
            .map(|byte| origin[lowered[..byte].chars().count()])
            .min()
            .unwrap_or(0);
        let start = hit.saturating_sub(LINE_LEAD_CHARS).min(chars.len() - LINE_MAX_CHARS);
        let end = start + LINE_MAX_CHARS;
        let body: String = chars[start..end].iter().collect();
        format!("{}{body}{}", if start > 0 { "…" } else { "" }, if end < chars.len() { "…" } else { "" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_blank_query_is_none_and_a_long_one_is_cut_to_200_chars() {
        assert_eq!(Query::parse(" \t\n"), None);
        assert_eq!(Query::parse("  Fix LOGIN ").unwrap().text(), "Fix LOGIN");
        assert_eq!(Query::parse(&"é".repeat(5000)).unwrap().text().chars().count(), QUERY_MAX_CHARS);
    }

    #[test]
    fn every_word_must_appear_in_one_field_in_any_order() {
        let q = Query::parse("Fix LOGIN").unwrap();
        assert!(q.matches(["please fix the login page"]));
        assert!(q.matches(["Login", "fixes"]));
        assert!(q.matches(["prefixed loginform"]));
        assert!(!q.matches(["fix the logout page"]));
        assert!(!Query::parse("ab").unwrap().matches(["a", "b"]));
    }

    #[test]
    fn pattern_and_markup_characters_match_literally() {
        let q = Query::parse(r#"<b> .* "x" %"#).unwrap();
        assert!(q.matches([r#"say <b>hi</b> to .* and "x" at 5%"#]));
        assert!(!q.matches(["say bold hi to anything and x at 5"]));
    }

    #[test]
    fn case_is_ignored_beyond_ascii() {
        assert!(Query::parse("ÉCOLE").unwrap().matches(["l'école"]));
    }

    #[test]
    fn the_match_line_is_the_line_with_most_words_cut_around_the_hit() {
        let q = Query::parse("deploy relay").unwrap();
        assert_eq!(q.match_line(["deploy first\nthen the relay deploy notes", "relay only"]).as_deref(), Some("then the relay deploy notes"));
        assert_eq!(q.match_line(["no hit here"]), None);
        // 'İ' lowercases to two chars: a hit found in lowercased text must map back to the original.
        let long = format!("{}deploy{}", "İ".repeat(3000), "x".repeat(3000));
        let line = q.match_line([long.as_str()]).unwrap();
        assert!(line.starts_with('…') && line.ends_with('…') && line.contains("deploy"), "{line}");
        assert!(line.chars().count() <= LINE_MAX_CHARS + 2);
    }
}
