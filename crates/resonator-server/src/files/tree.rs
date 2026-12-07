//! The tree of Files as the WebDAV mount shows it (see `docs/files.md`):
//! the names of its entries, the ensembles of an account and the place of
//! a folder among the account's folders. No waves are read here: this is
//! what is computed from their documents.

use std::collections::{HashMap, HashSet};

use resonator_model::doc::DocView;
use resonator_model::docop::BootstrapDocument;
use resonator_model::id::WaveId;
use serde_json::Value;

/// The search that lists the inbox folder: the inbox without the
/// planner's items, but with those made from a conversation
/// (`inboxQuery([])` in `ensembles.ts`).
pub const INBOX_QUERY: &str = "in:inbox -doc:planator OR in:inbox doc:planator-conversation";
/// The automatic folders after the inbox: the planner's items by kind,
/// which the inbox leaves out (the built-in ensembles of `ensembles.ts`).
pub const KIND_FOLDERS: [(&str, &str); 3] = [
    ("Notes", "in:inbox kind:note"),
    ("Events", "in:inbox kind:event"),
    ("Todos", "in:inbox kind:todo"),
];
/// The search that lists the account's folders.
pub const FOLDERS_QUERY: &str = "kind:folder";
/// The data document of the settings wave that holds the ensembles.
pub const ENSEMBLES_DOCUMENT: &str = "ensembles";
/// The first label id (`FIRST_LABEL` in `ensembles.ts`).
const FIRST_LABEL: i64 = 100;
/// Longest name of an entry, in characters.
const MAX_NAME: usize = 200;

/// A name that can be one segment of a path: no slashes or control
/// characters, not `.` or `..`, not empty (then `fallback`), not too long.
pub fn safe_name(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .take(MAX_NAME)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        fallback.to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// The names made different from each other, without regard to case: the
/// second `a.txt` becomes `a (2).txt`, the second `Work` becomes
/// `Work (2)`. The order stays.
pub fn unique_names(names: Vec<String>) -> Vec<String> {
    let mut taken: HashSet<String> = HashSet::new();
    names
        .into_iter()
        .map(|name| {
            if taken.insert(name.to_lowercase()) {
                return name;
            }
            let (stem, ext) = match name.rfind('.') {
                Some(dot) if dot > 0 => name.split_at(dot),
                _ => (name.as_str(), ""),
            };
            let mut n = 2;
            loop {
                let candidate = format!("{stem} ({n}){ext}");
                if taken.insert(candidate.to_lowercase()) {
                    return candidate;
                }
                n += 1;
            }
        })
        .collect()
}

/// An ensemble of an account, as far as Files needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsembleInfo {
    /// The label id.
    pub id: i64,
    pub name: String,
    /// A token query, or SQL; may be empty.
    pub query: String,
}

/// The ensembles in the `ensembles` document of a settings wave, in
/// document order (`readEnsembles` in `ensembles.ts`).
pub fn read_ensembles(doc: &BootstrapDocument) -> Vec<EnsembleInfo> {
    let view = DocView::new(doc);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for node in view.child_elements(view.root()) {
        if !view.has_tag(node, "e") {
            continue;
        }
        let Some(id) = view
            .attribute(node, "i")
            .and_then(|id| id.parse::<i64>().ok())
        else {
            continue;
        };
        if !(FIRST_LABEL..=i64::from(i32::MAX)).contains(&id) || !seen.insert(id) {
            continue;
        }
        out.push(EnsembleInfo {
            id,
            name: view.attribute(node, "n").unwrap_or_default().to_owned(),
            query: view.attribute(node, "q").unwrap_or_default().to_owned(),
        });
    }
    out
}

