//! Personal activity metadata, including local contact details when available.
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::BufRead;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CityInfo {
    name: String,
    country: String,
    zone: String,
    population: u64,
    id: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Observation {
    kind: String,
    date: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    direction: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    peer: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    city: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    geonames: Option<CityInfo>,
}
pub fn import(db: &mut Connection, input: impl BufRead) -> Result<usize> {
    replace(db, input, false)
}

pub fn import_communications(db: &mut Connection, input: impl BufRead) -> Result<usize> {
    replace(db, input, true)
}

fn replace(db: &mut Connection, mut input: impl BufRead, communications: bool) -> Result<usize> {
    let tx = db.transaction()?;
    let seal = if communications {
        tx.execute(
            "DELETE FROM observations WHERE kind IN ('call','message')",
            [],
        )?;
        "complete_communications"
    } else {
        tx.execute("DELETE FROM observations", [])?;
        "complete"
    };
    let mut kinds = [false; 2];
    let mut n = 0;
    let mut sealed = false;
    loop {
        let mut line = String::new();
        if std::io::Read::take(&mut input, 2048).read_line(&mut line)? == 0 {
            break;
        }
        ensure!(!sealed && line.ends_with('\n'));
        let row: Value = serde_json::from_str(&line)?;
        if let Some(total) = row.get(seal).and_then(Value::as_u64) {
            ensure!(total == n as u64 && n > 0);
            sealed = true;
            continue;
        }
        let v: Observation = serde_json::from_value(row)?;
        ensure!(
            matches!(v.date.len(), 4 | 10)
                && v.date.bytes().all(|c| c.is_ascii_digit() || c == b'-')
        );
        let year = v.date[..4].parse::<i64>()?;
        ensure!((1900..=2100).contains(&year));
        if let Some(place) = &v.geonames {
            ensure!(
                v.kind == "calendar"
                    && place.name == v.city
                    && place.id.parse::<u64>()? > 0
                    && place.country.len() == 2
                    && place.zone.len() <= 64
            );
        }
        match v.kind.as_str() {
            "call" | "message" => {
                kinds[usize::from(v.kind == "message")] = true;
                ensure!(
                    matches!(v.direction.as_str(), "incoming" | "outgoing")
                        && !v.peer.trim().is_empty()
                        && v.peer.len() <= 320
                        && v.name.len() <= 256
                        && !v.peer.chars().chain(v.name.chars()).any(char::is_control)
                        && v.city.is_empty()
                )
            }
            "calendar" => ensure!(
                !communications
                    && v.peer.is_empty()
                    && v.name.is_empty()
                    && v.direction.is_empty()
                    && v.city.len() < 128
                    && !v.city.contains(['\n', '\r'])
            ),
            _ => anyhow::bail!("unsupported observation"),
        }
        tx.prepare_cached("INSERT INTO observations(year,kind,data) VALUES(?,?,?)")?
            .execute(params![year, v.kind, serde_json::to_string(&v)?])?;
        n += 1;
    }
    ensure!(sealed && (!communications || kinds == [true, true]));
    crate::messages::refresh_contacts(&tx)?;
    tx.commit()?;
    Ok(n)
}
pub fn coverage(db: &Connection) -> Result<Vec<Value>> {
    let mut q = db.prepare(
        "SELECT kind,year,count(*) FROM observations GROUP BY kind,year ORDER BY year LIMIT 300",
    )?;
    Ok(q.query_map([], |r| {
        Ok(serde_json::json!([
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?
        ]))
    })?
    .collect::<rusqlite::Result<Vec<_>>>()?)
}
pub fn read(db: &Connection, years: &[i64]) -> Result<Vec<Value>> {
    let mut events = Vec::new();
    let mut q = db.prepare("SELECT data FROM observations WHERE year=?")?;
    for y in years {
        let mut rows = q.query([y])?;
        while let Some(row) = rows.next()? {
            ensure!(events.len() < 90000, "narrow the range");
            events.push(serde_json::from_str(row.get_ref(0)?.as_str()?)?);
        }
    }
    Ok(events)
}
