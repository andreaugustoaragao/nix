//! Single-use QuickJS interpreter. systemd supplies one connected socket as
//! stdin/stdout. No module loader, host callbacks, network or filesystem API.
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::time::{Duration, Instant};

const INPUT: usize = 1024 * 1024;
const OUTPUT: usize = 4096;

fn evaluate(code: &str, data: &Value) -> Option<Value> {
    if code.len() > 6000 || !data.is_object() {
        return None;
    }
    let runtime = rquickjs::Runtime::new().ok()?;
    runtime.set_memory_limit(32 << 20);
    runtime.set_max_stack_size(512 << 10);
    let start = Instant::now();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        start.elapsed() > Duration::from_millis(400)
    })));
    let context = rquickjs::Context::full(&runtime).ok()?;
    let result = context
        .with(|ctx| -> rquickjs::Result<String> {
            ctx.globals().set("__input", data.to_string())?;
            ctx.eval(format!(
                r#""use strict";
            const data = JSON.parse(__input);
            JSON.stringify((()=>{{
            {code}
            }})())"#
            ))
        })
        .ok()?;
    if result.len() > OUTPUT {
        return None;
    }
    serde_json::from_str(&result).ok()
}

fn main() -> std::io::Result<()> {
    let mut buf = Vec::new();
    std::io::stdin()
        .take((INPUT + 1) as u64)
        .read_to_end(&mut buf)?;
    let result = (buf.len() <= INPUT)
        .then(|| serde_json::from_slice::<Value>(&buf).ok())
        .flatten()
        .and_then(|req| evaluate(req["code"].as_str()?, &req["data"]));
    let reply = match result {
        Some(value) => json!({"value":value}),
        None => {
            json!({"error":"Analysis failed. Check the dataset and code, return a small JSON value and bound loops."})
        }
    };
    std::io::stdout().write_all(reply.to_string().as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_inputs() {
        let data = json!({"r1":[2,4,6],"r2":"'); throw Error(); //"});
        assert_eq!(
            evaluate("return [data.r1.reduce((a,b)=>a+b),data.r2];", &data),
            Some(json!([12, data["r2"]]))
        );
        assert_eq!(
            evaluate(
                "return [typeof process,typeof fetch,typeof require,typeof std,typeof os];",
                &data
            ),
            Some(json!([
                "undefined",
                "undefined",
                "undefined",
                "undefined",
                "undefined"
            ]))
        );
        assert!(evaluate("globalThis.x=1;return x;", &data).is_some());
        assert_eq!(
            evaluate("return typeof x;", &data),
            Some(json!("undefined"))
        );
    }

    #[test]
    fn bounded() {
        for code in [
            "while(true){}",
            "return 'x'.repeat(5000)",
            "return Array(1e8).fill(3)",
            "return require('fs')",
            "return undefined;",
        ] {
            assert!(evaluate(code, &json!({})).is_none());
        }
    }
}
