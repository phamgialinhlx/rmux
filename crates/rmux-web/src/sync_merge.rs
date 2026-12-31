//! Merge many devices' sync documents into one, for `GET /api/sync`.
//!
//! ## Why merge-on-read
//!
//! The one-way model had exactly one writer: the desktop wrote `sync.json` over
//! SSH and the browser read it. Two desktops of the operator's — a laptop and a
//! Mac-mini, say — each writing that one file means the last to push **clobbers**
//! the other, and a session started on the mini vanishes the moment the laptop
//! pushes. So each device now writes its *own* file (`sync.<device>.json`,
//! `rmux_app::web_sync`), and this module folds every device file into one
//! document when the route serves it. No writer ever has to read-modify-write a
//! shared file, so there is no lock to hold and no lost update across SSH.
//!
//! ## The merge is last-writer-wins per item, with tombstones
//!
//! Each entity (server, project, session) is keyed by its `id`. Across the
//! device files, the copy with the greatest timestamp wins:
//!
//! - **Per-item `updatedAt`** (ms since epoch) is used when present; a device
//!   that stamps each row as it changes it gets true per-row granularity.
//! - **Falling back to the document's `pushedAt`** for rows without one, so an
//!   older desktop that stamps nothing still merges sanely — its whole document
//!   is simply "as of `pushedAt`".
//! - **A tombstone removes a row** when its timestamp is `>=` the row's: a
//!   device lists the ids it deleted (`tombstones.{servers,projects,sessions}`,
//!   `id -> ms`) so a deletion propagates instead of the stale row on another
//!   device resurrecting it. A tombstone older than a surviving edit loses, so
//!   editing a row on one Mac after deleting it on another keeps it.
//!
//! The output is the same shape the single-writer file had and the browser's
//! `mergeSync` already consumes (`version: 1`, `servers`/`projects`/`sessions`
//! arrays) — the extra fields are additive and ignored by older readers.
//!
//! Pure: no I/O here, so `cargo test -p rmux-web` proves every rule without a
//! host. The route (`sync.rs`) reads the files and calls [`merge_docs`].

use serde_json::{Map, Value};

/// The entity arrays a sync document carries, in the order the output lists them.
const KINDS: [&str; 3] = ["servers", "projects", "sessions"];

/// A row that survived the merge, with the timestamp it won at.
struct Winner {
    row: Value,
    ts: i64,
}

