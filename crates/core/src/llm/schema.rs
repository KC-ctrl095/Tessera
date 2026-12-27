use std::ops::{Deref, DerefMut};
use std::sync::{Arc, OnceLock};

use serde_json::Value;
use serde_json::value::{RawValue, to_raw_value};

/// The JSON schema of a tool's arguments. Every chat's every request carries
/// it, so it is shared, and written out once. Whoever changes one gets a
/// schema of their own.
#[derive(Clone)]
pub struct Schema(Arc<Shared>);

struct Shared {
    value: Value,
    text: OnceLock<Box<RawValue>>,
}

impl Schema {
    /// It as JSON text.
    pub fn text(&self) -> &RawValue {
        let write = || to_raw_value(&self.0.value).expect("a schema is plain JSON");
        self.0.text.get_or_init(write)
    }
}

impl From<Value> for Schema {
    fn from(value: Value) -> Self {
        let text = OnceLock::new();
        Self(Arc::new(Shared { value, text }))
    }
}

impl Deref for Schema {
    type Target = Value;

    fn deref(&self) -> &Value {
        &self.0.value
    }
}

impl DerefMut for Schema {
    fn deref_mut(&mut self) -> &mut Value {
        if Arc::get_mut(&mut self.0).is_none() {
            *self = self.0.value.clone().into();
        }
        let own = Arc::get_mut(&mut self.0).expect("made just now");
        own.text.take();
        &mut own.value
    }
}

impl serde::Serialize for Schema {
    fn serialize<S: serde::Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        self.0.value.serialize(out)
    }
}

impl std::fmt::Debug for Schema {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.value.fmt(f)
    }
}

impl PartialEq for Schema {
    fn eq(&self, other: &Self) -> bool {
        self.0.value == other.0.value
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_changed_schema_is_written_anew_and_the_shared_one_stays() {
        let shared = Schema::from(json!({"b": 1, "a": {"c": [true]}}));
        assert_eq!(shared.text().get(), r#"{"a":{"c":[true]},"b":1}"#);
        let mut own = shared.clone();
        assert!(std::ptr::eq(own.text(), shared.text()));
        own["b"] = json!("two");
        assert_eq!(own.text().get(), r#"{"a":{"c":[true]},"b":"two"}"#);
        own["a"] = json!(null);
        assert_eq!(own.text().get(), r#"{"a":null,"b":"two"}"#);
        assert_eq!(shared.text().get(), shared.to_string());
        assert_eq!(shared["b"], 1);
    }
}
