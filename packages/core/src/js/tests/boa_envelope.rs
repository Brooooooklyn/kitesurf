// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! A by-value reply is a value's own JSON text, or a record behind `!` for one with no JSON form.

#![cfg(test)]

use boa_engine::{Context, Source};

use crate::js::boa_envelope::envelope_text;

fn reply(source: &str) -> String {
    let mut ctx = Context::default();
    let value = ctx
        .eval(Source::from_bytes(source.as_bytes()))
        .expect("source runs");
    envelope_text(value, &mut ctx)
        .expect("envelope builds")
        .to_std_string_escaped()
}

#[test]
fn a_value_with_a_json_form_answers_as_that_text() {
    for (source, expected) in [
        ("({a: [1, 'x'], b: undefined})", r#"{"a":[1,"x"]}"#),
        ("[1, undefined, () => 1]", "[1,null,null]"),
        ("'!plain'", r#""!plain""#),
        ("'\\ud800'", r#""\ud800""#),
        ("-0", "0"),
        ("NaN", "null"),
        ("null", "null"),
        ("true", "true"),
        ("({toJSON: () => ({k: 'throw'})})", r#"{"k":"throw"}"#),
    ] {
        assert_eq!(reply(source), expected, "{source}");
    }
}

#[test]
fn a_value_with_no_json_form_answers_as_a_marked_record() {
    for (source, expected) in [
        ("undefined", r#"!{"k":"undef"}"#),
        ("({toJSON: () => undefined})", r#"!{"k":"undef"}"#),
        ("7n", r#"!{"k":"big","v":"7"}"#),
        ("(() => 1)", r#"!{"k":"fn","d":"() => 1"}"#),
        (
            "var cycle = Object.create(null); cycle.self = cycle; cycle",
            r#"!{"k":"obj"}"#,
        ),
        ("({n: 1n})", r#"!{"k":"obj"}"#),
    ] {
        assert_eq!(reply(source), expected, "{source}");
    }
}
