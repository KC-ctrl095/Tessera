//! A picture's base64, wherever a message carries one.

use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// A picture in base64: on the wire a plain string, in memory held once
/// however many copies of its message there are (a screenshot of 2 MB is in
/// the history, in events and in what a model is sent at the same time). A
/// server may leave it where it is stored ([`Stored`]): it is then read by
/// whoever needs it, and a long history costs what its words cost.
#[derive(Clone)]
pub struct Picture(Arc<Shared>);

struct Shared {
    place: Place,
    /// Found out once for all copies.
    size: OnceLock<Option<(u32, u32)>>,
    digest: OnceLock<[u8; 32]>,
    wipe: AtomicBool,
}

enum Place {
    Here(String),
    Stored(Box<dyn Stored>),
}

/// A picture that stays where it is stored until it is read.
pub trait Stored: Send + Sync {
    /// How long its base64 is.
    fn length(&self) -> usize;
    /// `None` when it is no longer there.
    fn read(&self) -> Option<String>;
}

impl Picture {
    fn new(place: Place) -> Self {
        Self(Arc::new(Shared {
            place,
            size: OnceLock::new(),
            digest: OnceLock::new(),
            wipe: AtomicBool::new(false),
        }))
    }

    /// The same picture in another place: what is known about it stays known.
    fn moved(&self, place: Place) -> Self {
        let new = Self::new(place);
        if let Some(size) = self.0.size.get() {
            let _ = new.0.size.set(*size);
        }
        if let Some(digest) = self.0.digest.get() {
            let _ = new.0.digest.set(*digest);
        }
        new
    }

    /// The same picture, left where it is stored.
    pub fn stored(&self, place: impl Stored + 'static) -> Self {
        self.moved(Place::Stored(Box::new(place)))
    }

    /// The same picture in memory, whatever becomes of its place.
    pub fn here(&self) -> std::io::Result<Self> {
        Ok(match &self.0.place {
            Place::Here(_) => self.clone(),
            Place::Stored(_) => self.moved(Place::Here(self.text()?.into_owned())),
        })
    }

    /// The length of its base64.
    pub fn len(&self) -> usize {
        match &self.0.place {
            Place::Here(text) => text.len(),
            Place::Stored(at) => at.length(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Its base64, read from where it is stored if need be. Don't keep it.
    pub fn text(&self) -> std::io::Result<Cow<'_, str>> {
        match &self.0.place {
            Place::Here(text) => Ok(Cow::Borrowed(text)),
            Place::Stored(at) => at
                .read()
                .filter(|text| text.len() == at.length())
                .map(Cow::Owned)
                .ok_or_else(|| std::io::Error::other("the picture could not be read again")),
        }
    }

    /// Width and height as `measure` finds them in the base64, asked once.
    pub fn size(&self, measure: impl FnOnce(&str) -> Option<(u32, u32)>) -> Option<(u32, u32)> {
        *self
            .0
            .size
            .get_or_init(|| self.text().ok().and_then(|text| measure(&text)))
    }

    /// Its digest as `hash` makes it of the base64, asked once.
    pub fn digest(&self, hash: impl FnOnce(&str) -> [u8; 32]) -> std::io::Result<[u8; 32]> {
        if let Some(digest) = self.0.digest.get() {
            return Ok(*digest);
        }
        let digest = hash(&self.text()?);
        Ok(*self.0.digest.get_or_init(|| digest))
    }

    /// The same for all copies of this picture, for as long as one is there.
    pub fn key(&self) -> usize {
        Arc::as_ptr(&self.0) as usize
    }

    /// Overwrite the memory when the last copy goes (a private chat ended).
    pub fn wipe(&self) {
        self.0.wipe.store(true, Ordering::Relaxed);
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        if let Place::Here(text) = &mut self.place
            && *self.wipe.get_mut()
        {
            let mut bytes = std::mem::take(text).into_bytes();
            bytes.fill(0);
            std::hint::black_box(&bytes);
        }
    }
}

impl From<String> for Picture {
    fn from(text: String) -> Self {
        Self::new(Place::Here(text))
    }
}

impl From<&str> for Picture {
    fn from(text: &str) -> Self {
        text.to_string().into()
    }
}

impl std::fmt::Debug for Picture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Picture({} bytes)", self.len())
    }
}

impl PartialEq for Picture {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
            || (self.len() == other.len()
                && matches!((self.text(), other.text()), (Ok(a), Ok(b)) if a == b))
    }
}

impl PartialEq<str> for Picture {
    fn eq(&self, other: &str) -> bool {
        self.len() == other.len() && self.text().is_ok_and(|text| text == other)
    }
}

/// One that is gone (its chat was deleted this very moment) is an empty one:
/// the message around it can still be shown. To store it again, see
/// [`here`](Picture::here).
impl Serialize for Picture {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.text().unwrap_or_default())
    }
}

impl<'de> Deserialize<'de> for Picture {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        String::deserialize(d).map(Into::into)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static READ: AtomicUsize = AtomicUsize::new(0);
    struct Row(&'static str, usize);
    impl Stored for Row {
        fn length(&self) -> usize {
            self.1
        }
        fn read(&self) -> Option<String> {
            READ.fetch_add(1, Ordering::Relaxed);
            Some(self.0.into())
        }
    }

    #[test]
    fn a_picture_left_where_it_is_stored_is_the_same_picture() {
        let part = |data: Picture| crate::ContentPart::Image {
            mime: "image/png".into(),
            data,
        };
        let here = part("aGVsbG8=".into());
        let crate::ContentPart::Image { data, .. } = &here else {
            unreachable!()
        };
        assert_eq!(data.size(|_| Some((3, 4))), Some((3, 4)));
        let there = part(data.stored(Row("aGVsbG8=", 8)));
        // Nothing is read to know how long it is or what was found out.
        let crate::ContentPart::Image { data, .. } = &there else {
            unreachable!()
        };
        assert_eq!((data.len(), data.size(|_| None)), (8, Some((3, 4))));
        assert_eq!(READ.load(Ordering::Relaxed), 0);
        let json = r#"{"type":"image","mime":"image/png","data":"aGVsbG8="}"#;
        assert_eq!(serde_json::to_string(&here).unwrap(), json);
        assert_eq!(serde_json::to_string(&there).unwrap(), json);
        assert_eq!(
            serde_json::from_str::<crate::ContentPart>(json).unwrap(),
            there
        );
        assert_eq!(data.here().unwrap().text().unwrap(), "aGVsbG8=");
        // Another text in its place is not this picture.
        let other = data.stored(Row("aGVsbG8gdGhlcmU=", 8));
        assert!(other.text().is_err() && other.here().is_err());
        assert_eq!(serde_json::to_string(&other).unwrap(), "\"\"");
    }
}
