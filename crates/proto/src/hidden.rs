//! Characters nobody sees: one list for the server, the terminal and the apps
//! (the cards' own copy is `HIDDEN` in the UI's lib/askWords.ts).

/// Never wanted in any text: they carry words nobody sees or turn others round.
pub fn always_hidden(c: char) -> bool {
    matches!(c,
        '\u{E0000}'..='\u{E007F}'      // tag characters
        | '\u{E0100}'..='\u{E01EF}'    // variation selectors 17–256 (payload smuggling)
        | '\u{202A}'..='\u{202E}'      // bidi embeddings and overrides
        | '\u{2066}'..='\u{2069}'      // bidi isolates
        | '\u{200B}'                   // zero-width space
        | '\u{2060}'..='\u{2064}'      // word joiner, invisible operators
        | '\u{206A}'..='\u{206F}'      // deprecated format characters
        | '\u{FEFF}'                   // zero-width no-break space
        | '\u{180E}'                   // Mongolian vowel separator
        | '\u{115F}' | '\u{1160}' | '\u{3164}' | '\u{FFA0}' // Hangul fillers
    )
}

/// Zero-width (non-)joiners: part of emoji sequences and several scripts.
pub fn joiner(c: char) -> bool {
    matches!(c, '\u{200C}' | '\u{200D}')
}

/// What must not go unseen where every character counts: in a file's name, and
/// in what an approval would run. Ordinary text needs some of these.
pub fn unseen(c: char) -> bool {
    always_hidden(c)
        || joiner(c)
        || matches!(
            c,
            '\u{200E}' | '\u{200F}' | '\u{061C}' // direction marks
            | '\u{2028}' | '\u{2029}'            // line and paragraph separators
            | '\u{00AD}' | '\u{034F}'            // soft hyphen, the joiner that joins nothing
            | '\u{17B4}' | '\u{17B5}'            // Khmer vowels without a shape
            | '\u{2800}'                         // the empty Braille cell
            | '\u{FE00}'..='\u{FE0E}' // variation selectors (the 16th is a part of many an emoji)
        )
}
