/// The last sentence ending in `?`, `？` or `؟` within the reply's last three paragraphs.
pub fn question(reply: &str) -> Option<String> {
    let mut paragraphs: Vec<Vec<&str>> = Vec::new();
    let (mut open, mut fence) = (false, None::<&str>);
    for line in reply.lines() {
        let line = line.trim();
        if let Some(f) = fence {
            if line.starts_with(f) && line.trim_start_matches(&f[..1]).is_empty() {
                fence = None;
            }
        } else if let Some(f) = opening_fence(line) {
            fence = Some(f);
            paragraphs.push(Vec::new()); // a paragraph with no text
            open = false;
        } else if line.is_empty() {
            open = false;
        } else if !line.starts_with('>') {
            if !open {
                paragraphs.push(Vec::new());
                open = true;
            }
            if let Some(p) = paragraphs.last_mut() {
                p.push(line);
            }
        }
    }
    let last_three = &paragraphs[paragraphs.len().saturating_sub(3)..];
    last_three.iter().flatten().filter_map(|line| asked(line)).next_back()
}

fn opening_fence(line: &str) -> Option<&str> {
    let c = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let (run, info) = line.split_at(line.len() - line.trim_start_matches(c).len());
    // A backtick later on the line makes it inline code, not a fence.
    (run.len() >= 3 && !(c == '`' && info.contains('`'))).then_some(run)
}

/// The last question on one line, without its markdown.
// shortcut: not handled are a quote or code span that wraps across lines, brackets in a link label, double-backtick code holding a backtick, and a list of options with blank lines between them (each a paragraph); build one when real replies lose a question to it.
fn asked(line: &str) -> Option<String> {
    let line = line.trim_start_matches('#').trim_start();
    let line = ["- ", "* ", "+ "]
        .iter()
        .find_map(|marker| line.strip_prefix(marker))
        .or_else(|| line.trim_start_matches(|c: char| c.is_ascii_digit()).strip_prefix(". "))
        .unwrap_or(line);
    let (mut text, mut start, mut found) = (String::new(), 0, None);
    let mut unclosed = Vec::new();
    let mut i = 0;
    while let Some(c) = line[i..].chars().next() {
        let rest = &line[i..];
        if rest.starts_with("**") || rest.starts_with("__") {
            i += 2;
            continue;
        }
        // Inside these a `?` or a full stop means nothing; an unclosed one is an ordinary character.
        let span = match c {
            '`' => closed(rest, 1, "`", &mut unclosed),
            '"' => closed(rest, 1, "\"", &mut unclosed),
            '“' => closed(rest, '“'.len_utf8(), "”", &mut unclosed),
            '«' => closed(rest, '«'.len_utf8(), "»", &mut unclosed),
            '「' => closed(rest, '「'.len_utf8(), "」", &mut unclosed),
            '『' => closed(rest, '『'.len_utf8(), "』", &mut unclosed),
            '《' => closed(rest, '《'.len_utf8(), "》", &mut unclosed),
            // Stopping at the next bracket of either kind keeps a run of `[` linear.
            '[' => rest[1..].find(['[', ']']).map(|k| k + 1).filter(|&k| rest[k..].starts_with("](")).and_then(|k| closed(rest, k + 2, ")", &mut unclosed)),
            // Punctuation at the end of a URL belongs to the sentence.
            'h' if rest.starts_with("http://") || rest.starts_with("https://") => Some(rest[..rest.find(char::is_whitespace).unwrap_or(rest.len())].trim_end_matches(['?', '!', '.', ',', ':', ';', ')', '*', '_']).len()),
            _ => None,
        };
        if let Some(n) = span {
            // A link shows as its label.
            text.push_str(if c == '[' { rest[1..].split(']').next().unwrap_or_default() } else { &rest[..n] });
            i += n;
            continue;
        }
        text.push(c);
        i += c.len_utf8();
        let next = line[i..].chars().next();
        // No space follows a sentence in Chinese or Japanese. A ’ ends a quotation there; in English it is an apostrophe too.
        if c == '？' && next != Some('’') || matches!(c, '?' | '؟') && next.is_none_or(|n| n.is_whitespace() || "*_)".contains(n)) {
            found = Some((start..text.len(), i));
        }
        // Bold marks are stripped, so what follows them is what follows the full stop.
        if matches!(c, '。' | '！' | '？') || matches!(c, '.' | '!' | '?' | '؟') && line[i..].trim_start_matches("**").trim_start_matches("__").starts_with(char::is_whitespace) {
            start = text.len();
        }
    }
    found.map(|(range, after)| {
        let mut asked = text[range].trim();
        // An opener goes only with the closer cut off after the `?`; three deep is plenty and keeps this linear.
        for closer in line[after..].chars().take_while(|c| "*_)".contains(*c)).take(3) {
            let opener = if closer == ')' { '(' } else { closer };
            if asked.starts_with(opener) && still_open(asked, opener) {
                asked = asked[1..].trim_start();
            }
        }
        asked.to_string()
    })
}

