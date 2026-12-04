//! Replays `src/tests/fixtures/forecast-domain-cases.json`, the cross-adapter
//! contract: the browser adapter replays the same cases and must reach the same
//! persisted state. Native is canonical, so `FORECAST_BLESS=1` rewrites the
//! expected states from this run.
use notchy_lib::database::domains::forecast::*;
use notchy_lib::database::types::IsoDate;
use notchy_lib::database::{run_migrations, FailurePoint, OperationId};
use rusqlite::Connection;
use serde_json::{json, Value};

const PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/tests/fixtures/forecast-domain-cases.json");

fn date(value: &str) -> IsoDate { IsoDate::parse(value).unwrap() }

fn resolve_placeholders(conn: &Connection, today: &IsoDate, value: &mut Value) {
    match value {
        Value::String(text) if text.starts_with("$occ:") => {
            let mut parts = text["$occ:".len()..].splitn(2, ':');
            let (source, original) = (parts.next().unwrap(), parts.next().unwrap());
            let state = load_forecast_state(conn, today).unwrap();
            let occurrence = state.occurrences.iter()
                .find(|o| o.source_id == source && o.original_date == original)
                .unwrap_or_else(|| panic!("no occurrence {text}"));
            *text = occurrence.id.clone();
        }
        Value::Array(items) => items.iter_mut().for_each(|item| resolve_placeholders(conn, today, item)),
        Value::Object(map) => map.values_mut().for_each(|item| resolve_placeholders(conn, today, item)),
        _ => {}
    }
}

fn is_ulid(text: &str) -> bool {
    text.len() == 26 && text.bytes().all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)))
}

fn scrub_generated(mut value: Value, case_text: &str) -> Value {
    fn scrub(value: &mut Value, case_text: &str) {
        match value {
            Value::String(text) if is_ulid(text) && !case_text.contains(text.as_str()) => *text = "$generated".into(),
            Value::Array(items) => items.iter_mut().for_each(|item| scrub(item, case_text)),
            Value::Object(map) => map.values_mut().for_each(|item| scrub(item, case_text)),
            _ => {}
        }
    }
    scrub(&mut value, case_text);
    value
}

/// Ids minted during replay differ per run: occurrences become their natural
/// key and any other ULID the case never mentions becomes `$generated`.
fn normalize(state: &ForecastState, case_text: &str) -> Value {
    let mut value = serde_json::to_value(state).unwrap();
    value = scrub_generated(value, case_text);
    for occurrence in value["occurrences"].as_array_mut().unwrap() {
        let key = format!("$occ:{}:{}", occurrence["sourceId"].as_str().unwrap(), occurrence["originalDate"].as_str().unwrap());
        occurrence["id"] = json!(key);
    }
    value
}

#[test]
fn native_replay_matches_the_shared_forecast_fixture() {
    let mut fixture: Value = serde_json::from_str(&std::fs::read_to_string(PATH).unwrap()).unwrap();
    let bless = std::env::var("FORECAST_BLESS").is_ok();
    let seed: Vec<String> = serde_json::from_value(fixture["seed"].clone()).unwrap();
    for case in fixture["cases"].as_array_mut().unwrap() {
        let name = case["name"].as_str().unwrap().to_owned();
        let mut steps_only = case.clone();
        steps_only.as_object_mut().unwrap().remove("state");
        steps_only.as_object_mut().unwrap().remove("evaluation");
        let case_text = steps_only.to_string();
        let mut conn = Connection::open_in_memory().unwrap();
        run_migrations(&mut conn, 10, FailurePoint::None).unwrap();
        for statement in &seed { conn.execute_batch(statement).unwrap(); }
        let mut sent: Vec<Option<(OperationId, Value, Option<ForecastMutationResult>)>> = Vec::new();
        for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            if let Some(sql) = step["sql"].as_str() {
                conn.execute_batch(sql).unwrap_or_else(|e| panic!("{name} step {index}: {e}"));
                sent.push(None);
                continue;
            }
            let (op, request, today) = if let Some(original) = step["replayOf"].as_u64() {
                let (op, request, _) = sent[original as usize].clone().expect("replayOf must point at a mutation");
                (op, request, date(case["steps"][original as usize]["today"].as_str().unwrap()))
            } else {
                let today = date(step["today"].as_str().unwrap());
                let revision = step.get("expectedRevision").cloned()
                    .unwrap_or_else(|| json!(load_forecast_state(&conn, &today).unwrap().content_revision));
                let mut payload = step["payload"].clone();
                resolve_placeholders(&conn, &today, &mut payload);
                let op = step["operationId"].as_str().map(|id| OperationId::parse(id).unwrap()).unwrap_or_else(OperationId::generate);
                (op, json!({ "expectedRevision": revision, "kind": step["kind"], "payload": payload }), today)
            };
            let mutation: ForecastMutation = serde_json::from_value(request.clone()).unwrap();
            let outcome = mutate_forecast(&mut conn, op.clone(), &today, mutation);
            let code = match &outcome { Ok(_) => "ok".to_owned(), Err(e) => e.code.as_str().to_owned() };
            assert_eq!(code, step["expect"].as_str().unwrap(), "{name} step {index}");
            if let (Some(original), Ok(result)) = (step["replayOf"].as_u64(), &outcome) {
                assert_eq!(Some(result), sent[original as usize].as_ref().unwrap().2.as_ref(), "{name} step {index}: replay must return the first result");
            }
            sent.push(Some((op, request, outcome.ok())));
        }
        let as_of = date(case["asOf"].as_str().unwrap());
        let state = normalize(&load_forecast_state(&conn, &as_of).unwrap(), &case_text);
        let evaluation = scrub_generated(serde_json::to_value(evaluate_forecast(&conn, &as_of, false).unwrap()).unwrap(), &case_text);
        if bless {
            case["state"] = state;
            case["evaluation"] = evaluation;
        } else {
            assert_eq!(state, case["state"], "{name}: run FORECAST_BLESS=1 after an intended change");
            assert_eq!(evaluation, case["evaluation"], "{name}: evaluation drifted; run FORECAST_BLESS=1 after an intended change");
        }
    }
    if bless {
        std::fs::write(PATH, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
    }
}
