use anyhow::{anyhow, ensure, Context, Result};
use bytes::Bytes;
use std::{cell::RefCell, sync::Once};

#[allow(dead_code)]
mod motion {
    include!("../dist/motion.rs");
}

#[derive(Debug)]
pub struct Packet {
    pub to: u32,
    pub lane: u32,
    pub data: Bytes,
}
thread_local! {
    static OUTPUT: RefCell<Vec<Packet>> = const { RefCell::new(Vec::new()) };
}

// No network, files or OS handles are exposed to the bundled game.
fn emit(scope: &mut v8::PinScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    let to = args.get(0).uint32_value(scope).unwrap_or_default();
    let lane = args.get(1).uint32_value(scope).unwrap_or_default();
    let value = args.get(2);
    let data = if let Ok(view) = v8::Local::<v8::Uint8Array>::try_from(value) {
        let mut buf = vec![0; view.byte_length()];
        view.copy_contents(&mut buf);
        Bytes::from(buf)
    } else {
        Bytes::from(value.to_rust_string_lossy(scope))
    };
    OUTPUT.with_borrow_mut(|out| out.push(Packet { to, lane, data }));
}
fn stride(scope: &mut v8::PinScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let speed = motion::stride(
        args.get(0).number_value(scope).unwrap(),
        args.get(1).boolean_value(scope),
        args.get(2).boolean_value(scope),
        args.get(3).boolean_value(scope),
    );
    rv.set_double(speed);
}
fn body_entry(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let n = |i| args.get(i).number_value(scope).unwrap();
    rv.set_double(motion::body_entry(
        n(0),
        n(1),
        n(2),
        n(3),
        n(4),
        n(5),
        n(6),
        n(7),
    ));
}

static PLATFORM: Once = Once::new();
pub const VERSION: &str = include_str!("../dist/game.version");
pub struct Engine {
    context: v8::Global<v8::Context>,
    pump: v8::Global<v8::Function>,
    isolate: v8::OwnedIsolate,
}

impl Engine {
    pub fn new() -> Result<Self> {
        PLATFORM.call_once(|| {
            v8::V8::initialize_platform(v8::new_default_platform(1, true).make_shared());
            v8::V8::initialize();
        });
        let mut isolate = v8::Isolate::new(v8::CreateParams::default().heap_limits(0, 192_000_000));
        let (context, pump) = {
            v8::scope!(let hs, &mut isolate);
            let ctx = v8::Context::new(hs, Default::default());
            let scope = &mut v8::ContextScope::new(hs, ctx);
            let global = ctx.global(scope);
            let native = v8::Object::new(scope);
            let k = v8::String::new(scope, "VT_NATIVE").unwrap();
            global.set(scope, k.into(), native.into());
            let k = v8::String::new(scope, "stride").unwrap();
            let f = v8::Function::new(scope, stride).unwrap();
            native.set(scope, k.into(), f.into());
            let k = v8::String::new(scope, "body_entry").unwrap();
            let f = v8::Function::new(scope, body_entry).unwrap();
            native.set(scope, k.into(), f.into());
            let k = v8::String::new(scope, "emit").unwrap();
            let f = v8::Function::new(scope, emit).unwrap();
            native.set(scope, k.into(), f.into());
            let code = v8::String::new(
                scope,
                concat!(include_str!("../dist/rules.js"), "\nVT.pump"),
            )
            .unwrap();
            let runner = v8::Script::compile(scope, code, None).context("compile game rules")?;
            let result = runner.run(scope).context("load game rules")?;
            let func = v8::Local::<v8::Function>::try_from(result)
                .map_err(|_| anyhow!("missing entry point"))?;
            (v8::Global::new(scope, ctx), v8::Global::new(scope, func))
        };
        Ok(Self {
            context,
            pump,
            isolate,
        })
    }
    // Give incremental GC and pending compiler jobs a slice of a quiet step.
    pub fn idle(&self) {
        let platform = v8::V8::get_current_platform();
        v8::Platform::pump_message_loop(&platform, &self.isolate, false);
        v8::Platform::run_idle_tasks(&platform, &self.isolate, 0.0007);
    }

    pub fn tick(&mut self, input: &str, out: &mut Vec<Packet>) -> Result<u32> {
        ensure!(out.is_empty(), "undrained simulation output");
        v8::scope!(let hs, &mut self.isolate);
        let ctx = v8::Local::new(hs, &self.context);
        let scope = &mut v8::ContextScope::new(hs, ctx);
        v8::tc_scope!(let tc, scope);
        let f = v8::Local::new(tc, &self.pump);
        let recv = v8::undefined(tc);
        let arg = v8::String::new(tc, input).context("input batch")?;
        let Some(count) = f.call(tc, recv.into(), &[arg.into()]) else {
            let at = tc
                .stack_trace()
                .map(|t| t.to_rust_string_lossy(tc))
                .unwrap_or_default();
            // The first line can include untrusted input.
            return Err(anyhow!(
                "game rule exception {}",
                at.lines().skip(1).take(6).collect::<Vec<_>>().join(" ")
            ));
        };
        OUTPUT.with_borrow_mut(|buf| std::mem::swap(out, buf));
        Ok(count.uint32_value(tc).unwrap_or_default())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_witness() -> Result<()> {
        let mut engine = Engine::new()?;
        let mut messages = vec![];
        engine.tick("witness", &mut messages)?;
        engine.idle();
        let rows: Vec<serde_json::Value> = serde_json::from_slice(&messages[0].data)?;
        assert_eq!(rows[0]["rows"][0][10][0][0], 62);
        assert!(rows[0]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r[0] == 480 && r[6] == 1));
        assert!(rows[1]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r[0] == 1260 && r[5] == 2));
        Ok(())
    }
}