/// The words of a query, with what stands in quotes kept together.
fn tokens(query: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in query.chars() {
        if c == '"' {
            quoted = !quoted;
            current.push(c);
        } else if c.is_whitespace() && !quoted {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
        } else {
            current.push(c);
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// The search that lists an ensemble's waves in the inbox: the waves
/// with its label, and those matching its query (`ensembleQuery` in
/// `ensembles.ts`). Of an SQL ensemble only the waves with its label.
pub fn ensemble_query(ensemble: &EnsembleInfo) -> String {
    let mut groups = vec![format!("in:inbox label:{}", ensemble.id)];
    let query = ensemble.query.trim();
    let sql = query
        .get(..7)
        .is_some_and(|start| start.eq_ignore_ascii_case("select "));
    if !sql {
        let mut group: Vec<String> = Vec::new();
        let mut close = |group: &mut Vec<String>| {
            if !group.is_empty() {
                groups.push(format!("in:inbox {}", group.join(" ")));
                group.clear();
            }
        };
        for token in tokens(query) {
            if token == "OR" {
                close(&mut group);
            } else {
                group.push(token);
            }
        }
        close(&mut group);
    }
    groups.join(" OR ")
}

/// The folder an account put an item under: the private field `parent`
/// in the `planator` document of the account's user-data wavelet of the
/// item's wave (`PRIVATE` in `fields.ts`).
pub fn read_parent(doc: Option<&BootstrapDocument>) -> Option<String> {
    let view = DocView::new(doc?);
    let mut parent = None;
    for node in view.child_elements(view.root()) {
        if view.has_tag(node, "f") && view.attribute(node, "k") == Some("parent") {
            parent =
                match serde_json::from_str::<Value>(view.attribute(node, "j").unwrap_or("null")) {
                    Ok(Value::String(id)) if !id.is_empty() => Some(id),
                    _ => None,
                };
        }
    }
    parent
}

/// A folder of an account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderInfo {
    /// The item id.
    pub id: String,
    pub wave_id: WaveId,
    /// The title of the item.
    pub name: String,
    /// The id of the folder it sits under; `None` at the top.
    pub parent: Option<String>,
    /// When its wave last changed, ms.
    pub modified: i64,
}

/// Makes every parent one that is there: a parent that is no folder, or
/// that sits under the folder itself, is none (`parentOf` in `tree.ts`).
pub fn settle_parents(folders: &mut [FolderInfo]) {
    let parents: HashMap<String, Option<String>> = folders
        .iter()
        .map(|folder| (folder.id.clone(), folder.parent.clone()))
        .collect();
    for folder in folders.iter_mut() {
        let Some(parent) = folder.parent.clone() else {
            continue;
        };
        let mut seen = HashSet::from([folder.id.as_str()]);
        let mut up = Some(parent.as_str());
        let mut sound = parents.contains_key(&parent);
        while sound {
            let Some(id) = up else {
                break;
            };
            if !seen.insert(id) {
                sound = false;
                break;
            }
            up = parents.get(id).and_then(|next| next.as_deref());
            // A parent that is gone ends the way up: the folders below
            // it are at the top from there.
            if up.is_some_and(|next| !parents.contains_key(next)) {
                break;
            }
        }
        if !sound {
            folder.parent = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use resonator_model::docop::{Attributes, DocOpBuilder};

    use super::*;

    fn document(elements: &[(&str, &[(&str, &str)])]) -> BootstrapDocument {
        let mut builder = DocOpBuilder::new();
        for (tag, attributes) in elements {
            let attributes = Attributes::from_pairs(
                attributes
                    .iter()
                    .map(|(name, value)| (*name, (*value).to_owned())),
            )
            .unwrap();
            builder = builder.element_start(*tag, attributes).element_end();
        }
        let mut doc = BootstrapDocument::new();
        doc.consume(&builder.build().unwrap()).unwrap();
        doc
    }

    #[test]
    fn names_are_safe_path_segments() {
        assert_eq!(safe_name("  Work  ", "x"), "Work");
        assert_eq!(safe_name("a/b\\c\u{7}", "x"), "a_b_c_");
        assert_eq!(safe_name("", "Untitled"), "Untitled");
        assert_eq!(safe_name("..", "Untitled"), "Untitled");
        assert_eq!(safe_name(&"n".repeat(500), "x").chars().count(), 200);
    }

    #[test]
    fn names_are_made_unique() {
        let names = [
            "a.txt",
            "A.txt",
            "Work",
            "work",
            "a (2).txt",
            ".env",
            ".env",
        ]
        .map(str::to_owned)
        .to_vec();
        assert_eq!(
            unique_names(names),
            [
                "a.txt",
                "A (2).txt",
                "Work",
                "work (2)",
                "a (2) (2).txt",
                ".env",
                ".env (2)"
            ]
        );
    }

    #[test]
    fn ensembles_are_read_and_become_searches() {
        let doc = document(&[
            (
                "e",
                &[("i", "100"), ("n", "Clients"), ("c", "3"), ("q", "")],
            ),
            ("b", &[("i", "10")]),
            ("e", &[("i", "7"), ("n", "too small")]),
            ("e", &[("i", "100"), ("n", "twice")]),
            (
                "e",
                &[
                    ("i", "101"),
                    ("n", "Plans"),
                    ("q", "with:bob OR title:\"big plan\" creator:me"),
                ],
            ),
            (
                "e",
                &[
                    ("i", "102"),
                    ("n", "Sql"),
                    ("q", "SELECT wave_id FROM waves"),
                ],
            ),
        ]);
        let ensembles = read_ensembles(&doc);
        assert_eq!(
            ensembles
                .iter()
                .map(|e| e.name.as_str())
                .collect::<Vec<_>>(),
            ["Clients", "Plans", "Sql"]
        );
        assert_eq!(ensemble_query(&ensembles[0]), "in:inbox label:100");
        assert_eq!(
            ensemble_query(&ensembles[1]),
            "in:inbox label:101 OR in:inbox with:bob OR in:inbox title:\"big plan\" creator:me"
        );
        assert_eq!(ensemble_query(&ensembles[2]), "in:inbox label:102");
    }

    #[test]
    fn the_parent_is_the_private_field() {
        assert_eq!(read_parent(None), None);
        let doc = document(&[
            ("f", &[("k", "order"), ("j", "12")]),
            ("f", &[("k", "parent"), ("j", "\"abc\"")]),
        ]);
        assert_eq!(read_parent(Some(&doc)), Some("abc".to_owned()));
        let cleared = document(&[("f", &[("k", "parent"), ("j", "null")])]);
        assert_eq!(read_parent(Some(&cleared)), None);
    }

    #[test]
    fn parents_that_make_no_sense_are_none() {
        let folder = |id: &str, parent: Option<&str>| FolderInfo {
            id: id.to_owned(),
            wave_id: WaveId::of("example.com", &format!("w+{id}")).unwrap(),
            name: id.to_owned(),
            parent: parent.map(str::to_owned),
            modified: 0,
        };
        let mut folders = vec![
            folder("a", None),
            folder("b", Some("a")),
            folder("c", Some("b")),
            folder("d", Some("gone")),
            folder("e", Some("f")),
            folder("f", Some("e")),
            folder("g", Some("g")),
        ];
        settle_parents(&mut folders);
        let parents: Vec<Option<&str>> = folders.iter().map(|f| f.parent.as_deref()).collect();
        assert_eq!(
            parents,
            [None, Some("a"), Some("b"), None, None, None, None]
        );
    }
}
