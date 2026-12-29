//! Rangée de plugins exposée en C. Le lecteur n'a qu'une unité d'effets : la rangée est donc globale,
//! et survit au moteur, recréé à chaque changement de fréquence.

use std::collections::BTreeMap;
use std::ffi::{CStr, CString, c_char};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use crate::plugins::{CompiledEffect, PluginShared, PluginSpec, PluginValues, Rack, lock};

const DEFAULT_RATE: f32 = 48_000.0;

pub(crate) static SHARED: PluginShared = PluginShared::new();
static LOADED: Mutex<BTreeMap<String, PluginSpec>> = Mutex::new(BTreeMap::new());
static RATE: AtomicU32 = AtomicU32::new(DEFAULT_RATE.to_bits());

pub(crate) fn rack_for(sample_rate: f32) -> Rack {
    RATE.store(sample_rate.to_bits(), Ordering::Release);
    Rack::new(SHARED.slots_for(sample_rate))
}

fn load(id: &str, bytes: &[u8]) -> Result<String, String> {
    let effect = CompiledEffect::compile(bytes).map_err(|error| error.0)?;
    let description = effect.description.clone();
    let values = PluginValues::with_outputs(&vec![0.0; effect.param_count], effect.output_count);
    lock(&LOADED).insert(id.to_owned(), PluginSpec { id: id.to_owned(), effect: Arc::new(effect), values });
    Ok(description)
}

/// # Safety
/// `text` est nul ou pointe une chaîne terminée par un zéro.
unsafe fn read<'a>(text: *const c_char) -> &'a str {
    if text.is_null() {
        return "";
    }
    // SAFETY: garanti par l'appelant.
    unsafe { CStr::from_ptr(text) }.to_str().unwrap_or("")
}

fn give(text: String) -> *mut c_char {
    CString::new(text.replace('\0', "")).map_or(std::ptr::null_mut(), CString::into_raw)
}

fn with_values(id: &str, run: impl FnOnce(&PluginValues)) {
    if let Some(spec) = lock(&LOADED).get(id) {
        run(&spec.values);
    }
}

/// Compile un effet. Renvoie « + » suivi de sa description JSON, ou « - » suivi de l'erreur ; à rendre à `sr_string_free`.
///
/// # Safety
/// `id` est une chaîne C ; `bytes` a `length` octets.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_plugins_load(id: *const c_char, bytes: *const u8, length: u32) -> *mut c_char {
    // SAFETY: garanti par l'appelant.
    let id = unsafe { read(id) };
    if id.is_empty() || bytes.is_null() {
        return give("-plugin vide".into());
    }
    // SAFETY: garanti par l'appelant.
    let bytes = unsafe { std::slice::from_raw_parts(bytes, length as usize) };
    give(match load(id, bytes) {
        Ok(description) => format!("+{description}"),
        Err(error) => format!("-{error}"),
    })
}

/// Rangée à jouer, dans l'ordre : identifiants séparés par des retours à la ligne, chaîne vide pour tout couper.
///
/// # Safety
/// `ids` est une chaîne C.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_plugins_activate(ids: *const c_char) {
    // SAFETY: garanti par l'appelant.
    let ids = unsafe { read(ids) };
    let specs = {
        let loaded = lock(&LOADED);
        ids.lines().filter_map(|id| loaded.get(id).cloned()).collect()
    };
    SHARED.replace(specs, f32::from_bits(RATE.load(Ordering::Acquire)));
}

/// # Safety
/// `id` est une chaîne C.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_plugins_unload(id: *const c_char) {
    // SAFETY: garanti par l'appelant.
    lock(&LOADED).remove(unsafe { read(id) });
}

/// # Safety
/// `id` est une chaîne C.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_plugins_set(id: *const c_char, index: u32, value: f32) {
    if value.is_finite() {
        // SAFETY: garanti par l'appelant.
        with_values(unsafe { read(id) }, |values| values.set(index as usize, value));
    }
}

/// Vide les mémoires de l'effet (échos, filtres), sans toucher à ses réglages.
///
/// # Safety
/// `id` est une chaîne C.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_plugins_clear(id: *const c_char) {
    // SAFETY: garanti par l'appelant.
    with_values(unsafe { read(id) }, PluginValues::request_reset);
}

/// Copie au plus `capacity` sorties de l'effet dans `into`, renvoie leur nombre.
///
/// # Safety
/// `id` est une chaîne C ; `into` a `capacity` places.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_plugins_outputs(id: *const c_char, into: *mut f32, capacity: u32) -> u32 {
    if into.is_null() {
        return 0;
    }
    let mut outputs = Vec::new();
    // SAFETY: garanti par l'appelant.
    with_values(unsafe { read(id) }, |values| outputs = values.outputs());
    let count = outputs.len().min(capacity as usize);
    // SAFETY: `into` a au moins `count` places, la source aussi.
    unsafe { std::ptr::copy_nonoverlapping(outputs.as_ptr(), into, count) };
    count as u32
}

/// Effets retirés parce qu'ils ont planté : une ligne « id, tabulation, raison » chacun, ou nul. À rendre à `sr_string_free`.
#[unsafe(no_mangle)]
pub extern "C" fn sr_plugins_failures() -> *mut c_char {
    let failures = SHARED.take_failures();
    if failures.is_empty() {
        return std::ptr::null_mut();
    }
    give(failures.iter().map(|(id, reason)| format!("{id}\t{}", reason.replace(['\n', '\t'], " "))).collect::<Vec<_>>().join("\n"))
}

/// # Safety
/// `text` vient de ce module et n'est rendu qu'une fois.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_string_free(text: *mut c_char) {
    if !text.is_null() {
        // SAFETY: créée par CString::into_raw dans `give`.
        drop(unsafe { CString::from_raw(text) });
    }
}
