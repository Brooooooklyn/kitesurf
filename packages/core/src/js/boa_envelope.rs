// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! The text a by-value CDP reply carries out of Boa.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use boa_engine::{js_string, property::Attribute, Context, JsString, JsValue};

// A value with a JSON form answers as that text. The rest answer as a record after `!`, which
// starts no JSON text.
const ENVELOPE_BUILDER: &str = r#"(function(){
  var v = globalThis.__ks_r, t = typeof v, j;
  if (t === "function") return "!" + JSON.stringify({k:"fn",d:(""+v).slice(0,300)});
  if (t === "symbol") return "!" + JSON.stringify({k:"sym",d:(""+v)});
  if (t === "bigint") return "!" + JSON.stringify({k:"big",v:(""+v)});
  if (t === "undefined") return '!{"k":"undef"}';
  try { j = JSON.stringify(v); }
  catch(e){ return '!{"k":"obj"}'; }
  return typeof j === "string" ? j : '!{"k":"undef"}';
})()"#;

#[inline(never)]
pub(crate) fn envelope_text(value: JsValue, ctx: &mut Context) -> Result<JsString, String> {
    ctx.register_global_property(js_string!("__ks_r"), value, Attribute::all())
        .map_err(|_| "register __ks_r failed".to_string())?;
    ctx.eval_bytes(ENVELOPE_BUILDER.as_bytes(), None)
        .map_err(|e| format!("envelope build: {e}"))?
        .as_string()
        .ok_or_else(|| "envelope not a string".to_string())
}