/// Whether the `(`, `*` or `_` that `text` starts with is still unclosed at its end.
fn still_open(text: &str, opener: char) -> bool {
    let mut chars = text.chars().skip(1).peekable();
    let (mut depth, mut previous) = (1, opener);
    while let Some(c) = chars.next() {
        if opener == '(' {
            depth += match c { '(' => 1, ')' => -1, _ => 0 };
        } else if c == opener && !previous.is_whitespace() && !chars.peek().is_some_and(|n| n.is_alphanumeric()) {
            depth -= 1; // not `snake_case`, not the start of another emphasis
        }
        if depth == 0 {
            return false;
        }
        previous = c;
    }
    true
}

/// The length of the span opening `rest`, if it closes. A closer that was missed once is not searched for again.
fn closed(rest: &str, from: usize, close: &'static str, unclosed: &mut Vec<&'static str>) -> Option<usize> {
    if unclosed.contains(&close) {
        return None;
    }
    let end = rest[from..].find(close).map(|k| from + k + close.len());
    if end.is_none() {
        unclosed.push(close);
    }
    end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_question_a_reply_ends_on() {
        let asks = |reply: &str, want: &str| assert_eq!(question(reply).as_deref(), Some(want), "{reply}");
        asks("Done.\n\nShould I merge it now?", "Should I merge it now?");
        asks("Should I merge it now?\n\nI left the branch as is.", "Should I merge it now?");
        asks("Sudah selesai. Mau saya merge sekarang?", "Mau saya merge sekarang?");
        asks("**Do you want A or B?**", "Do you want A or B?");
        asks("Is it v1.2 or v1.3?", "Is it v1.2 or v1.3?");
        asks("Is `a?b` right?", "Is `a?b` right?");
        asks("Which one?\n- keep it\n- drop it", "Which one?");
        asks("1. Keep the old name?\n2. Rename it?", "Rename it?");
        asks("Which of these?\n\n```\na\n\nb\n\nc\n```\n\nBoth work.", "Which of these?");
    }

    #[test]
    fn code_quotes_links_and_old_paragraphs_do_not_ask() {
        for reply in [
            "", "All green.",
            "Is it A?\n\nb\n\nc\n\nd",                          // the fourth paragraph from the end
            "Run this:\n\n```\ngrep -c x\nis it ok?\n```",
            "I renamed `isOpen?` today.",
            "The button says \"Are you sure?\" now.",
            "The button says “Are you sure?” now.",
            "> Did it work?\n\nIt did.",
            "See https://example.com/?q=a for more.",
            "See [Why?](https://example.com/why?) for more.",
        ] {
            assert_eq!(question(reply), None, "{reply}");
        }
    }

    #[test]
    fn the_question_comes_without_its_lead_in_and_markup() {
        for (reply, want) in [
            ("Should I merge https://example.com/pull/12?", "Should I merge https://example.com/pull/12?"),
            ("Mau saya merge (https://example.com/pull/12)?", "Mau saya merge (https://example.com/pull/12)?"),
            ("**Done.** Merge it?", "Merge it?"),
            ("**Merge it?** Or drop it?", "Or drop it?"),
            ("The PR is https://example.com/pull/12. Merge it?", "Merge it?"),
            ("*Should I merge it?*", "Should I merge it?"),
            ("_Should I merge it?_", "Should I merge it?"),
            ("(Should I merge it?)", "Should I merge it?"),
            ("(optional) Merge it?", "(optional) Merge it?"),
            ("(a) or (b?)", "(a) or (b?"),
            ("Should I merge [PR 12](https://example.com/pull/12)?", "Should I merge PR 12?"),
        ] {
            assert_eq!(question(reply).as_deref(), Some(want), "{reply}");
        }
    }

    #[test]
    fn a_question_mark_of_another_script_asks_too() {
        for (reply, want) in [
            ("要約を書きました。マージしますか？", Some("マージしますか？")),
            ("已经完成。要现在合并吗？请告诉我。", Some("要现在合并吗？")),
            ("**マージしますか？**", Some("マージしますか？")),
            ("انتهيت. هل أدمجه الآن؟", Some("هل أدمجه الآن؟")),
            ("ボタンは「削除しますか？」と表示します。", None),
            ("ボタンは『削除しますか？』と表示します。", None),
            ("我把按钮文字改成了《确定删除吗？》。", None),
            ("按钮现在显示‘确定删除吗？’。", None),
            ("I kept the ‘90s look. Shall I merge it? I don’t have to.", Some("Shall I merge it?")),
            ("完成しました。", None),
        ] {
            assert_eq!(question(reply).as_deref(), want, "{reply}");
        }
    }

    #[test]
    fn odd_input_neither_panics_nor_hides_the_question() {
        for (reply, want) in [
            ("A stray ` here. Lanjut — ya?", "Lanjut — ya?"),
            ("The 5\" one or «this [ “that?", "The 5\" one or «this [ “that?"),
            ("Siap.\r\n\r\nLanjut?\r\n", "Lanjut?"),
            ("Ok?\n\n~~~\nwhy?", "Ok?"),
            ("```x``` is set. Keep it?", "Keep it?"),
            ("[done] Ship it? See [log](x).", "[done] Ship it?"),
        ] {
            assert_eq!(question(reply).as_deref(), Some(want), "{reply}");
        }
        assert_eq!(question(&"“[](«".repeat(100_000)), None);
    }
}
