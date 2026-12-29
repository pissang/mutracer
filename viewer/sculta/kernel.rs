// Viewer entry point for https://github.com/wrong-nebula/sculta/tree/v0.6.0.
// Each worker owns one instance. The input and result share a single byte buffer.
use sculta_core::{export::sketch_vertices, Scene};
use sculta_lang::{eval_script, Dialect};
use std::cell::RefCell;

thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn input(size: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|bytes| {
        // Return the previous mesh to the WASM allocator before allocating the next script.
        *bytes = Vec::new();
        bytes.resize(size, 0);
        bytes.as_mut_ptr()
    })
}

fn evaluate(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let script = std::str::from_utf8(bytes).map_err(|e| e.to_string())?;
    let mut scene = Scene::new();
    scene.allow_fs_import = false;
    scene.strict_manifold = true;
    let observation = eval_script(&mut scene, Dialect::Pipe, script)?;
    if observation.boolean_approximate {
        return Err("Approximate boolean".into());
    }
    if !observation.ok {
        return Err(observation.text);
    }
    let mesh = scene.mesh_view(None).map_err(|e| e.to_string())?;
    sketch_vertices(&mesh, scene.unit)
}

// Negative lengths denote UTF-8 diagnostics.
#[no_mangle]
pub extern "C" fn build() -> i32 {
    BUFFER.with_borrow_mut(|bytes| match evaluate(bytes) {
        Ok(output) => {
            *bytes = output;
            bytes.len() as i32
        }
        Err(message) => {
            *bytes = message.into_bytes();
            -(bytes.len() as i32)
        }
    })
}

#[no_mangle]
pub extern "C" fn result() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}