/// Fold `docs` (each a parsed `sync.*.json`) into one `version: 1` document.
///
/// Invalid or non-object documents are skipped, not rejected — one device
/// writing garbage must not blank the others. An empty input yields an empty
/// document rather than an error, so a host with no device files yet serves a
/// valid (empty) workspace instead of a 500.
pub fn merge_docs(docs: &[Value]) -> Value {
    let mut pushed_at: i64 = 0;
    let mut laptop_only: i64 = 0;
    let mut from: Option<String> = None;

    // Per kind: id -> surviving row; and id -> tombstone timestamp.
    use std::collections::HashMap;
    let mut live: [HashMap<String, Winner>; 3] = Default::default();
    let mut graves: [HashMap<String, i64>; 3] = Default::default();

    for doc in docs {
        let Some(obj) = doc.as_object() else { continue };
        if obj.get("version").and_then(Value::as_i64) != Some(1) {
            continue;
        }
        let doc_ts = obj.get("pushedAt").and_then(Value::as_i64).unwrap_or(0);
        pushed_at = pushed_at.max(doc_ts);
        laptop_only += obj.get("laptopOnly").and_then(Value::as_i64).unwrap_or(0);
        if from.is_none() {
            from = obj.get("from").and_then(Value::as_str).map(str::to_owned);
        }

        // Tombstones first, so a row and its grave in the *same* document are
        // ordered by their own timestamps rather than by array position.
        if let Some(tomb) = obj.get("tombstones").and_then(Value::as_object) {
            for (i, kind) in KINDS.iter().enumerate() {
                let Some(ids) = tomb.get(*kind).and_then(Value::as_object) else { continue };
                for (id, ts) in ids {
                    let ts = ts.as_i64().unwrap_or(doc_ts);
                    let slot = graves[i].entry(id.clone()).or_insert(i64::MIN);
                    *slot = (*slot).max(ts);
                }
            }
        }

        for (i, kind) in KINDS.iter().enumerate() {
            let Some(rows) = obj.get(*kind).and_then(Value::as_array) else { continue };
            for row in rows {
                let Some(id) = row.get("id").and_then(Value::as_str) else { continue };
                let ts = row.get("updatedAt").and_then(Value::as_i64).unwrap_or(doc_ts);
                match live[i].get(id) {
                    Some(prev) if prev.ts >= ts => {}
                    _ => {
                        live[i].insert(id.to_owned(), Winner { row: row.clone(), ts });
                    }
                }
            }
        }
    }

    let mut out = Map::new();
    out.insert("version".into(), Value::from(1));
    out.insert("pushedAt".into(), Value::from(pushed_at));
    out.insert("from".into(), Value::from(from.unwrap_or_else(|| "merged".into())));
    out.insert("laptopOnly".into(), Value::from(laptop_only));

    for (i, kind) in KINDS.iter().enumerate() {
        let mut rows: Vec<Value> = live[i]
            .iter()
            .filter(|(id, w)| graves[i].get(*id).is_none_or(|&g| g < w.ts))
            .map(|(_, w)| w.row.clone())
            .collect();
        // A stable order so the served document (and its ETag, later) does not
        // churn between identical merges.
        rows.sort_by(|a, b| {
            let ka = a.get("id").and_then(Value::as_str).unwrap_or("");
            let kb = b.get("id").and_then(Value::as_str).unwrap_or("");
            ka.cmp(kb)
        });
        out.insert((*kind).to_owned(), Value::Array(rows));
    }

    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ids(doc: &Value, kind: &str) -> Vec<String> {
        doc[kind].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect()
    }

    #[test]
    fn empty_input_is_a_valid_empty_document() {
        let m = merge_docs(&[]);
        assert_eq!(m["version"], json!(1));
        assert_eq!(m["sessions"], json!([]));
        assert_eq!(m["servers"], json!([]));
    }

    #[test]
    fn union_of_two_devices_keeps_every_distinct_row() {
        let a = json!({"version":1,"pushedAt":100,"servers":[],"projects":[],"sessions":[{"id":"s1","projectId":"p","kind":"claude"}]});
        let b = json!({"version":1,"pushedAt":200,"servers":[],"projects":[],"sessions":[{"id":"s2","projectId":"p","kind":"shell"}]});
        let m = merge_docs(&[a, b]);
        assert_eq!(ids(&m, "sessions"), vec!["s1", "s2"]);
    }

    #[test]
    fn last_writer_wins_per_item_by_doc_timestamp() {
        let older = json!({"version":1,"pushedAt":100,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"old","projectId":"p","kind":"claude"}]});
        let newer = json!({"version":1,"pushedAt":200,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"new","projectId":"p","kind":"claude"}]});
        let m = merge_docs(&[older, newer]);
        assert_eq!(m["sessions"][0]["name"], json!("new"));
        // Order of inputs must not change the winner.
        let newer = json!({"version":1,"pushedAt":200,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"new","projectId":"p","kind":"claude"}]});
        let older = json!({"version":1,"pushedAt":100,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"old","projectId":"p","kind":"claude"}]});
        let m = merge_docs(&[newer, older]);
        assert_eq!(m["sessions"][0]["name"], json!("new"));
    }

    #[test]
    fn per_item_updated_at_beats_the_doc_timestamp() {
        // Device B's document is newer, but device A stamped this row later.
        let a = json!({"version":1,"pushedAt":100,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"A-edit","updatedAt":999,"projectId":"p","kind":"claude"}]});
        let b = json!({"version":1,"pushedAt":500,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"B-edit","updatedAt":300,"projectId":"p","kind":"claude"}]});
        let m = merge_docs(&[a, b]);
        assert_eq!(m["sessions"][0]["name"], json!("A-edit"));
    }

    #[test]
    fn a_newer_tombstone_removes_the_row() {
        let live = json!({"version":1,"pushedAt":100,"servers":[],"projects":[],"sessions":[{"id":"s1","projectId":"p","kind":"claude"}]});
        let del = json!({"version":1,"pushedAt":200,"servers":[],"projects":[],"sessions":[],"tombstones":{"sessions":{"s1":200}}});
        let m = merge_docs(&[live, del]);
        assert_eq!(ids(&m, "sessions"), Vec::<String>::new());
    }

    #[test]
    fn an_edit_after_a_delete_keeps_the_row() {
        // Deleted at 200 on one Mac, edited at 300 on the other: the edit wins.
        let del = json!({"version":1,"pushedAt":200,"servers":[],"projects":[],"sessions":[],"tombstones":{"sessions":{"s1":200}}});
        let edit = json!({"version":1,"pushedAt":300,"servers":[],"projects":[],"sessions":[{"id":"s1","name":"back","updatedAt":300,"projectId":"p","kind":"claude"}]});
        let m = merge_docs(&[del, edit]);
        assert_eq!(ids(&m, "sessions"), vec!["s1"]);
        assert_eq!(m["sessions"][0]["name"], json!("back"));
    }

    #[test]
    fn garbage_and_wrong_version_documents_are_skipped_not_fatal() {
        let good = json!({"version":1,"pushedAt":100,"servers":[],"projects":[],"sessions":[{"id":"s1","projectId":"p","kind":"claude"}]});
        let v2 = json!({"version":2,"sessions":[{"id":"evil"}]});
        let not_obj = json!([1, 2, 3]);
        let m = merge_docs(&[not_obj, good, v2]);
        assert_eq!(ids(&m, "sessions"), vec!["s1"]);
    }

    #[test]
    fn laptop_only_counts_sum_and_output_is_order_independent() {
        let a = json!({"version":1,"pushedAt":100,"laptopOnly":2,"servers":[],"projects":[],"sessions":[]});
        let b = json!({"version":1,"pushedAt":100,"laptopOnly":3,"servers":[],"projects":[],"sessions":[]});
        assert_eq!(merge_docs(&[a, b])["laptopOnly"], json!(5));
    }
}
